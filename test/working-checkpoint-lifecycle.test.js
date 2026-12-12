import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ArticleStore } from "../src/storage/article-store.js";
import { RegistryStore } from "../src/storage/registry-store.js";
import { approvePendingCandidate, executeFullRun, listPendingCandidates, recoverPendingPromotions, rejectPendingCandidate } from "../src/training/lifecycle.js";
import { decideWorkingAdvancement } from "../src/training/working-guard.js";
import { pythonTrainer } from "../src/training/python-trainer.js";
import { config } from "../src/config.js";

const tmp = () => path.join(mkdtempSync(path.join(tmpdir(), "sma-working-")));

const EVAL_GROUPS = Array.from({ length: 20 }, (_, i) => `https://example.test/source-${i}`);

function evalResult(version, loss, { ok = true } = {}) {
  const perDocument = EVAL_GROUPS.map((group, i) => ({
    articleId: `doc-${i}`,
    group,
    loss,
    tokens: 100,
  }));
  const groups = EVAL_GROUPS.map((group) => ({ group, documents: 1, tokens: 100, loss }));
  return {
    ok,
    version,
    loss,
    datasetHash: "frozen-eval-hash",
    metricSignature: "same-metric",
    evaluationSet: { tokensSeen: 2000, blockCount: 16 },
    perDocument,
    groups,
    error: ok ? null : "synthetic eval failure",
  };
}

async function seededStore(count = 8) {
  const store = await ArticleStore.open(tmp());
  for (let i = 0; i < count; i += 1) {
    const text = `Article ${i}. ` + Array.from({ length: 30 }, (_, j) => `Unique sentence ${i}-${j} discusses topic ${i * 31 + j} with a complete clause.`).join(" ");
    const a = await store.ingestArticle({
      text,
      domain: i % 2 ? "science" : "history",
      sourceUrl: `https://example.test/article-${i}`,
      fetchedContentHash: `fetched-${i}`,
    });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  }
  return store;
}

function fakePythonTrainer({ stableVersion = "v100", startingWorking = null, losses = {}, workingPointer = null } = {}) {
  const calls = {
    publish: [],
    discard: [],
    working: [],
    lastGood: [],
    activate: [],
    trainParents: [],
    trainConfigs: [],
    optimizerChecks: [],
    resolveWorking: 0,
  };
  let working = startingWorking;
  let pointer = workingPointer;
  let next = startingWorking ? Number(String(startingWorking).replace(/^v/, "")) + 1 : 900;
  const versionLosses = { [stableVersion]: 10, ...losses };
  const trainer = {
    kind: "python",
    version: "fake-python",
    async resolveBaseline() {
      return { version: stableVersion, path: `/tmp/${stableVersion}` };
    },
    async resolveVersion(version) {
      return { version, path: `/tmp/${version}` };
    },
    async resolveWorking() {
      calls.resolveWorking += 1;
      return working ? { version: working, path: `/tmp/${working}`, pointer, lastGoodVersion: pointer?.lastGoodVersion ?? null } : null;
    },
    async validateParentOptimizer({ version, requireRngState = false }) {
      calls.optimizerChecks.push({ version, requireRngState });
      return {
        ok: true,
        parentVersion: version,
        optimizerPath: `/tmp/_runs/${version}.train-state.pt`,
        optimizerSha256: `sha-${version}`,
        optimizerSteps: 29,
        localStepsCompleted: 29,
        adamwStepCounter: 2471,
        adamwStepCounterConsistent: true,
        adamwStepCounterValues: [2471],
        stateTensors: 74,
        rngStatePresent: true,
        availableFields: ["optimizer", "rngState"],
        notCarriedFields: ["order", "cursor"],
      };
    },
    async setWorking(version, meta = null) {
      const previous = working;
      working = version;
      pointer = { version, drift: meta?.drift ?? null, lastGoodVersion: previous, ...(meta ?? {}) };
      calls.working.push(version);
      return { version };
    },
    async setWorkingLastGood(version) {
      calls.lastGood.push(version);
      return { version };
    },
    async preflight() {
      return {
        ok: true,
        trainBlockCount: 8,
        blockCount: 8,
        trainTokensSeen: 5000,
        tokensSeen: 6000,
        validationTokensSeen: 1000,
        validationBlockCount: 2,
      };
    },
    async train({ configuration = {} }) {
      const version = `v${next++}`;
      calls.trainParents.push(configuration.parentVersion);
      calls.trainConfigs.push({ ...configuration });
      return {
        version,
        staged: true,
        published: false,
        parentVersion: configuration.parentVersion,
        carryOptimizerFrom: configuration.carryOptimizer ? configuration.parentVersion : null,
        carryRngState: configuration.carryRngState === true,
        rngStatePresent: configuration.carryRngState === true,
        rngStateRestored: configuration.carryRngState === true,
        rngStateUnconfirmed: false,
        rngStateSourceVersion: configuration.carryRngState ? configuration.parentVersion : null,
        rngStateSourceSha256: configuration.carryRngState ? `sha-${configuration.parentVersion}` : null,
        localStepsCompleted: 4,
        adamwStepCounterBefore: 2471,
        adamwStepCounterAfter: 2871,
        adamwStepCounter: 2471,
        adamwStepCounterConsistent: true,
        adamwStepCounterValues: [2471],
        adamwStepCounterValuesAfter: [2871],
        optimizerStateSha256Before: "state-before-v939",
        optimizerStateSha256After: "state-after-v1053",
        finalTrainLoss: 1.0,
        finalValidationLoss: 1.0,
        initialTrainLoss: 1.2,
        initialValidationLoss: 1.2,
        datasetHash: `dataset-${version}`,
        tokensSeen: 5000,
        trainTokensSeen: 4000,
        replayTokensSeen: 1000,
        validationTokensSeen: 1000,
        trainBlockCount: 8,
        validationBlockCount: 2,
        freshDocumentCount: 6,
        replayDocumentCount: 2,
        corpusSplit: { mode: "test" },
        stepsCompleted: 4,
        selectBest: true,
        selectedStep: 3,
        selectedValidationLoss: 1.0,
      };
    },
    async publishCandidate(version) {
      calls.publish.push(version);
      return { published: version };
    },
    async discardCandidate(version) {
      calls.discard.push(version);
      return { discarded: version };
    },
  };
  return {
    trainer,
    calls,
    setLoss(version, loss) {
      versionLosses[version] = loss;
    },
    get working() {
      return working;
    },
    async evaluateLoss({ version }) {
      return evalResult(version, versionLosses[version] ?? 10.04);
    },
  };
}

async function withConfig(patch, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(patch)) {
    previous[key] = config[key];
    config[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) config[key] = value;
  }
}

async function setup({ startingWorking = null } = {}) {
  const registry = await RegistryStore.open(tmp());
  const store = await seededStore(16);
  const options = { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } };
  const fake = fakePythonTrainer({ startingWorking });
  const setActive = async (version) => {
    fake.calls.activate.push(version);
    return { version };
  };
  return { registry, store, options, fake, setActive };
}

const baseConfig = {
  trainValidationPolicy: "document-source-disjoint",
  trainValidationRequireProspective: true,
  trainValBlocks: 1,
  trainSeqLen: 8,
  trainValidationFraction: 0.2,
  trainValidationTargetTokens: 0,
  trainMinValidationTokens: 0,
  trainMinValidationClusters: 1,
  trainReplayPercent: 0,
  snapshotLimit: 8,
  trainUseWorkingCheckpoint: true,
  trainMinUniqueTokens: 0,
  trainMaxSteps: 100,
  trainMinSteps: 0,
  promoteUncertaintyMode: "enforce",
  promoteMinGroups: 20,
  promoteBootstrapSamples: 200,
  promotePerDocument: true,
  workingGuard: { ...config.workingGuard, maxRegressedGroupShare: 1 },
};

test("first run bootstraps working from stable; stable rejects, working accepts", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    fake.setLoss("v900", 10.04);
    const out = await executeFullRun({
      registry,
      options,
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });

    assert.equal(out.decision.decision, "rejected", "stable gate must reject a regressing candidate");
    assert.equal(fake.calls.activate.length, 0, "active pointer must not move");
    assert.equal(fake.calls.working.length, 1, "working pointer must advance");
    assert.equal(fake.working, out.run.workingVersion);
    assert.equal(out.run.workingAdvanced, true);
    assert.equal(out.run.workingDecision, "accepted");
    assert.ok(fake.calls.publish.includes(out.run.workingVersion));
    assert.equal(store.getStats().uniqueConsumed, 7, "working-accepted batch is presented/consumed (one validation row reserved)");
    assert.equal(store.listContributions()[0].workingDecision, "accepted");
    assert.equal(store.listContributions()[0].checkpointRole, "working");
    await store.close();
    await registry.close();
  });
});

