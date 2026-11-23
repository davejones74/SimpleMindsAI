import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RegistryStore } from "../src/storage/registry-store.js";
import { ArticleStore } from "../src/storage/article-store.js";
import { executeFullRun } from "../src/training/lifecycle.js";
import { NoBaselineError, pythonTrainer, resolvePythonBaseline } from "../src/training/python-trainer.js";
import { REPO_ROOT } from "../src/brain/python-cli.js";
import { loadEvalCache, saveEvalCache } from "../src/training/eval-cache.js";
import { config } from "../src/config.js";

// Fixture rows are intentionally short; content-quality is covered by the dedicated gate tests.
config.review.gateContent = false;

const tmp = () => path.join(mkdtempSync(path.join(tmpdir(), "sma-py-")));

/** A fake `sma.brain` invoked through the injectable `run` seam (no Python). */
function makeFakeBrain({ status, active = null, train = null, optimizerCheck = null, evalLossByVersion = {} } = {}) {
  const calls = [];
  const run = async (args) => {
    calls.push([...args]);
    const verb = args[0];
    if (verb === "status") return status;
    if (verb === "active") {
      const setIdx = args.indexOf("--set");
      if (setIdx >= 0) return { ok: true, verb: "active", activated: { version: args[setIdx + 1] } };
      return { ok: true, verb: "active", activeVersion: active };
    }
    if (verb === "train") return train;
    if (verb === "optimizer-check") return optimizerCheck;
    if (verb === "publish") {
      return { ok: true, verb: "publish", version: args[args.indexOf("--version") + 1], published: true, alreadyCommitted: false };
    }
    if (verb === "discard") {
      return { ok: true, verb: "discard", version: args[args.indexOf("--version") + 1], discarded: true };
    }
    if (verb === "eval") {
      const version = args[args.indexOf("--version") + 1];
      return { ok: true, verb: "eval", version, evalLoss: evalLossByVersion[version], evaluationSet: { datasetHash: "EVALHASH" } };
    }
    throw new Error(`unexpected verb ${verb}`);
  };
  return { run, calls };
}

// ------------------------------------------------------------------ baseline

test("resolveBaseline returns the committed active version", async () => {
  const { run } = makeFakeBrain({
    status: { versions: [{ version: "v001", committed: true }, { version: "v002", committed: true }] },
    active: "v001",
  });
  const b = await resolvePythonBaseline({ run });
  assert.equal(b.version, "v001");
});

test("resolveBaseline refuses when committed versions exist but nothing is active", async () => {
  const { run } = makeFakeBrain({ status: { versions: [{ version: "v001", committed: true }] }, active: null });
  await assert.rejects(resolvePythonBaseline({ run }), (e) => e instanceof NoBaselineError && /--adopt v001/.test(e.message));
});

test("resolveBaseline guides the operator to init on an empty store", async () => {
  const { run } = makeFakeBrain({ status: { versions: [] }, active: null });
  await assert.rejects(resolvePythonBaseline({ run }), (e) => e instanceof NoBaselineError && /init:brain/.test(e.message));
});

test("resolveBaseline treats an active pointer to a non-committed version as corrupt", async () => {
  const { run } = makeFakeBrain({ status: { versions: [{ version: "v001", committed: true }] }, active: "v009" });
  await assert.rejects(resolvePythonBaseline({ run }), (e) => e instanceof NoBaselineError && /not committed/.test(e.message));
});

// --------------------------------------------------------------------- train

test("pythonTrainer.train forwards the descriptor and normalises the result", async () => {
  const trainOut = {
    ok: true,
    published: true,
    version: "v003",
    parentVersion: "v001",
    trainingRunId: "deadbeef",
    nodeRunId: "run-7",
    datasetHash: "DATAHASH",
    articleCount: 5,
    finalTrainLoss: 1.25,
    tokensSeen: 100,
    blockCount: 3,
    device: "cpu",
  };
  const { run, calls } = makeFakeBrain({
    status: { versions: [{ version: "v001", committed: true }] },
    active: "v001",
    train: trainOut,
  });
  const t = pythonTrainer({ run, device: "cpu", learningRate: 2e-4, steps: 7 });
  const res = await t.train({ datasetFile: "corpus.jsonl", runId: "run-7", configuration: { parentVersion: "v001", recordCount: 5 } });

  assert.equal(res.version, "v003");
  assert.equal(res.nodeRunId, "run-7");
  assert.equal(res.datasetHash, "DATAHASH");
  assert.equal(res.recordsProcessed, 5);

  const trainCall = calls.find((c) => c[0] === "train");
  assert.ok(trainCall, "train invoked");
  assert.equal(trainCall[trainCall.indexOf("--parent") + 1], "v001");
  assert.equal(trainCall[trainCall.indexOf("--corpus") + 1], path.join(REPO_ROOT, "corpus.jsonl"), "relative corpus resolved against REPO_ROOT");
  assert.equal(trainCall[trainCall.indexOf("--lr") + 1], "0.0002");
  assert.equal(trainCall[trainCall.indexOf("--steps") + 1], "7");
  assert.equal(trainCall[trainCall.indexOf("--run-id") + 1], "run-7");
  assert.equal(trainCall[trainCall.indexOf("--compute-dtype") + 1], "float32", "cpu forces fp32");
});

