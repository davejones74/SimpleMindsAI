import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArticleStore } from "../src/storage/article-store.js";
import { collectRawTextRowsFromArticles, collectRowsFromArticles } from "../src/dataset/snapshot.js";

const prose = "This is a complete sentence about a coherent subject. It contains a clear subject and predicate, and it ends with punctuation. The paragraph develops one idea before moving to the next. A second short paragraph completes the prose sample with enough words to satisfy the substantive-text rule. ".repeat(3);
const rejected = "Buy now. Add to cart. Best price. Shop today. Request a demo. Pricing plans.";

async function seed(store, count, textFor, rawFor = textFor) {
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const a = await store.ingestArticle({
      text: textFor(i),
      domain: "general",
      rawText: rawFor(i),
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


test("raw-text selection refills after final language rejection", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-language-boundary-"));
  const store = await ArticleStore.open(dir);
  try {
    const frenchRaw = "Ceci est un texte français avec des phrases complètes et beaucoup de mots pour être détecté comme non anglais. ".repeat(40);
    const early = await seed(store, 2, (i) => `${prose} Early language article ${i}.`, () => frenchRaw);
    const late = await seed(store, 3, (i) => `${prose} Late language article ${i}.`);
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
    assert.ok(out.freshArticleIds.every((id) => late.includes(id)), "later English records must fill the target");
    assert.ok(!out.freshArticleIds.some((id) => early.includes(id)));
    assert.ok((out.stats.excludedByReason?.["curation:language"] ?? 0) >= 2);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("raw-text selection refills after final content-hash deduplication", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-dedupe-boundary-"));
  const store = await ArticleStore.open(dir);
  try {
    const duplicateRaw = Array.from({ length: 12 }, (_, i) => `Steam engines convert heat into mechanical work, and this sentence ${i} explains the thermodynamic cycle in detail.`).join("\n");
    const early = await seed(store, 2, (i) => `${prose} Early dedupe article ${i}.`, () => duplicateRaw);
    const late = await seed(store, 2, (i) => `${prose} Late dedupe article ${i}.`, (i) => `${duplicateRaw}\nA distinct late raw sentence ${i}.`);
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
    // The selected row count, not the provenance-only duplicate article id
    // list, is the target contract. A duplicate content row must not consume a
    // row slot; a later distinct candidate must fill the remaining slot.
    assert.equal(out.rows.length, 2);
    assert.equal(out.stats.fresh, 2);
    assert.ok(out.rows.some((row) => late.includes(row.articleId)), "a later distinct record must fill the deduplicated row slot");
    assert.ok((out.stats.deduplicatedArticles ?? 0) >= 1, "the fixture must actually exercise content-hash deduplication");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("raw-text selection refills after final minimum-length rejection", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-minlength-boundary-"));
  const store = await ArticleStore.open(dir);
  try {
    const early = [];
    for (let i = 0; i < 2; i += 1) {
      const a = await store.ingestArticle({
        text: `Short note ${i}`,
        domain: "general",
        rawText: "",
        sourceUrl: `https://en.wikipedia.org/wiki/Min_length_${i}`,
      });
      await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
      early.push(a.articleId);
    }
    const late = await seed(store, 3, (i) => `${prose} Late length article ${i}.`);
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
    assert.equal(out.rows.length, 2);
    assert.equal(out.stats.fresh, 2);
    assert.ok(out.rows.some((row) => late.includes(row.articleId)), "a later eligible row must fill the short-row slot");
    assert.ok((out.stats.excludedByReason?.short ?? 0) >= 2, "the early rows must actually fail the final minimum-length gate");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