test("second run trains from the working pointer, not the stable active model", async () => {
  const pythonStore = tmp();
  await withConfig({ ...baseConfig, pythonStore }, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    fake.setLoss("v900", 10.04);
    const first = await executeFullRun({
      registry,
      options,
      deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, evalSeed: async () => [
        { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
        { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
      ] },
    });
    const workingAfterFirst = first.run.workingVersion;
    mkdirSync(path.join(pythonStore, "_runs"), { recursive: true });
    writeFileSync(path.join(pythonStore, "_runs", `${workingAfterFirst}.train-state.pt`), "test-working-state");
    fake.setLoss("v901", 10.02);
    fake.setLoss(workingAfterFirst, 10.04);
    const second = await executeFullRun({
      registry,
      options: { ...options, paths: { ...options.paths, evaluation: tmp() } },
      deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, evalSeed: async () => [
        { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
        { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
      ] },
    });
    assert.equal(fake.calls.trainParents.at(-1), workingAfterFirst, "training parent is the working checkpoint");
    assert.equal(second.run.parentSelection, "working");
    assert.equal(second.run.optimizerCarryMode, "working-parent");
    assert.equal(fake.calls.trainConfigs.at(-1).carryOptimizer, true);
    assert.equal(fake.calls.trainConfigs.at(-1).carryRngState, true, "working intervals must carry RNG state too");
    assert.deepEqual(second.run.optimizerCarry.carriedFields, ["optimizer", "rngState"]);
    assert.equal(second.run.optimizerCarry.rngStateRequested, true);
    assert.equal(second.run.optimizerCarry.rngStatePresent, true);
    assert.equal(second.run.optimizerCarry.rngStateRestored, true);
    assert.equal(second.run.optimizerCarry.rngStateUnconfirmed, false);
    assert.equal(second.run.workingVersion, "v901");
    assert.equal(fake.working, "v901");
    await store.close();
    await registry.close();
  });
});

test("working carry prefers an explicitly approved fresh state sidecar", async () => {
  const pythonStore = tmp();
  await withConfig({ ...baseConfig, pythonStore }, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v939" });
    mkdirSync(path.join(pythonStore, "_runs"), { recursive: true });
    writeFileSync(path.join(pythonStore, "_runs", "v939.fresh.train-state.pt"), "approved-fresh-state");
    fake.setLoss("v939", 10.0);
    fake.setLoss("v901", 9.99);
    const out = await executeFullRun({
      registry,
      options,
      deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, evalSeed: async () => [
        { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
        { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
      ] },
    });
    assert.equal(out.run.parentSelection, "working");
    assert.equal(out.run.optimizerCarryMode, "working-parent");
    assert.equal(out.run.optimizerCarry.sourcePath, path.join(pythonStore, "_runs", "v939.fresh.train-state.pt"));
    assert.equal(out.run.optimizerCarry.sourceFresh, true);
    assert.equal(fake.calls.trainConfigs.at(-1).carryOptimizer, true);
    assert.equal(fake.calls.trainConfigs.at(-1).carryRngState, true);
    await store.close();
    await registry.close();
  });
});

test("working carry reset for an unsafe parent is visible in run provenance", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1051", 10.0);
    fake.setLoss("v1052", 10.01);
    const inner = fake.trainer.train;
    fake.trainer.train = async (args) => ({
      ...(await inner(args)),
      optimizerMode: "reset-no-parent-state",
      carryOptimizerFrom: null,
      carryRngState: false,
      rngStatePresent: false,
      rngStateRestored: false,
      carryStateResetReason: "legacy checkpoint publishes selected step 7 but stores optimizer/RNG state at step 29",
    });
    const out = await executeFullRun({
      registry,
      options,
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.equal(out.run.optimizerCarryMode, "reset-no-parent-state");
    assert.equal(out.run.optimizerParentVersion, null);
    assert.equal(out.run.optimizerCarry.mode, "reset-no-parent-state");
    assert.deepEqual(out.run.optimizerCarry.carriedFields, []);
    assert.equal(out.run.optimizerCarry.carryStateResetReason.includes("legacy checkpoint"), true);
    assert.equal(out.run.optimizerCarry.rngStateRequested, false);
    const manifest = JSON.parse(readFileSync(path.join(options.paths.snapshots, `${out.run.runId}-manifest.json`), "utf8"));
    assert.equal(manifest.optimizerCarryMode, "reset-no-parent-state");
    assert.equal(manifest.optimizerCarry.carryStateResetReason, out.run.optimizerCarry.carryStateResetReason);
    await store.close();
    await registry.close();
  });
});

test("explicit stable parent carries optimizer state from that same parent, not the working pointer", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v939", 10.0);
    fake.setLoss("v900", 10.01);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v939", carryOptimizerFromParent: true, strictFreshOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });

    assert.equal(out.run.parentSelection, "explicit-carry");
    assert.equal(out.run.workingParentVersion, "v939");
    assert.equal(out.run.optimizerParentVersion, "v939");
    assert.equal(out.run.optimizerCarryMode, "explicit-parent");
    assert.equal(out.run.optimizerCarry.required, true);
    assert.equal(out.run.optimizerCarry.sourceVersion, "v939");
    assert.equal(out.run.optimizerCarry.sourcePath, "/tmp/_runs/v939.train-state.pt");
    assert.equal(out.run.optimizerCarry.sourceSha256, "sha-v939");
    assert.deepEqual(out.run.optimizerCarry.carriedFields, ["optimizer", "rngState"]);
    assert.equal(out.run.optimizerCarry.rngStateRequested, true);
    assert.equal(out.run.optimizerCarry.rngStatePresent, true);
    assert.equal(out.run.optimizerCarry.rngStateRestored, true);
    assert.equal(out.run.optimizerCarry.rngStateUnconfirmed, false);
    assert.equal(out.run.optimizerCarry.rngStateSourceVersion, "v939");
    assert.equal(out.run.optimizerCarry.localStepsCompleted, 4);
    assert.equal(out.run.optimizerCarry.adamwStepCounterBefore, 2471);
    assert.equal(out.run.optimizerCarry.adamwStepCounterAfter, 2871);
    assert.equal(out.run.optimizerCarry.adamwStepCounter, 2871);
    assert.deepEqual(out.run.optimizerCarry.adamwStepCounterValues, [2871]);
    assert.equal(out.run.optimizerCarry.optimizerStateSha256After, "state-after-v1053");
    assert.equal(out.run.optimizerStepSemantics.adamwStepCounter, 2871);
    assert.deepEqual(fake.calls.optimizerChecks, [{ version: "v939", requireRngState: true }], "only the selected stable parent is inspected with RNG validation");
    assert.equal(fake.calls.resolveWorking, 0, "explicit parent must not consult the working pointer");
    assert.equal(fake.calls.working.length, 0, "no pointer movement");
    assert.equal(fake.calls.activate.length, 0, "no promotion in this test");
    assert.equal(fake.working, "v1051", "working checkpoint is preserved");
    const configuration = fake.calls.trainConfigs.at(-1);
    assert.equal(configuration.parentVersion, "v939");
    assert.equal(configuration.carryOptimizer, true);
    assert.equal(configuration.requireParentOptimizer, true);
    assert.equal(configuration.carryRngState, true);
    assert.equal(config.trainReplayPercent, 0);
    await store.close();
    await registry.close();
  });
});

test("explicit stable-parent optimizer carry fails closed before snapshot creation", async () => {
  await withConfig(baseConfig, async () => {
    for (const [code, message] of [
      ["OPTIMIZER_STATE_MISSING", "optimizer state is missing"],
      ["OPTIMIZER_STATE_CORRUPT", "optimizer state is corrupt"],
      ["OPTIMIZER_STATE_INCOMPATIBLE", "optimizer shape is incompatible"],
      ["RNG_STATE_INVALID", "RNG state is corrupt"],
    ]) {
      const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
      fake.trainer.validateParentOptimizer = async () => {
        const err = new Error(message);
        err.code = code;
        throw err;
      };
      await assert.rejects(
        executeFullRun({
          registry,
          options: { ...options, parentVersion: "v939", carryOptimizerFromParent: true },
          deps: {
            store,
            trainer: fake.trainer,
            evaluateLoss: fake.evaluateLoss,
            setActive,
            evalSeed: async () => [{ promptId: "q1", prompt: "Question one?", completion: "A complete answer." }],
          },
        }),
        (err) => err.code === code,
      );
      assert.equal(readdirSync(options.paths.snapshots).length, 0, `${code} must not create a snapshot`);
      assert.equal(registry.listRuns().length, 0, `${code} must not create a run`);
      assert.equal(fake.calls.trainParents.length, 0, `${code} must not train`);
      assert.equal(fake.calls.resolveWorking, 0, `${code} must not consult working`);
      await store.close();
      await registry.close();
    }
  });
});

