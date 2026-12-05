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
const sharedBoilerplateLines = [
  "The museum archive describes early trade routes that connected coastal towns across the wider region.",
  "Historians often compare written records with archaeological evidence before drawing firm conclusions.",
  "Local communities maintained detailed ledgers of grain shipments during the difficult winter months.",
  "Travelers recorded observations about changing landscapes as they crossed the mountain passes.",
  "Scholars continue to debate how quickly new farming techniques spread through rural settlements.",
  "Several guilds regulated the quality of cloth sold in markets along the river valley.",
  "Letters exchanged between merchants reveal practical concerns about insurance and transport costs.",
  "Court records describe disputes over water rights that affected neighboring villages for generations.",
  "Maps from the period show roads that followed ancient boundaries rather than modern districts.",
  "Teachers in monastic schools copied classical texts and added explanatory notes in the margins.",
  "Shipbuilders selected timber from managed forests to ensure a steady supply of durable materials.",
  "Pilgrims traveled long distances and relied on hospices maintained by religious communities.",
  "Craft workers organized into associations that set standards for training and apprenticeship.",
  "Tax collectors kept careful accounts of harvests, livestock and household possessions.",
  "Engineers repaired bridges and canals after floods damaged the main routes through the province.",
  "Chroniclers described ceremonial gatherings that brought representatives from distant settlements.",
  "Archaeologists found pottery fragments that suggest regular contact with communities overseas.",
  "Gardeners cultivated medicinal herbs and recorded their uses in private notebooks.",
  "Fishermen adapted their boats and nets to the seasonal movements of coastal species.",
  "Librarians preserved fragile manuscripts by copying them onto fresh parchment every century.",
];
const variedEnglishLines = [
  "Coastal engineers designed sturdy breakwaters that protected harbors from winter storms and shifting tides.",
  "Bakers relied on local mills to grind grain into flour for daily bread and festival pastries.",
  "Musicians performed at weddings and public ceremonies using instruments made by skilled artisans.",
  "Astronomers tracked the movements of planets and recorded eclipses in detailed observation tables.",
  "Physicians studied ancient remedies and compared them with treatments offered by traveling healers.",
  "Weavers produced patterned fabrics that displayed the colors and symbols of their home districts.",
  "Farmers rotated crops and managed irrigation channels to preserve soil fertility across generations.",
  "Builders reinforced stone walls with iron ties after earthquakes damaged several important structures.",
  "Printers set movable type carefully and proofread each page before producing a complete edition.",
  "Surveyors measured fields with ropes and brass instruments to settle boundary disagreements.",
  "Glassmakers heated sand and ash in furnaces to create windows for churches and public halls.",
];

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

test("raw-text common lines use the complete candidate population and protect short survivors", async () => {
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
      limit: 2,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
      commonLineDocs: 2,
    });
    assert.deepEqual(out.freshArticleIds, [early, late]);
    assert.equal(out.rows.length, 2);
    const earlyRow = out.rows.find((row) => row.articleId === early);
    const lateRow = out.rows.find((row) => row.articleId === late);
    assert.equal(earlyRow.corpusTextSource, "rawText");
    assert.equal(earlyRow.text.includes(commonLine), true);
    assert.equal(lateRow.corpusTextSource, "rawText");
    assert.equal(lateRow.text.includes(commonLine), false);
    assert.equal(out.stats.candidatesExamined, 2);
    assert.equal(out.stats.finalTextEligible, 2);
    assert.equal(out.stats.articlesConsidered, 2);
    assert.equal(out.stats.commonLineDocuments, 2);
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
    assert.equal(out.stats.finalTextEligible, 1);
    assert.ok((out.stats.excludedByReason?.["curation:language"] ?? 0) >= 1);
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

