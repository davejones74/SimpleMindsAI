import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildKnowledgePipeline, getRunMembership, getArticleTrainingHistory, readinessCacheKey, createSnapshotFingerprintCache } from "../src/admin/knowledge-pipeline.js";
import { collectRowsFromArticles } from "../src/dataset/snapshot.js";
import { preflightPackedRows } from "../src/training/packed-preflight.js";
import { runJsonProcess } from "../src/brain/python-cli.js";

const prose = "This is a complete sentence about a coherent subject. It contains a clear subject and predicate, and it ends with punctuation. The paragraph develops one idea before moving to the next. A second short paragraph completes the prose sample with enough words to satisfy the substantive-text rule. ".repeat(3);

const fakePackedPreflight = async ({ rows = [] } = {}) => {
  const training = rows.filter((row) => (row.corpusRole ?? "train") !== "validation");
  const validation = rows.filter((row) => row.corpusRole === "validation");
  const fresh = training.filter((row) => row.corpusRole !== "replay");
  return {
    ok: true,
    trainBlockCount: Math.max(1, Math.floor((training.length * 80) / 128)),
    trainTokensSeen: training.length * 80,
    freshTokensSeen: fresh.length * 80,
    replayTokensSeen: (training.length - fresh.length) * 80,
    validationBlockCount: validation.length,
  };
};

function fakeStore(articles) {
  const statuses = { INGESTED: 0, PENDING_REVIEW: 0, REVIEWED: 0, REJECTED: 0, RETIRED: 0, UNRESOLVED: 0, QUARANTINED: 0 };
  for (const a of articles) statuses[a.status] = (statuses[a.status] ?? 0) + 1;
  return {
    articles,
    getStats: () => ({ totalArticles: articles.length, byStatus: statuses, trainable: articles.filter((a) => a.status === "REVIEWED").length, replayEligible: 0, deferredFresh: 0, uniqueConsumed: 0, pendingReview: statuses.PENDING_REVIEW }),
    articlesPage({ after = null, limit = 100 } = {}) {
      const start = after ? articles.findIndex((a) => a.articleId === after) + 1 : 0;
      const items = articles.slice(start, start + limit);
      return { items, nextCursor: items.length ? items.at(-1).articleId : null };
    },
    listContributions: () => [{ runId: "run-1", decision: "rejected", version: "v2", parentVersion: "v1", freshArticleIds: ["a1"], replayArticleIds: ["a2"], at: "2026-01-01T00:00:00Z" }],
  };
}

const config = {
  snapshotLimit: 100,
  trainReplayPercent: 0,
  trainCorpusMode: "fragment",
  trainValBlocks: 32,
  validationBank: { enabled: false },
  trainMinFreshTokens: 100,
  trainMaxSourceTokenShare: 0,
  trainMaxPublisherTokenShare: 0,
  curatorMaxUnitsPerSource: 2,
  trainRequireMissionFocus: false,
  trainRequireProseQuality: true,
  trainSeqLen: 128,
  paths: { validationBanks: ".none" },
  pythonStore: null,
};

