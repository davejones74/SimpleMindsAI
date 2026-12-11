import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { RegistryStore } from "../src/storage/registry-store.js";
import { ArticleStore } from "../src/storage/article-store.js";
import { buildSnapshot, collectRowsFromArticles, snapshotRowReader, rowForArticle, reuseEligible, parseSubjectMix, trainingSubject, selectSubjectBalancedGroups, summarizeSubjectBalance, topUpBalancedFresh } from "../src/dataset/snapshot.js";
import { loadEvaluationSet, makeEvalGuard, pairHash, evalText } from "../src/dataset/evaluation-set.js";
import { contentHash } from "../src/domain/article.js";
import { corpusRowForArticle } from "../src/dataset/corpus-text.js";

const tmpDir = () => path.join(mkdtempSync(path.join(tmpdir(), "sma-ds-")));

// These tests use tiny deterministic fixtures to exercise snapshot selection.
// Content-quality enforcement is covered separately by the review-gate tests;
// keep it off here so short fixture rows are not filtered as fragments.
const prevGateContent = config.review.gateContent;
config.review.gateContent = false;

const articleRow = (i, origin = "curated") => ({
  articleId: `art_${i}`,
  contentHash: `hash_${i}`,
  text: `Article ${i} body text long enough to be meaningful.`,
  domain: "general",
  importance: "Normal",
  origin,
  createdAt: new Date().toISOString(),
});

test("subject-balanced fresh selection respects quotas without duplication", () => {
  assert.equal(trainingSubject("history"), "history");
  assert.equal(trainingSubject("astronomy"), "science");
  assert.equal(trainingSubject("computer science"), "technology");
  assert.equal(trainingSubject("politics"), "society");
  assert.equal(trainingSubject("literature"), "arts");
  assert.equal(trainingSubject("random-domain"), "general");
  const mix = parseSubjectMix("general:35,history:17.5,science:15,technology:20,society:5,arts:7.5");
  assert.equal(Math.round(Object.values(mix).reduce((n, v) => n + v, 0)), 100);

  const groups = [];
  let order = 0;
  for (const [bucket, count, tokens] of [["general", 20, 400], ["history", 10, 400], ["science", 10, 400], ["technology", 10, 400], ["society", 3, 400], ["arts", 4, 400]]) {
    for (let i = 0; i < count; i += 1) groups.push({
      bucket,
      articles: [{ articleId: `art_${bucket}_${i}`, text: "x".repeat(tokens * 4), domain: bucket }],
      tokens,
      order: order++,
    });
  }
  const balanced = selectSubjectBalancedGroups(groups, { targetDocuments: 40, mix, limit: 100, strict: true });
  assert.equal(balanced.selectedDocuments, balanced.articles.length);
  assert.equal(new Set(balanced.articles.map((a) => a.articleId)).size, balanced.articles.length);
  assert.equal(balanced.subjects.general.selectedDocuments, 14);
  assert.equal(balanced.subjects.history.selectedDocuments, 7);
  assert.equal(balanced.subjects.science.selectedDocuments, 6);
  assert.equal(balanced.subjects.technology.selectedDocuments, 8);
  assert.equal(balanced.subjects.society.selectedDocuments, 2);
  assert.equal(balanced.subjects.arts.selectedDocuments, 3);
  assert.equal(balanced.selectedDocuments, 40);
  assert.equal(balanced.missingDocuments, 0);
  const filteredHistory = balanced.articles.filter((a) => trainingSubject(a.domain) !== "history" || a.articleId.endsWith("_0"));
  const recomputed = summarizeSubjectBalance(balanced, filteredHistory);
  assert.equal(recomputed.subjects.history.selectedDocuments, 1);
  assert.equal(recomputed.subjects.history.missingDocuments, 6, "post-selection filters must update balance evidence");
  assert.ok(recomputed.missingDocuments > 0);
  assert.equal("articles" in recomputed, false, "recomputed evidence must not carry stale selector rows");

  const short = selectSubjectBalancedGroups(groups.filter((g) => g.bucket !== "arts"), { targetDocuments: 40, mix, limit: 100, strict: true });
  assert.equal(short.subjects.arts.selectedDocuments, 0);
  assert.equal(short.subjects.arts.missingDocuments, 3, "strict mode reports rather than fills a missing subject");
  assert.deepEqual(short.missingSubjects, ["arts"]);
  assert.deepEqual(short.uncoveredSubjects, ["arts"]);
  assert.equal(short.articles.length > 0, true);

  const huge = Array.from({ length: 30 }, (_, i) => ({
    bucket: "general",
    articles: [{ articleId: `huge_${i}`, text: "x".repeat(20_000), domain: "general" }],
    tokens: 5000,
    order: i,
  }));
  const capped = selectSubjectBalancedGroups(huge, { targetDocuments: 40, mix, limit: 100, strict: true });
  assert.equal(capped.subjects.general.selectedDocuments, 14, "document quotas cap the dominant subject");
  assert.equal(capped.selectedTokens, 14 * 5000);
  assert.ok(capped.missingDocuments > 0, "underfill is reported when whole groups cannot satisfy other subjects");
});

