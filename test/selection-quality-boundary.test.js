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

async function seedArticle(store, { text, rawText = text, sourceUrl }) {
  const a = await store.ingestArticle({ text, domain: "general", rawText, sourceUrl });
  await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  return a.articleId;
}

const commonLine = "This shared navigation sentence appears on every page and should be removed as boilerplate chrome.";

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
    const early = [];
    const late = [];
    for (let i = 0; i < 2; i += 1) {
      early.push(await seedArticle(store, {
        text: `${prose} Early language article ${i}.`,
        rawText: frenchRaw,
        sourceUrl: `https://example.org/early-language/${i}`,
      }));
    }
    for (let i = 0; i < 3; i += 1) {
      late.push(await seedArticle(store, {
        text: `${prose} Late language article ${i}.`,
        sourceUrl: `https://example.org/late-language/${i}`,
      }));
    }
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

test("raw-text common lines use the complete candidate population, not a target-sized prefix", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-common-line-"));
  const store = await ArticleStore.open(dir);
  try {
    const earlyRaw = [
      commonLine,
      ...Array.from({ length: 9 }, (_, i) =>
        `Supporting detail ${i} describes a distinct medieval trade route and its local economy in measured terms.`,
      ),
    ].join("\n");
    const early = await seedArticle(store, {
      text: "Short note A",
      rawText: earlyRaw,
      sourceUrl: "https://example.org/common-line-early",
    });
    const late = await seedArticle(store, {
      text: `${prose}${prose} Common line article.`,
      rawText: `${commonLine}\n${prose}${prose} Common line article.`,
      sourceUrl: "https://example.org/common-line-late",
    });
    const out = collectRawTextRowsFromArticles(store, {
      limit: 1,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
      commonLineDocs: 2,
    });
    assert.deepEqual(out.freshArticleIds, [late]);
    assert.equal(out.rows.length, 1);
    assert.equal(out.rows[0].articleId, late);
    assert.equal(out.rows[0].corpusTextSource, "rawText");
    assert.equal(out.rows[0].text.includes(commonLine), false);
    assert.ok(!out.freshArticleIds.includes(early));
    assert.ok((out.stats.excludedByReason?.short ?? 0) >= 1);
    assert.equal(out.stats.candidatesExamined, 2);
    assert.equal(out.stats.provisionalEligible, 2);
    assert.equal(out.stats.articlesConsidered, 2);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("raw-text source representation comes from candidates that survive final language checks", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-representative-"));
  const store = await ArticleStore.open(dir);
  try {
    const frenchRaw = "Ceci est un texte français avec des phrases complètes et beaucoup de mots pour être détecté comme non anglais. ".repeat(40);
    const sourceUrl = "https://en.wikipedia.org/wiki/Shared_representative_topic";
    const early = await seedArticle(store, {
      text: "Short note A",
      rawText: frenchRaw,
      sourceUrl,
    });
    const late = await seedArticle(store, {
      text: `${prose}${prose} Representative article.`,
      rawText: `${prose}${prose} Representative raw evidence.`,
      sourceUrl,
    });
    const out = collectRawTextRowsFromArticles(store, {
      limit: 1,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
    });
    assert.deepEqual(out.freshArticleIds, [late]);
    assert.equal(out.rows.length, 1);
    assert.equal(out.rows[0].articleId, late);
    assert.equal(out.rows[0].corpusTextSource, "rawText");
    assert.match(out.rows[0].text, /Representative raw evidence/);
    assert.ok(!out.freshArticleIds.includes(early));
    assert.equal(out.stats.candidatesExamined, 2);
    assert.equal(out.stats.provisionalEligible, 1);
    assert.ok((out.stats.excludedByReason?.short ?? 0) >= 1);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("freshArticleIds is exactly final row membership and drives consumption", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-fresh-membership-"));
  const store = await ArticleStore.open(dir);
  try {
    const raw = Array.from({ length: 20 }, (_, i) =>
      `Steam engines convert heat into mechanical work, and sentence ${i} explains the thermodynamic cycle.`,
    ).join("\n");
    const selected = await seedArticle(store, {
      text: `${prose} Duplicate row source A.`,
      rawText: raw,
      sourceUrl: "https://example.org/fresh-membership-a",
    });
    const duplicate = await seedArticle(store, {
      text: `${prose} Duplicate row source B.`,
      rawText: raw,
      sourceUrl: "https://example.org/fresh-membership-b",
    });
    const out = collectRawTextRowsFromArticles(store, {
      limit: 5,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
    });
    assert.equal(out.rows.length, 1);
    assert.deepEqual(out.freshArticleIds, out.rows.map((row) => row.articleId));
    assert.deepEqual(out.freshArticleIds, [selected]);
    assert.deepEqual(out.rows[0].sourceArticleIds, [selected, duplicate]);
    assert.ok(!out.freshArticleIds.includes(duplicate));
    assert.ok((out.stats.deduplicatedArticles ?? 0) >= 1);
    const consumed = await store.markConsumed(out.freshArticleIds, { runId: "run-fresh-membership" });
    assert.deepEqual(consumed.consumed.map((record) => record.articleId), out.freshArticleIds);
    assert.ok(store.getArticle(selected).consumedAt);
    assert.equal(store.getArticle(duplicate).consumedAt, null);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("raw-text selection stats track examined, provisional and final row counts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-selection-stats-"));
  const store = await ArticleStore.open(dir);
  try {
    const frenchRaw = "Ceci est un texte français avec des phrases complètes et beaucoup de mots pour être détecté comme non anglais. ".repeat(40);
    await seedArticle(store, {
      text: `${rejected} Stats quality article.`,
      sourceUrl: "https://example.org/stats-quality",
    });
    await seedArticle(store, {
      text: `${prose} Stats language article.`,
      rawText: frenchRaw,
      sourceUrl: "https://example.org/stats-language",
    });
    await seedArticle(store, {
      text: "Short note C",
      rawText: "",
      sourceUrl: "https://example.org/stats-short",
    });
    const first = await seedArticle(store, {
      text: `${prose}${prose} Stats valid article one.`,
      sourceUrl: "https://example.org/stats-one",
    });
    const second = await seedArticle(store, {
      text: `${prose}${prose} Stats valid article two.`,
      sourceUrl: "https://example.org/stats-two",
    });
    const out = collectRawTextRowsFromArticles(store, {
      limit: 5,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
    });
    assert.deepEqual(out.freshArticleIds, [first, second]);
    assert.equal(out.stats.candidatesExamined, 4);
    assert.equal(out.stats.provisionalEligible, 2);
    assert.equal(out.stats.articlesConsidered, 2);
    assert.equal(out.stats.fresh, 2);
    assert.equal(out.stats.articlesIncluded, 2);
    assert.equal(out.stats.articlesExcluded, 2);
    assert.equal(out.stats.uniqueSourcesConsidered, 2);
    assert.equal(out.stats.uniqueSourcesIncluded, 2);
    assert.equal(out.stats.usedSourceFraction, 1);
    assert.ok((out.stats.excludedByReason?.["curation:language"] ?? 0) >= 1);
    assert.ok((out.stats.excludedByReason?.short ?? 0) >= 1);
    assert.ok(out.freshArticleIds.every((id) => out.rows.some((row) => row.articleId === id)));
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("raw-text selection exhausts available candidates deterministically", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-selection-exhaustion-"));
  const store = await ArticleStore.open(dir);
  try {
    const first = await seedArticle(store, {
      text: `${prose}${prose} Exhaustion article one.`,
      sourceUrl: "https://example.org/exhaustion-one",
    });
    const second = await seedArticle(store, {
      text: `${prose}${prose} Exhaustion article two.`,
      sourceUrl: "https://example.org/exhaustion-two",
    });
    const options = {
      limit: 5,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
    };
    const one = collectRawTextRowsFromArticles(store, options);
    const two = collectRawTextRowsFromArticles(store, options);
    assert.deepEqual(one.freshArticleIds, [first, second]);
    assert.deepEqual(two.freshArticleIds, one.freshArticleIds);
    assert.equal(one.rows.length, 2);
    assert.equal(one.stats.fresh, 2);
    assert.equal(one.stats.candidatesExamined, 2);
    assert.equal(one.stats.provisionalEligible, 2);
    assert.equal(one.stats.articlesConsidered, 2);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