test("failed RNG restoration is recorded as failed and unconfirmed", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.trainer.train = async () => {
      const err = new Error("RNG state is corrupt");
      err.code = "RNG_STATE_INVALID";
      err.rngStatePresent = true;
      err.rngStateRestored = false;
      err.rngStateSourceVersion = "v939";
      err.rngStateSourceSha256 = "sha-v939-rng";
      throw err;
    };
    await assert.rejects(
      executeFullRun({
        registry,
        options: { ...options, parentVersion: "v939", carryOptimizerFromParent: true },
        deps: {
          store,
          trainer: fake.trainer,
          evaluateLoss: fake.evaluateLoss,
          setActive,
          evalSeed: async () => [{ promptId: "q1", prompt: "Question one?", completion: "A complete answer." }],
        },
      }),
      (err) => err.code === "RNG_STATE_INVALID",
    );
    const manifest = JSON.parse(readFileSync(path.join(options.paths.snapshots, "run-1-manifest.json"), "utf8"));
    assert.equal(manifest.status, "failed");
    assert.equal(manifest.optimizerCarry.rngStateRestored, false);
    assert.equal(manifest.optimizerCarry.rngStateUnconfirmed, true);
    assert.equal(manifest.optimizerCarry.rngStateSourceVersion, "v939");
    assert.equal(manifest.optimizerCarry.rngStateSourceSha256, "sha-v939-rng");
    await store.close();
    await registry.close();
  });
});

test("explicit parent without carry retains its existing no-carry behaviour", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v939", 10.0);
    fake.setLoss("v900", 10.01);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v939" },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.equal(out.run.parentSelection, "explicit");
    assert.equal(out.run.workingParentVersion, "v939");
    assert.equal(out.run.optimizerParentVersion, null);
    assert.equal(out.run.optimizerCarryMode, "none");
    assert.equal(out.run.optimizerCarry, null);
    assert.deepEqual(fake.calls.optimizerChecks, []);
    assert.equal(fake.calls.resolveWorking, 0);
    const configuration = fake.calls.trainConfigs.at(-1);
    assert.equal(configuration.carryOptimizer, false);
    assert.equal(configuration.requireParentOptimizer, false);
    assert.equal(configuration.carryRngState, false);
    await store.close();
    await registry.close();
  });
});

test("working parent without optimizer state keeps the reset fallback and does not request RNG", async () => {
  await withConfig({ ...baseConfig, pythonStore: tmp() }, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v900" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v900", 10.0);
    fake.setLoss("v901", 10.01);
    const out = await executeFullRun({
      registry,
      options,
      deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, evalSeed: async () => [
        { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
        { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
      ] },
    });
    const configuration = fake.calls.trainConfigs.at(-1);
    assert.equal(configuration.carryOptimizer, true);
    assert.equal(configuration.carryRngState, false, "missing working state must not turn the reset fallback into a hard failure");
    assert.deepEqual(out.run.optimizerCarry.carriedFields, ["optimizer"]);
    assert.equal(out.run.optimizerCarry.rngStateRequested, false);
    await store.close();
    await registry.close();
  });
});

test("working guard rejection leaves the working pointer and replay opportunity intact", async () => {
  await withConfig({ ...baseConfig, workingGuard: { ...config.workingGuard, maxRegressionNats: -1 } }, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v900" });
    fake.setLoss("v900", 10.0);
    fake.setLoss("v901", 10.2);
    const out = await executeFullRun({
      registry,
      options,
      deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, evalSeed: async () => [
        { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
        { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
      ] },
    });
    assert.equal(out.decision.decision, "rejected");
    assert.equal(out.run.workingDecision, "rejected");
    assert.equal(fake.working, "v900", "working pointer unchanged");
    assert.ok(fake.calls.discard.includes("v901"), "staged candidate discarded");
    assert.equal(store.getStats().uniqueConsumed, 0, "batch not consumed");
    assert.equal(store.getStats().deferredFresh, 7, "batch deferred for replay/retry (one validation row reserved)");
    assert.equal(fake.calls.activate.length, 0);
    await store.close();
    await registry.close();
  });
});

test("working guard accepts a localized regression but blocks cumulative drift", () => {
  const stable = { ok: true, version: "stable", loss: 10, perDocument: [], groups: EVAL_GROUPS.map((group) => ({ group, tokens: 200, loss: 10 })) };
  const parent = { ok: true, version: "w1", loss: 10.2, perDocument: [], groups: EVAL_GROUPS.map((group) => ({ group, tokens: 200, loss: 10.2 })) };
  const candidate = { ok: true, version: "w2", loss: 10.26, perDocument: [], groups: EVAL_GROUPS.map((group) => ({ group, tokens: 200, loss: 10.26 })) };
  const accepted = decideWorkingAdvancement({ parent, candidate: { ...candidate, loss: 10.21, groups: parent.groups.map((g) => ({ ...g, loss: 10.21 })) }, stable, thresholds: { maxRegressionNats: 0.05, maxGroupRegressionNats: 0.15, maxDriftNats: 0.25, minGroupTokens: 100, maxRegressedGroupShare: 1, minGroups: 5 } });
  assert.equal(accepted.decision, "accepted");
  const rejected = decideWorkingAdvancement({ parent, candidate, stable, thresholds: { maxRegressionNats: 0.5, maxGroupRegressionNats: 0.5, maxDriftNats: 0.25, minGroupTokens: 100, maxRegressedGroupShare: 1, minGroups: 5 } });
  assert.equal(rejected.decision, "rejected");
  assert.match(rejected.reason, /drift|above the stable baseline/i);
});

test("cumulative drift above the budget rolls the working parent back to last-known-good", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v900" });
    // Recreate the fake with an explicit drifted pointer.
    const drifted = fakePythonTrainer({
      startingWorking: "v900",
      workingPointer: { version: "v900", drift: 0.9, lastGoodVersion: "v389" },
    });
    drifted.setLoss("v389", 10);
    drifted.setLoss("v901", 10.01);
    const out = await executeFullRun({
      registry,
      options,
      deps: {
        store,
        trainer: drifted.trainer,
        evaluateLoss: drifted.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.equal(out.run.parentSelection, "working-rollback-last-good");
    assert.equal(out.run.workingRollback.from, "v900");
    assert.equal(out.run.workingRollback.to, "v389");
    assert.equal(drifted.calls.working[0], "v389", "working pointer is first restored to last-good");
    assert.equal(drifted.calls.trainParents.at(-1), "v389", "training uses the restored parent");
    await store.close();
    await registry.close();
  });
});

test("recovery: a working-advanced manifest is re-driven without moving active", async () => {
  const dir = tmp();
  const manifest = {
    runId: "run-working",
    status: "rejected",
    decision: "rejected",
    consumed: false,
    published: true,
    workingAdvanced: true,
    workingVersion: "v777",
    workingLastGoodVersion: "v100",
    freshArticleIds: ["a1", "a2"],
    workingMeta: { guardDecision: "accepted" },
  };
  await import("node:fs/promises").then(({ mkdir, writeFile }) => mkdir(dir, { recursive: true }).then(() => writeFile(path.join(dir, "run-working-manifest.json"), JSON.stringify(manifest, null, 2))));
  const registry = await RegistryStore.open(tmp());
  const calls = { consume: [], working: [], lastGood: [], activate: [] };
  const trainer = {
    async publishCandidate() { return { published: true }; },
    async setWorking(v) { calls.working.push(v); return { version: v }; },
    async setWorkingLastGood(v) { calls.lastGood.push(v); return { version: v }; },
  };
  const store = {
    async markConsumed(ids) { calls.consume.push(ids); return { consumed: ids, skipped: [] }; },
    async deferArticles() { throw new Error("must not defer a working-accepted batch"); },
  };
  const recovered = await recoverPendingPromotions({
    registry,
    store,
    trainer,
    setActive: async (v) => { calls.activate.push(v); return { version: v }; },
    options: { paths: { snapshots: dir, models: tmp() } },
    logger: { error() {}, log() {} },
  });
  assert.deepEqual(recovered, [{ runId: "run-working", decision: "rejected", workingAdvanced: true }]);
  assert.deepEqual(calls.consume, [["a1", "a2"]]);
  assert.deepEqual(calls.working, ["v777"]);
  assert.deepEqual(calls.activate, [], "stable active pointer must not move");
  await registry.close();
});

