import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, isCommittedVersion, runPython, resolveStoreRoot } from "../brain/python-cli.js";
import { config } from "../config.js";
import { parseTelemetryLine } from "../telemetry/training-telemetry.js";

/**
 * The real Trainer: a thin Node adapter over `python -m sma.brain train`.
 *
 * There is no fallback. If Python is unreachable, the store has no committed
 * baseline, or training fails its own numerical guards, `train` throws and the
 * lifecycle records a failed run — a stub is never silently substituted
 * (that only happens when the operator selects `TRAINER_KIND=stub`).
 *
 * Baseline resolution is explicit and fail-closed:
 *   - the store's `active.json` pointer is authoritative;
 *   - committed versions with no active pointer require an explicit `--adopt`
 *     (we never guess which lineage root to train from);
 *   - an active pointer naming a non-committed version is treated as corrupt.
 */

export class NoBaselineError extends Error {
  constructor(message, { store = null } = {}) {
    super(message);
    this.name = "NoBaselineError";
    this.store = store;
  }
}

function storeRoot(store) {
  return store ?? resolveStoreRoot();
}

/** Resolve the committed baseline version the next run must train from. */
export async function resolvePythonBaseline({
  store = config.pythonStore ?? undefined,
  bin = config.pythonBin ?? undefined,
  run = runPython,
  timeoutMs = 120_000,
  signal = null,
} = {}) {
  const root = storeRoot(store);

  let status;
  try {
    status = await run(["status"], { store, bin, timeoutMs, signal });
  } catch (err) {
    throw new NoBaselineError(
      `cannot reach the Python store at ${root}: ${err.message}. ` +
        "Run `npm run init:brain` to create a baseline.",
      { store: root },
    );
  }

  const committed = (status.versions ?? []).filter((v) => v.committed);
  const committedNames = committed.map((v) => v.version);

  let activeVersion = null;
  try {
    const active = await run(["active"], { store, bin, timeoutMs, signal });
    activeVersion = active?.activeVersion ?? null;
  } catch {
    activeVersion = null;
  }

  if (activeVersion) {
    if (!committedNames.includes(activeVersion)) {
      throw new NoBaselineError(
        `active pointer names ${activeVersion}, which is not committed in ${root}. ` +
          "Refusing to train from an inconsistent store; re-activate a committed version " +
          "or run `npm run init:brain -- --adopt <version>`.",
        { store: root },
      );
    }
    return { version: activeVersion, path: path.join(root, activeVersion) };
  }

  if (committedNames.length) {
    const newest = committedNames[committedNames.length - 1];
    throw new NoBaselineError(
      `store ${root} has committed version(s) (${committedNames.join(", ")}) but no active ` +
        `pointer. Run \`npm run init:brain -- --adopt ${newest}\` to choose the baseline explicitly.`,
      { store: root },
    );
  }

  throw new NoBaselineError(
    `no committed Python baseline in ${root}. Run \`npm run init:brain\` to create one.`,
    { store: root },
  );
}

/**
 * Resolve an EXPLICIT committed parent version (the dashboard's training-parent
 * selector). Fail-closed and symmetric with `resolvePythonBaseline`: an unknown,
 * uncommitted, or integrity-failing version is never silently swapped for the
 * active pointer.
 */
export async function resolvePythonVersion(version, {
  store = config.pythonStore ?? undefined,
  bin = config.pythonBin ?? undefined,
  run = runPython,
  timeoutMs = 120_000,
  signal = null,
} = {}) {
  const root = storeRoot(store);
  if (!version) throw new NoBaselineError("a parent version is required", { store: root });

  let status;
  try {
    status = await run(["status"], { store, bin, timeoutMs, signal });
  } catch (err) {
    throw new NoBaselineError(`cannot reach the Python store at ${root}: ${err.message}`, { store: root });
  }
  const entry = (status.versions ?? []).find((v) => v.version === version);
  if (!entry) throw new NoBaselineError(`requested parent ${version} does not exist in ${root}`, { store: root });
  if (!entry.committed) throw new NoBaselineError(`requested parent ${version} is not committed in ${root}`, { store: root });
  if (entry.artifactNameError || !entry.artifactName) {
    throw new NoBaselineError(
      `requested parent ${version} failed integrity check (${entry.artifactNameError ?? "no artifact name"})`,
      { store: root },
    );
  }
  return { version, path: path.join(root, version) };
}