test("pythonTrainer validates explicit-parent optimizer state before training", async () => {
  const { run, calls } = makeFakeBrain({
    status: { versions: [{ version: "v939", committed: true }] },
    active: "v939",
    optimizerCheck: {
      ok: true,
      parentVersion: "v939",
      optimizerPath: "/store/_runs/v939.train-state.pt",
      optimizerSha256: "sha-v939",
      optimizerSteps: 29,
      stateTensors: 74,
      rngStatePresent: true,
      availableFields: ["optimizer", "rngState"],
      notCarriedFields: ["order", "cursor"],
    },
  });
  const t = pythonTrainer({ run, device: "cpu" });
  const out = await t.validateParentOptimizer({ version: "v939", path: "/store/v939" });
  assert.equal(out.parentVersion, "v939");
  assert.equal(out.optimizerSha256, "sha-v939");
  const call = calls.find((c) => c[0] === "optimizer-check");
  assert.equal(call[call.indexOf("--parent") + 1], "v939");
});

test("pythonTrainer maps missing or corrupt optimizer state to a typed failure", async () => {
  const { run } = makeFakeBrain({
    status: { versions: [{ version: "v939", committed: true }] },
    optimizerCheck: { ok: false, code: "OPTIMIZER_STATE_CORRUPT", error: "bad pickle", parentVersion: "v939" },
  });
  const t = pythonTrainer({ run, device: "cpu" });
  await assert.rejects(
    t.validateParentOptimizer({ version: "v939" }),
    (err) => err.code === "OPTIMIZER_STATE_CORRUPT" && /bad pickle/.test(err.message),
  );
});

test("pythonTrainer propagates structured RNG confirmation fields", async () => {
  const trainOut = {
    ok: true,
    published: true,
    version: "v940",
    parentVersion: "v939",
    carryOptimizerFrom: "v939",
    carryRngState: true,
    rngStatePresent: true,
    rngStateRestored: true,
    rngStateUnconfirmed: false,
    rngStateSourceVersion: "v939",
    rngStateSourceSha256: "rng-sha",
    localStepsCompleted: 32,
    adamwStepCounter: 2503,
    adamwStepCounterConsistent: true,
    datasetHash: "DATAHASH",
  };
  const { run } = makeFakeBrain({
    status: { versions: [{ version: "v939", committed: true }] },
    active: "v939",
    train: trainOut,
  });
  const t = pythonTrainer({ run, device: "cpu" });
  const res = await t.train({ datasetFile: "corpus.jsonl", runId: "run-9", configuration: { parentVersion: "v939", carryOptimizer: true, carryRngState: true } });
  assert.equal(res.rngStateRestored, true);
  assert.equal(res.rngStateSourceVersion, "v939");
  assert.equal(res.rngStateSourceSha256, "rng-sha");
  assert.equal(res.localStepsCompleted, 32);
  assert.equal(res.adamwStepCounter, 2503);
});

test("pythonTrainer carries RNG failure fields on a failed train result", async () => {
  const { run } = makeFakeBrain({
    status: { versions: [{ version: "v939", committed: true }] },
    active: "v939",
    train: {
      ok: false,
      published: false,
      kind: "rng_state_invalid",
      code: "RNG_STATE_INVALID",
      error: "bad rng",
      carryRngState: true,
      rngStatePresent: true,
      rngStateRestored: false,
      rngStateUnconfirmed: false,
      rngStateSourceVersion: "v939",
      rngStateSourceSha256: "rng-sha",
    },
  });
  const t = pythonTrainer({ run, device: "cpu" });
  await assert.rejects(
    t.train({ datasetFile: "corpus.jsonl", runId: "run-9", configuration: { parentVersion: "v939", carryOptimizer: true, carryRngState: true } }),
    (err) => err.code === "RNG_STATE_INVALID" && err.rngStateRestored === false && err.rngStateSourceVersion === "v939",
  );
});

test("pythonTrainer.train fails closed when Python does not publish", async () => {
  const { run } = makeFakeBrain({
    status: { versions: [{ version: "v001", committed: true }] },
    active: "v001",
    train: { ok: false, published: false, kind: "numerical_failure", error: "loss spiked" },
  });
  const t = pythonTrainer({ run, device: "cpu" });
  await assert.rejects(
    t.train({ datasetFile: "corpus.jsonl", runId: "run-9", configuration: { parentVersion: "v001" } }),
    /did not publish \(numerical_failure\): loss spiked/,
  );
});

test("pythonTrainer.train --stage-only stages without publishing and points at the .tmp dir", async () => {
  const { run, calls } = makeFakeBrain({
    status: { versions: [{ version: "v001", committed: true }] },
    active: "v001",
    train: { ok: true, published: false, staged: true, version: "v004", parentVersion: "v001", articleCount: 5 },
  });
  const t = pythonTrainer({ run, device: "cpu" });
  const res = await t.train({ datasetFile: "corpus.jsonl", runId: "run-4", stageOnly: true, configuration: { parentVersion: "v001" } });

  assert.equal(res.staged, true);
  assert.equal(res.published, false);
  assert.equal(res.version, "v004");
  assert.ok(res.checkpointPath.endsWith(path.join("v004.tmp")), res.checkpointPath);
  const trainCall = calls.find((c) => c[0] === "train");
  assert.ok(trainCall.includes("--stage-only"), "stage-only forwarded to Python");
});