const balanceFor = (targets) => ({
  targetDocuments: 40,
  targetTokens: 16000,
  subjects: Object.fromEntries(["general", "history", "science", "technology", "society", "arts"].map((s) => [s, { targetDocuments: targets[s] ?? 0 }])),
});
const supplyArticle = (id, domain, tokens = 100) => ({
  articleId: id,
  text: "x".repeat(tokens * 4),
  domain,
  sourceUrl: `https://example.test/${id}`,
  fetchedContentHash: `hash-${id}`,
});
const supplyGroup = (bucket, id, count = 1, tokens = 100, extra = {}) => {
  const articles = Array.from({ length: count }, (_, i) => supplyArticle(`${id}_${i}`, bucket, tokens));
  return { bucket, articles, tokens: count * tokens, order: Number(id.replace(/\D/g, "")) || 0, ...extra };
};

test("balanced selector top-up refills general and technology under hard caps", () => {
  const generalRows = Array.from({ length: 9 }, (_, i) => rowForArticle(supplyArticle(`g${i}`, "general")));
  const generalCandidates = Array.from({ length: 8 }, (_, i) => supplyGroup("general", `gc${i}`));
  const general = topUpBalancedFresh({
    trainingRows: generalRows,
    freshRows: generalRows,
    candidateGroups: generalCandidates,
    balance: balanceFor({ general: 14 }),
    limit: 40,
    caps: { maxSourceTokenShare: 0.5, maxPublisherTokenShare: 0, maxUnitsPerSource: 10 },
  });
  assert.equal(general.addedDocuments, 5);
  assert.equal(general.addedRows.length, 5);

  const techRows = Array.from({ length: 7 }, (_, i) => rowForArticle(supplyArticle(`t${i}`, "technology")));
  const tech = topUpBalancedFresh({
    trainingRows: techRows,
    freshRows: techRows,
    candidateGroups: [supplyGroup("technology", "tc0")],
    balance: balanceFor({ technology: 8 }),
    limit: 40,
    caps: { maxSourceTokenShare: 0.5, maxPublisherTokenShare: 0, maxUnitsPerSource: 10 },
  });
  assert.equal(tech.addedDocuments, 1);
});

test("balanced selector top-up tries the next same-subject candidate after a cap rejection", () => {
  const current = Array.from({ length: 9 }, (_, i) => rowForArticle(supplyArticle(`g${i}`, "general", 100)));
  const large = supplyGroup("general", "large1", 1, 5000);
  const small = supplyGroup("general", "small2", 1, 100);
  const out = topUpBalancedFresh({
    trainingRows: current,
    freshRows: current,
    candidateGroups: [large, small],
    balance: { ...balanceFor({ general: 10 }), targetTokens: 200000 },
    limit: 40,
    caps: { maxSourceTokenShare: 0.1, maxPublisherTokenShare: 0, maxUnitsPerSource: 10 },
  });
  assert.equal(out.addedDocuments, 1);
  assert.equal(out.capRejectedBySubject.general["source-cap"], 1);
  assert.deepEqual(out.addedRows.map((r) => r.articleId), ["small2_0"]);
});

test("balanced selector top-up enforces publisher and source-unit caps with replacement", () => {
  const current = Array.from({ length: 9 }, (_, i) => {
    const row = rowForArticle(supplyArticle(`p${i}`, "general", 100));
    return { ...row, publisherId: i === 0 ? "common.example" : `publisher${i}.example` };
  });
  const candidate = (id, extra = {}) => {
    const article = { ...supplyArticle(id, "general", 100), sourceUrl: `https://common.example/${id}` };
    return { bucket: "general", articles: [article], tokens: 100, order: Number(id.replace(/\D/g, "")) || 0, ...extra };
  };
  const out = topUpBalancedFresh({
    trainingRows: current,
    freshRows: current,
    candidateGroups: [candidate("pub1"), candidate("unit2"), candidate("free3", { articles: [{ ...supplyArticle("free3", "general", 100), sourceUrl: "https://other.example/free3" }] })],
    balance: balanceFor({ general: 10 }),
    limit: 40,
    caps: { maxSourceTokenShare: 0, maxPublisherTokenShare: 0.1, maxUnitsPerSource: 10 },
  });
  assert.equal(out.addedDocuments, 1);
  assert.equal(out.capRejectedBySubject.general["publisher-cap"], 2);
  const sharedSource = { ...supplyArticle("u1", "general"), sourceUrl: "https://shared.example/u1", fetchedContentHash: "shared-source" };
  const sameSource = { ...supplyArticle("u1b", "general"), sourceUrl: "https://shared.example/u1b", fetchedContentHash: "shared-source" };
  const unit = topUpBalancedFresh({
    trainingRows: current,
    freshRows: current,
    candidateGroups: [{ bucket: "general", articles: [sharedSource, sameSource], tokens: 200, order: 1 }],
    balance: balanceFor({ general: 11 }),
    limit: 40,
    caps: { maxSourceTokenShare: 0, maxPublisherTokenShare: 0, maxUnitsPerSource: 1 },
  });
  assert.equal(unit.addedDocuments, 0);
  assert.equal(unit.capRejectedBySubject.general["source-unit-cap"], 1);
});

test("balanced selector top-up does not cross subjects or use replay-only relief", () => {
  const current = [rowForArticle(supplyArticle("h0", "history"))];
  const wrong = supplyGroup("general", "wrong1");
  const replay = supplyGroup("history", "replay1", 1, 100, { relief: true });
  const out = topUpBalancedFresh({
    trainingRows: current,
    freshRows: current,
    candidateGroups: [wrong, replay],
    balance: balanceFor({ history: 2 }),
    limit: 40,
    caps: { maxSourceTokenShare: 0.5, maxPublisherTokenShare: 0, maxUnitsPerSource: 10 },
  });
  assert.equal(out.addedDocuments, 0);
  assert.equal(out.addedRows.length, 0);
});

