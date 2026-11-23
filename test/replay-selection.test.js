import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArticleStore } from "../src/storage/article-store.js";
import { collectRowsFromArticles } from "../src/dataset/snapshot.js";
import { config } from "../src/config.js";

const prose = (label) => Array.from({ length: 40 }, (_, j) => `${label} paragraph ${j} explains a distinct idea with a complete sentence and useful context.`).join(" ");

const article = (id, text, { consumed = false } = {}) => ({
  articleId: id,
  contentHash: `hash-${id}`,
  text,
  domain: "general",
  status: "REVIEWED",
  consumedAt: consumed ? new Date().toISOString() : null,
  replayEligible: true,
  createdAt: new Date().toISOString(),
});

const previousProse = config.trainRequireProseQuality;
const previousGate = config.review.gateContent;
const previousLanguage = config.languageFilter.enabled;
config.trainRequireProseQuality = false;
config.review.gateContent = false;
config.languageFilter.enabled = false;

test("replay scan is not limited to the first 2,048 records", () => {
  const fresh = [article("fresh-1", prose("Fresh").repeat(300))];
  const replay = Array.from({ length: 3000 }, (_, i) =>
    article(`old-${i}`, prose(`Replay ${i}`), { consumed: true }),
  );
  const all = [...fresh, ...replay];
  const page = (items, after = null, size = 200) => {
    const start = after ? Number(after) : 0;
    const slice = items.slice(start, start + size);
    const next = start + size < items.length ? String(start + size) : null;
    return { items: slice, nextCursor: next };
  };
  const store = {
    listContributions: () => [],
    articlesPage: ({ after = null, consumed }) => page(consumed ? replay : fresh, after),
    replayPoolPage: ({ after = null } = {}) => page(replay, after),
    getArticle: (id) => all.find((a) => a.articleId === id) ?? null,
  };
  const out = collectRowsFromArticles(store, {
    limit: 3000,
    replayPercent: 90,
    validationBlocks: 0,
    deferValidationPartition: true,
    corpusMode: "fragment",
  });
  assert.ok(out.stats.replayHealth.eligiblePool > 2048, `eligible pool ${out.stats.replayHealth.eligiblePool}`);
  assert.ok(out.replayArticleIds.length > 2048, `selected replay ${out.replayArticleIds.length}`);
});

test("previously attempted fresh articles cannot silently re-enter as fresh", async () => {
  const store = await ArticleStore.open(path.join(mkdtempSync(path.join(tmpdir(), "sma-replay-")), "articles"));
  try {
    const attempted = await store.ingestArticle({ text: prose("Attempted"), domain: "general" });
    const fresh = await store.ingestArticle({ text: prose("Never attempted"), domain: "general" });
    await store.recordReview({ articleId: attempted.articleId, verdict: "approve", authority: "human" });
    await store.recordReview({ articleId: fresh.articleId, verdict: "approve", authority: "human" });
    await store.recordTrainingContribution({
      runId: "run-old", decision: "rejected", freshArticleIds: [attempted.articleId],
    });
    const out = collectRowsFromArticles(store, {
      limit: 10,
      replayPercent: 30,
      validationBlocks: 0,
      deferValidationPartition: true,
      corpusMode: "fragment",
    });
    assert.ok(!out.freshArticleIds.includes(attempted.articleId));
    assert.ok(out.freshArticleIds.includes(fresh.articleId));
    assert.ok(out.replayArticleIds.includes(attempted.articleId), "attempted article must be replayable");
  } finally {
    await store.close();
  }
});

test("strict fresh observation excludes every attempted article, including bounded retries", async () => {
  const store = await ArticleStore.open(path.join(mkdtempSync(path.join(tmpdir(), "sma-strict-")), "articles"));
  try {
    const rejected = await store.ingestArticle({ text: prose("Rejected"), domain: "general" });
    const inconclusive = await store.ingestArticle({ text: prose("Inconclusive"), domain: "general" });
    const genuine = await store.ingestArticle({ text: prose("Genuine"), domain: "general" });
    for (const a of [rejected, inconclusive, genuine]) {
      await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    }
    await store.recordTrainingContribution({ runId: "run-rejected", decision: "rejected", freshArticleIds: [rejected.articleId] });
    await store.recordTrainingContribution({ runId: "run-inconclusive", decision: "inconclusive", freshArticleIds: [inconclusive.articleId] });
    await store.deferArticles([rejected.articleId, inconclusive.articleId], {
      runId: "run-rejected", maxRetries: 2, cooldownBaseMs: 0, cooldownMaxMs: 0,
    });

    const normal = collectRowsFromArticles(store, {
      limit: 10, replayPercent: 0, validationBlocks: 0, corpusMode: "fragment",
    });
    assert.ok(normal.freshArticleIds.includes(rejected.articleId), "bounded retry remains selectable in normal mode");
    assert.ok(normal.freshArticleIds.includes(inconclusive.articleId), "inconclusive bounded retry remains selectable in normal mode");

    const strict = collectRowsFromArticles(store, {
      limit: 10, replayPercent: 30, validationBlocks: 0, corpusMode: "fragment", strictFreshOnly: true,
    });
    assert.deepEqual(strict.freshArticleIds, [genuine.articleId]);
    assert.equal(strict.replayArticleIds.length, 0);
    assert.equal(strict.stats.strictFresh.attemptedExcluded, 2);
  } finally {
    await store.close();
  }
});

test("strict fresh observation deduplicates content hashes and canonical URLs deterministically", () => {
  const text = prose("Duplicate content");
  const articles = [
    article("a-content", text, {}),
    article("b-content", text, {}),
    article("c-url", prose("URL A"), {}),
    article("d-url", prose("URL B"), {}),
  ];
  articles[0].sourceUrl = "https://one.example/story";
  articles[1].sourceUrl = "https://two.example/story";
  articles[2].sourceUrl = "https://same.example/story?utm_source=x";
  articles[3].sourceUrl = "https://same.example/story";
  const page = (after = null, size = 200) => {
    const start = after ? Number(after) : 0;
    const items = articles.slice(start, start + size);
    return { items, nextCursor: start + size < articles.length ? String(start + size) : null };
  };
  const store = {
    listContributions: () => [],
    articlesPage: ({ after = null } = {}) => page(after),
    getArticle: (id) => articles.find((a) => a.articleId === id) ?? null,
  };
  const run = () => collectRowsFromArticles(store, {
    limit: 10, replayPercent: 0, validationBlocks: 0, corpusMode: "fragment", strictFreshOnly: true,
  });
  const first = run();
  const second = run();
  assert.deepEqual(first.freshArticleIds, second.freshArticleIds, "representative selection is deterministic");
  assert.equal(new Set(first.freshArticleIds).size, first.freshArticleIds.length);
  assert.equal(first.stats.strictFresh.duplicateContentHashes, 1);
  assert.ok(first.stats.strictFresh.duplicateCanonicalUrls >= 1);
  const rows = first.rows.filter((r) => r.corpusRole !== "validation");
  assert.equal(new Set(rows.map((r) => r.contentHash)).size, rows.length);
  assert.equal(new Set(rows.map((r) => r.canonicalSourceUrl).filter(Boolean)).size, rows.filter((r) => r.canonicalSourceUrl).length);
});
