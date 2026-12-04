import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArticleStore } from "../src/storage/article-store.js";
import { collectRowsFromArticles } from "../src/dataset/snapshot.js";

const prose = "This is a complete sentence about a coherent subject. It contains a clear subject and predicate, and it ends with punctuation. The paragraph develops one idea before moving to the next. A second short paragraph completes the prose sample with enough words to satisfy the substantive-text rule. ".repeat(3);

test("real ArticleStore selection reaches eligible records beyond 40,000 and leaves them eligible", async () => {
  const total = 40_120;
  const tail = 12;
  const dir = mkdtempSync(path.join(tmpdir(), "sma-real-selection-scale-"));
  const lines = [];
  for (let i = 0; i < total; i += 1) {
    const eligible = i >= total - tail;
    lines.push(JSON.stringify({
      articleId: `real-scale-${i}`,
      contentHash: `real-scale-hash-${i}`,
      text: `${prose} Selection article ${i}.`,
      domain: "general",
      status: "REVIEWED",
      sourceUrl: `https://en.wikipedia.org/wiki/Real_scale_${i}`,
      sourceDomain: "en.wikipedia.org",
      fetchedContentHash: `real-scale-source-${i}`,
      replayOnly: !eligible,
      consumedAt: null,
      createdAt: new Date(0).toISOString(),
    }));
  }
  writeFileSync(path.join(dir, "articles.ndjson"), `${lines.join("\n")}\n`);
  const store = await ArticleStore.open(dir);
  try {
    const out = collectRowsFromArticles(store, {
      limit: 10,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      corpusMode: "fragment",
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
    });
    const expected = Array.from({ length: tail }, (_, i) => `real-scale-${total - tail + i}`).slice(0, 10);
    assert.deepEqual(out.freshArticleIds, expected);
    assert.equal(out.stats.fresh, 10);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