test("balanced selector top-up is deterministic and does not mutate candidate articles", () => {
  const current = [rowForArticle(supplyArticle("g0", "general"))];
  const groups = [supplyGroup("general", "gc1"), supplyGroup("general", "gc2")];
  const before = JSON.stringify(groups);
  const args = { trainingRows: current, freshRows: current, candidateGroups: groups, balance: balanceFor({ general: 3 }), limit: 40, caps: { maxSourceTokenShare: 0.5, maxPublisherTokenShare: 0, maxUnitsPerSource: 10 } };
  const one = topUpBalancedFresh(args);
  const two = topUpBalancedFresh(args);
  assert.deepEqual(one.addedRows.map((r) => r.articleId), two.addedRows.map((r) => r.articleId));
  assert.equal(JSON.stringify(groups), before);
});

test("history remains under target when only six eligible candidates exist", () => {
  const rows = Array.from({ length: 6 }, (_, i) => rowForArticle(supplyArticle(`h${i}`, "history")));
  const balance = balanceFor({ history: 7 });
  const summary = summarizeSubjectBalance(balance, rows);
  assert.equal(summary.subjects.history.selectedDocuments, 6);
  assert.equal(summary.subjects.history.missingDocuments, 1);
  const out = topUpBalancedFresh({
    trainingRows: rows,
    freshRows: rows,
    candidateGroups: [],
    balance,
    limit: 40,
    caps: { maxSourceTokenShare: 0.5, maxPublisherTokenShare: 0, maxUnitsPerSource: 10 },
  });
  assert.equal(out.addedDocuments, 0);
  assert.equal(summarizeSubjectBalance(balance, [...rows, ...out.addedRows]).subjects.history.missingDocuments, 1);
});

test("rowForArticle carries sourceâ†’curated provenance only when recorded", () => {
  const plain = rowForArticle(articleRow(1));
  assert.equal("sourceUrl" in plain, false);
  assert.equal("fetchedContentHash" in plain, false);
  assert.equal("teacherModel" in plain, false);

  const withProv = rowForArticle({
    ...articleRow(2),
    sourceUrl: "https://example.org/article",
    fetchedContentHash: "a".repeat(64),
    model: "teacher:v9",
  });
  assert.equal(withProv.sourceUrl, "https://example.org/article");
  assert.equal(withProv.fetchedContentHash, "a".repeat(64));
  assert.equal(withProv.teacherModel, "teacher:v9");
  // The trained text keeps its own hash, independent of the fetched original.
  assert.equal(withProv.text, articleRow(2).text);
  assert.equal(withProv.contentHash, "hash_2");
});

test("snapshot is immutable, hash-sealed, provenance-carrying", async () => {
  const reg = await RegistryStore.open(tmpDir());
  const snapDir = tmpDir();
  const rows = [articleRow(1), articleRow(2), articleRow(3, "synthetic")];

  const a = await buildSnapshot({ registry: reg, rowsRaw: rows, source: "store", dir: snapDir });
  assert.equal(a.manifest.recordCount, 3);
  assert.equal(a.manifest.syntheticCount, 1);
  assert.equal(a.manifest.source, "store");
  assert.equal(a.manifest.datasetVersion, a.hash.slice(0, 12));
  assert.ok(existsSync(a.file));
  assert.deepEqual((await snapshotRowReader.read(a.file)).map((r) => r.articleId), ["art_1", "art_2", "art_3"]);

  // A different rows set => NEW datasetId/version/file; old file untouched.
  const b = await buildSnapshot({ registry: reg, rowsRaw: [articleRow(1), articleRow(2)], dir: snapDir });
  assert.notEqual(a.manifest.datasetId, b.manifest.datasetId);
  assert.notEqual(a.manifest.datasetVersion, b.manifest.datasetVersion);
  assert.equal(reg.listSnapshots().length, 2);
  await reg.close();
});

test("synthetic share is reported, never used to silently drop rows", async () => {
  const reg = await RegistryStore.open(tmpDir());
  const rows = [
    articleRow(1, "synthetic"),
    articleRow(2, "synthetic"),
    articleRow(3, "synthetic"),
    articleRow(4, "curated"),
  ];
  const snap = await buildSnapshot({ registry: reg, rowsRaw: rows, dir: tmpDir() });
  assert.equal(snap.manifest.recordCount, 4); // nothing dropped
  assert.equal(snap.manifest.syntheticCount, 3);
  assert.equal(snap.manifest.syntheticShare, 0.75);
  await reg.close();
});

test("collectRowsFromArticles returns only REVIEWED, unconsumed articles", async () => {
  const store = await ArticleStore.open(tmpDir());
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const a = await store.ingestArticle({ text: `Trainable article number ${i} about reasoning.`, domain: "reasoning" });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    ids.push(a.articleId);
  }
  const pending = await store.ingestArticle({ text: "An article still awaiting review.", domain: "reasoning" });
  await store.requestReview(pending.articleId);

  const { rows, freshArticleIds, stats } = collectRowsFromArticles(store, { limit: 10 });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.articleId).sort(), [...ids].sort());
  // With the default policy every collected row is fresh (the delta).
  assert.deepEqual(freshArticleIds.sort(), [...ids].sort());
  assert.deepEqual(stats, { collected: 3, fresh: 3, retained: 0, replay: 0, validation: 0, estimatedReplayShare: 0, freshDistinctSources: 3, freshTopSourceShare: 1 / 3, sourceCapRemoved: 0, attemptedFreshExcluded: 0, attemptedFreshIds: 0, replayShareOfTotalTokens: 0, replayHealth: { targetPercent: 0, requestedPercent: 20, selectionEnabled: false, eligiblePool: 0, selectedRows: 0, selectedTokens: 0, zeroReason: null, sourceCapRemoved: 0 } });
  await store.close();
});