test("evaluation-only run stages a pending candidate without promotion or consumption", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: {
        ...options,
        parentVersion: "v1051",
        carryOptimizerFromParent: true,
        evaluationOnly: true,
      },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });

    assert.equal(out.run.status, "pending-decision");
    assert.equal(out.run.promotionStatus, "pending-approval");
    assert.equal(out.run.activatedVersion, null);
    assert.equal(out.run.workingAdvanced, false);
    assert.equal(fake.calls.publish.length, 0, "candidate must remain staged");
    assert.equal(fake.calls.activate.length, 0, "active pointer must not move");
    assert.equal(fake.calls.working.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0, "fresh articles must remain unconsumed");
    assert.equal(store.listContributions().length, 0, "pending candidate is not recorded as promoted");
    assert.ok(out.pendingDecisionHash);

    const pending = await listPendingCandidates({ dir: options.paths.snapshots });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].runId, out.run.runId);
    assert.equal(pending[0].pendingCandidate.candidateVersion, out.run.runLinkage.pythonVersion);
    assert.equal(pending[0].pendingCandidate.parentVersion, "v1051");
    assert.equal(pending[0].pendingCandidate.freshArticleIds.length > 0, true);
    assert.equal(pending[0].published, false);
    assert.equal(pending[0].activated, false);
    assert.equal(pending[0].consumed, false);

    const recovered = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options,
      logger: { error() {}, log() {} },
    });
    assert.deepEqual(recovered, [], "generic recovery must not auto-promote a pending candidate");
    assert.equal(fake.calls.publish.length, 0);
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);

    await assert.rejects(
      executeFullRun({
        registry,
        options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true },
        deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, evalSeed: async () => [] },
      }),
      /evaluation-only candidate|PENDING_CANDIDATE_APPROVAL_REQUIRED|pending explicit approval/,
      "a pending candidate must block another training run",
    );

    await store.close();
    await registry.close();
  });
});

test("explicit approval validates identity, uses promotion safeguards and is idempotent", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const runOptions = {
      ...options,
      parentVersion: "v1051",
      carryOptimizerFromParent: true,
      evaluationOnly: true,
    };
    const out = await executeFullRun({
      registry,
      options: runOptions,
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const expected = {
      pendingDecisionHash: out.pendingDecisionHash,
      candidateVersion: pending.pendingCandidate.candidateVersion,
      parentVersion: "v1051",
      datasetId: pending.pendingCandidate.datasetId,
      evaluationSetHash: pending.pendingCandidate.evaluationSetHash,
    };

    assert.equal(await registry.acquireRunLock(config.runLockStaleMs), true);
    await assert.rejects(
      approvePendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        options,
        setActive,
        logger: { error() {}, log() {} },
      }),
      /RUN.lock|another training|approval operation/i,
    );
    registry.releaseRunLock();
    assert.equal(fake.calls.publish.length, 0, "contended approval must not publish");
    assert.equal(fake.calls.activate.length, 0, "contended approval must not activate");
    assert.equal(store.getStats().uniqueConsumed, 0, "contended approval must not consume");

    await assert.rejects(
      approvePendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected: { ...expected, pendingDecisionHash: "stale" },
        options,
        setActive,
        logger: { error() {}, log() {} },
      }),
      /fingerprint|stale/i,
    );
    assert.equal(fake.calls.publish.length, 0, "stale approval must not publish");
    assert.equal(fake.calls.activate.length, 0, "stale approval must not activate");
    assert.equal(store.getStats().uniqueConsumed, 0, "stale approval must not consume");

    // Simulate restart: reopen both durable stores before approval.
    const registryDir = registry.dir;
    const storeDir = store.dir;
    await store.close();
    await registry.close();
    const registry2 = await RegistryStore.open(registryDir);
    const store2 = await ArticleStore.open(storeDir);
    const approved = await approvePendingCandidate({
      registry: registry2,
      store: store2,
      trainer: fake.trainer,
      runId: out.run.runId,
      expected,
      options,
      setActive,
      logger: { error() {}, log() {} },
    });
    assert.equal(approved.approved, true);
    assert.equal(fake.calls.publish.filter((v) => v === pending.pendingCandidate.candidateVersion).length, 1);
    assert.deepEqual(fake.calls.activate, [pending.pendingCandidate.candidateVersion]);
    assert.ok(store2.getStats().uniqueConsumed > 0);
    const run = registry2.getRun(out.run.runId);
    assert.equal(run.status, "promoted");
    assert.equal(run.activatedVersion, pending.pendingCandidate.candidateVersion);
    const after = JSON.parse(await readFileSync(pending.manifestPath, "utf8"));
    assert.equal(after.consumed, true);
    assert.equal(after.settled, true);
    assert.equal(after.activated, true);
    assert.equal(await listPendingCandidates({ dir: options.paths.snapshots }).then((p) => p.length), 0);

    const publishCount = fake.calls.publish.length;
    const activateCount = fake.calls.activate.length;
    const consumed = store2.getStats().uniqueConsumed;
    const again = await approvePendingCandidate({
      registry: registry2,
      store: store2,
      trainer: fake.trainer,
      runId: out.run.runId,
      expected,
      options,
      setActive,
      logger: { error() {}, log() {} },
    });
    assert.equal(again.alreadyCommitted, true);
    assert.equal(fake.calls.publish.length, publishCount);
    assert.equal(fake.calls.activate.length, activateCount);
    assert.equal(store2.getStats().uniqueConsumed, consumed);
    assert.equal(again.manifest.pendingCandidate.candidateVersion, pending.pendingCandidate.candidateVersion);

    await store2.close();
    await registry2.close();
  });
});

test("explicit rejection discards the candidate, defers data and never activates", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    fake.setLoss("v900", 10.04);
    const out = await executeFullRun({
      registry,
      options: { ...options, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    assert.equal(pending.pendingCandidate.kind, "advance-working");
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    const rejected = await rejectPendingCandidate({
      registry,
      store,
      trainer: fake.trainer,
      runId: out.run.runId,
      expected,
      reason: "operator rejected controlled evaluation candidate",
      options,
      logger: { error() {}, log() {} },
    });
    assert.equal(rejected.rejected, true);
    assert.ok(fake.calls.discard.includes(pending.pendingCandidate.candidateVersion));
    assert.equal(fake.calls.publish.length, 0);
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);
    assert.ok(store.getStats().deferredFresh > 0);
    assert.equal(registry.getRun(out.run.runId).status, "rejected");
    const after = JSON.parse(await readFileSync(pending.manifestPath, "utf8"));
    assert.equal(after.consumed, false);
    assert.equal(after.activated, false);
    assert.equal(after.settled, true);
    assert.equal(await listPendingCandidates({ dir: options.paths.snapshots }).then((p) => p.length), 0);
    const contribution = store.listContributions().at(-1);
    assert.equal(contribution.decision, "rejected");
    assert.equal(contribution.workingVersion ?? null, null);
    assert.equal(contribution.workingDecision ?? null, null);
    assert.equal(contribution.checkpointRole ?? null, null);
    await store.close();
    await registry.close();
  });
});

test("evaluation-only pending run leaves active.json byte-identical", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const activePath = path.join(options.paths.models, "active.json");
    writeFileSync(activePath, JSON.stringify({ version: "v100", marker: "must-not-change" }, null, 2) + "\n");
    const before = readFileSync(activePath);
    const setActive = async (version) => {
      fake.calls.activate.push(version);
      writeFileSync(activePath, JSON.stringify({ version, marker: "changed" }, null, 2) + "\n");
      return { version };
    };

    const out = await executeFullRun({
      registry,
      options: {
        ...options,
        parentVersion: "v1051",
        carryOptimizerFromParent: true,
        evaluationOnly: true,
      },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });

    assert.equal(out.run.status, "pending-decision");
    assert.deepEqual(readFileSync(activePath), before, "active.json must remain byte-identical");
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);
    await store.close();
    await registry.close();
  });
});