test("pythonTrainer.publishCandidate / discardCandidate forward to the publish and discard verbs", async () => {
  const { run, calls } = makeFakeBrain({
    status: { versions: [{ version: "v001", committed: true }] },
    active: "v001",
  });
  const t = pythonTrainer({ run, device: "cpu" });
  assert.ok(typeof t.publishCandidate === "function" && typeof t.discardCandidate === "function");

  await t.publishCandidate("v004");
  await t.discardCandidate("v005", { recordDir: "rejected/v005" });

  const publishCall = calls.find((c) => c[0] === "publish");
  const discardCall = calls.find((c) => c[0] === "discard");
  assert.equal(publishCall[publishCall.indexOf("--version") + 1], "v004");
  assert.equal(discardCall[discardCall.indexOf("--version") + 1], "v005");
  assert.equal(discardCall[discardCall.indexOf("--keep-record") + 1], "rejected/v005");
});

// ----------------------------------------------------------- full lifecycle

const EVAL_SEED = [
  { promptId: "q1", prompt: "Capital of France?", completion: "Paris is the capital of France." },
  { promptId: "q2", prompt: "What is 2+2?", completion: "Two plus two equals four." },
];

/**
 * Attach paired per-document evidence to a synthetic evaluation, so the
 * enforce-mode promotion gate can reach a decision in lifecycle tests that are
 * about mechanics rather than about the statistics.
 */
function withPaired(result) {
  if (!result || result.ok !== true || !Number.isFinite(result.loss)) return result;
  const perDocument = Array.from({ length: 30 }, (_, i) => ({ articleId: `a${i}`, group: `g${i}`, tokens: 200, loss: result.loss }));
  return {
    ...result,
    blockCount: 459,
    tokensSeen: 6000,
    evaluationSet: { ...(result.evaluationSet ?? {}), datasetHash: result.datasetHash, blockCount: 459, tokensSeen: 6000 },
    perDocument,
  };
}

async function seededStore() {
  const store = await ArticleStore.open(tmp());
  for (let i = 0; i < 3; i++) {
    const a = await store.ingestArticle({ text: `Python-path article number ${i} with enough prose.`, domain: "reasoning" });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  }
  return store;
}

function pythonRunDeps({ store, lossFor, onActivate }) {
  const trainer = {
    kind: "python",
    version: "python-v1",
    async resolveBaseline() {
      return { version: "v001", path: "C:/store/v001" };
    },
    async train({ runId }) {
      return {
        checkpointPath: "C:/store/v002",
        version: "v002",
        parentVersion: "v001",
        trainingRunId: "trid",
        nodeRunId: runId,
        datasetHash: "DATAHASH",
        recordsProcessed: 3,
        finalTrainLoss: 1.2,
        note: "python causal-LM training",
      };
    },
  };
  return {
    store,
    trainer,
    evalSeed: async () => EVAL_SEED,
    evaluateLoss: async ({ version }) => withPaired(lossFor(version)),
    setActive: async (version) => {
      onActivate(version);
      return { version };
    },
  };
}

test("python-mode lifecycle: loss improvement promotes and moves the pointer", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  let activatedWith = null;

  const out = await executeFullRun({
    registry,
    options,
    deps: pythonRunDeps({
      store,
      lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
      onActivate: (v) => { activatedWith = v; },
    }),
  });

  assert.equal(out.decision.decision, "promoted");
  assert.equal(out.run.status, "promoted");
  assert.equal(activatedWith, "v002");
  assert.equal(out.run.runLinkage.pythonTrainingRunId, "trid");
  assert.equal(out.run.runLinkage.nodeRunId, out.run.runId);
  assert.equal(registry.getModel(out.run.resultModelId).status, "promoted");
  // Validation rows are reserved and therefore not consumed.
  const snapshot = registry.listSnapshots().at(-1);
  assert.ok(snapshot.validationArticleIds.length >= 1);
  assert.equal(store.getStats().uniqueConsumed, snapshot.freshArticleIds.length);
  await store.close();
  await registry.close();
});

test("python-mode lifecycle: a worse candidate is rejected and the pointer stays", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  let activated = false;

  const out = await executeFullRun({
    registry,
    options,
    deps: pythonRunDeps({
      store,
      lossFor: (v) => ({ version: v, loss: v === "v001" ? 1.4 : 2.0, datasetHash: "EVALSET", ok: true }),
      onActivate: () => { activated = true; },
    }),
  });

  assert.equal(out.decision.decision, "rejected");
  assert.equal(out.run.status, "rejected");
  assert.equal(activated, false);
  assert.equal(registry.getActiveModel(), null);
  await store.close();
  await registry.close();
});

test("python-mode lifecycle evaluates fresh observation sets before an inconclusive candidate is disposed", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = {
    paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() },
    freshEvalDatasetIds: ["eval-fresh-001", "eval-fresh-002"],
  };
  const seen = [];
  const deps = pythonRunDeps({
    store,
    lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 2.0, datasetHash: "EVALSET", ok: true }),
    onActivate: () => { throw new Error("inconclusive candidate must not activate"); },
  });
  deps.evaluateLoss = async ({ version, evalSetFile }) => {
    seen.push(path.basename(evalSetFile));
    return withPaired({ version, loss: version === "v001" ? 2.0 : 2.0, datasetHash: "EVALSET", ok: true });
  };
  const out = await executeFullRun({ registry, options, deps });
  assert.equal(out.decision.decision, "inconclusive");
  assert.ok(seen.includes("eval-fresh-001.jsonl"));
  assert.ok(seen.includes("eval-fresh-002.jsonl"));
  const manifest = JSON.parse(readFileSync(path.join(options.paths.snapshots, "run-1-manifest.json"), "utf8"));
  assert.equal(manifest.freshEvaluations.length, 2);
  assert.equal(manifest.freshEvaluations.every((entry) => entry.status === "complete"), true);
  await store.close();
  await registry.close();
});