test("fragment snapshots report fresh source diversity and cap overrepresented sources", async () => {
  const prevShare = config.trainMaxSourceTokenShare;
  config.trainMaxSourceTokenShare = 0.6;
  try {
    const store = await ArticleStore.open(tmpDir());
    for (let i = 0; i < 5; i++) {
      const a = await store.ingestArticle({
        text: `Page A fragment ${i} with enough prose to count as a training row. `.repeat(3),
        domain: "general",
        sourceUrl: "https://en.wikipedia.org/wiki/Page_A",
      });
      await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    }
    const b = await store.ingestArticle({
      text: "Page B is a separate source with independent prose about a different subject. ".repeat(3),
      domain: "general",
      sourceUrl: "https://en.wikipedia.org/wiki/Page_B",
    });
    await store.recordReview({ articleId: b.articleId, verdict: "approve", authority: "human" });
    const out = collectRowsFromArticles(store, { limit: 10 });
    assert.equal(out.stats.freshDistinctSources, 2);
    assert.ok(out.stats.freshTopSourceShare > 0.6);
    assert.ok(out.stats.sourceCapRemoved > 0, "source cap must remove some Page A rows");
    assert.ok(out.rows.length < 6);
    await store.close();
  } finally {
    config.trainMaxSourceTokenShare = prevShare;
  }
});

test("corpus backfill adds consumed REVIEWED rows but marks only new rows fresh", async () => {
  const store = await ArticleStore.open(tmpDir());
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const a = await store.ingestArticle({ text: `Backfill article number ${i} about steam engines.`, domain: "tecnologia" });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    ids.push(a.articleId);
  }
  // Consume the first three; the fourth stays fresh.
  await store.markConsumed(ids.slice(0, 3), { runId: "run_old" });

  // Default: delta only.
  const delta = collectRowsFromArticles(store, { limit: 10 });
  assert.deepEqual(delta.rows.map((r) => r.articleId), [ids[3]]);
  assert.deepEqual(delta.freshArticleIds, [ids[3]]);

  // Backfill: the accumulated corpus, fresh rows first, then retained oldest-first.
  const all = collectRowsFromArticles(store, { limit: 10, includeConsumed: true });
  assert.equal(all.rows.length, 4);
  assert.deepEqual(all.rows.map((r) => r.articleId), [ids[3], ids[0], ids[1], ids[2]], "deterministic, fresh first then retained");
  assert.deepEqual(all.freshArticleIds, [ids[3]], "only previously-unconsumed rows are fresh");
  assert.deepEqual(all.stats, { collected: 4, fresh: 1, retained: 3, replay: 0, validation: 0, estimatedReplayShare: 0, freshDistinctSources: 1, freshTopSourceShare: 1, sourceCapRemoved: 0, attemptedFreshExcluded: 0, attemptedFreshIds: 0, replayShareOfTotalTokens: 0, replayHealth: { targetPercent: 100, requestedPercent: 20, selectionEnabled: false, eligiblePool: 0, selectedRows: 0, selectedTokens: 0, zeroReason: null, sourceCapRemoved: 0 } });

  // The backfill respects the limit: fresh rows always win the budget.
  const capped = collectRowsFromArticles(store, { limit: 2, includeConsumed: true });
  assert.deepEqual(capped.rows.map((r) => r.articleId), [ids[3], ids[0]]);
  await store.close();
});

