import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArticleStore, projectArticle } from "../src/storage/article-store.js";

const tmp = () => path.join(mkdtempSync(path.join(tmpdir(), "sma-store-")));

test("ingest dedupes by content hash and never double-registers", async () => {
  const store = await ArticleStore.open(tmp());
  const a = await store.ingestArticle({ text: "Some uniquely worded article body.", domain: "general" });
  const b = await store.ingestArticle({ text: "Some uniquely worded article body.", domain: "general" });
  assert.equal(b.deduped, true);
  assert.equal(b.articleId, a.articleId);
  assert.equal(store.getStats().totalArticles, 1);
  await store.close();
});

test("human review is final; a low-confidence teacher approve does not apply", async () => {
  const store = await ArticleStore.open(tmp());
  const a = await store.ingestArticle({ text: "A howto article with enough prose to keep.", domain: "howto" });
  await store.requestReview(a.articleId);

  const low = await store.recordReview({ articleId: a.articleId, verdict: "approve", score: 2, authority: "teacher" });
  assert.equal(low.applied, false);
  assert.equal(store.getArticle(a.articleId).status, "PENDING_REVIEW");

  await store.recordReview({ articleId: a.articleId, verdict: "reject", authority: "human" });
  assert.equal(store.getArticle(a.articleId).status, "REJECTED");

  const afterHuman = await store.recordReview({ articleId: a.articleId, verdict: "approve", score: 10, authority: "teacher" });
  assert.equal(afterHuman.applied, false);
  assert.equal(store.getArticle(a.articleId).status, "REJECTED");
  await store.close();
});

test("consumption is exactly-once; allowReuse records a re-appearance", async () => {
  const store = await ArticleStore.open(tmp());
  const a = await store.ingestArticle({ text: "An article destined for the consumption ledger.", domain: "general" });
  await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });

  const first = await store.markConsumed([a.articleId], { runId: "run-1" });
  assert.equal(first.consumed.length, 1);

  const second = await store.markConsumed([a.articleId], { runId: "run-2" });
  assert.equal(second.consumed.length, 0);
  assert.equal(second.skipped[0].reason, "already-consumed");

  const reuse = await store.markConsumed([a.articleId], { runId: "run-3", allowReuse: true });
  assert.equal(reuse.consumed.length, 1);
  assert.equal(reuse.consumed[0].reused, true);

  const stats = store.getStats();
  assert.equal(stats.uniqueConsumed, 1);
  assert.equal(stats.totalAppearances, 2);
  await store.close();
});

test("source→curated provenance is persisted and survives reopen", async () => {
  const dir = tmp();
  const store = await ArticleStore.open(dir);
  const a = await store.ingestArticle({
    text: "Curated text the teacher produced from a fetched page.",
    domain: "history",
    source: "en.wikipedia.org",
    model: "teacher-model:v1",
    rawText: "ORIGINAL fetched page text, unmodified.",
    sourceUrl: "https://en.wikipedia.org/wiki/Steam_engine",
    fetchedContentHash: "f".repeat(64),
    fetchedAt: "2026-10-10T00:00:00.000Z",
  });
  assert.equal(a.sourceUrl, "https://en.wikipedia.org/wiki/Steam_engine");
  assert.equal(a.fetchedContentHash, "f".repeat(64));
  assert.equal(a.rawText, "ORIGINAL fetched page text, unmodified.");
  assert.equal(a.model, "teacher-model:v1");
  // The curated text has its own identity, different from the fetched original.
  assert.notEqual(a.contentHash, a.fetchedContentHash);
  await store.close();

  const reopened = await ArticleStore.open(dir);
  const r = reopened.getArticle(a.articleId);
  assert.equal(r.sourceUrl, "https://en.wikipedia.org/wiki/Steam_engine");
  assert.equal(r.fetchedContentHash, "f".repeat(64));
  assert.equal(r.rawText, "ORIGINAL fetched page text, unmodified.");
  await reopened.close();
});

