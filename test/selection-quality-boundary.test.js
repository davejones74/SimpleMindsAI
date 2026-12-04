import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArticleStore } from "../src/storage/article-store.js";
import { collectRawTextRowsFromArticles, collectRowsFromArticles } from "../src/dataset/snapshot.js";

const prose = "This is a complete sentence about a coherent subject. It contains a clear subject and predicate, and it ends with punctuation. The paragraph develops one idea before moving to the next. A second short paragraph completes the prose sample with enough words to satisfy the substantive-text rule. ".repeat(3);
const rejected = "Buy now. Add to cart. Best price. Shop today. Request a demo. Pricing plans.";

async function seed(store, count, textFor) {
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const a = await store.ingestArticle({
      text: textFor(i),
      domain: "general",
      rawText: textFor(i),
      sourceUrl: textFor(i).startsWith(prose) ? `https://en.wikipedia.org/wiki/Selection_${i}` : `https://example.org/pricing/${i}`,
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    ids.push(a.articleId);
  }
  return ids;
}

test("ordinary fresh selection continues past pre-quality candidate truncation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-quality-boundary-"));
  const store = await ArticleStore.open(dir);
  try {
    const early = await seed(store, 40, () => `${rejected} ${Math.random()}`);
    const late = await seed(store, 3, (i) => `${prose} Selection article ${i}.`);
    const out = collectRowsFromArticles(store, {
      limit: 2,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      corpusMode: "fragment",
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
    });
    assert.equal(out.freshArticleIds.length, 2);
    assert.deepEqual(out.freshArticleIds.sort(), late.slice(0, 2).sort());
    assert.ok(out.freshArticleIds.every((id) => late.includes(id)));
    assert.ok(!out.freshArticleIds.some((id) => early.includes(id)));
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("raw-text fresh selection continues past rejected candidates", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-quality-boundary-"));
  const store = await ArticleStore.open(dir);
  try {
    const early = await seed(store, 20, () => `${rejected} ${Math.random()}`);
    const late = await seed(store, 3, (i) => `${prose} Selection article ${i}.`);
    const out = collectRawTextRowsFromArticles(store, {
      limit: 2,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
    });
    assert.equal(out.freshArticleIds.length, 2);
    assert.deepEqual(out.freshArticleIds.sort(), late.slice(0, 2).sort());
    assert.ok(out.freshArticleIds.every((id) => late.includes(id)));
    assert.ok(!out.freshArticleIds.some((id) => early.includes(id)));
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