test("python-mode lifecycle: stale aggregate-only baseline cache is rejected and refreshed", async () => {
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const lossFor = (v) => ({ version: v, loss: 1.4, datasetHash: "EVALSET", ok: true });

  // Warm a real per-document cache with an inconclusive (equal-loss) run.
  const registryA = await RegistryStore.open(tmp());
  const storeA = await seededStore();
  await executeFullRun({
    registry: registryA,
    options,
    deps: pythonRunDeps({ store: storeA, lossFor, onActivate: () => { throw new Error("must not activate"); } }),
  });
  const cacheA = loadEvalCache(registryA.dir);
  const baselineKey = Object.keys(cacheA).find((key) => cacheA[key]?.version === "v001");
  assert.ok(baselineKey, "the baseline evaluation was cached");
  assert.ok(Array.isArray(cacheA[baselineKey].perDocument) && cacheA[baselineKey].perDocument.length > 0);
  await storeA.close();
  await registryA.close();

  // A stale aggregate-only entry under the SAME key must be ignored, forcing a
  // fresh parent evaluation and repairing the cache.
  const registryB = await RegistryStore.open(tmp());
  const storeB = await seededStore();
  const stale = JSON.parse(JSON.stringify(cacheA));
  delete stale[baselineKey].perDocument;
  delete stale[baselineKey].blockCount;
  delete stale[baselineKey].tokensSeen;
  saveEvalCache(registryB.dir, stale);
  const counted = { baseline: 0 };
  const depsB = pythonRunDeps({ store: storeB, lossFor, onActivate: () => { throw new Error("must not activate"); } });
  depsB.evaluateLoss = async ({ version }) => {
    if (version === "v001") counted.baseline += 1;
    return withPaired(lossFor(version));
  };
  const outB = await executeFullRun({ registry: registryB, options, deps: depsB });
  assert.equal(counted.baseline, 1, "the stale aggregate-only entry was not used");
  assert.equal(outB.decision.decision, "inconclusive");
  assert.equal(outB.run.status, "inconclusive", "inconclusive is persisted directly as the terminal run status");
  assert.equal(outB.run.promotionStatus, "inconclusive");
  assert.equal(registryB.getModel(outB.run.resultModelId).status, "inconclusive");
  assert.equal(registryB.getActiveModel(), null);
  const repaired = loadEvalCache(registryB.dir);
  assert.ok(Array.isArray(repaired[baselineKey].perDocument) && repaired[baselineKey].perDocument.length > 0);
  await storeB.close();
  await registryB.close();

  // The same cache with per-document evidence is a valid hit: no parent eval.
  const registryC = await RegistryStore.open(tmp());
  const storeC = await seededStore();
  saveEvalCache(registryC.dir, cacheA);
  const countedC = { baseline: 0 };
  const depsC = pythonRunDeps({ store: storeC, lossFor, onActivate: () => { throw new Error("must not activate"); } });
  depsC.evaluateLoss = async ({ version }) => {
    if (version === "v001") countedC.baseline += 1;
    return withPaired(lossFor(version));
  };
  await executeFullRun({ registry: registryC, options, deps: depsC });
  assert.equal(countedC.baseline, 0, "a per-document cache hit skips the parent evaluation");
  await storeC.close();
  await registryC.close();
});

test("python-mode lifecycle: an unevaluable candidate never activates and closes the run terminally", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  let activated = false;

  const out = await executeFullRun({
    registry,
    options,
    deps: pythonRunDeps({
      store,
      lossFor: (v) => (v === "v001"
        ? { version: v, loss: 1.4, datasetHash: "EVALSET", ok: true }
        : { version: v, loss: null, datasetHash: null, ok: false, error: "eval failed" }),
      onActivate: () => { activated = true; },
    }),
  });

  assert.equal(out.decision.decision, "not_evaluated");
  assert.equal(out.run.status, "rejected");
  assert.equal(out.run.promotionStatus, "not_evaluated");
  assert.equal(activated, false);
  await store.close();
  await registry.close();
});

// ------------------------------------------------ commit-on-promotion (staging)

/**
 * A trainer that supports staging: `train` must be asked to stage, and the
 * candidate becomes a version only via `publishCandidate`.
 */
function stagingRunDeps({
  store,
  lossFor,
  onActivate = () => {},
  onPublish = () => {},
  onDiscard = () => {},
  onEvaluate = () => {},
  failActivateOnce = false,
  version = "v002",
}) {
  let activateCalls = 0;
  const trainer = {
    kind: "python",
    version: "python-staging",
    resolveBaseline: async () => ({ version: "v001", path: "/store/v001" }),
    train: async ({ runId, stageOnly }) => {
      if (!stageOnly) throw new Error("staging trainer must be asked to stage");
      return {
        checkpointPath: `/store/${version}.tmp`,
        version,
        staged: true,
        published: false,
        parentVersion: "v001",
        trainingRunId: "trid",
        nodeRunId: runId,
        datasetHash: "DATAHASH",
        recordsProcessed: 3,
        finalTrainLoss: 1.2,
        note: "python causal-LM training",
      };
    },
    publishCandidate: async (v) => {
      onPublish(v);
      return { ok: true, version: v, published: true, alreadyCommitted: false };
    },
    discardCandidate: async (v, { recordDir } = {}) => {
      onDiscard(v, recordDir);
      return { ok: true, version: v, discarded: true };
    },
  };
  return {
    store,
    trainer,
    evalSeed: async () => EVAL_SEED,
    evaluateLoss: async ({ version: v, staged }) => {
      onEvaluate(v, staged === true);
      return { ...withPaired(lossFor(v)), staged: staged === true };
    },
    setActive: async (v) => {
      activateCalls += 1;
      if (failActivateOnce && activateCalls === 1) throw new Error("activation crashed");
      onActivate(v);
      return { version: v };
    },
    measureGenerationQuality: async ({ version: v }) => ({ version: v, ok: true, aggregate: { meanRep1: 0.9, maxRun: 2 }, samples: [] }),
  };
}