test("retainRawText=false bounds in-memory articles while keeping durable rawText", async () => {
  const dir = tmp();
  const rawText = "RAW FETCHED PAGE ".repeat(1000);
  const store = await ArticleStore.open(dir, { retainRawText: false });
  const a = await store.ingestArticle({
    text: "Curated prose retained in memory.",
    domain: "general",
    rawText,
    sourceUrl: "https://example.test/raw",
  });
  assert.equal(a.rawText, undefined);
  assert.equal(store.getArticle(a.articleId).rawText, undefined);
  await store.close();

  const disk = await import("node:fs/promises");
  const line = (await disk.readFile(path.join(dir, "articles.ndjson"), "utf8")).trim().split("\n").at(-1);
  assert.equal(JSON.parse(line).rawText, rawText);

  const reopened = await ArticleStore.open(dir, { retainRawText: true });
  assert.equal(reopened.getArticle(a.articleId).rawText, rawText);
  await reopened.close();
});

test("articles ingested without provenance omit those fields (back-compat)", async () => {
  const store = await ArticleStore.open(tmp());
  const a = await store.ingestArticle({ text: "Plain article with no fetch provenance.", domain: "general" });
  assert.equal("sourceUrl" in a, false);
  assert.equal("fetchedContentHash" in a, false);
  await store.close();
});

test("purgeBuffer wipes transient articles but keeps the durable consumption ledger", async () => {
  const dir = tmp();
  const store = await ArticleStore.open(dir);
  const a = await store.ingestArticle({ text: "Durable consumption article with prose.", domain: "general" });
  await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  await store.markConsumed([a.articleId], { runId: "run-1" });

  await store.purgeBuffer();
  assert.equal(store.getStats().totalArticles, 0);
  assert.equal(store.getStats().totalAppearances, 1);
  await store.close();

  const reopened = await ArticleStore.open(dir);
  assert.equal(reopened.getStats().totalArticles, 0);
  assert.equal(reopened.getStats().uniqueConsumed, 1);
  await reopened.close();
});

/**
 * The portal lists newest-first. Insertion order is recency order, so
 * `order: "desc"` walks the tail. The cursor must resume adjacent to the last
 * id without skipping: a filtered desc page that stops early must still hand
 * back the articles after it on the next call.
 */
test("articlesPage order:'desc' returns newest first and paginates without gaps", async () => {
  const store = await ArticleStore.open(tmp());
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const a = await store.ingestArticle({ text: `Ordering article number ${i} with enough prose.`, domain: i % 2 === 0 ? "even" : "odd" });
    ids.push(a.articleId);
  }

  // Default stays ascending (oldest first) for non-portal callers.
  assert.deepEqual(store.articlesPage({ limit: 10 }).items.map((a) => a.articleId), ids);

  // Descending is newest first.
  assert.deepEqual(
    store.articlesPage({ limit: 10, order: "desc" }).items.map((a) => a.articleId),
    [...ids].reverse(),
  );

  // Paginate desc two at a time and reassemble the full newest-first order.
  const pages = [];
  let cursor = null;
  do {
    const page = store.articlesPage({ after: cursor, limit: 2, order: "desc" });
    pages.push(...page.items.map((a) => a.articleId));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(pages, [...ids].reverse());

  // A filtered desc page resumes from the last returned id instead of skipping.
  const filtered = store.articlesPage({ limit: 2, order: "desc", domain: "even" });
  assert.deepEqual(filtered.items.map((a) => a.articleId), [ids[4], ids[2]]);
  const next = store.articlesPage({ after: filtered.nextCursor, limit: 2, order: "desc", domain: "even" });
  assert.deepEqual(next.items.map((a) => a.articleId), [ids[0]]);
  await store.close();
});