test("subject-balanced selection refuses a partial shortfall even when every subject is present", async () => {
  await withConfig({
    ...baseConfig,
    snapshotLimit: 100,
    trainSubjectBalanceEnabled: true,
    trainSubjectBalanceTargetDocuments: 40,
    trainSubjectBalanceStrict: true,
    trainSubjectBalanceMix: "general:35,history:17.5,science:15,technology:20,society:5,arts:7.5",
  }, async () => {
    const registry = await RegistryStore.open(tmp());
    const store = await ArticleStore.open(tmp());
    const counts = { general: 20, history: 1, science: 10, technology: 10, society: 3, arts: 4 };
    let n = 0;
    for (const [domain, count] of Object.entries(counts)) {
      for (let i = 0; i < count; i += 1) {
        const text = `Article ${n}. ` + Array.from({ length: 20 }, (_, j) => `Unique ${domain} sentence ${n}-${j} discusses topic ${n * 31 + j} with a complete clause.`).join(" ");
        const a = await store.ingestArticle({
          text,
          domain,
          sourceUrl: `https://example.test/${domain}-${i}-${n}`,
          fetchedContentHash: `fetched-${domain}-${i}-${n}`,
        });
        await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
        n += 1;
      }
    }
    const fake = fakePythonTrainer({});
    const setActive = async (version) => ({ version });
    await assert.rejects(
      executeFullRun({
        registry,
        options: { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } },
        deps: {
          store,
          trainer: fake.trainer,
          evaluateLoss: fake.evaluateLoss,
          setActive,
          evalSeed: async () => [
            { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
            { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
          ],
        },
      }),
      (err) => err?.code === "INSUFFICIENT_SUBJECT_BALANCE" && err.missingSubjects?.includes("history"),
    );
    await store.close();
    await registry.close();
  });
});

test("subject-balanced selection refuses a short subject mix before creating a run", async () => {
  await withConfig({
    ...baseConfig,
    trainSubjectBalanceEnabled: true,
    trainSubjectBalanceTargetDocuments: 40,
    trainSubjectBalanceStrict: true,
    trainSubjectBalanceMix: "general:35,history:17.5,science:15,technology:20,society:5,arts:7.5",
  }, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    await assert.rejects(
      executeFullRun({
        registry,
        options,
        deps: {
          store,
          trainer: fake.trainer,
          evaluateLoss: fake.evaluateLoss,
          setActive,
          evalSeed: async () => [
            { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
            { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
          ],
        },
      }),
      (err) => err?.code === "INSUFFICIENT_SUBJECT_BALANCE" && err.missingSubjects?.length > 0,
    );
    await store.close();
    await registry.close();
  });
});

test("evaluation-only working bootstrap requires explicit approval before advancing working", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    fake.setLoss("v900", 10.04);
    const out = await executeFullRun({
      registry,
      options: { ...options, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.equal(out.run.status, "pending-decision");
    assert.equal(out.pendingCandidate.kind, "advance-working");
    assert.equal(fake.calls.publish.length, 0);
    assert.equal(fake.calls.working.length, 0);
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);

    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const approved = await approvePendingCandidate({
      registry,
      store,
      trainer: fake.trainer,
      runId: out.run.runId,
      expected: { pendingDecisionHash: out.pendingDecisionHash },
      options,
      setActive,
      logger: { error() {}, log() {} },
    });
    assert.equal(approved.approved, true);
    assert.equal(fake.calls.activate.length, 0, "working approval must not move active");
    assert.equal(fake.calls.working.includes(pending.pendingCandidate.candidateVersion), true);
    assert.equal(fake.calls.lastGood.includes("v100"), true);
    assert.ok(store.getStats().uniqueConsumed > 0);
    const run = registry.getRun(out.run.runId);
    assert.equal(run.status, "rejected");
    assert.equal(run.workingAdvanced, true);
    assert.equal(run.activatedVersion, null);
    await store.close();
    await registry.close();
  });
});

test("promotion-scoped evaluation-only lets the working guard advance without a pending decision", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1051", 10.0);
    fake.setLoss("v1052", 10.01);
    const out = await executeFullRun({
      registry,
      options: {
        ...options,
        evaluationOnly: true,
        evaluationOnlyScope: "promotion",
      },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.notEqual(out.decision.decision, "promoted");
    assert.equal(out.run.workingDecision, "accepted");
    assert.equal(out.pendingCandidate, null);
    assert.equal(await listPendingCandidates({ dir: options.paths.snapshots }).then((p) => p.length), 0);
    assert.equal(fake.calls.working.includes("v1052"), true);
    assert.equal(fake.calls.activate.length, 0, "working advancement must not move active");
    assert.ok(store.getStats().uniqueConsumed > 0);
    assert.equal(out.run.workingAdvanced, true);
    const manifest = JSON.parse(readFileSync(path.join(options.paths.snapshots, `${out.run.runId}-manifest.json`), "utf8"));
    assert.equal(manifest.evaluationOnly, true);
    assert.equal(manifest.evaluationOnlyScope, "promotion");
    assert.equal(manifest.settled, true);
    const secondSweep = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options,
      logger: { error() {}, log() {}, warn() {} },
      ignoreLiveLock: true,
    });
    assert.deepEqual(secondSweep, [], "a cleanly completed working run must not be re-closed on restart");
    await store.close();
    await registry.close();
  });
});

test("promotion-scoped working advancement recovers a failure before consumption commit", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1051", 10.0);
    fake.setLoss("v1052", 10.01);
    let consumptionAttempts = 0;
    const markConsumed = async (ids, runId, meta = {}) => {
      consumptionAttempts += 1;
      if (consumptionAttempts === 1) throw new Error("injected consumption failure");
      return store.markConsumed(ids, { runId, ...meta });
    };
    const out = await executeFullRun({
      registry,
      options: { ...options, evaluationOnly: true, evaluationOnlyScope: "promotion" },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        markConsumed,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.notEqual(out.decision.decision, "promoted");
    assert.equal(out.pendingCandidate, null);
    assert.equal(consumptionAttempts, 2, "the idempotent consumption tail must be retried once");
    assert.equal(fake.calls.working.includes("v1052"), true);
    assert.ok(store.getStats().uniqueConsumed > 0);
    const manifest = JSON.parse(readFileSync(path.join(options.paths.snapshots, `${out.run.runId}-manifest.json`), "utf8"));
    assert.equal(manifest.consumed, true);
    assert.equal(manifest.workingAdvanced, true);
    assert.equal(manifest.settled, true);
    const run = registry.getRun(out.run.runId);
    assert.equal(run.status, out.decision.decision);
    assert.equal(run.workingAdvanced, true);
    assert.equal(run.evaluationOnly, true);
    await store.close();
    await registry.close();
  });
});

test("restart recovery completes a promotion-scoped working advancement before consumption", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1051", 10.0);
    fake.setLoss("v1052", 10.01);
    const evalSeed = async () => [
      { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
      { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
    ];
    const failingMarkConsumed = async () => { throw new Error("injected durable consumption outage"); };
    await assert.rejects(
      executeFullRun({
        registry,
        options: { ...options, evaluationOnly: true, evaluationOnlyScope: "promotion" },
        deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, markConsumed: failingMarkConsumed, evalSeed },
      }),
      /injected durable consumption outage/,
    );
    const [pendingManifest] = readdirSync(options.paths.snapshots).filter((f) => f.endsWith("-manifest.json"));
    const before = JSON.parse(readFileSync(path.join(options.paths.snapshots, pendingManifest), "utf8"));
    assert.equal(before.evaluationOnly, true);
    assert.equal(before.workingAdvanced, true);
    assert.equal(before.consumed, false);
    assert.equal(fake.calls.working.includes("v1052"), true);

    const recovered = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options: {
        ...options,
        markConsumed: async (ids, runId, meta = {}) => store.markConsumed(ids, { runId, ...meta }),
      },
      logger: { error() {}, log() {}, warn() {} },
      ignoreLiveLock: true,
    });
    assert.deepEqual(recovered, [{ runId: before.runId, decision: before.decision, workingAdvanced: true, evaluationOnly: true }]);
    const after = JSON.parse(readFileSync(path.join(options.paths.snapshots, pendingManifest), "utf8"));
    assert.equal(after.consumed, true);
    assert.equal(after.workingAdvanced, true);
    assert.equal(after.settled, true);
    const run = registry.getRun(before.runId);
    assert.equal(run.status, before.decision);
    assert.equal(run.workingAdvanced, true);
    assert.ok(store.getStats().uniqueConsumed > 0);
    await store.close();
    await registry.close();
  });
});

test("restart recovery closes a promotion-scoped working run committed before run close", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1051", 10.0);
    fake.setLoss("v1052", 10.01);
    const evalSeed = async () => [
      { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
      { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
    ];
    const out = await executeFullRun({
      registry,
      options: { ...options, evaluationOnly: true, evaluationOnlyScope: "promotion" },
      deps: { store, trainer: fake.trainer, evaluateLoss: fake.evaluateLoss, setActive, evalSeed },
    });
    const manifestPath = path.join(options.paths.snapshots, `${out.run.runId}-manifest.json`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.consumed, true);
    assert.equal(manifest.workingAdvanced, true);
    // Simulate a hard process death after consumption commit but before run close.
    manifest.settled = false;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    await registry.runEvent(out.run.runId, { status: "running", note: "simulated post-consumption crash" });

    const recovered = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options,
      logger: { error() {}, log() {}, warn() {} },
      ignoreLiveLock: true,
    });
    assert.deepEqual(recovered, [{ runId: out.run.runId, decision: manifest.decision, workingAdvanced: true, evaluationOnly: true }]);
    const after = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(after.consumed, true);
    assert.equal(after.settled, true);
    const run = registry.getRun(out.run.runId);
    assert.equal(run.status, manifest.decision);
    assert.equal(run.workingAdvanced, true);
    await store.close();
    await registry.close();
  });
});

test("evaluation-only rejection is non-pending and preserves non-consumption provenance", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 10.2);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.equal(out.decision.decision, "rejected");
    assert.equal(out.run.status, "rejected");
    assert.equal(out.pendingCandidate, null);
    assert.equal(await listPendingCandidates({ dir: options.paths.snapshots }).then((p) => p.length), 0);
    assert.equal(fake.calls.publish.length, 0);
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);
    assert.ok(store.getStats().deferredFresh > 0);
    const recovered = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options,
      logger: { error() {}, log() {} },
    });
    assert.deepEqual(recovered, [{ runId: out.run.runId, decision: "rejected", evaluationOnly: true }]);
    assert.equal(registry.getRun(out.run.runId).status, "rejected", "clean rejection must not be reclassified as failed");
    const manifest = JSON.parse(readFileSync(path.join(options.paths.snapshots, `${out.run.runId}-manifest.json`), "utf8"));
    assert.equal(manifest.status, "rejected");
    assert.equal(manifest.settled, true);
    await store.close();
    await registry.close();
  });
});