test("staging: a promoted candidate is published exactly once, activated once, and never discarded", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const published = [];
  const discarded = [];
  const activated = [];
  const evalStaged = [];

  const out = await executeFullRun({
    registry,
    options,
    deps: stagingRunDeps({
      store,
      lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
      onPublish: (v) => published.push(v),
      onDiscard: (v) => discarded.push(v),
      onActivate: (v) => activated.push(v),
      onEvaluate: (v, staged) => evalStaged.push([v, staged]),
    }),
  });

  assert.equal(out.decision.decision, "promoted");
  assert.equal(out.run.status, "promoted");
  assert.deepEqual(published, ["v002"], "the staged candidate is promoted into a version");
  assert.deepEqual(discarded, [], "a promoted candidate is never discarded");
  assert.deepEqual(activated, ["v002"]);
  assert.equal(evalStaged.find(([v]) => v === "v001")?.[1], false, "the committed baseline is scored in place");
  assert.equal(evalStaged.find(([v]) => v === "v002")?.[1], true, "the candidate is scored as staged before publication");
  const snapshot = registry.listSnapshots().at(-1);
  assert.ok(snapshot.validationArticleIds.length >= 1);
  assert.equal(store.getStats().uniqueConsumed, snapshot.freshArticleIds.length);
  await store.close();
  await registry.close();
});

test("staging: a rejected candidate is never published and is discarded with its record retained", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const published = [];
  const discarded = [];
  const activated = [];

  const out = await executeFullRun({
    registry,
    options,
    deps: stagingRunDeps({
      store,
      lossFor: (v) => ({ version: v, loss: v === "v001" ? 1.4 : 2.0, datasetHash: "EVALSET", ok: true }),
      onPublish: (v) => published.push(v),
      onDiscard: (v, recordDir) => discarded.push([v, recordDir]),
      onActivate: (v) => activated.push(v),
    }),
  });

  assert.equal(out.decision.decision, "rejected");
  assert.deepEqual(published, [], "a rejected candidate must never become a version");
  assert.equal(discarded.length, 1);
  assert.equal(discarded[0][0], "v002");
  assert.match(discarded[0][1], /rejected[\\/]/, "rejection provenance is retained somewhere durable");
  assert.deepEqual(activated, [], "a rejected candidate never moves the pointer");
  // A rejection DEFERS its batch instead of consuming it: the material stays
  // eligible so a later run can retry it alongside new articles. The deferral
  // is durable (an appended article-store event), not an in-memory flag.
  assert.equal(store.getStats().uniqueConsumed, 0, "a rejection must not consume its batch");
  const deferredArticles = store.articlesPage({ limit: 50 }).items;
  assert.equal(deferredArticles.length, 3);
  const deferredTraining = deferredArticles.filter((a) => a.deferralRetries === 1);
  const trainingRows = registry.listSnapshots().at(-1).freshArticleIds;
  assert.equal(deferredTraining.length, trainingRows.length, "only the training rows are deferred");
  for (const a of deferredTraining) {
    assert.equal(a.deferredRunId, out.run.runId, "the deferral names the run that rejected it");
    assert.equal(a.status, "REVIEWED", "one rejection defers, it does not retire");
    assert.equal(a.replayOnly, undefined, "one rejection does not exhaust the fresh retries");
    assert.ok(a.deferredUntil, "one rejection sets a cooldown deadline");
  }
  await store.close();
  await registry.close();
});

test("staging: an unevaluable candidate is discarded and leaves articles unconsumed", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const published = [];
  const discarded = [];

  const out = await executeFullRun({
    registry,
    options,
    deps: stagingRunDeps({
      store,
      lossFor: (v) => (v === "v001"
        ? { version: v, loss: 1.4, datasetHash: "EVALSET", ok: true }
        : { version: v, loss: null, datasetHash: null, ok: false, error: "eval failed" }),
      onPublish: (v) => published.push(v),
      onDiscard: (v) => discarded.push(v),
    }),
  });

  assert.equal(out.decision.decision, "not_evaluated");
  assert.deepEqual(published, []);
  assert.deepEqual(discarded, ["v002"]);
  assert.equal(store.getStats().uniqueConsumed, 0, "a failed evaluation must not consume articles");
  await store.close();
  await registry.close();
});

test("staging crash recovery: a crash after the decision re-drives publish/activate/consume without duplicating", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const published = [];
  const activated = [];

  await assert.rejects(
    executeFullRun({
      registry,
      options,
      deps: stagingRunDeps({
        store,
        lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
        onPublish: (v) => published.push(v),
        onActivate: (v) => activated.push(v),
        failActivateOnce: true,
      }),
    }),
    /activation crashed/,
  );

  // Publication is idempotent: it ran in the branch and again during recovery.
  assert.ok(published.every((v) => v === "v002"));
  assert.ok(published.length >= 1);
  assert.ok(activated.includes("v002"), "the retry moved the pointer");
  assert.equal(store.getStats().uniqueConsumed, 3, "consumption happened exactly once");
  await store.close();
  await registry.close();
});