test("lightweight article projection never carries rawText", async () => {
  const store = await ArticleStore.open(tmp());
  const rawText = "RAW SOURCE ".repeat(1000);
  const a = await store.ingestArticle({
    text: "Curated article text remains available.",
    domain: "general",
    rawText,
    sourceUrl: "https://example.test/projection",
    model: "teacher-projection-v1",
  });

  const projected = projectArticle(store.getArticle(a.articleId));
  assert.equal(projected.rawText, undefined);
  assert.equal(projected.text, "Curated article text remains available.");
  assert.equal(projected.articleId, a.articleId);
  assert.equal(projected.sourceUrl, "https://example.test/projection");
  assert.equal(projected.model, "teacher-projection-v1");

  const page = store.articlesPage({ limit: 10, includeRawText: false });
  assert.equal(page.items[0].rawText, undefined);
  assert.equal(page.items[0].text, "Curated article text remains available.");

  await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  const trainable = store.trainablePage({ limit: 10, includeRawText: false });
  assert.equal(trainable.items[0].rawText, undefined);
  assert.equal(trainable.items[0].text, "Curated article text remains available.");

  const full = store.articlesPage({ limit: 10 });
  assert.equal(full.items[0].rawText, rawText, "default internal pages retain durable rawText");
  await store.close();
});

test("article cursor remains valid when new records are appended", async () => {
  const store = await ArticleStore.open(tmp());
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const a = await store.ingestArticle({ text: `Append-safe article ${i} with prose.`, domain: "general" });
    ids.push(a.articleId);
  }
  const first = store.articlesPage({ limit: 2, order: "desc" });
  assert.deepEqual(first.items.map((a) => a.articleId), [ids[2], ids[1]]);
  await store.ingestArticle({ text: "A newly appended article with prose.", domain: "general" });
  const second = store.articlesPage({ after: first.nextCursor, limit: 2, order: "desc" });
  assert.deepEqual(second.items.map((a) => a.articleId), [ids[0]], "append must not shift an existing cursor");
  await store.close();
});


test("reviewed candidate indexes stay correct across review, consumption and status changes", async () => {
  const store = await ArticleStore.open(tmp());
  const a = await store.ingestArticle({ text: "Indexed article with enough prose for review.", domain: "general" });
  assert.equal(store.articlesPage({ status: "REVIEWED", consumed: false }).items.length, 0);
  await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  assert.deepEqual(store.articlesPage({ status: "REVIEWED", consumed: false }).items.map((x) => x.articleId), [a.articleId]);
  await store.markConsumed([a.articleId], { runId: "run-index" });
  assert.equal(store.articlesPage({ status: "REVIEWED", consumed: false }).items.length, 0);
  assert.deepEqual(store.articlesPage({ status: "REVIEWED", consumed: true }).items.map((x) => x.articleId), [a.articleId]);
  await store.setStatus(a.articleId, "PENDING_REVIEW", { reason: "index test" });
  assert.equal(store.articlesPage({ status: "REVIEWED", consumed: true }).items.length, 0);
  await store.setStatus(a.articleId, "REVIEWED", { reason: "index test restore" });
  assert.deepEqual(store.articlesPage({ status: "REVIEWED", consumed: true }).items.map((x) => x.articleId), [a.articleId]);
  await store.close();
});


test("descending cursor resumes correctly when its article leaves the filtered view", async () => {
  const store = await ArticleStore.open(tmp());
  const ids = [];
  for (let i = 0; i < 12; i += 1) {
    const a = await store.ingestArticle({ text: `Cursor mutation article ${i} with enough prose.`, domain: "general" });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    ids.push(a.articleId);
  }
  const first = store.articlesPage({ status: "REVIEWED", consumed: false, limit: 4, order: "desc" });
  assert.deepEqual(first.items.map((a) => a.articleId), [ids[11], ids[10], ids[9], ids[8]]);
  await store.markConsumed([first.nextCursor], { runId: "cursor-mutation" });
  const second = store.articlesPage({ after: first.nextCursor, status: "REVIEWED", consumed: false, limit: 4, order: "desc" });
  assert.deepEqual(second.items.map((a) => a.articleId), [ids[7], ids[6], ids[5], ids[4]]);
  await store.close();
});