test("pipeline readiness uses the same selector path and reports authoritative queues", async () => {
  const articles = [
    { articleId: "a1", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a1", sourceDomain: "example.org", fetchedContentHash: "s1", contentHash: "h1", consumedAt: null },
    { articleId: "a2", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a2", sourceDomain: "example.org", fetchedContentHash: "s2", contentHash: "h2", consumedAt: null },
    { articleId: "a3", text: "short", status: "PENDING_REVIEW", sourceUrl: "https://example.org/a3", sourceDomain: "example.org" },
  ];
  const store = fakeStore(articles);
  const out = await buildKnowledgePipeline({
    store,
    registry: { listRuns: () => [] },
    config,
    tokenizerPath: "fake-tokenizer",
    measure: async (rows) => ({ documents: rows.map((r) => ({ itemId: r.itemId, tokens: 80 })), totalTokens: rows.length * 80 }),
    packedPreflight: fakePackedPreflight,
    pythonStorePath: "/tmp/none",
  });
  assert.equal(out.queues.collected, 3);
  assert.equal(out.queues.awaitingReview, 1);
  assert.equal(out.queues.freshTrainable, 1);
  assert.equal(out.readiness.freshArticles, 1);
  assert.equal(out.readiness.freshTokens, 80);
  assert.equal(out.readiness.ready, false);
  assert.equal(out.readiness.limitingCondition, "fresh-tokens");
  assert.equal(out.integrity.ok, true);
});

test("readiness uses current selector supply and reports an abandoned snapshot separately", async () => {
  const snapshotsDir = mkdtempSync(path.join(tmpdir(), "sma-snapshots-"));
  const staleFile = path.join(snapshotsDir, "dataset-20260101-1-deadbeef.jsonl");
  writeFileSync(staleFile, [
    JSON.stringify({ articleId: "stale-train", corpusRole: "train", text: prose }),
    JSON.stringify({ articleId: "stale-validation", corpusRole: "validation", text: prose }),
  ].join("\n") + "\n");

  const articles = [
    { articleId: "a1", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a1", sourceDomain: "example.org", fetchedContentHash: "s1", contentHash: "h1", consumedAt: null },
    { articleId: "a2", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a2", sourceDomain: "example.org", fetchedContentHash: "s2", contentHash: "h2", consumedAt: null },
  ];
  const store = fakeStore(articles);
  store.listContributions = () => [];
  const out = await buildKnowledgePipeline({
    store,
    registry: { listRuns: () => [] },
    config,
    tokenizerPath: "fake-tokenizer",
    measure: async (rows) => ({ documents: rows.map((r) => ({ itemId: r.itemId, tokens: 80 })), totalTokens: rows.length * 80 }),
    packedPreflight: fakePackedPreflight,
    snapshotsDir,
    pythonStorePath: "/tmp/none",
  });

  assert.equal(out.readiness.ready, true);
  assert.equal(out.readiness.selectionSource, "selector");
  assert.equal(out.readiness.freshArticles, 2);
  assert.equal(out.readiness.freshTokens, 160);
  assert.equal(out.readiness.selectorFreshArticles, 2);
  assert.equal(out.readiness.selectorFreshTokens, 160);
  assert.equal(out.readiness.snapshot.freshArticles, 1);
  assert.equal(out.readiness.snapshot.freshTokens, 80);
  assert.equal(out.readiness.snapshot.status, "abandoned");
  assert.equal(out.readiness.snapshot.usableForNextRun, false);
  assert.match(out.readiness.snapshot.reason, /abandoned/);
  assert.equal(out.readiness.snapshot.sha256.length, 64);
  assert.equal(out.integrity.ok, true);

  const lifecycleSelection = collectRowsFromArticles(store, {
    limit: config.snapshotLimit,
    replayPercent: config.trainReplayPercent,
    validationBlocks: config.trainValBlocks,
    validationSeqLen: config.trainSeqLen,
    corpusMode: config.trainCorpusMode,
    deferValidationPartition: true,
    historicalArticleIds: null,
    evalGuard: null,
    strictFreshOnly: false,
  });
  assert.deepEqual(
    [...out.readiness.freshArticleIds].sort(),
    [...lifecycleSelection.freshArticleIds].sort(),
    "default readiness must describe the default lifecycle selector",
  );
});

test("readiness refuses gate conditions that the lifecycle also refuses", async () => {
  const articles = [
    { articleId: "a1", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a1", sourceDomain: "example.org", fetchedContentHash: "same-source", contentHash: "h1", consumedAt: null },
    { articleId: "a2", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a2", sourceDomain: "example.org", fetchedContentHash: "same-source", contentHash: "h2", consumedAt: null },
  ];
  const base = {
    config: { ...config, trainMinFreshTokens: 100 },
    tokenizerPath: "fake-tokenizer",
    measure: async (rows) => ({ documents: rows.map((r) => ({ itemId: r.itemId, tokens: 80 })), totalTokens: rows.length * 80 }),
    packedPreflight: fakePackedPreflight,
    pythonStorePath: "/tmp/none",
  };
  const build = (overrides = {}) => buildKnowledgePipeline({
    store: (() => { const s = fakeStore(articles); s.listContributions = () => []; return s; })(),
    registry: { listRuns: () => [] },
    ...base,
    ...overrides,
  });

  const sourceLimited = await build({ config: { ...base.config, trainMinDistinctSources: 2 } });
  assert.equal(sourceLimited.readiness.ready, false);
  assert.equal(sourceLimited.readiness.limitingCondition, "source-diversity");

  const tokenLimited = await build({ config: { ...base.config, trainMinUniqueTokens: 1000 } });
  assert.equal(tokenLimited.readiness.ready, false);
  assert.equal(tokenLimited.readiness.limitingCondition, "training-tokens");

  const active = await build({
    supervisor: { activeJobOfKind: (kind) => kind === "training" ? { jobId: "job-training" } : null },
  });
  assert.equal(active.readiness.ready, false);
  assert.equal(active.readiness.limitingCondition, "training-active");

  const locked = await build({
    registry: { listRuns: () => [], runLockInfo: () => ({ held: true, ownerAlive: true, runId: "run-lock" }) },
  });
  assert.equal(locked.readiness.ready, false);
  assert.equal(locked.readiness.limitingCondition, "training-lock");

  const bankMissing = await build({ config: { ...base.config, validationBank: { enabled: true } } });
  assert.equal(bankMissing.readiness.ready, false);
  assert.equal(bankMissing.readiness.limitingCondition, "validation-bank");
});

test("readiness enforces TRAIN_MIN_STEPS and packed-block eligibility", async () => {
  const articles = [
    { articleId: "a1", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a1", sourceDomain: "example.org", fetchedContentHash: "s1", contentHash: "h1", consumedAt: null },
    { articleId: "a2", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a2", sourceDomain: "example.org", fetchedContentHash: "s2", contentHash: "h2", consumedAt: null },
  ];
  const baseConfig = { ...config, trainMinFreshTokens: 100, trainTargetEpochs: 1, trainMaxSteps: 400, trainMicroBatch: 2, trainGradAccum: 2, trainSeqLen: 128 };
  const build = (overrides = {}) => buildKnowledgePipeline({
    store: (() => { const s = fakeStore(articles); s.listContributions = () => []; return s; })(),
    registry: { listRuns: () => [] },
    config: baseConfig,
    tokenizerPath: "fake-tokenizer",
    measure: async (rows) => ({ documents: rows.map((r) => ({ itemId: r.itemId, tokens: 80 })), totalTokens: rows.length * 80 }),
    packedPreflight: fakePackedPreflight,
    pythonStorePath: "/tmp/none",
    ...overrides,
  });
  const zero = await build();
  assert.equal(zero.readiness.ready, true);
  assert.equal(zero.readiness.trainingMinSteps, 0);
  assert.equal(zero.readiness.trainingStepsReady, true);

  const below = await build({ config: { ...baseConfig, trainMinSteps: 10 } });
  assert.equal(below.readiness.ready, false);
  assert.equal(below.readiness.limitingCondition, "training-steps");
  assert.equal(below.readiness.trainingStepsReady, false);

  const noBlock = await build({
    packedPreflight: async () => ({ ok: true, freshTokensSeen: 160, trainTokensSeen: 160, trainBlockCount: 0, validationBlockCount: 0 }),
  });
  assert.equal(noBlock.readiness.ready, false);
  assert.equal(noBlock.readiness.limitingCondition, "packed-corpus");
});

test("packed preflight invokes the same corpus-info path as the trainer", async () => {
  let observed = null;
  const result = await preflightPackedRows({
    rows: [
      { articleId: "a1", text: prose, contentHash: "h1", corpusRole: "train" },
      { articleId: "a2", text: prose, contentHash: "h2", corpusRole: "validation" },
    ],
    parentVersion: "v939",
    pythonStorePath: "/tmp/none",
    seqLen: 128,
    valBlocks: 32,
    validationPolicy: "document-source-disjoint",
    run: async (args, opts) => {
      observed = { args, opts };
      return { ok: true, trainBlockCount: 2, trainTokensSeen: 160, freshTokensSeen: 80, validationBlockCount: 1 };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(observed.args[0], "corpus-info");
  assert.ok(observed.args.includes("--parent"));
  assert.ok(observed.args.includes("--corpus"));
  assert.ok(observed.args.includes("--seq-len"));
  assert.ok(observed.args.includes("--val-blocks"));
  assert.ok(observed.args.includes("--validation-policy"));
  assert.equal(observed.opts.store, "/tmp/none");
});

test("snapshot status distinguishes historical and current snapshots", async () => {
  const snapshotsDir = mkdtempSync(path.join(tmpdir(), "sma-status-snapshots-"));
  const snapshot = path.join(snapshotsDir, "dataset-20260101-1-deadbeef.jsonl");
  writeFileSync(snapshot, JSON.stringify({ articleId: "snap-a", corpusRole: "train", text: prose }) + "\n");
  const articles = [
    { articleId: "a1", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a1", sourceDomain: "example.org", fetchedContentHash: "s1", contentHash: "h1", consumedAt: null },
    { articleId: "a2", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a2", sourceDomain: "example.org", fetchedContentHash: "s2", contentHash: "h2", consumedAt: null },
  ];
  const store = fakeStore(articles);
  store.listContributions = () => [];
  const args = {
    store,
    config,
    tokenizerPath: "fake-tokenizer",
    measure: async (rows) => ({ documents: rows.map((r) => ({ itemId: r.itemId, tokens: 80 })), totalTokens: rows.length * 80 }),
    packedPreflight: fakePackedPreflight,
    snapshotsDir,
    pythonStorePath: "/tmp/none",
  };

  store.getArticle = (id) => (id === "snap-a" ? { consumedAt: "2026-01-01T00:00:00Z" } : articles.find((a) => a.articleId === id) ?? null);
  const historical = await buildKnowledgePipeline({ ...args, registry: { listRuns: () => [] } });
  assert.equal(historical.readiness.snapshot.status, "historical");
  assert.equal(historical.readiness.snapshot.historical, true);
  assert.equal(historical.readiness.snapshot.usableForNextRun, false);

  store.getArticle = (id) => articles.find((a) => a.articleId === id) ?? null;
  const current = await buildKnowledgePipeline({
    ...args,
    registry: {
      listRuns: () => [{ runId: "run-current", status: "running", datasetFile: snapshot }],
    },
  });
  assert.equal(current.readiness.snapshot.status, "current");
  assert.equal(current.readiness.snapshot.usableForNextRun, true);
  assert.equal(current.readiness.snapshot.associatedRun.runId, "run-current");
});

test("readiness cache key includes selector, snapshot, validation-bank and run state", () => {
  const snapshotsDir = mkdtempSync(path.join(tmpdir(), "sma-cache-snapshots-"));
  const bankDir = mkdtempSync(path.join(tmpdir(), "sma-cache-bank-"));
  const snapshot = path.join(snapshotsDir, "dataset-20260101-1-deadbeef.jsonl");
  writeFileSync(snapshot, JSON.stringify({ articleId: "a1", corpusRole: "train", text: prose }) + "\n");
  writeFileSync(path.join(bankDir, "active.json"), JSON.stringify({ bankVersion: "vb-1" }));
  const store = { getStats: () => ({ totalArticles: 1, trainable: 1 }) };
  const snapshotCache = createSnapshotFingerprintCache();
  const baseArgs = {
    workspaceId: "development",
    store,
    config,
    strictFreshOnly: false,
    snapshotsDir,
    validationBanksDir: bankDir,
    evaluationDir: null,
    pythonStorePath: null,
    runs: [{ runId: "run-1", status: "running", datasetFile: snapshot }],
    jobs: [{ jobId: "job-1", kind: "training", status: "running", meta: { tokens: 100 } }],
    snapshotCache,
  };
  const key = (overrides = {}) => readinessCacheKey({ ...baseArgs, ...overrides });
  const base = key();
  assert.equal(snapshotCache.scans, 1, "first key computes the snapshot fingerprint");
  assert.equal(key(), base, "unchanged inputs reuse the readiness key");
  assert.equal(snapshotCache.scans, 1, "cache hit does not rescan the snapshot directory");
  assert.notEqual(base, key({ strictFreshOnly: true }), "strict mode must invalidate");
  writeFileSync(path.join(bankDir, "active.json"), JSON.stringify({ bankVersion: "vb-2", longer: true }));
  assert.notEqual(base, key(), "validation-bank change must invalidate");
  writeFileSync(snapshot, JSON.stringify({ articleId: "a2", corpusRole: "train", text: prose + "extra" }) + "\n");
  assert.notEqual(base, key(), "snapshot metadata change must invalidate");
  assert.equal(snapshotCache.scans, 1, "latest-file metadata change is detected without a directory scan");
  const secondSnapshot = path.join(snapshotsDir, "dataset-20260102-2-feedface.jsonl");
  writeFileSync(secondSnapshot, JSON.stringify({ articleId: "a3", corpusRole: "train", text: prose }) + "\n");
  assert.notEqual(base, key(), "new snapshot must invalidate");
  assert.equal(snapshotCache.scans, 2, "new snapshot triggers one directory scan");
  unlinkSync(secondSnapshot);
  assert.notEqual(base, key(), "snapshot removal must invalidate");
  assert.equal(snapshotCache.scans, 3, "snapshot removal triggers one directory scan");
  assert.notEqual(base, key({ runs: [{ ...baseArgs.runs[0], status: "completed" }] }), "run status must invalidate");
  assert.notEqual(base, key({ jobs: [{ ...baseArgs.jobs[0], status: "completed" }] }), "job status must invalidate");
  assert.notEqual(base, key({ config: { ...config, trainMinFreshTokens: 7000 } }), "selection policy must invalidate");
  assert.notEqual(base, key({ config: { ...config, trainSeqLen: 256 } }), "packing sequence length must invalidate");
  assert.notEqual(base, key({ config: { ...config, trainMinSteps: 10 } }), "training-step policy must invalidate");
  assert.notEqual(base, key({ store: { getStats: () => ({ totalArticles: 2, trainable: 1 }) } }), "article state must invalidate");
  assert.notEqual(base, key({ runLock: { held: true, ownerAlive: true, runId: "run-lock" } }), "RUN.lock state must invalidate");
});

test("run membership and article history retain rejected-run provenance", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-pipeline-"));
  const file = path.join(dir, "run-1.jsonl");
  writeFileSync(file, `${JSON.stringify({ articleId: "a1", corpusRole: "train", sourceUrl: "https://example.org/a1", sourceId: "s1" })}\n${JSON.stringify({ articleId: "a2", corpusRole: "replay" })}\n`);
  const store = fakeStore([]);
  const registry = { listRuns: () => [{ runId: "run-1", status: "rejected", datasetFile: file, baseModelVersion: "v1" }] };
  const membership = getRunMembership({ store, registry, runId: "run-1" });
  assert.equal(membership.rows.length, 2);
  assert.equal(membership.counts.fresh, 1);
  assert.equal(membership.counts.replay, 1);
  assert.equal(membership.source, "training-contribution");
  const history = getArticleTrainingHistory({ store, articleId: "a1" });
  assert.equal(history.appearances[0].runId, "run-1");
  assert.equal(history.appearances[0].decision, "rejected");
});

test("strict observation readiness excludes attempted rows and deduplicates without using a pending snapshot", async () => {
  const articles = [
    { articleId: "a1", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a1", sourceDomain: "example.org", fetchedContentHash: "s1", contentHash: "h1", consumedAt: null },
    { articleId: "a2", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a2", sourceDomain: "example.org", fetchedContentHash: "s2", contentHash: "h2", consumedAt: null },
    { articleId: "a3", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a3", sourceDomain: "example.org", fetchedContentHash: "s3", contentHash: "h3", consumedAt: null },
  ];
  const store = fakeStore(articles);
  store.getArticle = (id) => articles.find((a) => a.articleId === id) ?? null;
  const out = await buildKnowledgePipeline({
    store,
    registry: { listRuns: () => [] },
    config: { ...config, trainMinFreshTokens: 1 },
    tokenizerPath: "fake-tokenizer",
    measure: async (rows) => ({ documents: rows.map((r) => ({ itemId: r.itemId, tokens: 80 })), totalTokens: rows.length * 80 }),
    packedPreflight: fakePackedPreflight,
    pythonStorePath: "/tmp/none",
    strictFreshOnly: true,
  });
  assert.equal(out.readiness.strictFreshOnly, true);
  assert.equal(out.readiness.selectionSource, "selector");
  assert.equal(out.readiness.replayArticles, 0);
  assert.equal(out.readiness.replayTokens, 0);
  assert.equal(out.readiness.strictFresh.attemptedExcluded, 1);
  assert.equal(out.readiness.strictFresh.duplicateContentHashes, 1);
  assert.equal(out.readiness.freshArticles, 1);
});


test("readiness propagates one signal to measurement and packed preflight", async () => {
  const articles = [
    { articleId: "a1", text: prose, status: "REVIEWED", sourceUrl: "https://example.org/a1", sourceDomain: "example.org", fetchedContentHash: "s1", contentHash: "h1", consumedAt: null },
  ];
  const store = fakeStore(articles);
  store.listContributions = () => [];
  const snapshotsDir = mkdtempSync(path.join(tmpdir(), "sma-signal-snapshots-"));
  const controller = new AbortController();
  let measuredSignal = null;
  let packedSignal = null;
  try {
    const out = await buildKnowledgePipeline({
      store,
      registry: { listRuns: () => [] },
      config,
      tokenizerPath: "fake-tokenizer",
      snapshotsDir,
      pythonStorePath: "/tmp/none",
      signal: controller.signal,
      measure: async (rows, opts) => {
        measuredSignal = opts.signal;
        return { documents: rows.map((r) => ({ itemId: r.itemId, tokens: 80 })), totalTokens: rows.length * 80 };
      },
      packedPreflight: async ({ signal }) => {
        packedSignal = signal;
        return fakePackedPreflight({ rows: [{ corpusRole: "train" }] });
      },
    });
    assert.equal(out.readiness.freshTokens, 80);
    assert.equal(measuredSignal, controller.signal);
    assert.equal(packedSignal, controller.signal);
  } finally {
    rmSync(snapshotsDir, { recursive: true, force: true });
  }
});

test("packed preflight forwards its signal and cleans the temporary corpus", async () => {
  const controller = new AbortController();
  let corpusPath = null;
  let observedSignal = null;
  const result = await preflightPackedRows({
    rows: [{ articleId: "a1", text: prose, contentHash: "h1", corpusRole: "train" }],
    parentVersion: "v939",
    pythonStorePath: "/tmp/none",
    signal: controller.signal,
    run: async (args, opts) => {
      corpusPath = args[args.indexOf("--corpus") + 1];
      observedSignal = opts.signal;
      return { ok: true, trainBlockCount: 1, trainTokensSeen: 80, freshTokensSeen: 80, validationBlockCount: 0 };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(observedSignal, controller.signal);
  assert.ok(corpusPath);
  assert.equal(existsSync(path.dirname(corpusPath)), false);
});


test("aborting packed preflight terminates its real process tree", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-pack-abort-"));
  const pidFile = path.join(dir, "pids.json");
  const script = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: grandchild.pid }));
    setInterval(() => {}, 1000);
  `;
  const controller = new AbortController();
  const waitUntil = async (predicate, timeoutMs = 3_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  try {
    const task = preflightPackedRows({
      rows: [{ articleId: "a1", text: prose, contentHash: "h1", corpusRole: "train" }],
      parentVersion: "v939",
      signal: controller.signal,
      run: (args, opts) => runJsonProcess({
        bin: process.execPath,
        args: ["-e", script],
        env: process.env,
        signal: opts.signal,
      }),
    });
    assert.equal(await waitUntil(() => existsSync(pidFile)), true, "preflight child wrote its process-tree PIDs");
    const pids = JSON.parse(readFileSync(pidFile, "utf8"));
    controller.abort();
    await assert.rejects(task, (err) => err?.name === "AbortError");
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(await waitUntil(() => !alive(pids.parent) && !alive(pids.child)), true,
      "abort must terminate the packed-preflight child and its descendant");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