test("python lifecycle applies the data-derived budget and records corpus accounting", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  let seenConfig = null;
  const trainer = {
    kind: "python",
    version: "python-v1",
    async resolveBaseline() {
      return { version: "v001", path: "C:/store/v001" };
    },
    async preflight() {
      return {
        ok: true,
        blockCount: 132,
        trainBlockCount: 100,
        validationBlockCount: 32,
        trainTokensSeen: 12000,
        validationTokensSeen: 4096,
        replayTokensSeen: 2000,
        freshTokensSeen: 10000,
        freshDocumentCount: 80,
        replayDocumentCount: 20,
        corpusSplitMode: "role-appended",
        validationShortfall: 0,
      };
    },
    async train({ runId, configuration }) {
      seenConfig = configuration;
      return {
        checkpointPath: "C:/store/v002",
        version: "v002",
        parentVersion: "v001",
        trainingRunId: "trid",
        nodeRunId: runId,
        datasetHash: "DATAHASH",
        recordsProcessed: 100,
        finalTrainLoss: 1.2,
        stepsCompleted: configuration.steps,
        trainBlockCount: 100,
        validationBlockCount: 32,
        trainTokensSeen: 12000,
        validationTokensSeen: 4096,
        replayTokensSeen: 2000,
        freshDocumentCount: 80,
        replayDocumentCount: 20,
        corpusSplit: { mode: "role-appended", shortfall: 0 },
        note: "python",
      };
    },
  };

  const out = await executeFullRun({
    registry,
    options,
    deps: {
      store,
      trainer,
      evalSeed: async () => EVAL_SEED,
      evaluateLoss: async ({ version }) => ({ version, loss: version === "v001" ? 2.0 : 1.4, datasetHash: "EVAL", ok: true }),
      setActive: async (version) => ({ version }),
    },
  });

  assert.equal(seenConfig.steps, 50, "ceil(2 epochs * 100 blocks / effective batch 4)");
  assert.equal(seenConfig.valBlocks, 32);
  assert.equal(out.run.trainingBudget.steps, 50);
  assert.equal(out.run.trainingBudget.capped, false);
  assert.equal(out.run.trainingBudget.completedSteps, 50);
  assert.ok(Math.abs(out.run.trainingBudget.actualEffectiveEpochs - 2) < 1e-9);
  assert.equal(out.run.corpusAccounting.trainTokensSeen, 12000);
  assert.equal(out.run.corpusAccounting.replayTokensSeen, 2000);
  assert.ok(Math.abs(out.run.corpusAccounting.replayShare - 1 / 6) < 1e-9);
  assert.equal(out.run.corpusAccounting.validationBlockCount, 32);
  await store.close();
  await registry.close();
});

test("python lifecycle refuses a corpus below the minimum-data floor before creating a run", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  let trained = false;
  const trainer = {
    kind: "python",
    version: "python-v1",
    async resolveBaseline() {
      return { version: "v001", path: "C:/store/v001" };
    },
    async preflight() {
      return {
        ok: true,
        blockCount: 12,
        trainBlockCount: 10,
        trainTokensSeen: 1699,
        tokensSeen: 1699,
      };
    },
    async train() {
      trained = true;
      throw new Error("train must not run below the minimum-data floor");
    },
  };

  await assert.rejects(
    executeFullRun({
      registry,
      options,
      deps: {
        store,
        trainer,
        evalSeed: async () => EVAL_SEED,
        evaluateLoss: async ({ version }) => ({ version, loss: 1, datasetHash: "EVAL", ok: true }),
        setActive: async (version) => ({ version }),
      },
    }),
    (err) => err.code === "INSUFFICIENT_TRAINING_DATA" && err.tokens === 1699 && err.minUniqueTokens === 1700,
  );
  assert.equal(trained, false);
  assert.equal(registry.listRuns().length, 0);
  await store.close();
  await registry.close();
});


test("python lifecycle refuses a completed run below TRAIN_MIN_STEPS", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const previous = config.trainMinSteps;
  config.trainMinSteps = 10;
  try {
    const trainer = {
      kind: "python",
      version: "python-v1",
      async resolveBaseline() {
        return { version: "v001", path: "C:/store/v001" };
      },
      async preflight() {
        return {
          ok: true,
          blockCount: 120,
          trainBlockCount: 100,
          trainTokensSeen: 5000,
          tokensSeen: 5200,
        };
      },
      async train() {
        return {
          version: "v002",
          parentVersion: "v001",
          trainingRunId: "train-1",
          stepsCompleted: 4,
          trainTokensSeen: 5000,
          tokensSeen: 2048,
          checkpointPath: "C:/store/v002",
          published: false,
          staged: false,
        };
      },
    };

    await assert.rejects(
      executeFullRun({
        registry,
        options,
        deps: {
          store,
          trainer,
          evalSeed: async () => EVAL_SEED,
          evaluateLoss: async ({ version }) => ({ version, loss: 1, datasetHash: "EVAL", ok: true }),
          setActive: async (version) => ({ version }),
        },
      }),
      (err) => err.code === "INSUFFICIENT_TRAINING_STEPS" && err.actualSteps === 4 && err.requiredSteps === 10,
    );
    assert.equal(registry.listRuns().length, 1);
    assert.equal(registry.listRuns()[0].status, "failed");
    assert.equal(store.getStats().uniqueConsumed, 0);
  } finally {
    config.trainMinSteps = previous;
    await store.close();
    await registry.close();
  }
});