/**
 * Resolve the durable working checkpoint. The working pointer is NOT a serving
 * pointer; it is the cumulative-learning parent. A missing/invalid pointer is
 * reported, never silently replaced with the stable active checkpoint here —
 * the lifecycle decides the explicit fallback/recovery path.
 */
export async function resolvePythonWorking({
  store = config.pythonStore ?? undefined,
  bin = config.pythonBin ?? undefined,
  run = runPython,
  timeoutMs = 120_000,
  signal = null,
} = {}) {
  const out = await run(["working"], { store, bin, timeoutMs, signal });
  const version = out?.workingVersion ?? out?.working?.version ?? null;
  if (!version) return null;
  const resolved = await resolvePythonVersion(version, { store, bin, run, timeoutMs, signal });
  return {
    ...resolved,
    pointer: out.working ?? null,
    lastGoodVersion: out.lastGoodVersion ?? out.lastGood?.version ?? null,
  };
}

/** Point the durable working pointer at a committed version. */
export async function setPythonWorking(version, {
  store = config.pythonStore ?? undefined,
  bin = config.pythonBin ?? undefined,
  run = runPython,
  timeoutMs = 120_000,
  signal = null,
  meta = null,
  lastGood = false,
} = {}) {
  if (!version) throw new Error("setPythonWorking requires a committed version");
  const args = ["working", lastGood ? "--set-last-good" : "--set", version];
  if (meta && Object.keys(meta).length) args.push("--meta", JSON.stringify(meta));
  const out = await run(args, { store, bin, timeoutMs, signal });
  if (!out?.ok) throw new Error(`failed to set working pointer to ${version}`);
  return out;
}

/**
 * Build the exact `sma.brain train` argument array. Exported so the Node/Python
 * CLI contract is tested directly instead of being inferred from a string.
 */
export function buildPythonTrainArgs({
  parentVersion,
  corpusFile,
  learningRate,
  steps,
  seqLen,
  microBatch,
  gradAccum,
  warmup,
  valBlocks,
  evalEvery,
  documentBoundary = "separator",
  validationPolicy,
  requireProspective = false,
  seed = 0,
  minSteps = 0,
  computeDtype = "bfloat16",
  device = "auto",
  selectBest = true,
  runId = null,
  stageOnly = false,
  carryOptimizer = false,
  requireParentOptimizer = false,
  carryRngState = false,
} = {}) {
  const args = [
    "train",
    "--parent", String(parentVersion),
    "--corpus", String(corpusFile),
    "--lr", String(learningRate),
    "--steps", String(steps),
    "--seq-len", String(seqLen),
    "--micro-batch", String(microBatch),
    "--grad-accum", String(gradAccum),
    "--warmup", String(warmup),
    "--val-blocks", String(valBlocks),
    "--eval-every", String(evalEvery),
    "--document-boundary", String(documentBoundary ?? "separator"),
    "--validation-policy", String(validationPolicy),
    ...(requireProspective ? ["--require-prospective-validation"] : []),
    "--seed", String(seed),
    ...(Number(minSteps) > 0 ? ["--min-steps", String(minSteps)] : []),
    "--compute-dtype", String(computeDtype),
    "--device", String(device),
  ];
  if (selectBest === false) args.push("--no-select-best");
  if (runId) args.push("--run-id", String(runId));
  if (stageOnly) args.push("--stage-only");
  if (carryOptimizer) args.push("--carry-optimizer");
  if (requireParentOptimizer) args.push("--require-parent-optimizer");
  if (carryRngState) args.push("--carry-rng-state");
  return args;
}

/**
 * @returns {{kind:"python", version, resolveBaseline, train}}
 */