test("pending approval resumes after an interruption after publication without re-publishing", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const manifest = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    manifest.status = "approval-in-progress";
    manifest.approvalStarted = true;
    manifest.published = true;
    manifest.approvedAt = new Date().toISOString();
    writeFileSync(pending.manifestPath, JSON.stringify(manifest, null, 2) + "\n");

    const approved = await approvePendingCandidate({
      registry,
      store,
      trainer: fake.trainer,
      runId: out.run.runId,
      expected: { pendingDecisionHash: out.pendingDecisionHash },
      options,
      setActive,
      logger: { error() {}, log() {} },
    });
    assert.equal(approved.approved, true);
    assert.equal(fake.calls.publish.length, 0, "already-published candidate must not be published again");
    assert.deepEqual(fake.calls.activate, [pending.pendingCandidate.candidateVersion]);
    assert.ok(store.getStats().uniqueConsumed > 0);
    assert.equal(registry.getRun(out.run.runId).status, "promoted");
    await store.close();
    await registry.close();
  });
});

test("evaluation-only post-pending bookkeeping failure preserves the pending candidate", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const originalModelEvent = registry.modelEvent.bind(registry);
    registry.modelEvent = async (modelId, event) => {
      if (event?.status === "candidate") throw new Error("injected failure after pending manifest");
      return originalModelEvent(modelId, event);
    };
    let out;
    try {
      out = await executeFullRun({
        registry,
        options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
        deps: {
          store,
          trainer: fake.trainer,
          evaluateLoss: fake.evaluateLoss,
          setActive,
          evalSeed: async () => [
            { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
            { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
          ],
        },
        logger: { log() {}, warn() {}, error() {} },
      });
    } finally {
      registry.modelEvent = originalModelEvent;
    }
    assert.equal(out.run.status, "pending-decision");
    assert.equal(fake.calls.publish.length, 0, "post-pending failure must not publish");
    assert.equal(fake.calls.activate.length, 0, "post-pending failure must not activate");
    assert.equal(store.getStats().uniqueConsumed, 0, "post-pending failure must not consume");
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 1);
    await store.close();
    await registry.close();
  });
});

test("generic recovery settles but never auto-promotes an evaluation-only pre-pending crash window", async () => {
  const snapshots = tmp();
  const manifestPath = path.join(snapshots, "run-window-manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    runId: "run-window",
    evaluationOnly: true,
    decision: "promoted",
    status: "running",
    consumed: false,
    settled: false,
    resultVersion: "v2052",
    snapshotArticleIds: ["a1"],
    freshArticleIds: ["a1"],
  }, null, 2) + "\n");
  const calls = { publish: [], activate: [], consume: [], discard: [], defer: [] };
  const registry = await RegistryStore.open(tmp());
  const recovered = await recoverPendingPromotions({
    registry,
    trainer: {
      publishCandidate: async (version) => { calls.publish.push(version); return { version }; },
      discardCandidate: async (version) => { calls.discard.push(version); return { discarded: true }; },
    },
    store: {
      markConsumed: async (ids) => { calls.consume.push(ids); return { consumed: ids, skipped: [] }; },
      deferArticles: async (ids) => { calls.defer.push(ids); return { deferred: ids, retired: [], skipped: [] }; },
    },
    setActive: async (version) => { calls.activate.push(version); return { version }; },
    options: { paths: { snapshots, models: tmp() } },
    logger: { error() {}, log() {} },
  });
  assert.deepEqual(recovered, [{ runId: "run-window", decision: "failed", evaluationOnly: true }]);
  assert.deepEqual(calls.publish, [], "generic recovery must not publish an evaluation-only candidate");
  assert.deepEqual(calls.activate, [], "generic recovery must not activate an evaluation-only candidate");
  assert.deepEqual(calls.consume, [], "generic recovery must not consume an evaluation-only candidate");
  assert.deepEqual(calls.discard, ["v2052"]);
  const after = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(after.status, "failed");
  assert.equal(after.settled, true);
  await registry.close();
});

test("approval refuses changed evaluation identities and repeated rejection is idempotent", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const evalFile = pending.pendingCandidate.evaluationSetFile;
    const original = readFileSync(evalFile);
    writeFileSync(evalFile, original + "\n");
    try {
      await assert.rejects(
        approvePendingCandidate({
          registry,
          store,
          trainer: fake.trainer,
          runId: out.run.runId,
          expected: { pendingDecisionHash: out.pendingDecisionHash },
          options,
          setActive,
          logger: { error() {}, log() {} },
        }),
        /evaluation set changed/i,
      );
      assert.equal(fake.calls.publish.length, 0);
      assert.equal(fake.calls.activate.length, 0);
      assert.equal(store.getStats().uniqueConsumed, 0);

      const rejected = await rejectPendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected: { pendingDecisionHash: out.pendingDecisionHash },
        reason: "operator rejected after evidence review",
        options,
        logger: { error() {}, log() {} },
      });
      assert.equal(rejected.rejected, true, "rejection must still be possible after evidence drift");
      const again = await rejectPendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected: { pendingDecisionHash: out.pendingDecisionHash },
        reason: "operator rejected after evidence review",
        options,
        logger: { error() {}, log() {} },
      });
      assert.equal(again.alreadyRejected, true);
      assert.equal(again.manifest.settled, true);
      assert.equal(fake.calls.publish.length, 0);
      assert.equal(fake.calls.activate.length, 0);
      assert.equal(store.getStats().uniqueConsumed, 0);
    } finally {
      writeFileSync(evalFile, original);
    }
    await store.close();
    await registry.close();
  });
});

test("rejection converges after a crash between manifest settle and registry updates", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    const originalCompleteRun = registry.completeRun.bind(registry);
    let injected = false;
    registry.completeRun = async (runId, patch = {}) => {
      if (!injected && patch.status === "rejected") {
        injected = true;
        throw new Error("injected rejection finalize crash");
      }
      return originalCompleteRun(runId, patch);
    };
    await assert.rejects(
      rejectPendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        reason: "operator rejected",
        options,
        logger: { error() {}, log() {} },
      }),
      /injected rejection finalize crash/,
    );
    registry.completeRun = originalCompleteRun;
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 1, "unsettled rejection must remain visible");
    const retry = await rejectPendingCandidate({
      registry,
      store,
      trainer: fake.trainer,
      runId: out.run.runId,
      expected,
      reason: "operator rejected",
      options,
      logger: { error() {}, log() {} },
    });
    assert.equal(retry.rejected, true);
    assert.equal(retry.manifest.settled, true);
    assert.equal(registry.getRun(out.run.runId).status, "rejected");
    assert.equal(registry.getModel(out.run.resultModelId).status, "rejected");
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 0);
    await store.close();
    await registry.close();
  });
});

test("approval finalization converges after a crash between run close and manifest settle", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    const originalCompleteRun = registry.completeRun.bind(registry);
    let injected = false;
    registry.completeRun = async (runId, patch = {}) => {
      if (!injected && patch.status === "promoted") {
        injected = true;
        throw new Error("injected approval finalize crash");
      }
      return originalCompleteRun(runId, patch);
    };
    await assert.rejects(
      approvePendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        options,
        setActive,
        logger: { error() {}, log() {} },
      }),
      /injected approval finalize crash/,
    );
    registry.completeRun = originalCompleteRun;
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 1, "committed approval must remain visible until finalized");
    const publishCount = fake.calls.publish.length;
    const activateCount = fake.calls.activate.length;
    const consumed = store.getStats().uniqueConsumed;
    const recovered = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options,
      logger: { error() {}, log() {} },
    });
    assert.deepEqual(recovered, [{ runId: out.run.runId, decision: "approved", evaluationOnly: true }]);
    assert.equal(fake.calls.publish.length, publishCount, "restart recovery must not republish");
    assert.equal(fake.calls.activate.length, activateCount, "restart recovery must not reactivate");
    assert.equal(store.getStats().uniqueConsumed, consumed, "restart recovery must not double-consume");
    assert.equal(registry.getRun(out.run.runId).status, "promoted");
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 0);
    await store.close();
    await registry.close();
  });
});