test("corpus-only lifecycle still enforces the minimum-data floor", async () => {
  const previous = config.snapshotIncludeConsumed;
  config.snapshotIncludeConsumed = true;
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  await store.markConsumed(store.articlesPage({ limit: 50 }).items.map((a) => a.articleId), { runId: "run_old" });
  // Prospective-only validation needs at least one unexposed article. Add one
  // fresh article so this test still reaches the minimum-data floor rather than
  // failing earlier for the (correct) reason that all material is historical.
  const fresh = await store.ingestArticle({
    text: "A fresh prospective validation article with enough prose to form a holdout for this test.",
    domain: "reasoning",
  });
  await store.recordReview({ articleId: fresh.articleId, verdict: "approve", authority: "human" });
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() }, allowCorpusOnly: true };
  let trained = false;
  const trainer = {
    kind: "python",
    version: "python-v1",
    async resolveBaseline() { return { version: "v001", path: "C:/store/v001" }; },
    async preflight() {
      return { ok: true, blockCount: 12, trainBlockCount: 10, trainTokensSeen: 1699, tokensSeen: 1699 };
    },
    async train() { trained = true; throw new Error("must not train below the floor"); },
  };
  try {
    await assert.rejects(
      executeFullRun({
        registry,
        options,
        deps: {
          store,
          trainer,
          evalSeed: async () => EVAL_SEED,
          evaluateLoss: async ({ version }) => ({ version, loss: 1, datasetHash: "EVAL", ok: true }),
          setActive: async (version) => ({ version }),
        },
      }),
      (err) => err.code === "INSUFFICIENT_TRAINING_DATA" && err.tokens === 1699 && err.minUniqueTokens === 1700,
    );
    assert.equal(trained, false);
    assert.equal(registry.listRuns().length, 0);
  } finally {
    config.snapshotIncludeConsumed = previous;
    await store.close();
    await registry.close();
  }
});


test("python-mode lifecycle: INSUFFICIENT_VALIDATION preflight creates no TrainingRun", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const deps = pythonRunDeps({
    store,
    lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
    onActivate: () => {},
  });
  deps.trainer = {
    ...deps.trainer,
    async preflight() {
      return { ok: false, code: "INSUFFICIENT_VALIDATION", error: "validation holdout too small" };
    },
  };

  await assert.rejects(
    () => executeFullRun({ registry, options, deps }),
    (err) => err.code === "INSUFFICIENT_VALIDATION" || /INSUFFICIENT_VALIDATION|validation holdout/.test(err.message),
  );
  assert.equal(registry.listRuns().length, 0, "no TrainingRun is created after a failed preflight");
  assert.equal(store.getStats().uniqueConsumed, 0, "failed preflight consumes nothing");
  await store.close();
  await registry.close();
});

test("python-mode lifecycle: eval guard filters rows before the validation partition", async () => {
  const previous = config.snapshotIncludeConsumed;
  config.snapshotIncludeConsumed = true;
  const registry = await RegistryStore.open(tmp());
  const store = await ArticleStore.open(tmp());
  try {
    const historical = await store.ingestArticle({
      text: "A historical article about steam engines and thermodynamic cycles.",
      domain: "reasoning",
    });
    await store.recordReview({ articleId: historical.articleId, verdict: "approve", authority: "human" });
    await store.markConsumed([historical.articleId], { runId: "run_old" });

    // Both prospective rows overlap the frozen evaluation set. If the leak guard
    // runs only during snapshot creation, the partitioner selects these and the
    // snapshot loses its entire validation holdout afterwards.
    for (let i = 0; i < 2; i += 1) {
      const leaked = await store.ingestArticle({
        text: "Capital of France? Paris is the capital of France.",
        domain: "reasoning",
      });
      await store.recordReview({ articleId: leaked.articleId, verdict: "approve", authority: "human" });
    }

    const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
    const deps = pythonRunDeps({
      store,
      lossFor: (v) => ({ version: v, loss: 1.4, datasetHash: "EVALSET", ok: true }),
      onActivate: () => {},
    });

    await assert.rejects(
      () => executeFullRun({ registry, options, deps }),
      (err) => (err.code === "INSUFFICIENT_VALIDATION" && /no prospective validation clusters/.test(err.message))
        || /dataset empty after snapshot guards/.test(err.message),
    );
    assert.equal(registry.listRuns().length, 0);
  } finally {
    config.snapshotIncludeConsumed = previous;
    await store.close();
    await registry.close();
  }
});

test("a snapshot from a pre-training failure does not poison prospective validation on retry", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const paths = { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() };
  const options = { paths };

  const first = pythonRunDeps({
    store,
    lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
    onActivate: () => {},
  });
  first.trainer = {
    ...first.trainer,
    async preflight() {
      return { ok: false, code: "INSUFFICIENT_CORPUS", error: "not enough blocks yet" };
    },
  };

  await assert.rejects(
    executeFullRun({ registry, options, deps: first }),
    (err) => err.code === "INSUFFICIENT_CORPUS",
  );
  assert.equal(registry.listSnapshots().length, 1, "the failed preflight left a snapshot behind");
  assert.equal(registry.listRuns().length, 0, "but no run ever reached training");

  const retry = pythonRunDeps({
    store,
    lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
    onActivate: () => {},
  });
  const out = await executeFullRun({ registry, options, deps: retry });

  assert.equal(out.run.status, "promoted");
  assert.equal(out.run.partition.exposure.validationExposureMode, "prospective-only");
  await store.close();
  await registry.close();
});