export function pythonTrainer({
  store = config.pythonStore ?? undefined,
  bin = config.pythonBin ?? undefined,
  device = config.studentDevice,
  learningRate = config.trainLearningRate,
  steps = config.trainSteps,
  seqLen = config.trainSeqLen,
  microBatch = config.trainMicroBatch,
  gradAccum = config.trainGradAccum,
  warmup = config.trainWarmup,
  valBlocks = config.trainValBlocks,
  evalEvery = config.trainEvalEvery,
  documentBoundary = config.trainDocumentBoundary,
  validationPolicy = config.trainValidationPolicy,
  seed = config.trainSeed,
  computeDtype = config.trainComputeDtype,
  selectBest = config.trainSelectBest,
  carryOptimizer = config.trainCarryOptimizer,
  timeoutMs = config.trainTimeoutMs,
  run = runPython,
  version = config.pythonTrainerVersion,
  signal = null,
  onTelemetry = null,
  telemetryIntervalMs = config.telemetry?.intervalMs ?? 1000,
  layerActivityEnabled = config.telemetry?.layerActivity?.enabled === true,
  layerActivityIntervalMs = config.telemetry?.layerActivity?.intervalMs ?? 2000,
} = {}) {
  const root = storeRoot(store);
  const resolvedDtype = device === "cpu" ? "float32" : computeDtype;

  return {
    kind: "python",
    version,
    resolveBaseline: () => resolvePythonBaseline({ store, bin, run, signal }),
    resolveVersion: (v) => resolvePythonVersion(v, { store, bin, run, signal }),
    resolveWorking: () => resolvePythonWorking({ store, bin, run, signal }),
    setWorking: (version, meta = null) => setPythonWorking(version, { store, bin, run, signal, meta }),
    setWorkingLastGood: (version, meta = null) => setPythonWorking(version, { store, bin, run, signal, meta, lastGood: true }),

    /**
     * Read-only validation of the optimizer continuation state stored for an
     * explicit parent. This runs before the lifecycle builds a snapshot, so a
     * missing or unusable state cannot consume fresh material or create a run.
     */
    async validateParentOptimizer({ version, path: parentPath = null, requireRngState = false } = {}) {
      if (!version) throw new Error("validateParentOptimizer requires a version");
      const args = ["optimizer-check", "--parent", String(version)];
      if (requireRngState) args.push("--carry-rng-state");
      const out = await run(args, {
        store,
        bin,
        timeoutMs,
        signal,
      });
      if (!out?.ok) {
        const err = new Error(out?.error ?? `optimizer state for ${version} is not usable`);
        err.code = out?.code ?? "OPTIMIZER_STATE_INVALID";
        err.parentVersion = version;
        err.parentPath = parentPath;
        throw err;
      }
      return {
        ...out,
        parentVersion: out.parentVersion ?? version,
        parentPath: parentPath ?? out.parentPath ?? null,
      };
    },

    /**
     * Cheap, read-only corpus preflight. Loads only the parent tokenizer and
     * packs the corpus, so the lifecycle can refuse — or wait — before spending
     * a TrainingRun. Returns the `corpus-info` payload: `{ ok, blockCount, … }`,
     * or `{ ok:false, code:"INSUFFICIENT_CORPUS", ... }` when the corpus cannot
     * form one block. Distinct from `train`, which would also load the model.
     */
    async preflight({ datasetFile, parentVersion = null, valBlocks: requestedValBlocks } = {}) {
      if (!datasetFile) {
        throw new Error("pythonTrainer.preflight requires datasetFile (immutable corpus path)");
      }
      const corpusFile = path.isAbsolute(datasetFile) ? datasetFile : path.resolve(REPO_ROOT, datasetFile);
      const parent =
        parentVersion ?? (await resolvePythonBaseline({ store, bin, run, signal })).version;
      const blocks = Number.isInteger(requestedValBlocks) && requestedValBlocks >= 0
        ? requestedValBlocks
        : valBlocks;
      return run(
        [
          "corpus-info",
          "--parent", parent,
          "--corpus", corpusFile,
          "--seq-len", String(seqLen),
          "--val-blocks", String(blocks),
          "--validation-policy", String(validationPolicy),
          ...(config.trainValidationRequireProspective ? ["--require-prospective-validation"] : []),
        ],
        { store, bin, timeoutMs, signal },
      );
    },

    async train({ datasetFile, runId, configuration = {}, stageOnly = false }) {
      if (!datasetFile) {
        throw new Error("pythonTrainer.train requires datasetFile (immutable corpus path)");
      }
      // The Python child runs from python/ while the lifecycle hands us
      // repo-root-relative paths (data/snapshots/...). Resolve them here so the
      // corpus is found regardless of the child's cwd.
      const corpusFile = path.isAbsolute(datasetFile) ? datasetFile : path.resolve(REPO_ROOT, datasetFile);
      const parentVersion =
        configuration.parentVersion ?? (await resolvePythonBaseline({ store, bin, run, signal })).version;

      const runSteps = Number.isInteger(configuration.steps) && configuration.steps > 0
        ? configuration.steps
        : steps;
      const runValBlocks = Number.isInteger(configuration.valBlocks) && configuration.valBlocks >= 0
        ? configuration.valBlocks
        : valBlocks;
      const runEvalEvery = Number.isInteger(configuration.evalEvery) && configuration.evalEvery >= 0
        ? configuration.evalEvery
        : evalEvery;
      const runMinSteps = Number.isInteger(configuration.minSteps) && configuration.minSteps > 0
        ? configuration.minSteps
        : 0;
      const args = buildPythonTrainArgs({
        parentVersion,
        corpusFile,
        learningRate,
        steps: runSteps,
        seqLen,
        microBatch,
        gradAccum,
        warmup,
        valBlocks: runValBlocks,
        evalEvery: runEvalEvery,
        documentBoundary: configuration.documentBoundary ?? documentBoundary ?? "separator",
        validationPolicy: configuration.validationPolicy ?? validationPolicy,
        requireProspective: config.trainValidationRequireProspective,
        seed: Number.isInteger(configuration.seed) ? configuration.seed : seed,
        minSteps: runMinSteps,
        computeDtype: resolvedDtype,
        device,
        selectBest,
        runId,
        stageOnly,
        carryOptimizer: configuration.carryOptimizer ?? carryOptimizer,
        requireParentOptimizer: configuration.requireParentOptimizer === true,
        carryRngState: configuration.carryRngState === true,
      });

      const t0 = Date.now();
      const out = await run(args, {
        store,
        bin,
        timeoutMs,
        signal,
        env: {
          SMA_TELEMETRY_INTERVAL_MS: String(
            Number.isFinite(Number(telemetryIntervalMs)) ? Math.max(250, Number(telemetryIntervalMs)) : 1000,
          ),
          SMA_LAYER_ACTIVITY: layerActivityEnabled ? "1" : "0",
          SMA_LAYER_ACTIVITY_INTERVAL_MS: String(
            Number.isFinite(Number(layerActivityIntervalMs)) ? Math.max(500, Number(layerActivityIntervalMs)) : 2000,
          ),
        },
        onStderrLine: typeof onTelemetry === "function"
          ? (line) => {
              const event = parseTelemetryLine(line);
              if (event) onTelemetry(event);
            }
          : null,
      });
      if (!out.ok || (!stageOnly && out.published === false)) {
        const err = new Error(
          `python training did not publish (${out.kind ?? "error"}): ${out.error ?? "unknown"}`,
        );
        // Carry the Python failure kind across the process boundary so the
        // supervisor can tell "too little material" (wait) from a real fault
        // (fail the job).
        err.code = out.code ?? (out.kind === "insufficient_corpus" ? "INSUFFICIENT_CORPUS" : undefined);
        err.pythonKind = out.kind ?? null;
        for (const key of [
          "carryRngState",
          "rngStatePresent",
          "rngStateRestored",
          "rngStateUnconfirmed",
          "rngStateSourceVersion",
          "rngStateSourceSha256",
        ]) {
          if (out[key] !== undefined) err[key] = out[key];
        }
        throw err;
      }

      const staged = out.staged ?? (stageOnly && out.published === false);
      const checkpointPath =
        out.checkpointPath ?? path.join(root, staged ? `${out.version}.tmp` : out.version);
      return {
        checkpointPath,
        version: out.version,
        staged,
        published: out.published !== false,
        carryOptimizerFrom: out.carryOptimizerFrom ?? null,
        optimizerMode: out.optimizerMode ?? null,
        carryStateResetReason: out.carryStateResetReason ?? null,
        carryRngState: out.carryRngState ?? false,
        rngStatePresent: out.rngStatePresent ?? false,
        rngStateRestored: out.rngStateRestored ?? false,
        rngStateUnconfirmed: out.rngStateUnconfirmed ?? false,
        rngStateSourceVersion: out.rngStateSourceVersion ?? null,
        rngStateSourceSha256: out.rngStateSourceSha256 ?? null,
        localStepsCompleted: out.localStepsCompleted ?? out.stepsCompleted ?? null,
        adamwStepCounter: out.adamwStepCounter ?? null,
        adamwStepCounterConsistent: out.adamwStepCounterConsistent ?? null,
        adamwStepCounterValues: out.adamwStepCounterValues ?? null,
        adamwStepCounterEntries: out.adamwStepCounterEntries ?? null,
        adamwStepCounterBefore: out.adamwStepCounterBefore ?? null,
        adamwStepCounterValuesBefore: out.adamwStepCounterValuesBefore ?? null,
        adamwStepCounterAfter: out.adamwStepCounterAfter ?? null,
        adamwStepCounterValuesAfter: out.adamwStepCounterValuesAfter ?? null,
        optimizerStateSha256Before: out.optimizerStateSha256Before ?? null,
        optimizerStateSha256After: out.optimizerStateSha256After ?? null,
        parentVersion: out.parentVersion ?? parentVersion,
        trainingRunId: out.trainingRunId ?? null,
        nodeRunId: out.nodeRunId ?? runId ?? null,
        datasetHash: out.datasetHash ?? null,
        recordsProcessed: out.articleCount ?? configuration.recordCount ?? null,
        skipped: 0,
        initialTrainLoss: out.initialTrainLoss ?? null,
        finalTrainLoss: out.finalTrainLoss ?? null,
        finalValidationLoss: out.finalValidationLoss ?? null,
        selectBest: out.selectBest ?? null,
        selectedStep: out.selectedStep ?? null,
        selectedValidationLoss: out.selectedValidationLoss ?? null,
        avgLoss: out.finalTrainLoss ?? null,
        tokensSeen: out.tokensSeen ?? null,
        blockCount: out.blockCount ?? null,
        trainBlockCount: out.trainBlockCount ?? null,
        validationBlockCount: out.validationBlockCount ?? null,
        trainTokensSeen: out.trainTokensSeen ?? null,
        validationTokensSeen: out.validationTokensSeen ?? null,
        replayTokensSeen: out.replayTokensSeen ?? null,
        freshTokensSeen: out.freshTokensSeen ?? null,
        replayDocumentCount: out.replayDocumentCount ?? null,
        freshDocumentCount: out.freshDocumentCount ?? null,
        corpusSplit: out.corpusSplit ?? null,
        wallSeconds: out.wallSeconds ?? null,
        runtime: out.runtime ?? null,
        corpusFiles: out.corpusFiles ?? null,
        parentWeightFingerprint: out.parentWeightFingerprint ?? null,
        trainerCodeFingerprint: out.trainerCodeFingerprint ?? null,
        trainingSeed: out.trainingSeed ?? null,
        validationPolicy: out.validationPolicy ?? validationPolicy,
        splitHash: out.splitHash ?? null,
        stepsCompleted: out.stepsCompleted ?? null,
        checkpointStepsCompleted: out.checkpointStepsCompleted ?? out.stepsCompleted ?? null,
        minSteps: runMinSteps,
        documentBoundary: out.documentBoundary ?? null,
        eosTokenId: out.eosTokenId ?? null,
        device: out.device ?? device,
        durationMs: out.durationMs ?? Date.now() - t0,
        cfg: { lr: learningRate, steps: runSteps, valBlocks: runValBlocks, evalEvery: runEvalEvery, seqLen, microBatch, gradAccum, warmup, computeDtype: resolvedDtype, documentBoundary: configuration.documentBoundary ?? documentBoundary ?? "separator" },
        note: "python causal-LM training",
      };
    },

    /**
     * Commit-on-promotion: promote a staged candidate into an immutable `vNNN`.
     * Idempotent — publishing an already-committed version is a no-op — so a
     * crash between staging and publication is recovered by simply retrying.
     */
    async isCandidatePublished(version) {
      if (!version) return false;
      return isCommittedVersion(root, version);
    },

    async discardUncommittedCandidate(version) {
      if (!version) return { version, discarded: false };
      const final = path.join(root, version);
      if (!existsSync(final) || isCommittedVersion(root, version)) {
        return { version, discarded: false };
      }
      rmSync(final, { recursive: true, force: true });
      return { version, discarded: true };
    },

    async publishCandidate(version) {
      if (!version) throw new Error("pythonTrainer.publishCandidate requires a version");
      const out = await run(["publish", "--version", version], { store, bin, timeoutMs, signal });
      if (!out.ok) {
        const err = new Error(`python publish of ${version} failed: ${out.error ?? "unknown"}`);
        err.code = out.code;
        throw err;
      }
      return out;
    },

    /**
     * Commit-on-promotion: discard a staged candidate. The weights are dropped
     * (they lost the promotion gate) while the small audit record is retained
     * under `recordDir`. Idempotent — discarding an already-gone candidate is
     * not an error.
     */
    async discardCandidate(version, { recordDir = null } = {}) {
      if (!version) throw new Error("pythonTrainer.discardCandidate requires a version");
      const args = ["discard", "--version", version];
      if (recordDir) args.push("--keep-record", recordDir);
      const out = await run(args, { store, bin, timeoutMs, signal });
      if (!out.ok) {
        const err = new Error(`python discard of ${version} failed: ${out.error ?? "unknown"}`);
        err.code = out.code;
        throw err;
      }
      return out;
    },
  };
}