test("raw-text selection stats track examined, final-text-eligible and selected rows", async () => {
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
    assert.equal(out.stats.finalTextEligible, 2);
    assert.equal(out.stats.articlesConsidered, 4);
    assert.equal(out.stats.fresh, 2);
    assert.equal(out.stats.articlesIncluded, 2);
    assert.equal(out.stats.articlesExcluded, 2);
    assert.equal(out.stats.uniqueSourcesConsidered, 4);
    assert.equal(out.stats.uniqueSourcesIncluded, 2);
    assert.equal(out.stats.usedSourceFraction, 0.5);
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
    assert.equal(one.stats.finalTextEligible, 2);
    assert.equal(one.stats.articlesConsidered, 2);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("common-line state cannot let a final-rejected candidate suppress another source's replacement", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-state-replacement-"));
  const store = await ArticleStore.open(dir);
  try {
    const sharedRaw = sharedBoilerplateLines.join("\n");
    const frenchRaw = "Ceci est un texte français avec des phrases complètes et beaucoup de mots pour être détecté comme non anglais. ".repeat(12);
    const early = await seedArticle(store, {
      text: "Short note A",
      rawText: `${sharedRaw}\n${frenchRaw}`,
      sourceUrl: "https://example.org/state-replacement-french",
    });
    const late = await seedArticle(store, {
      text: "Short note B",
      rawText: sharedRaw,
      sourceUrl: "https://example.org/state-replacement-english",
    });
    const options = {
      limit: 1,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
      commonLineDocs: 2,
    };
    const first = collectRawTextRowsFromArticles(store, options);
    const second = collectRawTextRowsFromArticles(store, options);
    assert.deepEqual(first.freshArticleIds, [late]);
    assert.deepEqual(second.freshArticleIds, first.freshArticleIds);
    assert.equal(first.rows.length, 1);
    assert.equal(first.rows[0].articleId, late);
    assert.equal(first.rows[0].corpusTextSource, "rawText");
    assert.equal(first.rows[0].rawTextSuppressed, false);
    assert.match(first.rows[0].text, /The museum archive describes early trade routes/);
    assert.ok(!first.freshArticleIds.includes(early));
    assert.ok((first.stats.excludedByReason?.["curation:language"] ?? 0) >= 1);
    assert.equal(first.stats.finalTextEligible, 1);
    assert.equal(first.stats.candidatesExamined, 2);
    assert.equal(first.stats.articlesConsidered, 2);
    assert.equal(first.stats.commonLineDocuments, 2);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a candidate that would become too short after cleaning is retained instead of blocking a replacement", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-state-short-"));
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
      sourceUrl: "https://example.org/short-replacement-a",
    });
    const late = await seedArticle(store, {
      text: `${prose}${prose} Short replacement article.`,
      rawText: `${commonLine}\n${prose}${prose} Short replacement article.`,
      sourceUrl: "https://example.org/short-replacement-b",
    });
    const out = collectRawTextRowsFromArticles(store, {
      limit: 2,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
      commonLineDocs: 2,
    });
    assert.deepEqual(out.freshArticleIds, [early, late]);
    assert.equal(out.rows.length, 2);
    const earlyRow = out.rows.find((row) => row.articleId === early);
    const lateRow = out.rows.find((row) => row.articleId === late);
    assert.equal(earlyRow.corpusTextSource, "rawText");
    assert.equal(earlyRow.text.includes(commonLine), true);
    assert.equal(lateRow.corpusTextSource, "rawText");
    assert.equal(lateRow.text.includes(commonLine), false);
    assert.equal(out.stats.finalTextEligible, 2);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a post-cleaning content duplicate cannot represent its source or suppress a replacement", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-cleaned-dedupe-representative-"));
  const store = await ArticleStore.open(dir);
  try {
    const commonTwo = "Another repeated boilerplate sentence appears in the site header and footer on every page.";
    const duplicateBody = Array.from({ length: 12 }, (_, i) =>
      `Steam engines convert heat into mechanical work, and this sentence ${i} explains the thermodynamic cycle in detail.`,
    ).join("\n");
    const replacementBody = Array.from({ length: 10 }, (_, i) =>
      `Water wheels transfer river current into rotating power, and this sentence ${i} describes the mill machinery in detail.`,
    ).join("\n");
    const first = await seedArticle(store, {
      text: "Short note A",
      rawText: `${commonLine}\n${commonTwo}\n${duplicateBody}`,
      sourceUrl: "https://example.org/cleaned-dedupe-source-one",
    });
    const duplicate = await seedArticle(store, {
      text: "Short note B",
      rawText: `${commonLine}\n${commonTwo}\n${duplicateBody}`,
      sourceUrl: "https://example.org/cleaned-dedupe-source-two",
    });
    const replacement = await seedArticle(store, {
      text: "Short note C",
      rawText: `${commonLine}\n${commonTwo}\n${replacementBody}`,
      sourceUrl: "https://example.org/cleaned-dedupe-source-two",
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
      commonLineDocs: 3,
    });
    assert.deepEqual(out.freshArticleIds, [first, replacement]);
    assert.equal(out.rows.length, 2);
    assert.deepEqual(out.rows.map((row) => row.articleId), [first, replacement]);
    assert.equal(out.rows[0].corpusTextSource, "rawText");
    assert.equal(out.rows[1].corpusTextSource, "rawText");
    assert.equal(out.rows[1].rawTextSuppressed, false);
    assert.ok(out.rows[0].sourceArticleIds.includes(duplicate));
    assert.ok(!out.freshArticleIds.includes(duplicate));
    assert.equal(out.stats.deduplicatedArticles, 1);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate replay provenance does not enter replayArticleIds", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-replay-membership-"));
  const store = await ArticleStore.open(dir);
  try {
    const replayRaw = Array.from({ length: 20 }, (_, i) =>
      `Steam engines convert heat into mechanical work, and sentence ${i} explains the thermodynamic cycle.`,
    ).join("\n");
    const fresh = await seedArticle(store, {
      text: `${prose} Fresh replay anchor article.`,
      sourceUrl: "https://example.org/replay-membership-fresh",
    });
    const duplicateOne = await seedArticle(store, {
      text: `${prose} Replay duplicate source one.`,
      rawText: replayRaw,
      sourceUrl: "https://example.org/replay-membership-one",
    });
    const duplicateTwo = await seedArticle(store, {
      text: `${prose} Replay duplicate source two.`,
      rawText: replayRaw,
      sourceUrl: "https://example.org/replay-membership-two",
    });
    await store.markConsumed([duplicateOne, duplicateTwo], { runId: "run-old-replay" });
    const out = collectRawTextRowsFromArticles(store, {
      limit: 10,
      includeConsumed: false,
      replayPercent: 90,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
    });
    const replayRows = out.rows.filter((row) => row.corpusRole === "replay");
    assert.deepEqual(out.freshArticleIds, [fresh]);
    assert.equal(replayRows.length, 1);
    assert.deepEqual(out.replayArticleIds, replayRows.map((row) => row.articleId));
    assert.ok(replayRows[0].sourceArticleIds.includes(duplicateOne));
    assert.ok(replayRows[0].sourceArticleIds.includes(duplicateTwo));
    assert.ok(!out.replayArticleIds.includes(duplicateTwo));
    assert.ok((out.stats.deduplicatedArticles ?? 0) >= 1);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-source raw representation is deterministic across insertion order", async () => {
  const run = async (seedOrder) => {
    const dir = mkdtempSync(path.join(tmpdir(), `sma-raw-rep-order-${seedOrder}-`));
    const store = await ArticleStore.open(dir);
    try {
      const definitions = {
        first: {
          text: `${prose} First source chunk.`,
          rawText: variedEnglishLines.join("\n"),
        },
        second: {
          text: `${prose} Second source chunk.`,
          rawText: sharedBoilerplateLines.join("\n"),
        },
      };
      const sourceUrl = `https://example.org/raw-representative-order-${seedOrder}`;
      const ids = {};
      for (const key of seedOrder === "ab" ? ["first", "second"] : ["second", "first"]) {
        ids[key] = await seedArticle(store, { ...definitions[key], sourceUrl });
      }
      const options = {
        limit: 2,
        includeConsumed: false,
        replayPercent: 0,
        validationBlocks: 0,
        deferValidationPartition: true,
        historicalArticleIds: null,
        strictFreshOnly: false,
        corpusMode: "raw-text",
      };
      const out = collectRawTextRowsFromArticles(store, options);
      const repeated = collectRawTextRowsFromArticles(store, options);
      const rawRows = out.rows.filter((row) => row.corpusTextSource === "rawText");
      return { ids, out, repeated, rawRows };
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  for (const seedOrder of ["ab", "ba"]) {
    const result = await run(seedOrder);
    const expectedRepresentative = seedOrder === "ab" ? result.ids.first : result.ids.second;
    assert.equal(result.rawRows.length, 1);
    assert.equal(result.rawRows[0].articleId, expectedRepresentative);
    assert.deepEqual(result.repeated.freshArticleIds, result.out.freshArticleIds);
    assert.deepEqual(
      result.repeated.rows.map((row) => [row.articleId, row.corpusTextSource]),
      result.out.rows.map((row) => [row.articleId, row.corpusTextSource]),
    );
  }
});

test("identical raw documents cannot erase the corpus through the common-line threshold", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-raw-common-line-duplicates-"));
  const store = await ArticleStore.open(dir);
  try {
    const duplicateRaw = Array.from({ length: 20 }, (_, i) =>
      `Steam engines convert heat into mechanical work, and sentence ${i} explains the thermodynamic cycle.`,
    ).join("\n");
    const ids = [];
    for (let i = 0; i < 10; i += 1) {
      ids.push(await seedArticle(store, {
        text: `Short note ${i}`,
        rawText: duplicateRaw,
        sourceUrl: `https://example.org/common-line-duplicate/${i}`,
      }));
    }
    const out = collectRawTextRowsFromArticles(store, {
      limit: 20,
      includeConsumed: false,
      replayPercent: 0,
      validationBlocks: 0,
      deferValidationPartition: true,
      historicalArticleIds: null,
      strictFreshOnly: false,
      corpusMode: "raw-text",
      commonLineDocs: 10,
    });
    assert.equal(out.rows.length, 1);
    assert.equal(out.freshArticleIds.length, 1);
    assert.ok(ids.includes(out.freshArticleIds[0]));
    assert.equal(out.rows[0].corpusTextSource, "rawText");
    assert.equal(out.stats.deduplicatedArticles, 9);
    assert.equal(out.stats.commonLineDocuments, 10);
    assert.equal(out.stats.excludedByReason?.short ?? 0, 0);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source identity controls common-line contribution for re-crawled raw documents", async () => {
  const run = async (sameSource) => {
    const dir = mkdtempSync(path.join(tmpdir(), `sma-raw-near-duplicate-${sameSource}-`));
    const store = await ArticleStore.open(dir);
    try {
      const body = Array.from({ length: 20 }, (_, i) =>
        `Steam engines convert heat into mechanical work, and sentence ${i} explains the thermodynamic cycle.`,
      ).join("\n");
      const ids = [];
      for (let i = 0; i < 10; i += 1) {
        ids.push(await seedArticle(store, {
          text: `Short note ${i}`,
          rawText: `${body}\nRetrieved on day ${i} by automated crawler build ${i} during archive refresh.`,
          sourceUrl: sameSource
            ? "https://example.org/near-duplicate-shared-source"
            : `https://example.org/near-duplicate-source/${i}`,
        }));
      }
      const out = collectRawTextRowsFromArticles(store, {
        limit: 20,
        includeConsumed: false,
        replayPercent: 0,
        validationBlocks: 0,
        deferValidationPartition: true,
        historicalArticleIds: null,
        strictFreshOnly: false,
        corpusMode: "raw-text",
        commonLineDocs: 10,
      });
      return { ids, out };
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const shared = await run(true);
  assert.equal(shared.out.rows.length, 1);
  assert.equal(shared.out.freshArticleIds.length, 1);
  assert.equal(shared.out.rows[0].corpusTextSource, "rawText");
  assert.match(shared.out.rows[0].text, /Steam engines convert heat/);
  assert.equal(shared.out.stats.commonLineDocuments, 1);
  assert.equal(shared.out.stats.excludedByReason?.short ?? 0, 9);

  const distinct = await run(false);
  assert.equal(distinct.out.rows.length, 10);
  assert.equal(distinct.out.freshArticleIds.length, 10);
  assert.ok(distinct.out.rows.every((row) => row.corpusTextSource === "rawText"));
  assert.ok(distinct.out.rows.every((row) => /Steam engines convert heat/.test(row.text)));
  assert.equal(distinct.out.stats.commonLineDocuments, 10);
  assert.equal(distinct.out.stats.deduplicatedArticles, 0);
  assert.equal(distinct.out.stats.excludedByReason?.short ?? 0, 0);
});