test("python-mode lifecycle: a historically exposed fresh backlog does not starve prospective validation", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await ArticleStore.open(tmp());
  try {
    const oldIds = [];
    for (let i = 0; i < 4; i += 1) {
      const a = await store.ingestArticle({
        text: `Historical backlog article ${i} with enough prose to fill the oldest rows.`,
        domain: "reasoning",
      });
      await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
      oldIds.push(a.articleId);
    }
    await store.recordTrainingContribution({
      runId: "run_old",
      decision: "rejected",
      freshArticleIds: oldIds,
    });

    const newIds = [];
    for (let i = 0; i < 4; i += 1) {
      const a = await store.ingestArticle({
        text: `Prospective article ${i} with enough prose to form a new holdout.`,
        domain: "reasoning",
      });
      await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
      newIds.push(a.articleId);
    }

    const out = await executeFullRun({
      registry,
      options: { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() }, snapshotLimit: 4 },
      deps: pythonRunDeps({
        store,
        lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
        onActivate: () => {},
      }),
    });

    assert.equal(out.run.status, "promoted");
    const snapshot = registry.listSnapshots().at(-1);
    assert.ok(snapshot.validationArticleIds.length >= 1, "a prospective holdout was selected");
    assert.equal(snapshot.partition.exposure.validationExposureMode, "prospective-only");
    const selected = new Set(snapshot.articleIds);
    for (const id of newIds) assert.ok(selected.has(id), "the unexposed delta and holdout were collected");
    for (const id of oldIds) assert.equal(selected.has(id), false, "the exposed backlog did not crowd out the delta");
  } finally {
    await store.close();
    await registry.close();
  }
});

test("python lifecycle rejects legacy and non-prospective validation configuration", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const deps = pythonRunDeps({
    store,
    lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
    onActivate: () => {},
  });
  await assert.rejects(
    () => executeFullRun({ registry, options: { ...options, validationPolicy: "legacy-tail-split" }, deps }),
    (err) => err.code === "INVALID_VALIDATION_POLICY",
  );
  await assert.rejects(
    () => executeFullRun({
      registry,
      options: { ...options, validationPolicy: "document-source-disjoint", requireProspectiveValidation: false },
      deps,
    }),
    (err) => err.code === "PROSPECTIVE_VALIDATION_REQUIRED",
  );
  assert.equal(registry.listRuns().length, 0);
  assert.equal(store.getStats().uniqueConsumed, 0);
  await store.close();
  await registry.close();
});


test("isolated lifecycle provenance smoke: identity, partition, evaluation and generation evidence", async () => {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore();
  const options = {
    paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() },
    candidateIdentity: {
      schema: "sma/candidate-identity@1",
      candidateKey: "candidate-smoke-key",
      trainer: { fingerprint: "trainer-fingerprint" },
      training: { seed: 0 },
      parent: { version: "v001", weightFingerprint: "parent-weight-fingerprint" },
    },
  };
  const deps = stagingRunDeps({
    store,
    lossFor: (v) => ({ version: v, loss: v === "v001" ? 2.0 : 1.4, datasetHash: "EVALSET", ok: true }),
  });
  deps.measureGenerationQuality = async ({ version: v }) => ({
    version: v,
    ok: true,
    aggregate: { meanRep1: 0.75, maxRun: 1, meanRep2: 0.5, meanLength: 4, totalTokens: 4 },
    samples: [{ promptId: "quality-v1-01", prompt: "p", text: "hello world", tokens: 2, rep1: 1, maxRun: 1 }],
    promptCount: 1,
    promptBankVersion: "quality-prompts-v1",
    promptIds: ["quality-v1-01"],
    decoding: { temperature: 0, maxNewTokens: 32, seed: 0 },
    modelFingerprint: "model-fingerprint",
  });

  const out = await executeFullRun({ registry, options, deps });
  assert.equal(out.decision.decision, "promoted");
  assert.equal(out.run.candidateIdentity.candidateKey, "candidate-smoke-key");
  assert.equal(out.run.validationPolicy, "document-source-disjoint");
  assert.ok(out.run.partition?.splitHash);

  const snapshot = registry.listSnapshots()[0];
  assert.equal(snapshot.partition.policyVersion, "document-source-disjoint-v1");
  assert.ok(snapshot.partition.assignmentFile);
  assert.ok(snapshot.partition.splitHash);

  const evidenceFiles = readdirSync(path.join(registry.dir, "evaluations"));
  assert.ok(evidenceFiles.some((file) => file.endsWith(".evidence.json")));
  const candidateEvidenceFile = evidenceFiles.find((file) => file.includes("candidate"));
  assert.ok(candidateEvidenceFile);
  const evidence = JSON.parse(readFileSync(path.join(registry.dir, "evaluations", candidateEvidenceFile), "utf8"));
  assert.equal(evidence.schema, "sma/eval-evidence@1");
  assert.equal(evidence.perDocument.length, 30);
  assert.ok(evidence.comparisonInputs.parent.perDocument.length > 0);
  assert.ok(evidence.paired);
  assert.ok(evidence.bootstrap.bootstrapSeed);

  assert.equal(out.run.generationQuality.promptBankVersion, "quality-prompts-v1");
  assert.equal(out.run.generationQuality.samples.length, 1);

  await store.close();
  await registry.close();
});