test("replay and validation rows are appended without consuming fresh slots", async () => {
  const store = await ArticleStore.open(tmpDir());
  const freshIds = [];
  const oldIds = [];
  for (let i = 0; i < 8; i++) {
    const a = await store.ingestArticle({
      text: `Fresh corpus article ${i} with enough prose to be a useful training row.`,
      domain: "reasoning",
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    freshIds.push(a.articleId);
  }
  for (let i = 0; i < 8; i++) {
    const a = await store.ingestArticle({
      text: `Consumed lineage article ${i} with enough prose to be replayed or validated.`,
      domain: "reasoning",
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    oldIds.push(a.articleId);
  }
  await store.markConsumed(oldIds, { runId: "run_old" });

  const out = collectRowsFromArticles(store, {
    limit: 10,
    replayPercent: 20,
    validationBlocks: 32,
    validationSeqLen: 128,
  });

  assert.deepEqual(out.rows.slice(0, 8).map((r) => r.articleId), freshIds);
  assert.deepEqual(out.freshArticleIds, freshIds);
  assert.ok(out.replayArticleIds.length >= 1);
  assert.ok(out.validationArticleIds.length >= 1);
  assert.equal(new Set([...out.replayArticleIds, ...out.validationArticleIds]).size, out.replayArticleIds.length + out.validationArticleIds.length);
  assert.equal(out.rows.filter((r) => r.corpusRole === "replay").length, out.replayArticleIds.length);
  assert.equal(out.rows.filter((r) => r.corpusRole === "validation").length, out.validationArticleIds.length);
  assert.ok(out.stats.estimatedReplayShare > 0 && out.stats.estimatedReplayShare < 0.5);
  assert.equal(out.stats.validation, out.validationArticleIds.length);
  assert.equal(out.stats.replayHealth.targetPercent, 20);
  assert.ok(out.stats.replayHealth.eligiblePool >= out.replayArticleIds.length);
  assert.equal(out.stats.replayHealth.selectedRows, out.replayArticleIds.length);
  assert.equal(out.stats.replayHealth.zeroReason, null);
  await store.close();
});

test("deferred validation partitioning leaves holdout selection to the Node partitioner", async () => {
  const store = await ArticleStore.open(tmpDir());
  for (let i = 0; i < 4; i++) {
    const a = await store.ingestArticle({
      text: `Fresh deferred article ${i} with enough prose to be a useful training row.`,
      domain: "reasoning",
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  }
  const consumed = [];
  for (let i = 0; i < 4; i++) {
    const a = await store.ingestArticle({
      text: `Consumed deferred article ${i} with enough prose to be replayed.`,
      domain: "reasoning",
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    consumed.push(a.articleId);
  }
  await store.markConsumed(consumed, { runId: "run_old" });

  const out = collectRowsFromArticles(store, {
    limit: 10,
    replayPercent: 20,
    validationBlocks: 32,
    validationSeqLen: 128,
    deferValidationPartition: true,
  });

  assert.deepEqual(out.validationArticleIds, []);
  assert.equal(out.rows.some((r) => r.corpusRole === "validation"), false);
  assert.equal(out.stats.validation, 0);
  assert.ok(out.replayArticleIds.length >= 1, "replay selection still runs");
  await store.close();
});

test("fresh selection prefers unexposed articles over a historically exposed backlog", async () => {
  const store = await ArticleStore.open(tmpDir());
  const oldIds = [];
  const newIds = [];
  for (let i = 0; i < 4; i++) {
    const a = await store.ingestArticle({
      text: `Historical backlog article ${i} with enough prose to fill the oldest rows.`,
      domain: "reasoning",
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    oldIds.push(a.articleId);
  }
  for (let i = 0; i < 4; i++) {
    const a = await store.ingestArticle({
      text: `Prospective article ${i} with enough prose to form a new holdout.`,
      domain: "reasoning",
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    newIds.push(a.articleId);
  }

  const limited = collectRowsFromArticles(store, {
    limit: 4,
    historicalArticleIds: new Set(oldIds),
  });
  assert.deepEqual(limited.rows.map((r) => r.articleId), newIds, "the exposed backlog cannot crowd out the delta");

  const filled = collectRowsFromArticles(store, {
    limit: 6,
    historicalArticleIds: new Set(oldIds),
  });
  assert.deepEqual(
    filled.rows.map((r) => r.articleId),
    [...newIds, ...oldIds.slice(0, 2)],
    "unexposed rows come first, then the backlog fills the remaining budget",
  );
  await store.close();
});

test("replay-only material re-enters as replay, never as fresh", async () => {
  const store = await ArticleStore.open(tmpDir());
  const freshIds = [];
  for (let i = 0; i < 2; i++) {
    const a = await store.ingestArticle({ text: `Fresh delta article ${i} with enough prose to train on.`, domain: "reasoning" });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
    freshIds.push(a.articleId);
  }
  const replayOnly = await store.ingestArticle({ text: "Exhausted article that must survive for replay, not deletion.", domain: "reasoning" });
  await store.recordReview({ articleId: replayOnly.articleId, verdict: "approve", authority: "human" });
  await store.deferArticles([replayOnly.articleId], { runId: "run-1", reason: "rejected", maxRetries: 1 });

  const out = collectRowsFromArticles(store, { limit: 10, replayPercent: 50 });
  assert.deepEqual(out.freshArticleIds, freshIds, "replay-only material is never the fresh delta");
  assert.deepEqual(out.replayArticleIds, [replayOnly.articleId], "exhausted material is retained and replayed");
  const replayRows = out.rows.filter((r) => r.corpusRole === "replay");
  assert.equal(replayRows.length, 1);
  assert.equal(replayRows[0].articleId, replayOnly.articleId);
  await store.close();
});

test("RETIRED articles are never collected, even with corpus backfill", async () => {
  const store = await ArticleStore.open(tmpDir());
  const a = await store.ingestArticle({ text: "An article that will be retired by review.", domain: "general" });
  await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  await store.setStatus(a.articleId, "RETIRED", { reason: "test" });
  const res = collectRowsFromArticles(store, { limit: 10, includeConsumed: true });
  assert.equal(res.rows.length, 0);
  await store.close();
});

test("buildSnapshot records freshArticleIds and defaults to the whole set", async () => {
  const reg = await RegistryStore.open(tmpDir());
  const rows = [articleRow(1), articleRow(2), articleRow(3)];

  const explicit = await buildSnapshot({
    registry: reg,
    rowsRaw: rows,
    freshArticleIds: ["art_1"],
    dir: tmpDir(),
  });
  assert.deepEqual(explicit.manifest.articleIds, ["art_1", "art_2", "art_3"]);
  assert.deepEqual(explicit.manifest.freshArticleIds, ["art_1"]);

  const implicit = await buildSnapshot({ registry: reg, rowsRaw: rows, dir: tmpDir() });
  assert.deepEqual(implicit.manifest.freshArticleIds, implicit.manifest.articleIds);
  await reg.close();
});

test("the eval guard removes a leaked fresh id from both articleIds and freshArticleIds", async () => {
  const evalDir = tmpDir();
  const evalSet = await loadEvaluationSet({
    dir: evalDir,
    seed: () => [{ text: "LEAKED EVAL DOCUMENT", domain: "general" }],
  });
  const reg = await RegistryStore.open(tmpDir());
  const leaked = { ...articleRow(9), text: "LEAKED EVAL DOCUMENT", contentHash: [...evalSet.hashes][0] };
  const kept = articleRow(10);

  const snap = await buildSnapshot({
    registry: reg,
    rowsRaw: [leaked, kept],
    freshArticleIds: [leaked.articleId, kept.articleId],
    evalGuard: makeEvalGuard(evalSet),
    dir: tmpDir(),
  });
  assert.deepEqual(snap.manifest.articleIds, [kept.articleId]);
  assert.deepEqual(snap.manifest.freshArticleIds, [kept.articleId]);
  await reg.close();
});

test("evaluation leak guard: content-hash excludes eval rows from a snapshot", async () => {
  const evalDir = tmpDir();
  const evalSet = await loadEvaluationSet({
    dir: evalDir,
    seed: () => [{ text: "SEEDED EVAL ARTICLE TEXT", domain: "general" }],
  });
  assert.equal(evalSet.size, 1);

  // The file is frozen: re-loading never consults the seed again.
  const reloaded = await loadEvaluationSet({ dir: evalDir, seed: () => [{ text: "OTHER ARTICLE" }] });
  assert.equal(reloaded.items.length, 1);

  const guard = makeEvalGuard(evalSet);
  const { kept, excluded } = guard.filter([{ text: "SEEDED EVAL ARTICLE TEXT" }, { text: "keep me please" }]);
  assert.equal(excluded.length, 1);
  assert.equal(kept.length, 1);
  assert.equal(guard.contains({ text: "SEEDED EVAL ARTICLE TEXT" }), true);
  assert.equal(pairHash("prompt one", "completion one").length, 32);
  assert.equal(evalText({ prompt: "a", completion: "b" }), "a\n\nb");
});

test("evaluation set: the minimum-documents floor is advisory and off by default", async () => {
  const seed = () => [{ text: "ONE EVAL DOCUMENT", domain: "general" }];

  // Default (0): the set loads, its size is recorded, nothing is warned about.
  const quiet = await loadEvaluationSet({ dir: tmpDir(), seed });
  assert.equal(quiet.size, 1);
  assert.equal(quiet.minDocuments, 0);
  assert.deepEqual(quiet.warnings, []);

  // Configured floor: the shortfall is surfaced, and the set is STILL loaded
  // and usable â€” the floor never fails closed.
  const warned = await loadEvaluationSet({ dir: tmpDir(), seed, minDocuments: 3 });
  assert.equal(warned.size, 1);
  assert.equal(warned.items.length, 1);
  assert.equal(warned.hashes.size, 1);
  assert.equal(warned.warnings.length, 1);
  assert.equal(warned.warnings[0].code, "eval-set-undersized");
  assert.equal(warned.warnings[0].severity, "advisory");
  assert.equal(warned.warnings[0].size, 1);
  assert.equal(warned.warnings[0].minDocuments, 3);
  assert.match(warned.warnings[0].message, /below the advisory minimum/);

  // A set that meets the floor warns about nothing.
  const ok = await loadEvaluationSet({ dir: tmpDir(), seed, minDocuments: 1 });
  assert.deepEqual(ok.warnings, []);
});

test("evaluation set: the bundled corpus seeds an empty directory when no seed is given", async () => {
  const dir = tmpDir();
  const set = await loadEvaluationSet({ dir, datasetId: "eval-002" });
  assert.equal(set.manifest.source, "bundled");
  assert.ok(set.size >= 50, `expected the bundled baseline to be broad, got ${set.size}`);
  assert.ok(set.estimatedTokens >= 20000, `expected a large token estimate, got ${set.estimatedTokens}`);
  // A local, frozen copy is written so this deployment stays on the shipped hash.
  assert.ok(existsSync(path.join(dir, "eval-002.jsonl")));
  assert.ok(existsSync(path.join(dir, "eval-002.manifest.json")));
  assert.equal(set.domains.history > 0, true);

  // Reloading the SAME directory is byte-stable: same version, no warnings.
  const again = await loadEvaluationSet({ dir, datasetId: "eval-002" });
  assert.equal(again.datasetVersion, set.datasetVersion);
  assert.deepEqual(again.warnings, []);
});

test("evaluation set: an explicit seed wins over the bundled corpus", async () => {
  const set = await loadEvaluationSet({ dir: tmpDir(), datasetId: "eval-002", seed: () => [{ text: "SEEDED ROW" }] });
  assert.equal(set.size, 1);
  assert.equal(set.manifest.source, "seed");
});

test("evaluation set: the token floor is advisory and never fails closed", async () => {
  const seed = () => [{ text: "A SHORT EVAL DOCUMENT", domain: "general" }];
  const warned = await loadEvaluationSet({ dir: tmpDir(), seed, minTokens: 1000 });
  assert.equal(warned.size, 1);
  const codes = warned.warnings.map((w) => w.code);
  assert.deepEqual(codes, ["eval-set-undertokens"]);
  assert.equal(warned.warnings[0].severity, "advisory");
  assert.match(warned.warnings[0].message, /sampling noise/);

  const quiet = await loadEvaluationSet({ dir: tmpDir(), seed, minTokens: 0 });
  assert.deepEqual(quiet.warnings, []);
});

test("evaluation set: a frozen set that drifts from its manifest warns", async () => {
  const dir = tmpDir();
  const first = await loadEvaluationSet({ dir, datasetId: "eval-002" });
  // Corrupt the frozen file (append a row) and reload: the identity no longer
  // matches the manifest, so the change is surfaced rather than silently scored.
  const file = path.join(dir, "eval-002.jsonl");
  await writeFile(file, (await readFile(file, "utf8")) + JSON.stringify({ articleId: "drift", text: "DRIFTED", domain: "general" }) + "\n", "utf8");
  const drifted = await loadEvaluationSet({ dir, datasetId: "eval-002" });
  assert.notEqual(drifted.datasetVersion, first.datasetVersion);
  assert.ok(drifted.warnings.some((w) => w.code === "eval-set-drifted"));
});

test("evaluation set: a metric-parameter change is surfaced against the manifest", async () => {
  const dir = tmpDir();
  await loadEvaluationSet({ dir, datasetId: "eval-002" });
  const prev = config.promoteEvalSeqLen;
  config.promoteEvalSeqLen = prev + 64;
  try {
    const changed = await loadEvaluationSet({ dir, datasetId: "eval-002" });
    assert.ok(changed.warnings.some((w) => w.code === "eval-metric-changed"));
  } finally {
    config.promoteEvalSeqLen = prev;
  }
});
// ------------------------------------------------- reused-row eligibility
// Replay/validation draw from already-consumed rows. Those rows were admitted
// under older policies, so the SAME language/quality/completeness gates are
// re-applied before they can re-enter training.

test("reuseEligible: a confidently non-English consumed article is excluded", () => {
  const french = "La photosynthese est un processus biologique qui convertit la lumiere du soleil en energie chimique dans les plantes et les autres organismes vivants sur la terre.";
  assert.equal(reuseEligible({ text: french, sourceUrl: "https://fr.wikipedia.org/wiki/Photosynthese" }), false);
});

test("reuseEligible: a corrupt/repetitive consumed article is excluded", () => {
  assert.equal(reuseEligible({ text: String.fromCharCode(0xfffd).repeat(200) }), false);
});

test("reuseEligible: a normal English consumed article passes", () => {
  const text = "A steam engine converts steam pressure into mechanical work. It uses a piston inside a cylinder and a connecting rod to produce rotation.";
  assert.equal(reuseEligible({ text, sourceUrl: "https://en.wikipedia.org/wiki/Steam_engine" }), true);
});

test("reuseEligible: a reference-list article is excluded when content gating is on", () => {
  const prev = config.review.gateContent;
  config.review.gateContent = true;
  try {
    const refs = "Mathiez 1910, p. 1.\nBuonarroti, Philippe (1836). History of Babeuf's conspiracy. London: H. Hetherington.\nPhillips, Walter Alison (1911). \"Jacobins\". Encyclopaedia Britannica. Vol. 15. p. 119. ISBN 978-0-679-64536-8.\nCunningham, Noble E. (1957). The Jeffersonian Republicans. University of North Carolina Press. p. 217. ISBN 978-0-835-73909-2.";
    assert.equal(reuseEligible({ text: refs, sourceUrl: "https://en.wikipedia.org/wiki/Jacobin_(politics)" }), false);
  } finally {
    config.review.gateContent = prev;
  }
});

test("reuseEligible: a title-like consumed article is excluded under enforce completeness", () => {
  const prev = config.review.completenessMode;
  config.review.completenessMode = "enforce";
  try {
    assert.equal(reuseEligible({ text: "Neural Networks 1991: Vol 4 Iss 2" }), false);
  } finally {
    config.review.completenessMode = prev;
  }
});


test("raw-text corpus mode uses cleaned source text, falls back, and deduplicates by content", async () => {
  const store = await ArticleStore.open(tmpDir());
  const prose = Array.from({ length: 12 }, (_, i) =>
    `Steam engines convert heat into mechanical work, and this sentence ${i} explains the thermodynamic cycle in detail.`
  ).join("\n");
  const raw = `Jump to content\n\nMain menu\n\nNavigation\n\n${prose}`;
  const first = await store.ingestArticle({
    text: "Steam engine fragment one.",
    domain: "history",
    rawText: raw,
    sourceUrl: "https://example.org/steam",
    fetchedContentHash: "f".repeat(64),
  });
  const second = await store.ingestArticle({
    text: "Steam engine fragment two.",
    domain: "history",
    rawText: raw,
    sourceUrl: "https://example.org/steam",
    fetchedContentHash: "f".repeat(64),
  });
  const fallback = await store.ingestArticle({ text: "A curated fallback sentence with enough words to be trainable.", domain: "general" });
  for (const article of [first, second, fallback]) {
    await store.recordReview({ articleId: article.articleId, verdict: "approve", authority: "human" });
  }

  const out = collectRowsFromArticles(store, {
    limit: 10,
    includeConsumed: true,
    corpusMode: "raw-text",
  });
  // One representative full-text row per source; the second chunk is retained
  // as curated text instead of embedding a second full copy of the same source.
  assert.equal(out.rows.length, 3);
  assert.equal(out.stats.corpusMode, "raw-text");
  assert.equal(out.stats.deduplicatedArticles, 0);
  assert.equal(out.stats.uniqueSourcesConsidered, 2);
  assert.equal(out.stats.uniqueSourcesIncluded, 2);
  assert.ok(out.stats.usedSourceFraction > 0 && out.stats.usedSourceFraction <= 1);
  assert.equal(out.stats.rawTextRows, 1);
  assert.equal(out.stats.fallbackRows, 2);
  assert.equal(out.stats.rawTextSuppressedRows, 1);
  assert.ok(out.stats.diversity && out.stats.diversity.totalRows === 3);
  assert.ok(out.stats.languageDistribution.en >= 1);
  assert.ok(out.stats.qualityDistribution["full-text"] >= 1);
  assert.equal(out.freshArticleIds.length, 3);
  const steamRows = out.rows.filter((row) => row.sourceUrl === "https://example.org/steam");
  assert.equal(steamRows.length, 2);
  const steam = steamRows.find((row) => row.corpusTextSource === "rawText");
  assert.ok(steam);
  assert.match(steam.text, /thermodynamic cycle/);
  const suppressed = steamRows.find((row) => row.articleId !== steam.articleId);
  assert.equal(suppressed.qualityTier, "curated");
  assert.equal(suppressed.rawTextSuppressed, true);
  const fallbackRow = out.rows.find((row) => row.articleId === fallback.articleId);
  assert.equal(fallbackRow.corpusTextSource, "text");
  await store.close();
});

test("raw-text corpus mode falls back when raw text is corrupt, and the gate can reject", async () => {
  const store = await ArticleStore.open(tmpDir());
  const bad = await store.ingestArticle({
    text: "A curated fragment that looks acceptable on its own for review.",
    domain: "general",
    rawText: `Jump to content\n\n${"Ã©".repeat(200)}`,
  });
  await store.recordReview({ articleId: bad.articleId, verdict: "approve", authority: "human" });
  const out = collectRowsFromArticles(store, { limit: 10, includeConsumed: true, corpusMode: "raw-text" });
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].corpusTextSource, "rawText-fallback");

  const rejected = corpusRowForArticle({
    articleId: "bad-both",
    text: "Ã©".repeat(200),
    rawText: "Ã©".repeat(200),
    domain: "general",
    importance: "Normal",
    origin: "curated",
  }, { mode: "raw-text" });
  assert.equal(rejected.gate.decision, "reject");
  assert.equal(rejected.gate.gate, "quality");
  await store.close();
});

test("evaluation guard excludes exact, normalized and n-gram near duplicates", () => {
  const text = "Photosynthesis converts light energy into chemical energy in plants and algae.";
  const evalSet = {
    items: [{ text }],
    hashes: new Set([contentHash(text)]),
  };
  const guard = makeEvalGuard(evalSet);
  assert.equal(guard.contains({ contentHash: contentHash(text), text }), true);
  assert.equal(guard.contains({ contentHash: "different", text: `  ${text.replace(/\s+/g, "   ")}  ` }), true);
  assert.equal(guard.contains({ contentHash: "different-2", text: `A prefix. ${text} A suffix.` }), true);
  assert.equal(guard.contains({ contentHash: "ok", text: "Steam engines use pressurized steam to move a piston." }), false);
  const stats = guard.stats();
  assert.equal(stats.exactMatches, 1);
  assert.ok(stats.normalizedMatches >= 1);
  assert.ok(stats.ngramMatches >= 1);
});


test("full-corpus collection includes consumed and replay-only REVIEWED material with no fresh ids", async () => {
  const store = await ArticleStore.open(tmpDir());
  const consumed = await store.ingestArticle({ text: "Consumed lineage article with enough prose to be retained.", domain: "general" });
  const replayOnly = await store.ingestArticle({ text: "Exhausted fresh article with enough prose to enter the replay pool.", domain: "general" });
  for (const article of [consumed, replayOnly]) {
    await store.recordReview({ articleId: article.articleId, verdict: "approve", authority: "human" });
  }
  await store.markConsumed([consumed.articleId], { runId: "run_old" });
  await store.deferArticles([replayOnly.articleId], { runId: "run_old", maxRetries: 1, cooldownBaseMs: 0 });
  const out = collectRowsFromArticles(store, { limit: 10, includeConsumed: true });
  assert.equal(out.rows.length, 2);
  assert.deepEqual(out.freshArticleIds, []);
  assert.equal(out.stats.fresh, 0);
  assert.equal(out.stats.retained, 2);
  assert.equal(out.rows.some((row) => row.articleId === replayOnly.articleId), true);
  assert.equal(store.getArticle(replayOnly.articleId).replayOnly, true);
  await store.close();
});


test("broad evaluation set loads and the combined guard covers both frozen sets", async () => {
  const primary = await loadEvaluationSet({ datasetId: "eval-002", dir: tmpDir() });
  const broad = await loadEvaluationSet({ datasetId: "eval-broad-001", dir: tmpDir() });
  assert.ok(broad.size >= 40, `expected a broad set, got ${broad.size}`);
  assert.ok(broad.estimatedTokens > 20000);
  const guard = makeEvalGuard([primary, broad]);
  assert.equal(guard.contains({ text: primary.items[0].text }), true);
  assert.equal(guard.contains({ text: broad.items[0].text }), true);
  assert.equal(guard.contains({ text: "A completely unrelated training sentence about steam engines and pressure." }), false);
});
