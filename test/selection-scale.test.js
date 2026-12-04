import { test } from "node:test";
import assert from "node:assert/strict";
import { collectRowsFromArticles } from "../src/dataset/snapshot.js";

const prose = "This is a complete sentence about a coherent subject. It contains a clear subject and predicate, and it ends with punctuation. The paragraph develops one idea before moving to the next. A second short paragraph completes the prose sample with enough words to satisfy the substantive-text rule. ".repeat(2);

function fakeStore(total, eligibleAtEnd) {
  const articles = [];
  for (let i = 0; i < total; i += 1) {
    const eligible = i >= total - eligibleAtEnd;
    articles.push({
      articleId: `scale-${i}`,
      text: prose,
      status: "REVIEWED",
      sourceUrl: `https://example.test/${i}`,
      sourceDomain: "example.test",
      fetchedContentHash: `source-${i}`,
      contentHash: `content-${i}`,
      consumedAt: null,
      replayOnly: !eligible,
    });
  }
  return {
    articles,
    listContributions: () => [],
    articlesPage({ after = null, limit = 200, status, consumed } = {}) {
      let i = after ? articles.findIndex((a) => a.articleId === after) + 1 : 0;
      const items = [];
      let nextCursor = null;
      for (; i < articles.length && items.length < limit; i += 1) {
        const rec = articles[i];
        if (status && rec.status !== status) continue;
        if (consumed !== undefined && Boolean(rec.consumedAt) !== consumed) continue;
        items.push({ ...rec, reviewCount: 0 });
        nextCursor = rec.articleId;
      }
      return { items, nextCursor: items.length ? nextCursor : null };
    },
  };
}

test("selection finds eligible fresh material beyond the old 40,000-row guard", () => {
  const total = 40_120;
  const eligibleAtEnd = 12;
  const store = fakeStore(total, eligibleAtEnd);
  const started = Date.now();
  const out = collectRowsFromArticles(store, {
    limit: 10,
    replayPercent: 0,
    validationBlocks: 0,
    corpusMode: "fragment",
    deferValidationPartition: true,
    historicalArticleIds: null,
    strictFreshOnly: false,
  });
  const elapsedMs = Date.now() - started;
  assert.equal(out.rows.length, 10);
  assert.deepEqual(
    out.freshArticleIds,
    Array.from({ length: eligibleAtEnd }, (_, i) => `scale-${total - eligibleAtEnd + i}`).slice(0, 10),
    "the eligible tail must not be hidden by a 200-page guard",
  );
  assert.equal(out.stats.fresh, 10);
  // This is a correctness test, not a hard benchmark. Record a generous bound
  // so an accidental quadratic regression is visible without making CI timing-sensitive.
  assert.ok(elapsedMs < 15_000, `selection took ${elapsedMs}ms, expected bounded traversal`);
});