test("pre-publication approval failure revalidates evidence and can still be rejected", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    const originalPublish = fake.trainer.publishCandidate;
    let failOnce = true;
    fake.trainer.publishCandidate = async (version) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("injected pre-publication publish failure");
      }
      return originalPublish(version);
    };
    await assert.rejects(
      approvePendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        options,
        setActive,
        logger: { error() {}, log() {} },
      }),
      /injected pre-publication publish failure/,
    );
    fake.trainer.publishCandidate = originalPublish;
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);

    const evalFile = pending.pendingCandidate.evaluationSetFile;
    const originalEval = readFileSync(evalFile);
    writeFileSync(evalFile, originalEval + "\n");
    try {
      await assert.rejects(
        approvePendingCandidate({
          registry,
          store,
          trainer: fake.trainer,
          runId: out.run.runId,
          expected,
          options,
          setActive,
          logger: { error() {}, log() {} },
        }),
        /evaluation set changed/i,
        "retry must revalidate evidence because no commit progressed",
      );
      const rejected = await rejectPendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        reason: "operator abandoned candidate after pre-publication failure",
        options,
        logger: { error() {}, log() {} },
      });
      assert.equal(rejected.rejected, true, "pre-publication failure must not deadlock rejection");
      assert.equal(rejected.manifest.settled, true);
      assert.equal(registry.getRun(out.run.runId).status, "rejected");
      assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 0);
    } finally {
      writeFileSync(evalFile, originalEval);
    }
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);
    await store.close();
    await registry.close();
  });
});

test("committed stable approval recovery does not skip working advancement", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    fake.setLoss("v900", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    assert.equal(pending.pendingCandidate.kind, "promote-stable");
    assert.equal(pending.pendingCandidate.workingSupported, true);
    assert.equal(fake.calls.working.length, 0);
    const candidateVersion = pending.pendingCandidate.candidateVersion;
    const originalResolveBaseline = fake.trainer.resolveBaseline;
    fake.trainer.resolveBaseline = async () => ({ version: candidateVersion, path: `/tmp/${candidateVersion}` });
    const manifest = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    manifest.approvalStarted = true;
    manifest.status = "approval-in-progress";
    manifest.published = false;
    manifest.activated = false;
    manifest.consumed = false;
    writeFileSync(pending.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    try {
      const recovered = await recoverPendingPromotions({
        registry,
        store,
        trainer: fake.trainer,
        setActive,
        options,
        logger: { error() {}, log() {} },
      });
      assert.deepEqual(recovered, [{ runId: out.run.runId, decision: "approved", evaluationOnly: true }]);
    } finally {
      fake.trainer.resolveBaseline = originalResolveBaseline;
    }
    assert.equal(fake.working, candidateVersion, "recovery must advance working to the approved candidate");
    assert.ok(fake.calls.working.includes(candidateVersion));
    assert.ok(fake.calls.lastGood.includes("v100"), "recovery must restore the previous working rollback anchor");
    const after = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    assert.equal(after.workingAdvanced, true);
    assert.equal(after.workingVersion, candidateVersion);
    assert.equal(after.activated, true);
    assert.equal(after.settled, true);
    assert.equal(registry.getRun(out.run.runId).status, "promoted");
    await store.close();
    await registry.close();
  });
});

test("pending recovery does not touch candidates owned by a live RUN.lock", async () => {
  const snapshots = tmp();
  const manifestPath = path.join(snapshots, "run-live-manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    runId: "run-live",
    evaluationOnly: true,
    decision: "promoted",
    status: "running",
    consumed: false,
    settled: false,
    resultVersion: "v3001",
    snapshotArticleIds: ["a1"],
    freshArticleIds: ["a1"],
  }, null, 2) + "\n");
  const calls = { discard: [], defer: [], publish: [], activate: [], consume: [] };
  const registry = await RegistryStore.open(tmp());
  assert.equal(await registry.acquireRunLock(config.runLockStaleMs), true);
  try {
    const recovered = await recoverPendingPromotions({
      registry,
      trainer: {
        publishCandidate: async (version) => { calls.publish.push(version); return { version }; },
        discardCandidate: async (version) => { calls.discard.push(version); return { discarded: true }; },
      },
      store: {
        markConsumed: async (ids) => { calls.consume.push(ids); return { consumed: ids, skipped: [] }; },
        deferArticles: async (ids) => { calls.defer.push(ids); return { deferred: ids, retired: [], skipped: [] }; },
      },
      setActive: async (version) => { calls.activate.push(version); return { version }; },
      options: { paths: { snapshots, models: tmp() } },
      logger: { error() {}, warn() {}, log() {} },
    });
    assert.deepEqual(recovered, []);
  } finally {
    registry.releaseRunLock();
  }
  assert.deepEqual(calls.discard, []);
  assert.deepEqual(calls.defer, []);
  assert.deepEqual(calls.publish, []);
  assert.deepEqual(calls.activate, []);
  assert.deepEqual(calls.consume, []);
  const after = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(after.status, "running");
  assert.equal(after.settled, false);
  await registry.close();
});

test("restart recovery converges a rejection committed before manifest settle", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    const pendingManifest = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const started = JSON.parse(readFileSync(pendingManifest.manifestPath, "utf8"));
    started.approvalStarted = true;
    started.status = "approval-in-progress";
    writeFileSync(pendingManifest.manifestPath, JSON.stringify(started, null, 2) + "\n");
    const originalModelEvent = registry.modelEvent.bind(registry);
    let injected = false;
    registry.modelEvent = async (modelId, event) => {
      if (!injected && event?.status === "rejected") {
        injected = true;
        throw new Error("injected post-completeRun rejection crash");
      }
      return originalModelEvent(modelId, event);
    };
    await assert.rejects(
      rejectPendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        reason: "operator rejected",
        options,
        logger: { error() {}, log() {} },
      }),
      /injected post-completeRun rejection crash/,
    );
    registry.modelEvent = originalModelEvent;
    assert.equal(registry.getRun(out.run.runId).status, "rejected");
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 1);
    const recovered = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options,
      logger: { error() {}, log() {} },
    });
    assert.deepEqual(recovered, [{ runId: out.run.runId, decision: "rejected", evaluationOnly: true }]);
    assert.equal(registry.getRun(out.run.runId).status, "rejected");
    assert.equal(registry.getModel(out.run.resultModelId).status, "rejected");
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 0);
    await store.close();
    await registry.close();
  });
});

test("an unreadable pointer does not abort the pending recovery sweep", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const manifest = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    manifest.approvalStarted = true;
    manifest.status = "approval-in-progress";
    writeFileSync(pending.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const originalResolveBaseline = fake.trainer.resolveBaseline;
    fake.trainer.resolveBaseline = async () => { throw new Error("active pointer corrupt"); };
    try {
      const recovered = await recoverPendingPromotions({
        registry,
        store,
        trainer: fake.trainer,
        setActive,
        options,
        logger: { error() {}, log() {} },
      });
      assert.deepEqual(recovered, []);
    } finally {
      fake.trainer.resolveBaseline = originalResolveBaseline;
    }
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 1);
    assert.equal(registry.getRun(out.run.runId).status, "pending-decision");
    await store.close();
    await registry.close();
  });
});

test("stable bootstrap approval can advance working when no working pointer exists", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    fake.setLoss("v900", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    assert.equal(out.pendingCandidate.kind, "promote-stable");
    assert.equal(out.pendingCandidate.workingSupported, true);
    const approved = await approvePendingCandidate({
      registry,
      store,
      trainer: fake.trainer,
      runId: out.run.runId,
      expected: { pendingDecisionHash: out.pendingDecisionHash },
      options,
      setActive,
      logger: { error() {}, log() {} },
    });
    assert.equal(approved.approved, true);
    assert.deepEqual(fake.calls.activate, [out.pendingCandidate.candidateVersion]);
    assert.equal(fake.calls.working.includes(out.pendingCandidate.candidateVersion), true);
    assert.ok(store.getStats().uniqueConsumed > 0);
    const run = registry.getRun(out.run.runId);
    assert.equal(run.status, "promoted");
    assert.equal(run.workingAdvanced, true);
    assert.equal(run.activatedVersion, out.pendingCandidate.candidateVersion);
    await store.close();
    await registry.close();
  });
});

test("approval cannot reverse a rejection already committed to the run ledger", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    const originalModelEvent = registry.modelEvent.bind(registry);
    let injected = false;
    registry.modelEvent = async (modelId, event) => {
      if (!injected && event?.status === "rejected") {
        injected = true;
        throw new Error("injected post-completeRun rejection crash");
      }
      return originalModelEvent(modelId, event);
    };
    await assert.rejects(
      rejectPendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        reason: "operator rejected",
        options,
        logger: { error() {}, log() {} },
      }),
      /injected post-completeRun rejection crash/,
    );
    registry.modelEvent = originalModelEvent;
    assert.equal(registry.getRun(out.run.runId).status, "rejected");
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 1);
    await assert.rejects(
      approvePendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        options,
        setActive,
        logger: { error() {}, log() {} },
      }),
      /explicitly rejected|cannot be approved|PENDING_CANDIDATE_REJECTED/,
    );
    assert.equal(fake.calls.publish.length, 0);
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);
    assert.equal(registry.getRun(out.run.runId).status, "rejected");
    assert.equal(registry.getModel(out.run.resultModelId).status, "rejected");
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 0);
    await store.close();
    await registry.close();
  });
});

test("rejection refuses after a candidate has been published even if activation failed", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    let failActivation = true;
    const failingSetActive = async (version) => {
      if (failActivation) {
        failActivation = false;
        throw new Error("injected activation failure");
      }
      return setActive(version);
    };
    await assert.rejects(
      approvePendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        options,
        setActive: failingSetActive,
        logger: { error() {}, log() {} },
      }),
      /injected activation failure/,
    );
    assert.equal(fake.calls.publish.length, 1, "publication happened before activation failure");
    await assert.rejects(
      rejectPendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        reason: "try to reject after publish",
        options,
        logger: { error() {}, log() {} },
      }),
      /already committed|approval/i,
    );
    assert.equal(fake.calls.activate.length, 0);
    assert.equal(store.getStats().uniqueConsumed, 0);
    await store.close();
    await registry.close();
  });
});

test("durable publication blocks rejection and approval resumes safely", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const expected = { pendingDecisionHash: out.pendingDecisionHash };
    const manifest = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const edited = JSON.parse(readFileSync(manifest.manifestPath, "utf8"));
    edited.approvalStarted = true;
    edited.status = "approval-in-progress";
    edited.published = false;
    writeFileSync(manifest.manifestPath, JSON.stringify(edited, null, 2) + "\n");
    const originalPublished = fake.trainer.isCandidatePublished;
    fake.trainer.isCandidatePublished = async (version) => version === manifest.pendingCandidate.candidateVersion;
    try {
      await assert.rejects(
        rejectPendingCandidate({
          registry,
          store,
          trainer: fake.trainer,
          runId: out.run.runId,
          expected,
          reason: "try to reject a durably published candidate",
          options,
          logger: { error() {}, log() {} },
        }),
        /already committed|approval/i,
      );
      assert.equal(fake.calls.activate.length, 0);
      assert.equal(store.getStats().uniqueConsumed, 0);
      const approved = await approvePendingCandidate({
        registry,
        store,
        trainer: fake.trainer,
        runId: out.run.runId,
        expected,
        options,
        setActive,
        logger: { error() {}, log() {} },
      });
      assert.equal(approved.approved, true);
      assert.deepEqual(fake.calls.activate, [manifest.pendingCandidate.candidateVersion]);
      assert.ok(store.getStats().uniqueConsumed > 0);
      assert.equal(registry.getRun(out.run.runId).status, "promoted");
    } finally {
      fake.trainer.isCandidatePublished = originalPublished;
    }
    await store.close();
    await registry.close();
  });
});

test("evaluation-only pre-pending crash without a decision is settled at recovery", async () => {
  const snapshots = tmp();
  const manifestPath = path.join(snapshots, "run-null-manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    runId: "run-null",
    evaluationOnly: true,
    decision: null,
    resultVersion: null,
    status: "running",
    consumed: false,
    settled: false,
    snapshotArticleIds: ["a1"],
    freshArticleIds: ["a1"],
  }, null, 2) + "\n");
  const registry = await RegistryStore.open(tmp());
  const recovered = await recoverPendingPromotions({
    registry,
    trainer: { discardCandidate: async () => ({ discarded: true }) },
    store: { markConsumed: async () => ({ consumed: [], skipped: [] }), deferArticles: async () => ({ deferred: [], retired: [], skipped: [] }) },
    setActive: async () => ({}),
    options: { paths: { snapshots, models: tmp() } },
    logger: { error() {}, log() {} },
  });
  assert.deepEqual(recovered, [{ runId: "run-null", decision: "failed", evaluationOnly: true }]);
  const after = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(after.status, "failed");
  assert.equal(after.settled, true);
  await registry.close();
});

test("recovery preserves an approved working advancement whose stable gate rejected", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup();
    fake.setLoss("v900", 10.04);
    const out = await executeFullRun({
      registry,
      options: { ...options, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    assert.equal(pending.pendingCandidate.kind, "advance-working");
    const manifest = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    manifest.approvalStarted = true;
    manifest.status = "approval-in-progress";
    manifest.published = true;
    manifest.activated = false;
    manifest.consumed = true;
    manifest.workingAdvanced = true;
    manifest.workingVersion = pending.pendingCandidate.candidateVersion;
    writeFileSync(pending.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    await registry.completeRun(out.run.runId, {
      status: "rejected",
      promotionStatus: "rejected",
      note: "working approved; stable rejected",
      workingAdvanced: true,
      workingVersion: pending.pendingCandidate.candidateVersion,
    });
    const recovered = await recoverPendingPromotions({
      registry,
      store,
      trainer: fake.trainer,
      setActive,
      options,
      logger: { error() {}, log() {} },
    });
    assert.deepEqual(recovered, [{ runId: out.run.runId, decision: "approved", evaluationOnly: true }]);
    const after = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    assert.equal(after.status, "rejected", "approved working advancement must not become pending-rejected");
    assert.equal(after.settled, true);
    assert.equal(after.workingAdvanced, true);
    assert.equal(after.workingVersion, pending.pendingCandidate.candidateVersion);
    assert.equal(after.operatorDecision ?? null, null);
    const run = registry.getRun(out.run.runId);
    assert.equal(run.status, "rejected");
    assert.equal(run.workingAdvanced, true);
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 0);
    await store.close();
    await registry.close();
  });
});

test("committed rejection converges even when pointer inspection is unreadable", async () => {
  await withConfig(baseConfig, async () => {
    const { registry, store, options, fake, setActive } = await setup({ startingWorking: "v1051" });
    fake.setLoss("v100", 10.0);
    fake.setLoss("v1052", 9.9);
    const out = await executeFullRun({
      registry,
      options: { ...options, parentVersion: "v1051", carryOptimizerFromParent: true, evaluationOnly: true },
      deps: {
        store,
        trainer: fake.trainer,
        evaluateLoss: fake.evaluateLoss,
        setActive,
        evalSeed: async () => [
          { promptId: "q1", prompt: "Question one?", completion: "A complete answer." },
          { promptId: "q2", prompt: "Question two?", completion: "Another complete answer." },
        ],
      },
    });
    const pending = (await listPendingCandidates({ dir: options.paths.snapshots }))[0];
    const manifest = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    manifest.approvalStarted = true;
    manifest.status = "approval-in-progress";
    writeFileSync(pending.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    await registry.completeRun(out.run.runId, {
      status: "rejected",
      promotionStatus: "operator-rejected",
      note: "rejection committed before pointer inspection",
      activatedVersion: null,
      workingAdvanced: false,
      workingVersion: null,
    });
    const originalResolveBaseline = fake.trainer.resolveBaseline;
    fake.trainer.resolveBaseline = async () => { throw new Error("active pointer corrupt"); };
    try {
      const recovered = await recoverPendingPromotions({
        registry,
        store,
        trainer: fake.trainer,
        setActive,
        options,
        logger: { error() {}, log() {} },
      });
      assert.deepEqual(recovered, [{ runId: out.run.runId, decision: "rejected", evaluationOnly: true }]);
    } finally {
      fake.trainer.resolveBaseline = originalResolveBaseline;
    }
    const after = JSON.parse(readFileSync(pending.manifestPath, "utf8"));
    assert.equal(after.status, "pending-rejected");
    assert.equal(after.settled, true);
    assert.equal((await listPendingCandidates({ dir: options.paths.snapshots })).length, 0);
    await store.close();
    await registry.close();
  });
});

test("real trainer recognizes only COMMITTED versions and cleans uncommitted finals", async () => {
  const root = tmp();
  const version = "v9001";
  const final = path.join(root, version);
  mkdirSync(final, { recursive: true });
  writeFileSync(path.join(final, "init-manifest.json"), "{}\n");
  writeFileSync(path.join(final, "model.safetensors"), "weights");
  const trainer = pythonTrainer({ store: root, bin: "python3", run: async () => ({ ok: true }) });
  assert.equal(await trainer.isCandidatePublished(version), false, "directory without COMMITTED is not publishable");
  const cleaned = await trainer.discardUncommittedCandidate(version);
  assert.equal(cleaned.discarded, true);
  assert.equal(readdirSync(root).includes(version), false, "uncommitted final directory must be removable");

  const committed = path.join(root, version);
  mkdirSync(committed, { recursive: true });
  writeFileSync(path.join(committed, "COMMITTED"), "{}\n");
  assert.equal(await trainer.isCandidatePublished(version), true);
  const notCleaned = await trainer.discardUncommittedCandidate(version);
  assert.equal(notCleaned.discarded, false);
  assert.equal(readdirSync(root).includes(version), true, "committed candidate must never be removed");
});
