import path from "node:path";
import { mkdir, writeFile, readFile, readdir, rename } from "node:fs/promises";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { config } from "../config.js";
import { createHash } from "node:crypto";
import { contentHash } from "../domain/article.js";
import { collectRowsFromArticles, buildSnapshot, trimReplayToFreshTarget, estimateTokenCount, summarizeSubjectBalance, summarizeSubjectDistribution } from "../dataset/snapshot.js";
import { applyDiversityCaps } from "../dataset/diversity.js";
import { loadActiveValidationBank, assertValidationBankDisjoint } from "../dataset/validation-bank.js";
import { buildPartition, InsufficientValidationError } from "../dataset/partition.js";
import { loadEvaluationSet, makeEvalGuard } from "../dataset/evaluation-set.js";
import { validateCurriculum, fallbackCurriculum } from "../curriculum/validation.js";
import { Evaluator, decidePromotion } from "./evaluator.js";
import { decidePromotionByLoss, decideBroadNonInferiority, evaluateVersionLoss } from "./loss-evaluator.js";
import { setActiveVersion } from "./python-promotion.js";
import { assertTrainer } from "./trainer-interface.js";
import { modelHandle } from "./model-handle.js";
import { baselineCacheKey, cacheEntrySatisfiesEvidence, loadEvalCache, saveEvalCache } from "./eval-cache.js";
import { computeTrainingBudget, checkMinimumTrainingData, computeEvaluationCadence } from "./budget.js";
import { evaluateGenerationQuality } from "./generation-quality.js";
import { decideWorkingAdvancement } from "./working-guard.js";
import { replayShareWithinTolerance, selectReplayWithinBudget } from "./replay-budget.js";
import { measureDocuments } from "./tokenizer-measurement.js";
import { historicallyExposedArticleIds } from "./exposure.js";
import { resolveStoreRoot } from "../brain/python-cli.js";

/**
 * Perpetual Training lifecycle — ONE TrainingRun from cradle to grave
 * (requirements #2, #5, #7, #8, #15).
 *
 *   recover → lock → eval-set (immutable) → snapshot (immutable + capped +
 *   leak-guarded) → plan (validated) → createRun → baseline eval →
 *   train → register candidate → candidate eval → decide → promote/reject →
 *   COMMIT consumption → completeRun
 *
 * Crash-safety boundary: `markConsumed` (the exactly-once commit) runs ONLY
 * after training AND evaluation succeeded. If the process dies anywhere before
 * that, the snapshot rows stay UNTRAINED in the buffer and the next invocation
 * re-collects them — no duplicate, no loss. RecoverStaleRuns() marks any run
 * stranded in created/running/evaluating as failed on the next start.
 */
function resolveTokenizerPath() {
  const root = config.pythonStore;
  if (!root) return null;
  for (const pointer of ["active.json", "working.json"]) {
    try {
      const record = JSON.parse(readFileSync(path.join(root, pointer), "utf8"));
      if (record?.version) {
        const candidate = path.join(root, record.version, "tokenizer.json");
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      /* pointer unavailable */
    }
  }
  return null;
}

function computeFileHash(filePath) {
  return createHash("sha256")
    .update(readFileSync(filePath, "utf8"), "utf8")
    .digest("hex");
}



function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(digest.digest("hex")));
  });
}

/** Persist the run manifest as JSON for crash recovery and audit. */
async function persistManifest(manifestPath, manifest) {
  await mkdir(path.dirname(manifestPath), { recursive: true });
  const tmp = `${manifestPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await writeFile(tmp, JSON.stringify(manifest, null, 2), "utf8");
  await rename(tmp, manifestPath);
}

/** Read the run manifest if it exists; return null when absent. */
async function readManifest(manifestPath) {
  try {
    const raw = await readFile(manifestPath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * No reviewed, unconsumed article survived collection and the leak guards. The
 * `NO_ELIGIBLE_MATERIAL` code lets a continuous training job wait for new
 * material instead of failing, while a one-shot run surfaces it as a clear,
 * terminal error.
 */
function noEligibleMaterial() {
  const err = new Error("dataset empty after snapshot guards (no reviewed, unconsumed articles)");
  err.code = "NO_ELIGIBLE_MATERIAL";
  return err;
}

function assertStrictSnapshotSelection({ snapshot, freshArticleIds, validationArticleIds }) {
  const expectedIds = new Set([...(freshArticleIds ?? []), ...(validationArticleIds ?? [])]);
  const actualIds = snapshot.manifest.articleIds ?? [];
  if ((snapshot.manifest.replayArticleIds ?? []).length !== 0) {
    const err = new Error("strict fresh-only snapshot contains replay rows");
    err.code = "SNAPSHOT_SELECTION_MISMATCH";
    throw err;
  }
  if (actualIds.length !== expectedIds.size || actualIds.some((id) => !expectedIds.has(id))) {
    const err = new Error(
      `strict snapshot membership mismatch: selector ${expectedIds.size} row(s), snapshot ${actualIds.length} row(s)`,
    );
    err.code = "SNAPSHOT_SELECTION_MISMATCH";
    throw err;
  }
  const ids = new Set();
  const hashes = new Set();
  const urls = new Set();
  for (const row of snapshot.rows) {
    if (ids.has(row.articleId)) {
      const err = new Error(`strict snapshot duplicate article ID: ${row.articleId}`);
      err.code = "SNAPSHOT_SELECTION_DUPLICATE";
      throw err;
    }
    ids.add(row.articleId);
    const hash = contentHash(row.text);
    if (hashes.has(hash)) {
      const err = new Error(`strict snapshot duplicate content hash: ${hash}`);
      err.code = "SNAPSHOT_SELECTION_DUPLICATE";
      throw err;
    }
    hashes.add(hash);
    if (row.canonicalSourceUrl) {
      if (urls.has(row.canonicalSourceUrl)) {
        const err = new Error(`strict snapshot duplicate canonical URL: ${row.canonicalSourceUrl}`);
        err.code = "SNAPSHOT_SELECTION_DUPLICATE";
        throw err;
      }
      urls.add(row.canonicalSourceUrl);
    }
  }
  const manifestFresh = new Set(snapshot.manifest.freshArticleIds ?? []);
  if (manifestFresh.size !== new Set(freshArticleIds ?? []).size ||
      [...manifestFresh].some((id) => !new Set(freshArticleIds ?? []).has(id))) {
    const err = new Error("strict snapshot fresh-membership does not match the filtered selector");
    err.code = "SNAPSHOT_SELECTION_MISMATCH";
    throw err;
  }
  if ((snapshot.manifest.articleContentHashes ?? []).length !== snapshot.rows.length) {
    const err = new Error("strict snapshot manifest is missing content-hash membership");
    err.code = "SNAPSHOT_SELECTION_MISMATCH";
    throw err;
  }
}

/** Update the run manifest with current state. */
async function updateManifest(manifestPath, manifest, fields) {
  const updated = { ...manifest, ...fields };
  await persistManifest(manifestPath, updated);
  return updated;
}

const PENDING_DECISION_STATUS = "pending-decision";

function hashJson(value) {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function isPendingEvaluationManifest(m) {
  return (
    m?.evaluationOnly === true &&
    m.settled !== true &&
    (m.status === PENDING_DECISION_STATUS || m.approvalStarted === true)
  );
}

/**
 * Durable pending candidates are admission barriers: no new training run may
 * select or consume a different snapshot while an evaluation-only candidate is
 * awaiting an explicit operator decision.
 */
export async function listPendingCandidates({ dir = config.paths.snapshots } = {}) {
  let files = [];
  try {
    files = (await readdir(dir)).filter((file) => file.endsWith("-manifest.json"));
  } catch {
    return [];
  }
  const pending = [];
  for (const file of files) {
    const manifestPath = path.join(dir, file);
    const manifest = await readManifest(manifestPath);
    if (!isPendingEvaluationManifest(manifest)) continue;
    pending.push({ ...manifest, manifestPath });
  }
  return pending.sort((a, b) => String(a.runId).localeCompare(String(b.runId)));
}

function assertExpectedPendingIdentity(manifest, expected = {}) {
  const pending = manifest?.pendingCandidate;
  const fail = (code, message) => {
    const err = new Error(message);
    err.code = code;
    err.statusCode = 409;
    throw err;
  };
  if (!pending || !manifest.pendingDecisionHash) {
    fail("PENDING_CANDIDATE_MISSING", "manifest has no durable pending candidate");
  }
  if (manifest.pendingDecisionHash !== hashJson(pending)) {
    fail("PENDING_CANDIDATE_CORRUPT", "pending candidate fingerprint does not match its manifest evidence");
  }
  const expectedHash = expected.pendingDecisionHash ?? expected.decisionHash ?? null;
  if (!expectedHash || expectedHash !== manifest.pendingDecisionHash) {
    fail(
      "PENDING_CANDIDATE_STALE",
      "pending candidate fingerprint does not match the evidence supplied for approval",
    );
  }
  const checks = [
    ["runId", manifest.runId],
    ["candidateVersion", pending.candidateVersion],
    ["candidateModelId", pending.candidateModelId],
    ["parentVersion", pending.parentVersion],
    ["activeVersion", pending.activeVersion],
    ["datasetId", pending.datasetId],
    ["datasetVersion", pending.datasetVersion],
    ["snapshotFileHash", pending.snapshotFileHash],
    ["evaluationSetHash", pending.evaluationSetHash],
    ["decision", pending.decision],
    ["kind", pending.kind],
  ];
  for (const [key, actual] of checks) {
    if (expected[key] != null && expected[key] !== actual) {
      fail("PENDING_CANDIDATE_STALE", `pending candidate ${key} changed: expected ${expected[key]}, found ${actual}`);
    }
  }
  return pending;
}

async function assertPendingDataStillIntact({ registry, manifest, pending, store, trainer, evalDir, validationBanksDir }) {
  const fail = (code, message) => {
    const err = new Error(message);
    err.code = code;
    err.statusCode = 409;
    throw err;
  };
  const model = typeof registry.getModel === "function" ? registry.getModel(pending.candidateModelId) : null;
  if (!model || model.trainingRunId !== manifest.runId || (model.meta?.pythonVersion ?? null) !== pending.candidateVersion) {
    fail("PENDING_CANDIDATE_MODEL_MISMATCH", "candidate model record does not match the pending manifest");
  }
  const run = typeof registry.getRun === "function" ? registry.getRun(manifest.runId) : null;
  if (!run || run.datasetId !== pending.datasetId || run.datasetVersion !== pending.datasetVersion) {
    fail("PENDING_RUN_DATASET_MISMATCH", "run dataset identity does not match the pending candidate");
  }
  if (!existsSync(pending.datasetFile)) {
    fail("PENDING_SNAPSHOT_MISSING", "immutable training snapshot is missing");
  }
  const snapshotFileHash = computeFileHash(pending.datasetFile);
  if (snapshotFileHash !== pending.snapshotFileHash) {
    fail("PENDING_SNAPSHOT_CHANGED", "immutable training snapshot hash changed after the candidate was evaluated");
  }
  const evalFile =
    pending.evaluationSetFile ??
    path.join(evalDir ?? config.paths.evaluation, `${config.evalDatasetId}.jsonl`);
  if (!existsSync(evalFile) || computeFileHash(evalFile) !== pending.evaluationSetHash) {
    fail("PENDING_EVALUATION_SET_CHANGED", "frozen evaluation set changed after the candidate was evaluated");
  }
  if (pending.broadEvaluationSetFile) {
    if (!existsSync(pending.broadEvaluationSetFile) ||
        computeFileHash(pending.broadEvaluationSetFile) !== pending.broadEvaluationSetHash) {
      fail("PENDING_BROAD_EVAL_SET_CHANGED", "broad evaluation set changed after the candidate was evaluated");
    }
  }
  for (const [datasetId, file] of Object.entries(pending.freshEvaluationSetFiles ?? {})) {
    if (!existsSync(file) || computeFileHash(file) !== pending.freshEvaluationSetHashes?.[datasetId]) {
      fail("PENDING_FRESH_EVAL_SET_CHANGED", `fresh evaluation set ${datasetId} changed after the candidate was evaluated`);
    }
  }
  if (pending.validationBank?.bankVersion) {
    let currentBank = null;
    try {
      currentBank = loadActiveValidationBank({ dir: validationBanksDir ?? config.paths.validationBanks });
    } catch {
      currentBank = null;
    }
    const current = currentBank?.manifest ?? null;
    if (!current ||
        current.bankVersion !== pending.validationBank.bankVersion ||
        (pending.validationBank.manifestHash && current.manifestHash !== pending.validationBank.manifestHash) ||
        (pending.validationBank.contentHash && current.contentHash !== pending.validationBank.contentHash)) {
      fail("PENDING_VALIDATION_BANK_CHANGED", "active validation bank changed after the candidate was evaluated");
    }
  }
  if (pending.partitionAssignment?.file) {
    if (!existsSync(pending.partitionAssignment.file) ||
        computeFileHash(pending.partitionAssignment.file) !== pending.partitionAssignment.hash) {
      fail("PENDING_PARTITION_CHANGED", "validation partition assignment changed after the candidate was evaluated");
    }
  }
  const active = await trainer.resolveBaseline();
  if (active?.version !== pending.activeVersion) {
    fail(
      "PENDING_STABLE_PARENT_CHANGED",
      `active pointer changed from ${pending.activeVersion ?? "none"} to ${active?.version ?? "none"}`,
    );
  }
  if (typeof trainer.resolveVersion === "function") {
    const parent = await trainer.resolveVersion(pending.parentVersion);
    if (parent?.version !== pending.parentVersion) {
      fail("PENDING_TRAINING_PARENT_CHANGED", `training parent ${pending.parentVersion} is no longer resolvable`);
    }
  }
  if (pending.workingSupported && typeof trainer.resolveWorking === "function") {
    const working = await trainer.resolveWorking();
    const currentWorking = working?.version ?? null;
    const bootstrap =
      currentWorking === null &&
      pending.parentVersion === pending.stableBaselineVersion;
    if (!bootstrap && currentWorking !== pending.parentVersion) {
      fail(
        "PENDING_WORKING_PARENT_CHANGED",
        `working parent changed from ${pending.parentVersion} to ${currentWorking ?? "none"}`,
      );
    }
  }
  for (const id of pending.freshArticleIds ?? []) {
    const article = typeof store.getArticle === "function" ? store.getArticle(id) : null;
    if (!article) fail("PENDING_ARTICLE_MISSING", `fresh article ${id} no longer exists`);
    if (article.consumedAt) fail("PENDING_ARTICLE_CONSUMED", `fresh article ${id} was consumed before approval`);
  }
}

async function approvalCommitProgressed({ manifest, pending, trainer }) {
  if (manifest.published === true || manifest.activated === true || manifest.consumed === true) return true;
  if (typeof trainer.isCandidatePublished === "function") {
    try {
      if (await trainer.isCandidatePublished(pending.candidateVersion)) return true;
    } catch {
      // fall through to the pointer checks; a durable publication is the only
      // irreversible commit we need to detect here.
    }
  }
  if (pending.kind === "promote-stable" && typeof trainer.resolveBaseline === "function") {
    const active = await trainer.resolveBaseline();
    if (active?.version === pending.candidateVersion) return true;
  }
  if (pending.kind === "advance-working" && typeof trainer.resolveWorking === "function") {
    const working = await trainer.resolveWorking();
    if (working?.version === pending.candidateVersion) return true;
  }
  return false;
}

function pendingContributionRecord(store, manifest, decisionOverride = null) {
  if (typeof store.recordTrainingContribution !== "function") return Promise.resolve();
  const pending = manifest.pendingCandidate ?? {};
  const rejectedOverride = decisionOverride === "rejected";
  const workingApproval = !rejectedOverride && pending.kind === "advance-working";
  const stableAdvancesWorking = !rejectedOverride && pending.kind === "promote-stable" && pending.workingSupported === true;
  const workingRole = workingApproval || stableAdvancesWorking;
  const decision = decisionOverride ?? (pending.kind === "advance-working" ? pending.decision ?? "inconclusive" : "promoted");
  return store.recordTrainingContribution({
    runId: manifest.runId,
    decision,
    version: pending.candidateVersion ?? null,
    parentVersion: pending.parentVersion ?? null,
    freshArticleIds: pending.freshArticleIds ?? manifest.freshArticleIds ?? [],
    replayArticleIds: pending.replayArticleIds ?? [],
    trainTokensSeen: pending.training?.tokensSeen ?? null,
    replayTokensSeen: pending.training?.replayTokensSeen ?? null,
    validationTokensSeen: pending.training?.validationTokensSeen ?? null,
    stableDecision: pending.decision ?? null,
    workingDecision: rejectedOverride ? null : pending.workingDecision ?? null,
    workingVersion: workingRole ? pending.candidateVersion ?? null : null,
    stableBaselineVersion: pending.stableBaselineVersion ?? null,
    checkpointRole: rejectedOverride ? null : workingRole ? "working" : "stable",
  });
}

export async function executeFullRun({
  registry,
  deps = {},
  options = {},
  logger = console,
}) {
  const {
    store,                 // ArticleStore-like: articlesPage / getStats / markConsumed
    trainer = null,        // { train(...) -> TrainingResult }
    complete = null,       // async (prompt) => { text }
    markConsumed = null,   // async (articleIds, { runId }) -> { consumed, skipped }
    evalSeed = null,       // () -> rows
    planBuilder = null,    // (stats) -> curriculum
    evaluateLoss = evaluateVersionLoss, // Python loss gate (injectable for tests)
    setActive = setActiveVersion,       // move the serving pointer (injectable)
    worker = null,         // student worker to reload after a promotion
    measureGenerationQuality = evaluateGenerationQuality, // repetition check (injectable)
    measureDocuments: measure = measureDocuments, // tokenizer measurement (injectable for tests)
  } = deps;

  const commitConsumption =
    markConsumed ?? ((ids, runId) => store.markConsumed(ids, { runId }));

  const limit = options.snapshotLimit ?? config.snapshotLimit;
  // Corpus-only retraining is an EXPLICIT candidate workflow. It is never the
  // default: normal production learning still requires a fresh delta. When
  // enabled, the snapshot is built from accumulated REVIEWED material and the
  // run consumes no articles because there are no fresh ids.
  const corpusOnly = options.allowCorpusOnly === true;
  const evaluationOnly = options.evaluationOnly === true;
  const evaluationOnlyScope = options.evaluationOnlyScope === "promotion" ? "promotion" : "all";
  const validationPolicy = options.validationPolicy ?? config.trainValidationPolicy;
  const requireProspectiveValidation = options.requireProspectiveValidation ?? config.trainValidationRequireProspective;
  const corpusPolicy = corpusOnly ? "accumulated-reviewed-corpus" : "fresh-delta";
  const t = assertTrainer(trainer);
  const pythonMode = t.kind === "python";
  const requestedParent = options.parentVersion ?? null;
  const carryOptimizerFromParent = options.carryOptimizerFromParent === true;
  const strictFreshOnly = options.strictFreshOnly === true;
  if (carryOptimizerFromParent && !pythonMode) {
    const err = new Error("optimizer carry requires the Python trainer");
    err.code = "OPTIMIZER_CARRY_UNSUPPORTED";
    throw err;
  }
  if (carryOptimizerFromParent && !requestedParent) {
    const err = new Error("optimizer carry requires an explicit parentVersion");
    err.code = "OPTIMIZER_CARRY_PARENT_REQUIRED";
    throw err;
  }
  if (pythonMode) {
    if (validationPolicy !== "document-source-disjoint") {
      const err = new Error(
        `production Python training requires TRAIN_VALIDATION_POLICY=document-source-disjoint ` +
          `(got ${validationPolicy})`,
      );
      err.code = "INVALID_VALIDATION_POLICY";
      throw err;
    }
    if (requireProspectiveValidation !== true) {
      const err = new Error(
        "production Python training requires TRAIN_VALIDATION_REQUIRE_PROSPECTIVE=true; " +
          "historical exposure must not be relabelled as prospective",
      );
      err.code = "PROSPECTIVE_VALIDATION_REQUIRED";
      throw err;
    }
  }
  // The legacy token-F1 evaluator is only constructed for the stub path; the
  // real brain is scored by the Python loss gate on the same frozen eval set.
  const evaluator = pythonMode
    ? null
    : new Evaluator({ complete: complete ?? (await import("./model-handle.js")).makeCompletor(), registry });

  // Commit-on-promotion requires a trainer that can stage an unpublished
  // candidate and then publish or discard it. The stub trainer and the fake
  // trainers in tests expose neither, so staging is gated on the capability
  // rather than on `pythonMode` alone; without it the old (immediate-publish)
  // behaviour is preserved exactly.
  const stagingSupported =
    pythonMode &&
    typeof t.publishCandidate === "function" &&
    typeof t.discardCandidate === "function";
  if (evaluationOnly && !stagingSupported) {
    const err = new Error("evaluation-only training requires a staging-capable trainer");
    err.code = "EVALUATION_ONLY_UNSUPPORTED";
    throw err;
  }

  // Recovery is lock-driven: acquiring the lock reclaims a dead owner's run
  // (see RegistryStore.acquireRunLock) without blanket-failing unrelated runs.
  if (!(await registry.acquireRunLock(config.runLockStaleMs))) {
    // A held RUN.lock is a NORMAL, expected condition when several processes
    // train (the Observatory's jobs and `npm run perpetual` share this lock).
    // Throw a TYPED error so callers can distinguish "wait and retry" from a
    // genuine training fault; the best-effort holder diagnostics are attached
    // for operators, but the lock token is never included.
    const info = typeof registry.runLockInfo === "function" ? registry.runLockInfo() : null;
    const who = info
      ? `pid ${info.pid ?? "?"} on ${info.host ?? "?"}${info.runId ? ` (run ${info.runId})` : ""}`
      : "another process";
    const err = new Error(`another training run is already in progress (RUN.lock held by ${who})`);
    err.code = "RUN_LOCK_HELD";
    if (info) err.lock = info;
    throw err;
  }

  // Finish any promotion a previous process left uncommitted BEFORE starting new
  // work, so a crash at the publish/activate/consume boundary is transparently
  // healed and never leaves an unpublished-but-decided candidate behind. Every
  // step is idempotent; a failure here is logged, never fatal.
  try {
    // Pass the run's own consumption function so an injected `markConsumed`
    // (tests, alternate stores) is honoured during recovery too.
    await recoverPendingPromotions({
      registry,
      store,
      trainer: t,
      options: { ...options, markConsumed: commitConsumption },
      logger,
      setActive,
      worker,
      ignoreLiveLock: true,
    });
  } catch (err) {
    logger?.error && logger.error(`[lifecycle] pending-promotion recovery skipped: ${err.message}`);
  }

  let runId = null;
  let consumption; // defined in each branch, used in trainerNotes
  // Hoisted so the crash-recovery path can re-drive the idempotent commit
  // sequence from the persisted manifest without re-running training.
  let evalSet = null;
  let broadEvalSet = null;
  let missionEvalSet = null;
  let missionTaskSet = null;
  let missionFreshSet = null;
  let evalGuard = null;
  let validationBank = null;
  let explicitParentBaseline = null;
  let optimizerCarryProvenance = null;
  let optimizerCarryRecord = null;
  let optimizerStepSemantics = null;
  let snapshot = null;
  let trainingResult = null;
  let baselineResult = null;
  let workingParentResult = null;
  let candidateResult = null;
  let broadBaselineResult = null;
  let broadCandidateResult = null;
  let broadDecision = null;
  let missionBaselineResult = null;
  let missionCandidateResult = null;
  let missionFreshBaselineResult = null;
  let missionFreshCandidateResult = null;
  const freshEvalResults = [];
  const freshEvalSetHashes = {};
  let missionShadow = null;
  let decision = null;
  let manifest = null;
  let manifestPath = null;
  let generationQuality = null;
  try {
    const pendingCandidates = await listPendingCandidates({
      dir: options.paths?.snapshots ?? config.paths.snapshots,
    });
    if (pendingCandidates.length) {
      const pending = pendingCandidates[0];
      const err = new Error(
        `training is blocked by evaluation-only candidate ${pending.pendingCandidate?.candidateVersion ?? "unknown"} ` +
          `from ${pending.runId}; approve or reject it explicitly before starting another run`,
      );
      err.code = "PENDING_CANDIDATE_APPROVAL_REQUIRED";
      err.runId = pending.runId;
      err.pendingDecisionHash = pending.pendingDecisionHash;
      throw err;
    }
    // Explicit-parent optimizer carry is validated before any snapshot is
    // collected. A missing/corrupt/incompatible state must not create a run
    // artifact or consume fresh material.
    if (carryOptimizerFromParent) {
      explicitParentBaseline = await t.resolveVersion(requestedParent);
      if (!explicitParentBaseline) {
        const err = new Error(`trainer cannot resolve an explicit parent version (${requestedParent})`);
        err.code = "OPTIMIZER_PARENT_UNRESOLVED";
        throw err;
      }
      if (typeof t.validateParentOptimizer !== "function") {
        const err = new Error("trainer cannot validate explicit-parent optimizer state");
        err.code = "OPTIMIZER_CARRY_UNSUPPORTED";
        throw err;
      }
      try {
        optimizerCarryProvenance = await t.validateParentOptimizer({
          version: explicitParentBaseline.version,
          path: explicitParentBaseline.path,
          requireRngState: true,
        });
      } catch (err) {
        if (!err.code) err.code = "OPTIMIZER_STATE_INVALID";
        throw err;
      }
      if (!optimizerCarryProvenance?.ok) {
        const err = new Error(
          optimizerCarryProvenance?.error ?? "explicit parent has no valid optimizer state",
        );
        err.code = optimizerCarryProvenance?.code ?? "OPTIMIZER_STATE_INVALID";
        throw err;
      }
      if (optimizerCarryProvenance.parentVersion !== explicitParentBaseline.version) {
        const err = new Error(
          `optimizer provenance parent ${optimizerCarryProvenance.parentVersion} does not match requested parent ${explicitParentBaseline.version}`,
        );
        err.code = "OPTIMIZER_PARENT_MISMATCH";
        throw err;
      }
    }

    // ---- immutable evaluation set (frozen on first load) ----
    evalSet = await loadEvaluationSet({
      datasetId: options.evalDatasetId,
      dir: options.paths?.evaluation,
      seed: evalSeed,
    });
    if (config.promoteBroadEvalSet) {
      broadEvalSet = await loadEvaluationSet({
        datasetId: options.broadEvalDatasetId ?? config.broadEvalDatasetId,
        dir: options.paths?.evaluation,
        seed: null,
      });
      if (!broadEvalSet.items?.length) {
        logger?.warn?.(`[lifecycle] broad evaluation set '${config.broadEvalDatasetId}' is empty; broad gate disabled`);
        broadEvalSet = null;
      }
    }
    if (pythonMode) {
      for (const datasetId of options.freshEvalDatasetIds ?? []) {
        try {
          const set = await loadEvaluationSet({
            datasetId,
            dir: options.paths?.evaluation,
            seed: null,
          });
          if (set.items?.length) {
            freshEvalResults.push({ datasetId, set, baseline: null, candidate: null, status: "pending" });
            freshEvalSetHashes[datasetId] = computeFileHash(set.file);
          } else {
            logger?.warn?.(`[lifecycle] fresh evaluation set '${datasetId}' is empty; skipping`);
          }
        } catch (err) {
          logger?.warn?.(`[lifecycle] fresh evaluation set '${datasetId}' unavailable: ${err.message}`);
        }
      }
    }
    if (config.missionEval?.enabled) {
      missionEvalSet = await loadEvaluationSet({
        datasetId: options.missionEvalDatasetId ?? config.missionEval.datasetId,
        dir: options.paths?.evaluation,
        seed: null,
      });
      if (!missionEvalSet.items?.length) {
        logger?.warn?.(`[lifecycle] mission evaluation set '${config.missionEval.datasetId}' is empty; shadow mission metrics disabled`);
        missionEvalSet = null;
      }
      try {
        missionTaskSet = await loadEvaluationSet({
          datasetId: options.missionTaskDatasetId ?? config.missionEval.taskDatasetId,
          dir: options.paths?.evaluation,
          seed: null,
        });
        if (!missionTaskSet.items?.length) missionTaskSet = null;
      } catch { missionTaskSet = null; }
      try {
        missionFreshSet = await loadEvaluationSet({
          datasetId: options.missionFreshDatasetId ?? config.missionEval.freshHoldoutId,
          dir: options.paths?.evaluation,
          seed: null,
        });
        if (!missionFreshSet.items?.length) missionFreshSet = null;
      } catch { missionFreshSet = null; }
    }
    evalGuard = makeEvalGuard([evalSet, broadEvalSet, missionEvalSet, missionTaskSet, missionFreshSet].filter(Boolean));

    if (config.validationBank?.enabled) {
      validationBank = loadActiveValidationBank({
        dir: options.paths?.validationBanks ?? config.paths.validationBanks,
      });
      if (!validationBank?.rows?.length) {
        const err = new Error("validation bank is enabled but no complete active bank is available");
        err.code = "INSUFFICIENT_VALIDATION_BANK";
        throw err;
      }
      for (const row of validationBank.rows) {
        if (evalGuard.contains(row)) {
          const err = new Error(`validation bank article ${row.articleId} overlaps the evaluation set`);
          err.code = "INVALID_VALIDATION_BANK";
          throw err;
        }
      }
    }

    // ---- immutable, capped, leak-guarded snapshot ----
    // Prospective validation requires an unexposed holdout. Compute exposure
    // BEFORE collection so an old, retried backlog of historically-exposed
    // articles cannot consume the whole fresh row budget and hide every
    // prospective article beyond the snapshot limit.
    const priorExposed = pythonMode && validationPolicy === "document-source-disjoint"
      ? historicallyExposedArticleIds(registry, store)
      : null;
    const collected = collectRowsFromArticles(store, {
      limit,
      replayPercent: strictFreshOnly ? 0 : config.trainReplayPercent,
      validationBlocks: config.trainValBlocks,
      validationSeqLen: config.trainSeqLen,
      corpusMode: config.trainCorpusMode,
      deferValidationPartition: pythonMode && validationPolicy === "document-source-disjoint",
      historicalArticleIds: priorExposed,
      evalGuard,
      strictFreshOnly,
    });
    let { rows } = collected;
    let { freshArticleIds, replayArticleIds, validationArticleIds } = collected;
    let corpusStats = collected.stats;
    if (validationBank) {
      const reservedIds = new Set(validationBank.manifest.articleIds);
      const reservedSources = new Set(validationBank.manifest.sourceIds);
      const removed = new Set();
      rows = rows.filter((row) => {
        const drop = reservedIds.has(row.articleId) || (row.sourceId && reservedSources.has(row.sourceId));
        if (drop) removed.add(row.articleId);
        return !drop;
      });
      freshArticleIds = freshArticleIds.filter((id) => !removed.has(id));
      replayArticleIds = replayArticleIds.filter((id) => !removed.has(id));
      rows = [...rows, ...validationBank.rows.map((row) => ({ ...row, corpusRole: "validation" }))];
      validationArticleIds = validationBank.manifest.articleIds;
      corpusStats = {
        ...corpusStats,
        collected: rows.length,
        fresh: freshArticleIds.length,
        replay: replayArticleIds.length,
        validation: validationArticleIds.length,
        retained: replayArticleIds.length + validationArticleIds.length,
        validationBank: {
          bankVersion: validationBank.manifest.bankVersion,
          manifestHash: validationBank.manifest.manifestHash,
          contentHash: validationBank.manifest.contentHash,
          blocks: validationBank.manifest.selectedBlocks,
          tokens: validationBank.manifest.tokens,
          sourceIds: validationBank.manifest.sourceIds,
          clusterIds: validationBank.manifest.clusterIds,
        },
      };
      assertValidationBankDisjoint({
        bankRows: validationBank.rows,
        trainingRows: rows.filter((row) => row.corpusRole !== "validation"),
      });
    }
    if (corpusStats?.replayHealth?.targetPercent > 0 && corpusStats.replayHealth.selectedRows === 0) {
      logger?.warn?.(
        `[lifecycle] replay selected 0 rows (${corpusStats.replayHealth.zeroReason ?? "unknown"}); eligible pool ${corpusStats.replayHealth.eligiblePool ?? 0}`,
      );
    }
    // Refuse BEFORE baking an artifact when there is nothing to collect: a
    // continuous job treats this as a wait condition and polls, so an empty
    // snapshot manifest must not be appended on every cycle.
    if (!rows.length) throw noEligibleMaterial();
    // Corpus backfill (SNAPSHOT_INCLUDE_CONSUMED) may pad the snapshot with
    // already-consumed articles, but an incremental run must still be driven by
    // NEW material. Corpus-only retraining is a separate, explicit workflow;
    // ordinary lifecycle calls keep the fresh-delta guard unchanged.
    if (!freshArticleIds.length && !corpusOnly) throw noEligibleMaterial();
    const freshDistinctSources = Number(
      new Set(rows.filter((r) => freshArticleIds.includes(r.articleId)).map((r) => r.sourceId ?? r.articleId)).size,
    );
    if (config.trainMinDistinctSources > 0 && freshDistinctSources < config.trainMinDistinctSources) {
      const err = new Error(
        `fresh delta has ${freshDistinctSources} distinct source page(s), below the minimum of ${config.trainMinDistinctSources}`,
      );
      err.code = "INSUFFICIENT_SOURCE_DIVERSITY";
      err.sourceCount = freshDistinctSources;
      err.requiredSources = config.trainMinDistinctSources;
      throw err;
    }
    // Preserve the original fresh delta for any validation re-partition. The
    // working `freshArticleIds` is later filtered to remove validation rows.
    const freshForPartition = new Set(freshArticleIds);

    let partition = null;
    if (pythonMode && !validationBank && validationPolicy === "document-source-disjoint") {
      const freshIds = new Set(freshArticleIds);
      const historicalArticleIds = new Set(priorExposed ?? []);
      // Replay/retained rows were not part of the fresh delta, so they are
      // historical by definition even when no prior ledger recorded them.
      for (const row of rows) {
        if (!freshIds.has(row.articleId)) historicalArticleIds.add(row.articleId);
      }
      // Keep the Node-held validation cohort aligned with the trainer's
      // requested validation blocks. An explicit token target overrides this;
      // the fraction is used only when neither is configured.
      const derivedValidationTokens = config.trainValidationTargetTokens > 0
        ? config.trainValidationTargetTokens
        : Math.max(0, config.trainValBlocks * config.trainSeqLen);
      // The eval leak guard removes rows from the snapshot AFTER this point. If
      // the partition picked a validation cluster that the guard later deletes,
      // the snapshot can end up with a training corpus but no validation rows.
      // Partition from the same leak-safe cohort the snapshot will keep.
      const partitionRows = evalGuard.filter(rows).kept;
      partition = buildPartition({
        rows: partitionRows,
        splitSeed: config.trainValidationSeed,
        validationFraction: derivedValidationTokens > 0 ? 0 : config.trainValidationFraction,
        validationTargetTokens: derivedValidationTokens,
        minValidationTokens: config.trainMinValidationTokens,
        minValidationClusters: config.trainMinValidationClusters,
        historicalArticleIds,
        requireProspective: requireProspectiveValidation,
      });
      const validationIds = new Set(partition.validationArticleIds);
      for (const row of rows) {
        if (validationIds.has(row.articleId)) row.corpusRole = "validation";
        else if (row.corpusRole === "validation") delete row.corpusRole;
      }
      validationArticleIds = partition.validationArticleIds;
      // Validation rows are reserved, not consumed. Removing them from the fresh
      // set also prevents a later promotion from consuming the holdout.
      freshArticleIds = freshArticleIds.filter((id) => !validationIds.has(id));
      if (!freshArticleIds.length && !corpusOnly) throw noEligibleMaterial();
    }

    // Recompute subject balance from the FINAL fresh cohort after validation
    // partitioning. A balance certified before validation removal could be stale.
    if (config.trainSubjectBalanceEnabled && corpusStats?.subjectBalance) {
      const finalFreshIds = new Set(freshArticleIds);
      const finalFreshRows = rows.filter((row) => finalFreshIds.has(row.articleId) && row.corpusRole !== "validation");
      const actualBalance = summarizeSubjectBalance(corpusStats.subjectBalance, finalFreshRows);
      corpusStats = {
        ...corpusStats,
        subjectBalance: actualBalance,
        freshSubjectDistribution: summarizeSubjectDistribution(finalFreshRows),
      };
      if (config.trainSubjectBalanceStrict && actualBalance?.missingDocuments > 0) {
        const err = new Error(
          `subject-balanced selection has insufficient eligible material for: ${(actualBalance.missingSubjects ?? []).join(", ")}`,
        );
        err.code = "INSUFFICIENT_SUBJECT_BALANCE";
        err.missingSubjects = actualBalance.missingSubjects ?? [];
        err.subjectBalance = actualBalance;
        throw err;
      }
    }

    if (!corpusOnly && !config.snapshotIncludeConsumed && config.trainReplayPercent > 0 && replayArticleIds.length) {
      const trimmed = trimReplayToFreshTarget(rows, { replayPercent: config.trainReplayPercent, validationArticleIds });
      rows = trimmed.rows;
      replayArticleIds = trimmed.replayRows.map((row) => row.articleId);
      const validationCount = rows.filter((row) => row.corpusRole === "validation").length;
      corpusStats = {
        ...corpusStats,
        collected: rows.length,
        fresh: freshArticleIds.length,
        replay: replayArticleIds.length,
        validation: validationCount,
        retained: replayArticleIds.length + validationCount,
        estimatedReplayShare: trimmed.replayShare,
      };
      if (trimmed.removedReplayRows > 0) {
        logger?.warn?.(
          `[lifecycle] trimmed ${trimmed.removedReplayRows} replay row(s) to keep the final training replay share at or below ${config.trainReplayPercent}%`,
        );
      }
    }

    snapshot = await buildSnapshot({
      registry,
      rowsRaw: rows,
      freshArticleIds,
      dir: options.paths?.snapshots,
      evalGuard,
      replayArticleIds,
      validationArticleIds,
      partition,
      corpusMode: config.trainCorpusMode,
      corpusStats,
      corpusPolicy,
      strictFreshOnly,
      selectionMetrics: corpusStats?.strictFresh ?? null,
    });

    // The evaluation leak guard can still empty a non-empty collection (every
    // row colliding with the frozen eval set): same condition, same code.
    if (!snapshot.rows.length) throw noEligibleMaterial();
    if (
      pythonMode &&
      validationPolicy === "document-source-disjoint" &&
      !snapshot.rows.some((row) => row.corpusRole === "validation")
    ) {
      const err = new Error(
        "document-source-disjoint validation requested but the snapshot has no validation documents",
      );
      err.code = "INSUFFICIENT_VALIDATION";
      err.blockCount = 0;
      throw err;
    }

    // ---- tokenizer-authoritative replay budget ----
    // Replay was selected before validation partitioning. A character estimate
    // is not the training denominator, so measure the exact snapshot rows with
    // the student tokenizer and rebuild the snapshot if the final share exceeds
    // the configured target plus tolerance. This runs before the plan/run are
    // created, so the auditable manifest names the final artifact.
    if (
      pythonMode &&
      !corpusOnly &&
      !config.snapshotIncludeConsumed &&
      config.trainReplayPercent > 0 &&
      replayArticleIds.length > 0
    ) {
      const tokenizerPath = resolveTokenizerPath();
      if (!tokenizerPath) {
        const err = new Error("cannot verify replay composition: tokenizer unavailable");
        err.code = "REPLAY_BUDGET_UNVERIFIABLE";
        throw err;
      }
      const freshRows = snapshot.rows.filter((row) => row.corpusRole !== "replay" && row.corpusRole !== "validation");
      const replayRows = snapshot.rows.filter((row) => row.corpusRole === "replay");
      const measured = await measure(
        [...freshRows, ...replayRows].map((row) => ({ itemId: row.articleId, text: row.text })),
        { tokenizerPath, seqLen: config.trainSeqLen },
      );
      const tokenById = new Map((measured.documents ?? []).map((row) => [row.itemId, row.tokens]));
      const freshTokens = freshRows.reduce((sum, row) => sum + (tokenById.get(row.articleId) ?? 0), 0);
      const replayTokens = replayRows.reduce((sum, row) => sum + (tokenById.get(row.articleId) ?? 0), 0);
      const check = replayShareWithinTolerance({
        freshTokens,
        replayTokens,
        replayPercent: config.trainReplayPercent,
        tolerancePoints: config.trainReplayTolerancePoints,
      });
      if (!check.withinTolerance) {
        const selected = selectReplayWithinBudget({
          replayRows,
          tokenById,
          freshTokens,
          replayPercent: config.trainReplayPercent,
        });
        if (!selected.keptRows.length) {
          // No replay row fits the target budget. Dropping replay entirely is
          // better than stalling training indefinitely: the fresh delta is the
          // actual new knowledge, and the skipped rows remain available for a
          // later replay. The snapshot is rebuilt with zero replay so the final
          // trainer preflight can proceed.
          const withoutReplay = snapshot.rows.filter((row) => row.corpusRole !== "replay");
          const validationCount = withoutReplay.filter((row) => row.corpusRole === "validation").length;
          const newStats = {
            ...corpusStats,
            collected: withoutReplay.length,
            replay: 0,
            validation: validationCount,
            retained: validationCount,
            estimatedReplayShare: 0,
            replayHealth: {
              ...(corpusStats?.replayHealth ?? {}),
              selectedRows: 0,
              selectedTokens: 0,
              zeroReason: "no-replay-row-fits-token-budget",
            },
          };
          replayArticleIds = [];
          snapshot = await buildSnapshot({
            registry,
            rowsRaw: withoutReplay,
            freshArticleIds,
            dir: options.paths?.snapshots,
            evalGuard,
            replayArticleIds,
            validationArticleIds,
            partition,
            corpusMode: config.trainCorpusMode,
            corpusStats: newStats,
            corpusPolicy,
            strictFreshOnly,
            selectionMetrics: newStats?.strictFresh ?? null,
          });
          corpusStats = newStats;
          logger?.warn?.(
            `[lifecycle] no replay row fits the ${config.trainReplayPercent}% token budget ` +
              `(${(check.share * 100).toFixed(2)}% selected); dropping replay for this run`,
          );
        } else {
          const keptIds = new Set(selected.keptRows.map((row) => row.articleId));
          const trimmedRows = snapshot.rows.filter((row) => row.corpusRole !== "replay" || keptIds.has(row.articleId));
          const validationCount = trimmedRows.filter((row) => row.corpusRole === "validation").length;
          const newStats = {
            ...corpusStats,
            collected: trimmedRows.length,
            replay: selected.keptRows.length,
            validation: validationCount,
            retained: selected.keptRows.length + validationCount,
            estimatedReplayShare: selected.replayShare,
          };
          replayArticleIds = selected.keptRows.map((row) => row.articleId);
          snapshot = await buildSnapshot({
            registry,
            rowsRaw: trimmedRows,
            freshArticleIds,
            dir: options.paths?.snapshots,
            evalGuard,
            replayArticleIds,
            validationArticleIds,
            partition,
            corpusMode: config.trainCorpusMode,
            corpusStats: newStats,
            corpusPolicy,
            strictFreshOnly,
            selectionMetrics: newStats?.strictFresh ?? null,
          });
          corpusStats = newStats;
          logger?.warn?.(
            `[lifecycle] tokenizer replay budget removed ${selected.removedRows} replay row(s): ` +
              `${(check.share * 100).toFixed(2)}% -> ${(selected.replayShare * 100).toFixed(2)}%`,
          );
        }
      }
    }

    // ---- tokenizer-authoritative source/publisher/unit caps ----
    // Snapshot selection uses character estimates while choosing rows. Those
    // estimates are not the training denominator, so re-check the caps on the
    // exact rows with the student tokenizer before the run is created. Caps are
    // reported, never silently exceeded: a shortfall fails closed and lets the
    // continuous job wait for more diverse material.
    if (
      pythonMode &&
      !corpusOnly &&
      !config.snapshotIncludeConsumed &&
      (config.trainMaxSourceTokenShare > 0 || config.trainMaxPublisherTokenShare > 0)
    ) {
      const tokenizerPath = resolveTokenizerPath();
      if (!tokenizerPath) {
        const err = new Error("cannot verify corpus concentration: tokenizer unavailable");
        err.code = "CONCENTRATION_UNVERIFIABLE";
        throw err;
      }
      const trainingRows = snapshot.rows.filter((row) => row.corpusRole !== "validation");
      const measured = await measure(
        trainingRows.map((row) => ({ itemId: row.articleId, text: row.text })),
        { tokenizerPath, seqLen: config.trainSeqLen },
      );
      const tokenById = new Map((measured.documents ?? []).map((row) => [row.itemId, row.tokens]));
      const measuredRows = trainingRows.map((row) => ({
        ...row,
        measuredTokens: Number(tokenById.get(row.articleId) ?? 0),
      }));
      const capped = applyDiversityCaps(measuredRows, {
        maxSourceTokenShare: config.trainMaxSourceTokenShare,
        maxPublisherTokenShare: config.trainMaxPublisherTokenShare,
        maxUnitsPerSource: config.curatorMaxUnitsPerSource,
      });
      if (capped.removed.length) {
        const keptIds = new Set(capped.kept.map((row) => row.articleId));
        const removedIds = new Set(capped.removed.map((row) => row.articleId));
        const nextRows = snapshot.rows.filter((row) => row.corpusRole === "validation" || keptIds.has(row.articleId));
        freshArticleIds = freshArticleIds.filter((id) => !removedIds.has(id));
        replayArticleIds = replayArticleIds.filter((id) => !removedIds.has(id));
        if (!freshArticleIds.length) throw noEligibleMaterial();
        const validationCount = nextRows.filter((row) => row.corpusRole === "validation").length;
        corpusStats = {
          ...corpusStats,
          collected: nextRows.length,
          fresh: freshArticleIds.length,
          replay: replayArticleIds.length,
          validation: validationCount,
          retained: replayArticleIds.length + validationCount,
          sourceCapRemoved: (corpusStats?.sourceCapRemoved ?? 0) + capped.removed.length,
          capRemovedByReason: capped.removedByReason,
          capMeasuredWith: "student-tokenizer",
        };
        snapshot = await buildSnapshot({
          registry,
          rowsRaw: nextRows,
          freshArticleIds,
          dir: options.paths?.snapshots,
          evalGuard,
          replayArticleIds,
          validationArticleIds,
          partition,
          corpusMode: config.trainCorpusMode,
          corpusStats,
          corpusPolicy,
          strictFreshOnly,
          selectionMetrics: corpusStats?.strictFresh ?? null,
        });
        logger?.warn?.(
          `[lifecycle] tokenizer diversity caps removed ${capped.removed.length} row(s): ` +
            JSON.stringify(capped.removedByReason),
        );
      } else {
        corpusStats = {
          ...corpusStats,
          capMeasuredWith: "student-tokenizer",
          capShortfall: null,
        };
      }
    }

    // Recompute the final subject mix after tokenizer-authoritative diversity
    // caps. A subject can be removed here even though the pre-cap cohort passed.
    if (config.trainSubjectBalanceEnabled && corpusStats?.subjectBalance) {
      const finalFreshIds = new Set(freshArticleIds);
      const finalFreshRows = snapshot.rows.filter((row) => finalFreshIds.has(row.articleId) && row.corpusRole !== "validation");
      const actualBalance = summarizeSubjectBalance(corpusStats.subjectBalance, finalFreshRows);
      corpusStats = {
        ...corpusStats,
        subjectBalance: actualBalance,
        freshSubjectDistribution: summarizeSubjectDistribution(finalFreshRows),
      };
      if (config.trainSubjectBalanceStrict && actualBalance?.missingDocuments > 0) {
        const err = new Error(
          `subject-balanced selection has insufficient eligible material after final caps for: ${(actualBalance.missingSubjects ?? []).join(", ")}`,
        );
        err.code = "INSUFFICIENT_SUBJECT_BALANCE";
        err.missingSubjects = actualBalance.missingSubjects ?? [];
        err.subjectBalance = actualBalance;
        throw err;
      }
    }

    // ---- tokenizer-authoritative validation capacity ----
    // The partition target is only an estimate. Measure the actual holdout with
    // the student tokenizer and, when it cannot form the requested blocks,
    // expand the prospective validation cohort before any run is created. If
    // capacity still cannot be met, the authoritative preflight below fails
    // closed; continuous jobs then wait for more material.
    if (
      pythonMode &&
      !validationBank &&
      validationPolicy === "document-source-disjoint" &&
      typeof t.preflight === "function" &&
      partition
    ) {
      const tokenizerPath = resolveTokenizerPath();
      if (tokenizerPath) {
        const requestedBlocks = Math.max(1, Number(config.trainValBlocks) || 1);
        const seqLen = Math.max(1, Number(config.trainSeqLen) || 1);
        let measured = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const validationRows = snapshot.rows.filter((row) => row.corpusRole === "validation");
          if (!validationRows.length) break;
          measured = await measure(
            validationRows.map((row) => ({ itemId: row.articleId, text: row.text })),
            { tokenizerPath, seqLen },
          );
          const actualBlocks = Number(measured.blocksIfConcatenated) || 0;
          if (actualBlocks >= requestedBlocks) break;
          if (attempt === 2) break;

          const targetTokens = Math.max(
            Number(partition.targetTokens) || 0,
            Number(partition.requestedTargetTokens) || 0,
            requestedBlocks * seqLen,
          );
          const actualTokens = Math.max(0, Number(measured.totalTokens) || 0);
          const tokenScale = actualTokens > 0 ? targetTokens / actualTokens : 2;
          const missingTokens = Math.max(0, requestedBlocks * seqLen - actualTokens);
          const expandedTarget = Math.max(
            Math.ceil(targetTokens * 2),
            Math.ceil((targetTokens + missingTokens * tokenScale) * 1.1),
          );
          if (expandedTarget <= targetTokens) break;

          const historicalArticleIds = new Set(priorExposed ?? []);
          for (const row of snapshot.rows) {
            if (!freshForPartition.has(row.articleId)) historicalArticleIds.add(row.articleId);
          }
          const partitionRows = evalGuard.filter(snapshot.rows).kept;
          const nextPartition = buildPartition({
            rows: partitionRows,
            splitSeed: config.trainValidationSeed,
            validationFraction: 0,
            validationTargetTokens: expandedTarget,
            minValidationTokens: config.trainMinValidationTokens,
            minValidationClusters: config.trainMinValidationClusters,
            historicalArticleIds,
            requireProspective: requireProspectiveValidation,
          });
          const validationIds = new Set(nextPartition.validationArticleIds);
          const replayIds = new Set(replayArticleIds);
          const nextRows = snapshot.rows.map((row) => {
            if (replayIds.has(row.articleId)) return { ...row, corpusRole: "replay" };
            if (validationIds.has(row.articleId)) return { ...row, corpusRole: "validation" };
            const next = { ...row };
            delete next.corpusRole;
            return next;
          });
          const keptIds = new Set(nextRows.map((row) => row.articleId));
          const nextFreshIds = [...freshForPartition].filter((id) => keptIds.has(id) && !validationIds.has(id));
          if (!nextFreshIds.length && !corpusOnly) throw noEligibleMaterial();
          const validationCount = nextRows.filter((row) => row.corpusRole === "validation").length;
          const nextStats = {
            ...corpusStats,
            collected: nextRows.length,
            fresh: nextFreshIds.length,
            replay: replayArticleIds.length,
            validation: validationCount,
            retained: replayArticleIds.length + validationCount,
          };
          logger?.warn?.(
            `[lifecycle] validation holdout measured ${Number(measured.blocksIfConcatenated) || 0}/${requestedBlocks} blocks; ` +
              `expanding target ${targetTokens} -> ${expandedTarget} tokens`,
          );
          partition = nextPartition;
          validationArticleIds = nextPartition.validationArticleIds;
          freshArticleIds = nextFreshIds;
          corpusStats = nextStats;
          snapshot = await buildSnapshot({
            registry,
            rowsRaw: nextRows,
            freshArticleIds,
            dir: options.paths?.snapshots,
            evalGuard,
            replayArticleIds,
            validationArticleIds,
            partition,
            corpusMode: config.trainCorpusMode,
            corpusStats,
            corpusPolicy,
            strictFreshOnly,
            selectionMetrics: corpusStats?.strictFresh ?? null,
          });
        }
        const actualBlocks = Number(measured?.blocksIfConcatenated) || 0;
        if (actualBlocks < requestedBlocks) {
          const err = new Error(
            `validation holdout forms ${actualBlocks}/${requestedBlocks} blocks after tokenizer-aware expansion`,
          );
          err.code = "INSUFFICIENT_VALIDATION";
          err.blockCount = actualBlocks;
          err.validationBlockCount = actualBlocks;
          err.requestedBlocks = requestedBlocks;
          err.validationShortfall = requestedBlocks - actualBlocks;
          throw err;
        }
      }
    }

    // Final subject-mix check after ALL fresh-row mutations, including
    // tokenizer-driven validation expansion. This is the last point before the
    // curriculum/run is created.
    if (config.trainSubjectBalanceEnabled && corpusStats?.subjectBalance) {
      const finalFreshIds = new Set(freshArticleIds);
      const finalFreshRows = snapshot.rows.filter((row) => finalFreshIds.has(row.articleId) && row.corpusRole !== "validation");
      const actualBalance = summarizeSubjectBalance(corpusStats.subjectBalance, finalFreshRows);
      corpusStats = {
        ...corpusStats,
        subjectBalance: actualBalance,
        freshSubjectDistribution: summarizeSubjectDistribution(finalFreshRows),
      };
      if (config.trainSubjectBalanceStrict && actualBalance?.missingDocuments > 0) {
        const err = new Error(
          `subject-balanced selection has insufficient eligible material after validation partitioning for: ${(actualBalance.missingSubjects ?? []).join(", ")}`,
        );
        err.code = "INSUFFICIENT_SUBJECT_BALANCE";
        err.missingSubjects = actualBalance.missingSubjects ?? [];
        err.subjectBalance = actualBalance;
        throw err;
      }
    }

    if (strictFreshOnly) {
      assertStrictSnapshotSelection({ snapshot, freshArticleIds, validationArticleIds });
      const finalFreshRows = rows.filter((row) => row.corpusRole !== "validation" && row.corpusRole !== "replay");
      corpusStats = {
        ...corpusStats,
        strictFresh: {
          ...(corpusStats.strictFresh ?? {}),
          finalFreshArticles: freshArticleIds.length,
          finalEstimatedTokens: finalFreshRows.reduce((n, row) => n + estimateTokenCount(row.text), 0),
        },
        strictSnapshot: {
          datasetId: snapshot.manifest.datasetId,
          datasetVersion: snapshot.manifest.datasetVersion,
          datasetFile: snapshot.manifest.file,
          articleIds: snapshot.manifest.articleIds ?? [],
          contentHashes: snapshot.manifest.articleContentHashes ?? [],
          canonicalUrls: snapshot.manifest.articleCanonicalUrls ?? [],
          freshArticleIds: snapshot.manifest.freshArticleIds ?? [],
          replayArticleIds: snapshot.manifest.replayArticleIds ?? [],
        },
      };
    }

    // ---- validated curriculum plan ----
    const storeStats = typeof store.getStats === "function" ? store.getStats() : {};
    let plan;
    if (planBuilder) {
      const raw = await planBuilder(storeStats);
      const validated = validateCurriculum(raw?.plan ?? raw, { maxTotalExamples: limit });
      plan = validated.ok && validated.normalized ? validated : fallbackCurriculum(storeStats, { maxTotalExamples: limit });
    } else {
      plan = fallbackCurriculum(storeStats, { maxTotalExamples: limit });
    }
    const planRecord = flattenPlan(plan, snapshot);
    const planFile = await persistPlan(planRecord, options.paths?.plans ?? config.paths.plans);

    // ---- TrainingRun record (status: created) ----
    // The Python path resolves its committed parent FIRST: the registry baseline
    // model and the run's baseModel must reference the real serving lineage. An
    // explicit training-parent (from the dashboard selector) is validated
    // fail-closed via resolveVersion and never silently swapped for the active
    // pointer.
    // The stable baseline is what the publication gate compares against. The
    // training baseline may instead be the durable working checkpoint; those are
    // deliberately different identities.
    const pythonBaseline = pythonMode
      ? requestedParent
        ? explicitParentBaseline ?? (typeof t.resolveVersion === "function" ? await t.resolveVersion(requestedParent) : null)
        : await t.resolveBaseline()
      : null;
    if (pythonMode && requestedParent && !pythonBaseline) {
      throw new Error(`trainer cannot resolve an explicit parent version (${requestedParent})`);
    }
    const stableBaseline = pythonBaseline;
    let trainingBaseline = pythonBaseline;
    let workingBaseline = null;
    let parentSelection = requestedParent
      ? (carryOptimizerFromParent ? "explicit-carry" : "explicit")
      : "stable";
    let workingResolveError = null;
    let workingRollback = null;
    const workingSupported =
      pythonMode &&
      stagingSupported &&
      !requestedParent &&
      config.trainUseWorkingCheckpoint &&
      typeof t.resolveWorking === "function" &&
      typeof t.setWorking === "function";
    if (workingSupported) {
      try {
        workingBaseline = await t.resolveWorking();
      } catch (err) {
        // Do not silently pretend the working checkpoint does not exist. Record
        // the failure and use the stable baseline only through this explicit
        // fallback path.
        workingResolveError = err;
        parentSelection = "stable-fallback-working-error";
        logger?.warn?.(`[lifecycle] working checkpoint could not be resolved; using stable baseline: ${err.message}`);
      }
      if (workingBaseline) {
        trainingBaseline = workingBaseline;
        parentSelection = "working";
        // Cumulative drift rollback: the working pointer records the drift seen
        // when it advanced. If it is already beyond the configured budget, do not
        // keep training from it. Restore the explicit last-known-good checkpoint
        // (or the stable baseline when no anchor exists) before building the run.
        const pointer = workingBaseline.pointer ?? null;
        const drift = Number(pointer?.drift);
        const maxDrift = Number(config.workingGuard?.maxDriftNats);
        if (Number.isFinite(drift) && maxDrift > 0 && drift > maxDrift) {
          const target = workingBaseline.lastGoodVersion ?? stableBaseline?.version ?? null;
          if (target && target !== workingBaseline.version) {
            await t.setWorking(target, {
              reason: "cumulative drift rollback",
              rolledBackFrom: workingBaseline.version,
              drift,
              maxDrift,
            });
            const restored = typeof t.resolveWorking === "function" ? await t.resolveWorking() : null;
            workingBaseline = restored;
            trainingBaseline = restored ?? stableBaseline;
            parentSelection = "working-rollback-last-good";
            workingRollback = {
              from: pointer?.version ?? null,
              to: target,
              drift,
              maxDrift,
            };
            logger?.warn?.(`[lifecycle] working drift ${drift.toFixed(4)} > ${maxDrift}; rolled back ${workingRollback.from} -> ${target}`);
          }
        }
      } else if (!workingResolveError) {
        parentSelection = "stable-bootstrap-working";
      }
    }

    const workingCarry = workingSupported && parentSelection === "working";
    let optimizerCarryMode = carryOptimizerFromParent
      ? "explicit-parent"
      : workingCarry
        ? "working-parent"
        : "none";
    let optimizerParentVersion = optimizerCarryMode === "none"
      ? null
      : (trainingBaseline?.version ?? null);
    let workingOptimizerSource = null;
    if (workingCarry && trainingBaseline?.version) {
      const storeRoot = config.pythonStore ?? resolveStoreRoot();
      const freshPath = path.join(storeRoot, "_runs", `${trainingBaseline.version}.fresh.train-state.pt`);
      const legacyPath = path.join(storeRoot, "_runs", `${trainingBaseline.version}.train-state.pt`);
      const sourcePath = existsSync(freshPath) ? freshPath : legacyPath;
      if (existsSync(sourcePath)) {
        workingOptimizerSource = {
          path: sourcePath,
          sha256: await sha256File(sourcePath),
          fresh: sourcePath === freshPath,
        };
      }
    }
    // RNG is only meaningful alongside a carried optimizer state. When the
    // working state is absent, preserve the existing reset-to-fresh fallback
    // instead of turning it into a hard RNGStateError.
    const workingRngCarry = workingCarry && Boolean(workingOptimizerSource);
    optimizerCarryRecord = carryOptimizerFromParent
      ? {
          required: true,
          mode: "explicit-parent",
          sourceVersion: trainingBaseline?.version ?? null,
          sourcePath: optimizerCarryProvenance?.optimizerPath ?? null,
          sourceSha256: optimizerCarryProvenance?.optimizerSha256 ?? null,
          stepsCompleted: optimizerCarryProvenance?.optimizerSteps ?? null,
          stateTensors: optimizerCarryProvenance?.stateTensors ?? null,
          rngStateRequested: true,
          rngStatePresent: optimizerCarryProvenance?.rngStatePresent ?? false,
          rngStateRestored: null,
          rngStateUnconfirmed: true,
          rngStateSourceVersion: trainingBaseline?.version ?? null,
          rngStateSourceSha256: optimizerCarryProvenance?.rngStateSourceSha256 ?? null,
          localStepsCompleted: optimizerCarryProvenance?.localStepsCompleted ?? optimizerCarryProvenance?.optimizerSteps ?? null,
          adamwStepCounterBefore: optimizerCarryProvenance?.adamwStepCounter ?? null,
          adamwStepCounterAfter: null,
          adamwStepCounter: optimizerCarryProvenance?.adamwStepCounter ?? null,
          adamwStepCounterConsistent: optimizerCarryProvenance?.adamwStepCounterConsistent ?? null,
          adamwStepCounterValues: optimizerCarryProvenance?.adamwStepCounterValues ?? null,
          optimizerStateSha256Before: null,
          optimizerStateSha256After: null,
          carriedFields: optimizerCarryProvenance?.availableFields ?? ["optimizer"],
          notCarriedFields: optimizerCarryProvenance?.notCarriedFields ?? [],
        }
      : workingCarry
        ? {
            required: false,
            mode: "working-parent",
            sourceVersion: trainingBaseline?.version ?? null,
            sourcePath: workingOptimizerSource?.path ?? null,
            sourceSha256: workingOptimizerSource?.sha256 ?? null,
            sourceFresh: workingOptimizerSource?.fresh === true,
            rngStateRequested: workingRngCarry,
            rngStatePresent: null,
            rngStateRestored: null,
            rngStateSourceVersion: workingRngCarry ? trainingBaseline?.version ?? null : null,
            carriedFields: workingRngCarry ? ["optimizer", "rngState"] : ["optimizer"],
          }
        : null;
    optimizerStepSemantics = optimizerCarryRecord
      ? {
          localStepsCompleted: optimizerCarryRecord.localStepsCompleted,
          adamwStepCounter: optimizerCarryRecord.adamwStepCounter,
          adamwStepCounterConsistent: optimizerCarryRecord.adamwStepCounterConsistent,
          adamwStepCounterValues: optimizerCarryRecord.adamwStepCounterValues,
          semantics: "localStepsCompleted is this run's step count; adamwStepCounter is the carried AdamW epoch",
        }
      : null;

    // ---- corpus preflight (Python path only) ----
    // A snapshot shorter than one `--seq-len` block cannot train. Sizing it here
    // (tokenizer only, no model load) keeps a too-small snapshot from ever
    // becoming a failed TrainingRun, and lets a continuous job wait for more
    // material instead of crashing with a Python traceback. The same response
    // carries the authoritative training-token/block counts that size the epoch
    // budget and enforce the minimum-data gate.
    let corpusPreflight = null;
    let trainingBudget = null;
    let minimumData = null;
    if (pythonMode && typeof t.preflight === "function") {
      const info = await t.preflight({
        datasetFile: snapshot.manifest.file,
        parentVersion: trainingBaseline?.version ?? null,
        valBlocks: config.trainValBlocks,
      });
      if (info && info.ok === false) {
        const err = new Error(
          info.error ?? "insufficient corpus: the snapshot cannot form one training block",
        );
        err.code = info.code ?? "INSUFFICIENT_CORPUS";
        err.blockCount = info.blockCount ?? 0;
        throw err;
      }
      corpusPreflight = info ?? null;
      const freshTokens = Number(info?.freshTokensSeen ?? 0);
      if (config.trainMinFreshTokens > 0 && Number.isFinite(freshTokens) && freshTokens < config.trainMinFreshTokens) {
        const err = new Error(
          `fresh training delta has ${freshTokens} token(s), below the minimum of ${config.trainMinFreshTokens}`,
        );
        err.code = "INSUFFICIENT_FRESH_DATA";
        err.tokens = freshTokens;
        err.minFreshTokens = config.trainMinFreshTokens;
        throw err;
      }
      const requestedValBlocks = Math.max(0, Number(config.trainValBlocks) || 0);
      const actualValBlocks = Number(info?.validationBlockCount);
      if (requestedValBlocks > 0 && Number.isFinite(actualValBlocks) && actualValBlocks < requestedValBlocks) {
        const shortfall = Number.isFinite(Number(info?.validationShortfall))
          ? Number(info.validationShortfall)
          : requestedValBlocks - actualValBlocks;
        const err = new Error(
          `validation holdout forms ${actualValBlocks}/${requestedValBlocks} blocks ` +
            `(shortfall ${shortfall}); refusing to create a promotion-eligible run`,
        );
        err.code = "INSUFFICIENT_VALIDATION";
        err.blockCount = actualValBlocks;
        err.validationBlockCount = actualValBlocks;
        err.requestedBlocks = requestedValBlocks;
        err.validationShortfall = shortfall;
        throw err;
      }
      minimumData = checkMinimumTrainingData({
        trainTokensSeen: info?.trainTokensSeen,
        minUniqueTokens: config.trainMinUniqueTokens,
      });
      if (!minimumData.ok) {
        const err = new Error(minimumData.reason);
        err.code = "INSUFFICIENT_TRAINING_DATA";
        err.tokens = minimumData.tokens;
        err.minUniqueTokens = minimumData.floor;
        throw err;
      }
      const trainBlockCount = Number(info?.trainBlockCount);
      if (Number.isInteger(trainBlockCount) && trainBlockCount > 0) {
        trainingBudget = computeTrainingBudget({
          trainBlockCount,
          targetEpochs: config.trainTargetEpochs,
          maxSteps: config.trainMaxSteps,
          microBatch: config.trainMicroBatch,
          gradAccum: config.trainGradAccum,
          minSteps: config.trainMinSteps,
          seqLen: config.trainSeqLen,
        });
        if (!trainingBudget.meetsMinimum) {
          const err = new Error(trainingBudget.minimumReason);
          err.code = "INSUFFICIENT_TRAINING_STEPS";
          err.trainingBudget = trainingBudget;
          err.corpusStats = corpusStats;
          throw err;
        }
      }
    }
    if (strictFreshOnly && corpusPreflight) {
      corpusStats = {
        ...corpusStats,
        strictSnapshot: {
          ...(corpusStats.strictSnapshot ?? {}),
          measuredFreshTokens: Number(corpusPreflight.freshTokensSeen ?? 0),
          measuredTrainTokens: Number(corpusPreflight.trainTokensSeen ?? 0),
          measuredTrainBlocks: Number(corpusPreflight.trainBlockCount ?? 0),
        },
      };
    }

    // The trainer preflight is the authoritative final measurement: it packs
    // the exact snapshot the trainer will consume. Fail closed if composition
    // is still outside the configured target plus tolerance.
    if (pythonMode && config.trainReplayPercent > 0 && corpusPreflight && Number.isFinite(corpusPreflight.trainTokensSeen) && corpusPreflight.trainTokensSeen > 0) {
      const freshTokens = Number(corpusPreflight.freshTokensSeen ?? 0);
      const replayTokens = Number(corpusPreflight.replayTokensSeen ?? 0);
      const check = replayShareWithinTolerance({
        freshTokens,
        replayTokens,
        replayPercent: config.trainReplayPercent,
        tolerancePoints: config.trainReplayTolerancePoints,
      });
      if (!check.withinTolerance) {
        // The tokenizer budget above measured the snapshot before the trainer
        // packed it. Fragment packing can drop fresh material and push the
        // realized replay share over tolerance even when the snapshot looked
        // compliant. Trim replay to the measured budget instead of discarding
        // every replay row; only a genuinely empty replay result is fresh-only.
        const withoutReplay = snapshot.rows.filter((row) => row.corpusRole !== "replay");
        if (withoutReplay.length === snapshot.rows.length) {
          const err = new Error(
            `replay composition ${(check.share * 100).toFixed(2)}% exceeds ${config.trainReplayPercent}% ` +
              `(+${config.trainReplayTolerancePoints} points) in the final trainer preflight`,
          );
          err.code = "REPLAY_SHARE_EXCEEDED";
          err.replayShare = check.share;
          err.corpusPreflight = corpusPreflight;
          throw err;
        }
        const selected = selectReplayWithinBudget({
          replayRows: snapshot.rows.filter((row) => row.corpusRole === "replay"),
          tokenById,
          freshTokens,
          replayPercent: config.trainReplayPercent,
        });
        const keptReplayRows = selected.keptRows;
        const keptIds = new Set(keptReplayRows.map((row) => row.articleId));
        const rebuiltRows = keptReplayRows.length
          ? snapshot.rows.filter((row) => row.corpusRole !== "replay" || keptIds.has(row.articleId))
          : withoutReplay;
        const validationCount = rebuiltRows.filter((row) => row.corpusRole === "validation").length;
        const replayTokensAfterTrim = keptReplayRows.reduce((n, row) => n + (tokenById.get(row.articleId) ?? 0), 0);
        const replayHealth = {
          ...(corpusStats?.replayHealth ?? {}),
          requestedPercent: config.trainReplayRequestedPercent,
          selectionEnabled: config.trainReplaySelectionEnabled,
          selectedRows: keptReplayRows.length,
          selectedTokens: replayTokensAfterTrim,
          droppedRows: selected.removedRows,
          droppedTokens: Math.max(0, replayTokens - replayTokensAfterTrim),
          actualShare: selected.replayShare,
          zeroReason: keptReplayRows.length ? "final-preflight-trimmed" : "replay-unavailable-after-trim",
        };
        const newStats = {
          ...corpusStats,
          collected: rebuiltRows.length,
          replay: keptReplayRows.length,
          validation: validationCount,
          retained: keptReplayRows.length + validationCount,
          estimatedReplayShare: selected.replayShare,
          replayHealth,
        };
        replayArticleIds = keptReplayRows.map((row) => row.articleId);
        snapshot = await buildSnapshot({
          registry,
          rowsRaw: rebuiltRows,
          freshArticleIds,
          dir: options.paths?.snapshots,
          evalGuard,
          replayArticleIds,
          validationArticleIds,
          partition,
          corpusMode: config.trainCorpusMode,
          corpusStats: newStats,
          corpusPolicy,
          strictFreshOnly,
          selectionMetrics: newStats?.strictFresh ?? null,
        });
        corpusStats = newStats;
        const retryInfo = await t.preflight({
          datasetFile: snapshot.manifest.file,
          parentVersion: trainingBaseline?.version ?? null,
          valBlocks: config.trainValBlocks,
        });
        if (retryInfo && retryInfo.ok === false) {
          const err = new Error(retryInfo.error ?? "insufficient corpus after replay trim");
          err.code = retryInfo.code ?? "INSUFFICIENT_CORPUS";
          err.blockCount = retryInfo.blockCount ?? 0;
          throw err;
        }
        corpusPreflight = retryInfo ?? null;
        const retryFresh = Number(retryInfo?.freshTokensSeen ?? 0);
        const retryReplay = Number(retryInfo?.replayTokensSeen ?? 0);
        const retryCheck = replayShareWithinTolerance({
          freshTokens: retryFresh,
          replayTokens: retryReplay,
          replayPercent: config.trainReplayPercent,
          tolerancePoints: config.trainReplayTolerancePoints,
        });
        if (!retryCheck.withinTolerance) {
          const err = new Error(
            `replay composition ${(retryCheck.share * 100).toFixed(2)}% still exceeds tolerance after replay trim`,
          );
          err.code = "REPLAY_SHARE_EXCEEDED";
          err.replayShare = retryCheck.share;
          err.corpusPreflight = retryInfo;
          throw err;
        }
        if (config.trainMinFreshTokens > 0 && retryFresh < config.trainMinFreshTokens) {
          const err = new Error(
            `fresh training delta has ${retryFresh} token(s), below the minimum of ${config.trainMinFreshTokens}`,
          );
          err.code = "INSUFFICIENT_FRESH_DATA";
          err.tokens = retryFresh;
          err.minFreshTokens = config.trainMinFreshTokens;
          throw err;
        }
        corpusStats = {
          ...corpusStats,
          replayHealth: {
            ...corpusStats.replayHealth,
            actualShare: retryCheck.share,
            selectedTokens: retryReplay,
            freshTokens: retryFresh,
          },
        };
        logger?.warn?.(
          `[lifecycle] final replay preflight ${(check.share * 100).toFixed(2)}% > tolerance; ` +
            `trimmed replay to ${(retryCheck.share * 100).toFixed(2)}% ` +
            `(${keptReplayRows.length} row(s), ${selected.removedRows} dropped)`,
        );
      }
    }
    // The fixed cadence was sized for 60-step runs. Tighten it to the ACTUAL
    // budget so a short run still records enough finite validation observations
    // to classify a trend (the configured value remains a cap; 0 stays disabled).
    const effectiveEvalEvery = computeEvaluationCadence({
      steps: trainingBudget?.steps ?? config.trainSteps,
      configuredEvalEvery: config.trainEvalEvery,
    });
    if (trainingBudget) trainingBudget.effectiveEvalEvery = effectiveEvalEvery;
    const stableModel = pythonMode
      ? await ensurePythonBaselineModel(registry, stableBaseline)
      : await ensureBaselineModel(registry);
    const baselineModel = pythonMode && trainingBaseline && trainingBaseline.version !== stableBaseline?.version
      ? await ensurePythonBaselineModel(registry, trainingBaseline)
      : stableModel;
    const run = await registry.createRun({
      baseModel: baselineModel.modelId,
      baseModelVersion: trainingBaseline?.version ?? null,
      stableBaselineVersion: stableBaseline?.version ?? null,
      parentSelection,
      optimizerParentVersion,
      optimizerCarryMode,
      optimizerCarry: optimizerCarryRecord,
      optimizerStepSemantics,
      workingRollback,
      datasetId: snapshot.manifest.datasetId,
      datasetVersion: snapshot.manifest.datasetVersion,
      datasetFile: snapshot.manifest.file,
      recordCount: snapshot.manifest.recordCount,
      criticModel: config.criticModel,
      criticVersion: config.criticVersion,
      rubricVersion: config.rubricVersion,
      curriculumVersion: config.curriculumVersion,
      curriculum: plan.curriculum,
      planFile,
      trainerVersion: trainer?.version ?? config.trainerVersion,
      trainerKind: trainer?.kind ?? config.trainerKind,
      examplesAvailable: rows.length,
      // Advisory only (e.g. an undersized frozen evaluation set). Recorded on
      // the run so the shortfall stays explainable after the fact; it never
      // gates the run or the promotion decision.
      evaluationSetSize: evalSet.size,
      evaluationWarnings: evalSet.warnings ?? [],
      trainingBudget,
      corpusMode: config.trainCorpusMode,
      corpusPolicy,
      corpusStats,
      candidateIdentity: options.candidateIdentity ?? null,
      validationPolicy,
      partition: partition
        ? {
            policyVersion: partition.policyVersion,
            clusterPolicyVersion: partition.clusterPolicyVersion,
            splitSeed: partition.splitSeed,
            splitHash: partition.splitHash,
            exposure: partition.exposure,
            stats: partition.stats,
          }
        : null,
      corpusPreflight: corpusPreflight
        ? {
            trainBlockCount: corpusPreflight.trainBlockCount ?? null,
            blockCount: corpusPreflight.blockCount ?? null,
            trainTokensSeen: corpusPreflight.trainTokensSeen ?? null,
            tokensSeen: corpusPreflight.tokensSeen ?? null,
            validationBlockCount: corpusPreflight.validationBlockCount ?? null,
            validationTokensSeen: corpusPreflight.validationTokensSeen ?? null,
            freshTokensSeen: corpusPreflight.freshTokensSeen ?? null,
            replayTokensSeen: corpusPreflight.replayTokensSeen ?? null,
            freshDocumentCount: corpusPreflight.freshDocumentCount ?? null,
            replayDocumentCount: corpusPreflight.replayDocumentCount ?? null,
            validationShortfall: corpusPreflight.validationShortfall ?? null,
            corpusSplitMode: corpusPreflight.corpusSplitMode ?? null,
          }
        : null,
      minimumTrainingData: minimumData,
    });
    runId = run.runId;
    registry.bindRunLock(runId);
    await registry.runEvent(runId, { status: "running", note: "snapshot+plan locked in" });

    // Initialize the run manifest for crash recovery and audit (Refinements #1, #2, #3).
    // The manifest is persisted to disk so that on restart we can recover the
    // last completed stage without double‑consuming or incorrectly activating.
    manifestPath = path.join(options.paths?.snapshots ?? config.paths.snapshots, `${runId}-manifest.json`);
    manifest = {
      runId,
      status: "created",
      candidateIdentity: options.candidateIdentity ?? null,
      validationPolicy,
      partition: partition
        ? {
            policyVersion: partition.policyVersion,
            clusterPolicyVersion: partition.clusterPolicyVersion,
            splitSeed: partition.splitSeed,
            splitHash: partition.splitHash,
            exposure: partition.exposure,
            stats: partition.stats,
          }
        : null,
      snapshotArticleIds: snapshot.rows.map((r) => r.articleId),
      freshArticleIds: snapshot.manifest.freshArticleIds ?? [],
      evaluationOnly: Boolean(evaluationOnly),
      evaluationOnlyScope,
      strictFreshOnly,
      strictSelection: corpusStats?.strictFresh ?? null,
      strictSnapshot: corpusStats?.strictSnapshot ?? null,
      corpusPolicy,
      replaySelection: {
        requestedPercent: config.trainReplayRequestedPercent,
        effectivePercent: config.trainReplayPercent,
        selectedRows: corpusStats?.replay ?? 0,
        actualShare: corpusStats?.estimatedReplayShare ?? 0,
      },
      evaluationSetHash: computeFileHash(evalSet.file),
      // Written as soon as the candidate version exists; the durable link that
      // lets a restarted process re-drive a promotion whose in-process
      // `trainingResult` is gone. Without it, recovery could not name the version.
      resultVersion: null,
      resultParentVersion: trainingBaseline?.version ?? null,
      stableBaselineVersion: stableBaseline?.version ?? null,
      parentSelection,
      optimizerParentVersion,
      optimizerCarryMode,
      optimizerCarry: optimizerCarryRecord,
      optimizerStepSemantics,
      workingRollback,
      workingDecision: null,
      workingVersion: null,
      workingAdvanced: false,
      resultModelId: null,
      baselineLoss: null,
      candidateLoss: null,
      decision: null,
      published: false,
      consumed: false,
      activated: false,
      error: null,
    };
    await persistManifest(manifestPath, manifest);
    manifest = await updateManifest(manifestPath, manifest, { status: "running" });

    // ---- BASELINE evaluation (before training) ----
    // The parent (active) version is immutable, so its loss on the frozen eval set
    // is immutable for a given eval configuration. Cache it so a run only ever
    // evaluates the CANDIDATE; a miss (or a changed config / re-frozen set) just
    // re-evaluates. The key includes the eval-set content hash + hyperparameters.
    const baselineKey = pythonMode
      ? baselineCacheKey({
          version: stableBaseline.version,
          evalSetHash: computeFileHash(evalSet.file),
          seqLen: config.promoteEvalSeqLen,
          microBatch: config.promoteEvalMicroBatch,
          device: config.studentDevice,
          perDocument: config.promotePerDocument,
          codeFingerprint: options.candidateIdentity?.trainer?.fingerprint ?? null,
        })
      : null;
    if (pythonMode && baselineKey) {
      const cached = loadEvalCache(registry.dir)[baselineKey];
      if (cached?.ok && cacheEntrySatisfiesEvidence(cached, { perDocument: config.promotePerDocument })) {
        baselineResult = cached;
      } else if (cached?.ok) {
        logger?.warn?.(
          `[lifecycle] ignoring stale baseline cache entry for ${stableBaseline.version}: per-document evidence ${config.promotePerDocument ? "missing" : "not required"}`,
        );
      }
    }
    if (!baselineResult) {
      baselineResult = pythonMode
        ? await evaluateLoss({
            version: stableBaseline.version,
            evalSetFile: evalSet.file,
            store: config.pythonStore ?? undefined,
            bin: config.pythonBin ?? undefined,
            device: config.studentDevice,
          })
        : await evaluator.evaluate({
            modelId: baselineModel.modelId,
            kind: "baseline",
            evalSet,
            statusLog: () => registry.runEvent(runId, { status: "running", note: "baseline evaluation complete" }),
          });
      if (
        pythonMode &&
        baselineKey &&
        baselineResult?.ok &&
        cacheEntrySatisfiesEvidence(baselineResult, { perDocument: config.promotePerDocument })
      ) {
        const cache = loadEvalCache(registry.dir);
        cache[baselineKey] = baselineResult;
        saveEvalCache(registry.dir, cache);
      }
    }
    if (pythonMode) {
      await recordPythonEvaluation(registry, {
        runId,
        kind: "baseline",
        version: stableBaseline.version,
        modelId: stableModel.modelId,
        result: baselineResult,
        evalSet,
        identity: options.candidateIdentity ?? null,
      });
    }
    if (pythonMode && workingSupported && trainingBaseline && trainingBaseline.version !== stableBaseline.version) {
      workingParentResult = await evaluateLoss({
        version: trainingBaseline.version,
        evalSetFile: evalSet.file,
        store: config.pythonStore ?? undefined,
        bin: config.pythonBin ?? undefined,
        device: config.studentDevice,
      });
      if (!workingParentResult?.ok) {
        const err = new Error(`working checkpoint ${trainingBaseline.version} could not be evaluated: ${workingParentResult?.error ?? "unknown error"}`);
        err.code = "WORKING_CHECKPOINT_UNREADABLE";
        throw err;
      }
      if (pythonMode) {
        await recordPythonEvaluation(registry, {
          runId,
          kind: "working-parent",
          version: trainingBaseline.version,
          modelId: baselineModel.modelId,
          result: workingParentResult,
          evalSet,
          identity: options.candidateIdentity ?? null,
        });
      }
    } else if (pythonMode) {
      workingParentResult = baselineResult;
    }

    // ---- train (never touches the live buffer; reads the snapshot file) ----
    // With a staging-capable trainer the candidate is built as an UNPUBLISHED
    // `vNNN.tmp`; it becomes an immutable `vNNN` only if the loss gate promotes
    // it. Without staging support (stub/fake trainers) the trainer publishes
    // immediately, exactly as before.
    trainingResult = await t.train({
      datasetFile: snapshot.manifest.file,
      baseModel: baselineModel.modelId,
      runId,
      stageOnly: stagingSupported,
      configuration: {
        plan,
        checkpointDir: options.paths?.models ?? config.paths.models,
        recordCount: snapshot.manifest.recordCount,
        parentVersion: trainingBaseline?.version ?? null,
        carryOptimizer: carryOptimizerFromParent || workingCarry,
        requireParentOptimizer: carryOptimizerFromParent,
        carryRngState: carryOptimizerFromParent || workingRngCarry,
        // Data-derived budget when the preflight could size the corpus; the
        // adapter falls back to its fixed legacy default when it could not.
        steps: trainingBudget?.steps ?? null,
        minSteps: trainingBudget?.minSteps ?? 0,
        documentBoundary: config.trainDocumentBoundary,
        valBlocks: config.trainValBlocks,
        evalEvery: effectiveEvalEvery,
        targetEpochs: config.trainTargetEpochs,
        maxSteps: config.trainMaxSteps,
        trainBlockCount: trainingBudget?.trainBlockCount ?? null,
        seed: config.trainSeed,
        validationPolicy,
      },
    });

    if (optimizerCarryRecord) {
      const resetReason = trainingResult.carryStateResetReason ?? null;
      if (resetReason) {
        // The parent is unsafe to carry: legacy-misaligned, missing or corrupt.
        // Nothing from that state is used; expose the reset at every provenance layer.
        optimizerCarryMode = "reset-no-parent-state";
        optimizerParentVersion = null;
        optimizerCarryRecord = {
          ...optimizerCarryRecord,
          required: false,
          mode: "reset-no-parent-state",
          carryStateResetReason: resetReason,
          carriedFields: [],
          notCarriedFields: ["optimizer", "rngState"],
          rngStateRequested: false,
          rngStatePresent: false,
          rngStateRestored: false,
          rngStateUnconfirmed: false,
          localStepsCompleted: trainingResult.localStepsCompleted ?? trainingResult.stepsCompleted ?? null,
          checkpointStepsCompleted: trainingResult.checkpointStepsCompleted ?? trainingResult.localStepsCompleted ?? null,
          computedStepsCompleted: trainingResult.stepsCompleted ?? null,
          adamwStepCounterBefore: null,
          adamwStepCounterAfter: trainingResult.adamwStepCounterAfter ?? trainingResult.adamwStepCounter ?? null,
          adamwStepCounter: trainingResult.adamwStepCounterAfter ?? trainingResult.adamwStepCounter ?? null,
          adamwStepCounterConsistent: trainingResult.adamwStepCounterConsistent ?? null,
          adamwStepCounterValues: trainingResult.adamwStepCounterValuesAfter ?? trainingResult.adamwStepCounterValues ?? null,
          optimizerStateSha256Before: null,
          optimizerStateSha256After: trainingResult.optimizerStateSha256After ?? null,
        };
      } else {
        const actualRng = {
          rngStateRequested: trainingResult.carryRngState ?? true,
          rngStatePresent: trainingResult.rngStatePresent === true,
          rngStateRestored: trainingResult.rngStateRestored === true,
          rngStateUnconfirmed: trainingResult.rngStateUnconfirmed === true,
          rngStateSourceVersion: trainingResult.rngStateSourceVersion ?? trainingBaseline?.version ?? null,
          rngStateSourceSha256: trainingResult.rngStateSourceSha256 ?? optimizerCarryRecord.rngStateSourceSha256 ?? null,
        };
        optimizerCarryRecord = {
          ...optimizerCarryRecord,
          ...actualRng,
          localStepsCompleted: trainingResult.localStepsCompleted ?? trainingResult.stepsCompleted ?? null,
          checkpointStepsCompleted: trainingResult.checkpointStepsCompleted ?? trainingResult.localStepsCompleted ?? null,
          computedStepsCompleted: trainingResult.stepsCompleted ?? null,
          adamwStepCounterBefore: trainingResult.adamwStepCounterBefore ?? optimizerCarryRecord.adamwStepCounterBefore ?? null,
          adamwStepCounterAfter: trainingResult.adamwStepCounterAfter ?? trainingResult.adamwStepCounter ?? null,
          adamwStepCounter: trainingResult.adamwStepCounterAfter ?? trainingResult.adamwStepCounter ?? null,
          adamwStepCounterConsistent: trainingResult.adamwStepCounterConsistent ?? null,
          adamwStepCounterValues: trainingResult.adamwStepCounterValuesAfter ?? trainingResult.adamwStepCounterValues ?? null,
          optimizerStateSha256Before: trainingResult.optimizerStateSha256Before ?? optimizerCarryRecord.optimizerStateSha256Before ?? null,
          optimizerStateSha256After: trainingResult.optimizerStateSha256After ?? null,
        };
      }
      optimizerStepSemantics = {
        localStepsCompleted: optimizerCarryRecord.localStepsCompleted,
        checkpointStepsCompleted: optimizerCarryRecord.checkpointStepsCompleted,
        computedStepsCompleted: optimizerCarryRecord.computedStepsCompleted,
        adamwStepCounterBefore: optimizerCarryRecord.adamwStepCounterBefore,
        adamwStepCounterAfter: optimizerCarryRecord.adamwStepCounterAfter,
        adamwStepCounter: optimizerCarryRecord.adamwStepCounter,
        adamwStepCounterConsistent: optimizerCarryRecord.adamwStepCounterConsistent,
        adamwStepCounterValues: optimizerCarryRecord.adamwStepCounterValues,
        optimizerStateSha256Before: optimizerCarryRecord.optimizerStateSha256Before,
        optimizerStateSha256After: optimizerCarryRecord.optimizerStateSha256After,
        resetReason: optimizerCarryRecord.carryStateResetReason ?? null,
        semantics: optimizerCarryRecord.carryStateResetReason
          ? "optimizer/RNG state was reset because the parent checkpoint predates step-aligned state capture"
          : "localStepsCompleted is the step of the published/checkpointed weights; computedStepsCompleted is the full compute run; adamwStepCounter is the carried AdamW epoch at that checkpoint",
      };
      manifest = await updateManifest(manifestPath, manifest, {
        optimizerCarry: optimizerCarryRecord,
        optimizerCarryMode,
        optimizerParentVersion,
        optimizerStepSemantics,
      });
    }

    if (carryOptimizerFromParent && trainingResult.carryOptimizerFrom !== trainingBaseline?.version) {
      const err = new Error(
        `explicit optimizer carry resolved ${trainingResult.carryOptimizerFrom ?? "no source"}, expected ${trainingBaseline?.version}`,
      );
      err.code = "OPTIMIZER_PARENT_MISMATCH";
      throw err;
    }

    if (pythonMode && trainingBudget && trainingBudget.minSteps > 0) {
      const actualSteps = Number(trainingResult.stepsCompleted ?? 0);
      if (actualSteps < trainingBudget.minSteps) {
        if (stagingSupported && trainingResult.staged === true) {
          await discardRejected(t, trainingResult.version, runId, options, logger);
        }
        const err = new Error(
          `training completed ${actualSteps} step(s), below the required minimum of ${trainingBudget.minSteps}; candidate discarded`,
        );
        err.code = "INSUFFICIENT_TRAINING_STEPS";
        err.actualSteps = actualSteps;
        err.requiredSteps = trainingBudget.minSteps;
        throw err;
      }
    }

    // Persist the candidate version the MOMENT it exists. Everything after this
    // (evaluation, decision, publish, activate, consumption) is recoverable from
    // the manifest alone on a restart, because the crash-recovery path can now
    // name the version without the in-process `trainingResult`.
    if (pythonMode) {
      manifest = await updateManifest(manifestPath, manifest, {
        status: "trained",
        resultVersion: trainingResult.version ?? null,
        resultParentVersion: trainingResult.parentVersion ?? trainingBaseline?.version ?? null,
      });
    }

    // ---- candidate model registered ----
    const candidate = await registry.registerModel({
      kind: trainer?.kind ?? config.trainerKind,
      baseModel: config.ollamaModel,
      parentModelId: baselineModel.modelId,
      trainingRunId: runId,
      datasetId: snapshot.manifest.datasetId,
      checkpointPath: trainingResult.checkpointPath,
      meta: pythonMode
        ? {
            pythonVersion: trainingResult.version,
            parentVersion: trainingResult.parentVersion,
            avgLoss: trainingResult.finalTrainLoss,
            datasetHash: trainingResult.datasetHash,
            tokensSeen: trainingResult.tokensSeen,
          }
        : { avgLoss: trainingResult.avgLoss, importanceMix: trainingResult.importanceMix },
    });
    if (pythonMode) manifest = await updateManifest(manifestPath, manifest, { resultModelId: candidate.modelId });

    // ---- AFTER evaluation (candidate) ----
    await registry.runEvent(runId, { status: "evaluating", note: "candidate evaluation running" });
    candidateResult = pythonMode
      ? await evaluateLoss({
          version: trainingResult.version,
          evalSetFile: evalSet.file,
          staged: trainingResult.staged === true,
          store: config.pythonStore ?? undefined,
          bin: config.pythonBin ?? undefined,
          device: config.studentDevice,
        })
      : await evaluator.evaluate({
          modelId: candidate.modelId,
          kind: "candidate",
          evalSet,
          statusLog: () => registry.runEvent(runId, { status: "evaluating", note: "candidate evaluation complete" }),
        });
    // ---- deterministic promote/reject ----
    decision = pythonMode ? decidePromotionByLoss(baselineResult, candidateResult, {}) : decidePromotion(baselineResult, candidateResult, config);

    // Optional SECOND frozen evaluation. A candidate may only replace the
    // stable model if it improves BOTH the historical eval-002 ladder and the
    // broad, current-corpus set. The broad set prevents a narrow one-page batch
    // from looking good while forgetting the rest of the corpus.
    if (pythonMode && broadEvalSet) {
      broadBaselineResult = await evaluateLoss({
        version: stableBaseline.version,
        evalSetFile: broadEvalSet.file,
        store: config.pythonStore ?? undefined,
        bin: config.pythonBin ?? undefined,
        device: config.studentDevice,
      });
      broadCandidateResult = await evaluateLoss({
        version: trainingResult.version,
        evalSetFile: broadEvalSet.file,
        staged: trainingResult.staged === true,
        store: config.pythonStore ?? undefined,
        bin: config.pythonBin ?? undefined,
        device: config.studentDevice,
      });
      broadDecision = decideBroadNonInferiority(broadBaselineResult, broadCandidateResult, {});
      await recordPythonEvaluation(registry, {
        runId,
        kind: "baseline-broad",
        version: stableBaseline.version,
        modelId: stableModel.modelId,
        result: broadBaselineResult,
        evalSet: broadEvalSet,
        identity: options.candidateIdentity ?? null,
      });
      await recordPythonEvaluation(registry, {
        runId,
        kind: "candidate-broad",
        version: trainingResult.version,
        modelId: candidate.modelId,
        result: broadCandidateResult,
        evalSet: broadEvalSet,
        identity: options.candidateIdentity ?? null,
        baselineResult: broadBaselineResult,
        decision: broadDecision,
        trainingResult,
      });
      if (decision.decision === "promoted") {
        const primaryDecision = decision;
        decision = broadDecision.decision === "accepted"
          ? {
              ...primaryDecision,
              reason: `primary improved and broad is non-inferior: ${primaryDecision.reason}; ${broadDecision.reason}`,
              primaryDecision,
              broadDecision,
            }
          : {
              ...broadDecision,
              decision: broadDecision.decision === "not_evaluated" ? "not_evaluated" : "rejected",
              reason: `broad evaluation blocked promotion: ${broadDecision.reason}; primary: ${primaryDecision.reason}`,
              primaryDecision,
              broadDecision,
            };
      }
    }
    // ---- mission evaluation shadow measurement ----
    // These metrics are recorded for calibration. They do NOT alter the stable
    // promotion gate in this phase.
    if (pythonMode && config.missionEval?.enabled && missionEvalSet) {
      missionBaselineResult = await evaluateLoss({
        version: stableBaseline.version,
        evalSetFile: missionEvalSet.file,
        store: config.pythonStore ?? undefined,
        bin: config.pythonBin ?? undefined,
        device: config.studentDevice,
      });
      missionCandidateResult = await evaluateLoss({
        version: trainingResult.version,
        evalSetFile: missionEvalSet.file,
        staged: trainingResult.staged === true,
        store: config.pythonStore ?? undefined,
        bin: config.pythonBin ?? undefined,
        device: config.studentDevice,
      });
      await recordPythonEvaluation(registry, {
        runId,
        kind: "baseline-mission",
        version: stableBaseline.version,
        modelId: stableModel.modelId,
        result: missionBaselineResult,
        evalSet: missionEvalSet,
        identity: options.candidateIdentity ?? null,
      });
      await recordPythonEvaluation(registry, {
        runId,
        kind: "candidate-mission",
        version: trainingResult.version,
        modelId: candidate.modelId,
        result: missionCandidateResult,
        evalSet: missionEvalSet,
        identity: options.candidateIdentity ?? null,
        baselineResult: missionBaselineResult,
        trainingResult,
      });
      missionShadow = {
        datasetId: missionEvalSet.datasetId,
        datasetVersion: missionEvalSet.datasetVersion,
        baselineLoss: missionBaselineResult.loss,
        candidateLoss: missionCandidateResult.loss,
        improvement: Number.isFinite(missionBaselineResult.loss) && Number.isFinite(missionCandidateResult.loss)
          ? missionBaselineResult.loss - missionCandidateResult.loss
          : null,
        shadow: true,
      };
      if (missionFreshSet) {
        missionFreshBaselineResult = await evaluateLoss({
          version: stableBaseline.version,
          evalSetFile: missionFreshSet.file,
          store: config.pythonStore ?? undefined,
          bin: config.pythonBin ?? undefined,
          device: config.studentDevice,
        });
        missionFreshCandidateResult = await evaluateLoss({
          version: trainingResult.version,
          evalSetFile: missionFreshSet.file,
          staged: trainingResult.staged === true,
          store: config.pythonStore ?? undefined,
          bin: config.pythonBin ?? undefined,
          device: config.studentDevice,
        });
        await recordPythonEvaluation(registry, {
          runId,
          kind: "baseline-fresh-holdout",
          version: stableBaseline.version,
          modelId: stableModel.modelId,
          result: missionFreshBaselineResult,
          evalSet: missionFreshSet,
          identity: options.candidateIdentity ?? null,
        });
        await recordPythonEvaluation(registry, {
          runId,
          kind: "candidate-fresh-holdout",
          version: trainingResult.version,
          modelId: candidate.modelId,
          result: missionFreshCandidateResult,
          evalSet: missionFreshSet,
          identity: options.candidateIdentity ?? null,
          baselineResult: missionFreshBaselineResult,
          trainingResult,
        });
        missionShadow.freshHoldout = {
          datasetId: missionFreshSet.datasetId,
          datasetVersion: missionFreshSet.datasetVersion,
          baselineLoss: missionFreshBaselineResult.loss,
          candidateLoss: missionFreshCandidateResult.loss,
          improvement: Number.isFinite(missionFreshBaselineResult.loss) && Number.isFinite(missionFreshCandidateResult.loss)
            ? missionFreshBaselineResult.loss - missionFreshCandidateResult.loss
            : null,
        };
      }
    }
    // Complete the observation evaluation matrix before any candidate cleanup.
    // These fresh sets are evidence-only; the stable promotion gate remains the
    // primary loss gate plus the existing broad non-inferiority check.
    for (const item of freshEvalResults) {
      try {
        item.baseline = await evaluateLoss({
          version: stableBaseline.version,
          evalSetFile: item.set.file,
          store: config.pythonStore ?? undefined,
          bin: config.pythonBin ?? undefined,
          device: config.studentDevice,
        });
        item.candidate = await evaluateLoss({
          version: trainingResult.version,
          evalSetFile: item.set.file,
          staged: trainingResult.staged === true,
          store: config.pythonStore ?? undefined,
          bin: config.pythonBin ?? undefined,
          device: config.studentDevice,
        });
        await recordPythonEvaluation(registry, {
          runId,
          kind: `baseline-${item.datasetId}`,
          version: stableBaseline.version,
          modelId: stableModel.modelId,
          result: item.baseline,
          evalSet: item.set,
          identity: options.candidateIdentity ?? null,
        });
        await recordPythonEvaluation(registry, {
          runId,
          kind: `candidate-${item.datasetId}`,
          version: trainingResult.version,
          modelId: candidate.modelId,
          result: item.candidate,
          evalSet: item.set,
          identity: options.candidateIdentity ?? null,
          baselineResult: item.baseline,
          trainingResult,
        });
        item.status = "complete";
      } catch (err) {
        item.status = "failed";
        item.error = err.message;
        manifest = await updateManifest(manifestPath, manifest, {
          status: "evaluation-pending",
          error: `evaluation incomplete for ${item.datasetId}: ${err.message}`,
          freshEvaluations: freshEvalResults.map((entry) => ({
            datasetId: entry.datasetId,
            status: entry.status,
            baselineLoss: entry.baseline?.loss ?? null,
            candidateLoss: entry.candidate?.loss ?? null,
            error: entry.error ?? null,
          })),
        });
        err.code = err.code ?? "EVALUATION_INCOMPLETE";
        throw err;
      }
    }

    let workingDecision = null;
    if (pythonMode && workingSupported) {
      if (decision.decision === "promoted") {
        workingDecision = {
          decision: "accepted",
          reason: "stable promotion implies working advancement",
          metrics: { stableDecision: decision.decision },
        };
      } else if (decision.decision === "rejected" || decision.decision === "inconclusive") {
        workingDecision = decideWorkingAdvancement({
          parent: workingParentResult ?? baselineResult,
          candidate: candidateResult,
          stable: baselineResult,
          thresholds: options.workingGuard ?? config.workingGuard,
        });
      }
    }

    if (pythonMode) {
      await recordPythonEvaluation(registry, {
        runId,
        kind: "candidate",
        version: trainingResult.version,
        modelId: candidate.modelId,
        result: candidateResult,
        evalSet,
        identity: options.candidateIdentity ?? null,
        baselineResult,
        decision,
        trainingResult,
      });
    }

    // Commit-on-promotion: with a staging-capable trainer the candidate is an
    // unpublished `vNNN.tmp` right now. It is promoted into an immutable `vNNN`
    // ONLY on a real promotion, and discarded (provenance retained) otherwise, so
    // a rejected candidate never enters the published lineage nor becomes active.
    const stagedCandidate = stagingSupported && trainingResult.staged === true;
    const workingAccepted = Boolean(workingDecision?.decision === "accepted" && (stagedCandidate || !stagingSupported));
    const published = stagedCandidate || trainingResult.published !== false;

    if (pythonMode) {
      // Record the evaluation-set hash for provenance and the promotion gate.
      manifest = await updateManifest(manifestPath, manifest, {
        evaluationSetHash: computeFileHash(evalSet.file),
        freshEvaluationSetHashes: freshEvalSetHashes,
        freshEvaluations: freshEvalResults.map((item) => ({
          datasetId: item.datasetId,
          fileHash: freshEvalSetHashes[item.datasetId] ?? null,
          status: item.status,
          baselineLoss: item.baseline?.loss ?? null,
          candidateLoss: item.candidate?.loss ?? null,
          pointImprovement: item.baseline && item.candidate
            ? item.baseline.loss - item.candidate.loss
            : null,
          error: item.error ?? null,
        })),
        strictFreshOnly,
        strictSelection: corpusStats?.strictFresh ?? null,
        strictSnapshot: corpusStats?.strictSnapshot ?? null,
        corpusAccounting: pythonMode
          ? {
              freshDocumentCount: trainingResult.freshDocumentCount ?? corpusPreflight?.freshDocumentCount ?? null,
              replayDocumentCount: trainingResult.replayDocumentCount ?? corpusPreflight?.replayDocumentCount ?? null,
              trainTokensSeen: trainingResult.trainTokensSeen ?? corpusPreflight?.trainTokensSeen ?? null,
              replayTokensSeen: trainingResult.replayTokensSeen ?? corpusPreflight?.replayTokensSeen ?? null,
              validationTokensSeen: trainingResult.validationTokensSeen ?? corpusPreflight?.validationTokensSeen ?? null,
              trainBlockCount: trainingResult.trainBlockCount ?? corpusPreflight?.trainBlockCount ?? null,
              validationBlockCount:
                trainingResult.validationBlockCount ?? corpusPreflight?.validationBlockCount ?? null,
              replayShare:
                trainingResult.replayTokensSeen != null && trainingResult.trainTokensSeen
                  ? trainingResult.replayTokensSeen / trainingResult.trainTokensSeen
                  : 0,
              corpusSplitMode: trainingResult.corpusSplit?.mode ?? corpusPreflight?.corpusSplitMode ?? null,
              validationShortfall:
                trainingResult.corpusSplit?.shortfall ?? corpusPreflight?.validationShortfall ?? null,
              corpusMode: config.trainCorpusMode,
              corpusStats: corpusStats ?? null,
            }
          : null,
        trainingBudget,
        runLinkage: pythonMode
          ? {
              nodeRunId: runId,
              pythonTrainingRunId: trainingResult.trainingRunId,
              pythonVersion: trainingResult.version,
              parentVersion: trainingResult.parentVersion,
              datasetId: snapshot.manifest.datasetId,
              datasetFile: snapshot.manifest.file,
              datasetHash: trainingResult.datasetHash,
              checkpointPath: trainingResult.checkpointPath,
            }
          : null,
        baselineLoss: baselineResult.loss,
        candidateLoss: candidateResult.loss,
        decision: decision.decision,
        broadEvaluationSetHash: broadEvalSet ? computeFileHash(broadEvalSet.file) : null,
        broadBaselineLoss: broadBaselineResult?.loss ?? null,
        broadCandidateLoss: broadCandidateResult?.loss ?? null,
        broadDecision: broadDecision?.decision ?? null,
        missionEvaluationSetHash: missionEvalSet ? computeFileHash(missionEvalSet.file) : null,
        missionBaselineLoss: missionBaselineResult?.loss ?? null,
        missionCandidateLoss: missionCandidateResult?.loss ?? null,
        missionShadow,
        missionFreshHoldoutSetHash: missionFreshSet ? computeFileHash(missionFreshSet.file) : null,
        missionFreshBaselineLoss: missionFreshBaselineResult?.loss ?? null,
        missionFreshCandidateLoss: missionFreshCandidateResult?.loss ?? null,
        workingDecision: workingDecision?.decision ?? null,
        workingGuard: workingDecision ?? null,
        stableBaselineVersion: stableBaseline?.version ?? null,
        workingParentVersion: trainingBaseline?.version ?? null,
      });
    }

    // Consumption rule (Refinement #1, §8 of the diagnostic report):
    //   - not_evaluated (training/eval failed): do not consume; retry safely.
    //   - rejected: do NOT consume; defer the batch for bounded retry.
    //   - inconclusive: do NOT consume; no defensible basis to activate, so the
    //     batch follows the same deferral path as a rejection.
    //   - promoted: publish, activate, complete the manifest, then consume.
    //
    // The ordering publication -> active pointer -> manifest -> consumption is
    // load-bearing: every earlier step is durable and idempotent, and the
    // exactly-once consumption commit runs last, so a crash between any two steps
    // is recoverable by retrying the next one without double-consuming.
    const freshConsumptionIds =
      snapshot.manifest.freshArticleIds ?? snapshot.manifest.articleIds ?? snapshot.rows.map((r) => r.articleId);
    const workingMeta = workingSupported
      ? {
          runId,
          parentVersion: trainingBaseline?.version ?? null,
          stableBaselineVersion: stableBaseline?.version ?? null,
          guardDecision: workingDecision?.decision ?? null,
          guardReason: workingDecision?.reason ?? null,
          regression: workingDecision?.metrics?.regression ?? null,
          drift: workingDecision?.metrics?.drift ?? null,
          groupsCompared: workingDecision?.metrics?.groupsCompared ?? null,
          regressedGroups: workingDecision?.metrics?.regressedGroups ?? null,
          evalLoss: candidateResult?.loss ?? null,
          datasetHash: candidateResult?.datasetHash ?? null,
          tokensSeen: trainingResult.tokensSeen ?? null,
        }
      : null;

    let pendingCandidate = null;
    let pendingDecisionHash = null;
    const deferWorkingAdvance = evaluationOnlyScope !== "promotion";
    if (evaluationOnly && (decision.decision === "promoted" || (workingAccepted && deferWorkingAdvance))) {
      const kind = decision.decision === "promoted" ? "promote-stable" : "advance-working";
      const activeNow = pythonMode && typeof t.resolveBaseline === "function" ? await t.resolveBaseline() : null;
      pendingCandidate = {
        schema: "sma/pending-candidate@1",
        kind,
        runId,
        candidateVersion: trainingResult.version ?? null,
        candidateModelId: candidate.modelId ?? null,
        parentVersion: trainingBaseline?.version ?? stableBaseline?.version ?? null,
        stableBaselineVersion: stableBaseline?.version ?? null,
        activeVersion: activeNow?.version ?? null,
        workingSupported: Boolean(workingSupported),
        decision: decision.decision,
        workingDecision: workingDecision?.decision ?? null,
        datasetId: snapshot.manifest.datasetId,
        datasetVersion: snapshot.manifest.datasetVersion,
        datasetFile: snapshot.manifest.file,
        datasetHash: trainingResult.datasetHash ?? snapshot.manifest.hash ?? null,
        snapshotFileHash: computeFileHash(snapshot.manifest.file),
        evaluationSetFile: evalSet.file,
        evaluationSetHash: computeFileHash(evalSet.file),
        broadEvaluationSetFile: broadEvalSet?.file ?? null,
        broadEvaluationSetHash: broadEvalSet ? computeFileHash(broadEvalSet.file) : null,
        freshEvaluationSetHashes: freshEvalSetHashes,
        freshEvaluationSetFiles: Object.fromEntries(freshEvalResults.map((item) => [item.datasetId, item.set.file])),
        validationBank: validationBank?.manifest
          ? {
              bankVersion: validationBank.manifest.bankVersion ?? null,
              manifestHash: validationBank.manifest.manifestHash ?? null,
              contentHash: validationBank.manifest.contentHash ?? null,
              selectedBlocks: validationBank.manifest.selectedBlocks ?? null,
            }
          : null,
        partition: partition
          ? {
              policyVersion: partition.policyVersion,
              clusterPolicyVersion: partition.clusterPolicyVersion,
              splitHash: partition.splitHash,
            }
          : null,
        partitionAssignment: snapshot.manifest.partition
          ? {
              file: snapshot.manifest.partition.assignmentFile ?? null,
              hash: snapshot.manifest.partition.assignmentFileHash ?? null,
            }
          : null,
        freshArticleIds: [...(snapshot.manifest.freshArticleIds ?? [])],
        replayArticleIds: [...(snapshot.manifest.replayArticleIds ?? [])],
        validationArticleIds: [...(snapshot.manifest.validationArticleIds ?? [])],
        snapshotArticleIds: snapshot.rows.map((row) => row.articleId),
        baselineLoss: baselineResult.loss ?? null,
        candidateLoss: candidateResult.loss ?? null,
        broadBaselineLoss: broadBaselineResult?.loss ?? null,
        broadCandidateLoss: broadCandidateResult?.loss ?? null,
        broadDecision: broadDecision?.decision ?? null,
        mission: missionShadow ?? null,
        training: {
          stepsCompleted: trainingResult.stepsCompleted ?? null,
          tokensSeen: trainingResult.tokensSeen ?? null,
          trainTokensSeen: trainingResult.trainTokensSeen ?? null,
          replayTokensSeen: trainingResult.replayTokensSeen ?? null,
          validationTokensSeen: trainingResult.validationTokensSeen ?? null,
          trainBlockCount: trainingResult.trainBlockCount ?? null,
          validationBlockCount: trainingResult.validationBlockCount ?? null,
          freshDocumentCount: trainingResult.freshDocumentCount ?? null,
          replayDocumentCount: trainingResult.replayDocumentCount ?? null,
          datasetHash: trainingResult.datasetHash ?? null,
          checkpointPath: trainingResult.checkpointPath ?? null,
          staged: trainingResult.staged === true,
        },
        optimizerCarry: optimizerCarryRecord ?? null,
        optimizerStepSemantics: optimizerStepSemantics ?? null,
        workingLastGoodVersion: workingSupported ? (workingBaseline?.version ?? stableBaseline?.version ?? null) : null,
        workingMeta,
        createdAt: new Date().toISOString(),
      };
      pendingDecisionHash = hashJson(pendingCandidate);
      manifest = await updateManifest(manifestPath, manifest, {
        status: PENDING_DECISION_STATUS,
        evaluationOnly: true,
        evaluationOnlyScope,
        pendingCandidate,
        pendingDecisionHash,
        pendingDecisionAt: pendingCandidate.createdAt,
        approvalStarted: false,
        settled: false,
        published: false,
        activated: false,
        consumed: false,
        workingAdvanced: false,
        workingVersion: null,
        workingLastGoodVersion: pendingCandidate.workingLastGoodVersion,
        workingMeta,
        decision: decision.decision,
        workingDecision: workingDecision?.decision ?? null,
        workingGuard: workingDecision ?? null,
      });
    }

    if (pendingCandidate) {
      // Evaluation-only runs stop here. The staged candidate remains unpublished,
      // active.json is untouched, working is not advanced, and the selected fresh
      // articles remain unconsumed until an explicit approval operation.
    } else if (decision.decision === "not_evaluated") {
      if (stagedCandidate) await discardRejected(t, trainingResult.version, runId, options, logger);
      manifest = await updateManifest(manifestPath, manifest, {
        consumed: false,
        published: false,
        status: "failed",
        error: decision.reason ?? "not_evaluated",
      });
    } else if (decision.decision === "rejected" || decision.decision === "inconclusive") {
      if (workingAccepted) {
        // The publication gate rejected the candidate, but the independent
        // working guard accepted it. Publish it as a committed working version,
        // move only the working pointer, and consume the fresh batch into that
        // retained learning state. `active.json` must not move.
        if (stagedCandidate) {
          await t.publishCandidate(trainingResult.version, {
            store: config.pythonStore ?? undefined,
            bin: config.pythonBin ?? undefined,
          });
        }
        const previousWorkingVersion = workingBaseline?.version ?? stableBaseline?.version ?? null;
        if (previousWorkingVersion && typeof t.setWorkingLastGood === "function") {
          await t.setWorkingLastGood(previousWorkingVersion, {
            ...workingMeta,
            reason: "rollback anchor before working advancement",
          });
        }
        await t.setWorking(trainingResult.version, workingMeta);
        manifest = await updateManifest(manifestPath, manifest, {
          consumed: false,
          published: true,
          activated: false,
          status: decision.decision,
          workingAdvanced: true,
          workingVersion: trainingResult.version,
          workingLastGoodVersion: previousWorkingVersion,
          workingMeta,
          // Keep the stable-gate rejection reason; the working decision is separate.
          deferralReason: null,
        });
        consumption = await commitConsumption(freshConsumptionIds, runId, {
          checkpointRole: "working",
          version: trainingResult.version,
        });
        manifest = await updateManifest(manifestPath, manifest, { consumed: true, activated: false });
      } else {
        // Neither a rejection nor an inconclusive outcome may consume articles.
        // They are deferred with a retry count so they remain eligible for future
        // selection alongside new material. The active model must never be altered.
        if (stagedCandidate) await discardRejected(t, trainingResult.version, runId, options, logger);
        manifest = await updateManifest(manifestPath, manifest, {
          consumed: false,
          published: false,
          activated: false,
          status: decision.decision,
          workingAdvanced: false,
          // Durable deferral provenance — survives process crash/restart because
          // it is written to the manifest, the persistent recovery anchor.
          deferralReason: decision.reason ?? `${decision.decision} by promotion gate`,
          deferralRunId: runId,
          deferralRetries: 1,
        });
      }
    } else {
      // decision.decision === "promoted": 1) publication, 2) active pointer,
      // 3) working pointer (when enabled), 4) manifest completion, 5) consumption.
      if (stagedCandidate) {
        await t.publishCandidate(trainingResult.version, {
          store: config.pythonStore ?? undefined,
          bin: config.pythonBin ?? undefined,
        });
      }
      if (pythonMode) {
        await setActive(trainingResult.version, {
          store: config.pythonStore ?? undefined,
          bin: config.pythonBin ?? undefined,
          models: options.paths?.models ?? config.paths.models,
        });
        if (worker) await worker.reload();
      }
      if (workingSupported) {
        const previousWorkingVersion = workingBaseline?.version ?? stableBaseline?.version ?? null;
        if (previousWorkingVersion && typeof t.setWorkingLastGood === "function") {
          await t.setWorkingLastGood(previousWorkingVersion, {
            ...workingMeta,
            reason: "rollback anchor before stable promotion also advances working",
          });
        }
        await t.setWorking(trainingResult.version, workingMeta);
      }
      // Repetition regression check, recorded (never gated): after the pointer
      // moves, measure the newly active model's generation quality so a
      // degenerate-output drift ("The 6 is a 6") is visible in the ledger. Only
      // the real (staging-capable) trainer drives this; fake trainers in tests
      // inject a measurement seam instead of spawning Python.
      if (stagingSupported) {
        try {
          generationQuality = await measureGenerationQuality({
            version: trainingResult.version,
            store: config.pythonStore ?? undefined,
            bin: config.pythonBin ?? undefined,
            device: config.studentDevice,
          });
        } catch (err) {
          logger?.warn?.(`[lifecycle] generation-quality check for ${trainingResult.version} failed: ${err.message}`);
        }
      }
      manifest = await updateManifest(manifestPath, manifest, {
        consumed: false,
        published,
        activated: true,
        status: "promoted",
        workingAdvanced: Boolean(workingSupported),
        workingVersion: workingSupported ? trainingResult.version : null,
        workingLastGoodVersion: workingSupported ? (workingBaseline?.version ?? stableBaseline?.version ?? null) : null,
        workingMeta,
      });
      consumption = await commitConsumption(freshConsumptionIds, runId, {
        checkpointRole: "stable",
        version: trainingResult.version,
      });
      manifest = await updateManifest(manifestPath, manifest, { consumed: true, activated: true });
    }

    // -------------------------------------------------------------------
    // Deferral / retry / retire bookkeeping (Refinement #6).
    //
    // This runs for EVERY decision branch, which is why it lives here and not
    // inside one of them. It is durable: the article store appends an event per
    // transition, so the retry counters and retirements replay identically
    // after a restart. A `not_evaluated` run changes nothing — training or
    // evaluation never produced a verdict about the material.
    // -------------------------------------------------------------------
    // Bookkeeping targets only the newly-collected (previously unconsumed)
    // articles. When a snapshot backfills already-consumed material (see
    // `snapshotIncludeConsumed`), those retained rows are trained on but must
    // NOT be re-deferred or re-consumed: they are owned by the active version.
    const bookkeepingIds =
      snapshot.manifest.freshArticleIds ?? snapshot.manifest.articleIds ?? snapshot.rows.map((r) => r.articleId);
    if (!workingAccepted && (decision.decision === "rejected" || decision.decision === "inconclusive") && typeof store.deferArticles === "function") {
      // Defer the batch with a cooldown so it is not immediately retried with
      // the same companion material. The candidate WEIGHTS were rejected; the
      // SOURCE KNOWLEDGE is not retired — once its fresh retries are exhausted it
      // moves to the replay pool, still learnable under an improved strategy.
      await store.deferArticles(bookkeepingIds, {
        runId,
        reason: decision.reason ?? `${decision.decision} by promotion gate`,
        maxRetries: config.jobs.training.maxRejectedRetries,
        cooldownBaseMs: config.trainDeferralCooldownBaseMs,
        cooldownMaxMs: config.trainDeferralCooldownMaxMs,
      });
    } else if ((decision.decision === "promoted" || workingAccepted) && typeof store.clearDeferral === "function") {
      // Articles consumed by a retained stable or working checkpoint are owned by
      // that checkpoint and must not be reconsidered as fresh under another run.
      await store.clearDeferral(
        bookkeepingIds.filter((id) => store.getArticle?.(id)?.consumedAt),
        { runId },
      );
    }

    // Record the run's ACTUAL learning contribution, durably. This is the source
    // of truth for "appeared in a batch" vs "contributed to the active model":
    // fresh rows are the run's real input; replay rows are historical material
    // the run sampled; and the decision records whether either reached a
    // published model. Best-effort — a ledger write must never fail a valid run.
    if (!pendingCandidate && typeof store.recordTrainingContribution === "function") {
      try {
        await store.recordTrainingContribution({
          runId,
          decision: decision.decision,
          version: pythonMode ? trainingResult.version ?? null : null,
          parentVersion: pythonMode ? trainingResult.parentVersion ?? null : null,
          freshArticleIds: snapshot.manifest.freshArticleIds ?? [],
          replayArticleIds: snapshot.manifest.replayArticleIds ?? [],
          trainTokensSeen: trainingResult.trainTokensSeen ?? null,
          replayTokensSeen: trainingResult.replayTokensSeen ?? null,
          validationTokensSeen: trainingResult.validationTokensSeen ?? null,
          stableDecision: decision.decision,
          workingDecision: workingDecision?.decision ?? null,
          workingVersion: workingAccepted ? trainingResult.version ?? null : null,
          stableBaselineVersion: stableBaseline?.version ?? null,
          checkpointRole: workingAccepted ? "working" : decision.decision === "promoted" ? "stable" : null,
          workingGuard: workingDecision ?? null,
        });
      } catch (err) {
        logger?.warn?.(`[lifecycle] contribution record for ${runId} failed: ${err.message}`);
      }
    }

    // ---- persist the decision on the model, then close the run ----
    await registry.modelEvent(candidate.modelId, {
      status: pendingCandidate
        ? "candidate"
        : decision.decision === "promoted"
          ? "promoted"
          : decision.decision === "inconclusive"
            ? "inconclusive"
            : "rejected",
      evaluationScore: pythonMode ? candidateResult.loss : candidateResult.score100,
      evalRunId: pythonMode ? null : candidateResult.evalRunId,
      note: pendingCandidate
        ? `evaluation-only candidate ${trainingResult.version} pending explicit approval (${pendingCandidate.kind})`
        : pythonMode
          ? `loss ${fmt(baselineResult.loss)} -> ${fmt(candidateResult.loss)} (improvement ${fmt(decision.improvement)}); ${decision.reason}`
          : `delta ${decision.delta.toFixed(4)} (${decision.base.toFixed(4)} -> ${decision.candidate.toFixed(4)})`,
    });

    await registry.completeRun(runId, {
      // Persist the gate's actual terminal decision. Inconclusive is a real
      // terminal outcome, not a rejection: it means there was no defensible
      // evidence either way, and the batch must not be consumed.
      status: pendingCandidate ? PENDING_DECISION_STATUS : terminalRunStatus(decision.decision),
      promotionStatus: pendingCandidate ? "pending-approval" : decision.decision,
      note: pendingCandidate
        ? `evaluation-only ${pendingCandidate.kind} pending explicit approval; active/working/consumption unchanged`
        : decision.reason ??
          (decision.decision === "promoted"
            ? "promotion gate passed"
            : decision.decision === "inconclusive"
              ? "promotion gate inconclusive"
              : "promotion gate rejected candidate"),
      resultModelId: candidate.modelId,
      stableBaselineVersion: stableBaseline?.version ?? null,
      workingParentVersion: trainingBaseline?.version ?? null,
      parentSelection,
      optimizerParentVersion,
      optimizerCarryMode,
      optimizerCarry: optimizerCarryRecord,
      optimizerStepSemantics,
      workingRollback,
      workingDecision: workingDecision?.decision ?? null,
      workingVersion: pendingCandidate ? null : workingAccepted ? trainingResult.version ?? null : null,
      workingAdvanced: pendingCandidate ? false : workingAccepted,
      workingGuard: workingDecision ?? null,
      evaluationOnly: Boolean(evaluationOnly),
      pendingDecision: pendingCandidate?.kind ?? null,
      pendingDecisionHash,
      pendingDecisionAt: pendingCandidate?.createdAt ?? null,
      examplesProcessed: trainingResult.recordsProcessed ?? snapshot.manifest.recordCount,
      examplesSkipped: Math.max(0, rows.length - snapshot.manifest.recordCount),
      baselineEvaluation: pythonMode
        ? {
            loss: baselineResult.loss,
            datasetHash: baselineResult.datasetHash,
            version: stableBaseline.version,
            lossStdErr: estimatedLossStdErr(baselineResult.evaluationSet?.tokensSeen),
          }
        : { evalRunId: baselineResult.evalRunId, score: baselineResult.score, score100: baselineResult.score100 },
      trainedEvaluation: pythonMode
        ? {
            loss: candidateResult.loss,
            datasetHash: candidateResult.datasetHash,
            version: trainingResult.version,
            lossStdErr: estimatedLossStdErr(candidateResult.evaluationSet?.tokensSeen),
          }
        : { evalRunId: candidateResult.evalRunId, score: candidateResult.score, score100: candidateResult.score100 },
      evaluationDelta: pythonMode ? (decision.primaryDecision?.improvement ?? decision.improvement) : decision.delta,
      broadEvaluation: broadEvalSet
        ? {
            datasetId: broadEvalSet.datasetId,
            datasetVersion: broadEvalSet.datasetVersion,
            baselineLoss: broadBaselineResult?.loss ?? null,
            candidateLoss: broadCandidateResult?.loss ?? null,
            decision: broadDecision?.decision ?? null,
            reason: broadDecision?.reason ?? null,
          }
        : null,
      // A conservative 95% band for the loss DIFFERENCE (independent estimates):
      // ~1.96 * sqrt(SE_base^2 + SE_cand^2). Reported only; the gate ignores it.
      promotionNoiseBand: pythonMode
        ? (() => {
            const sb = estimatedLossStdErr(baselineResult.evaluationSet?.tokensSeen);
            const sc = estimatedLossStdErr(candidateResult.evaluationSet?.tokensSeen);
            return sb != null && sc != null ? 1.96 * Math.sqrt(sb * sb + sc * sc) : null;
          })()
        : null,
      evaluationWarnings: evalSet.warnings ?? [],
      trainingBudget: trainingBudget
        ? {
            ...trainingBudget,
            completedSteps: trainingResult.stepsCompleted ?? null,
            actualEffectiveEpochs:
              trainingResult.stepsCompleted != null && trainingBudget.trainBlockCount > 0
                ? (trainingResult.stepsCompleted * trainingBudget.effectiveBatchSize) /
                  trainingBudget.trainBlockCount
                : null,
            tokensPresented: trainingResult.tokensSeen ?? null,
            uniqueTokens: trainingResult.trainTokensSeen ?? null,
            optimizerState: trainingResult.optimizerMode ?? (trainingResult.carryOptimizerFrom ? "carried" : "fresh"),
            carryOptimizerFrom: trainingResult.carryOptimizerFrom ?? null,
          }
        : null,
      corpusPolicy,
      strictFreshOnly,
      strictSelection: corpusStats?.strictFresh ?? null,
      strictSnapshot: corpusStats?.strictSnapshot ?? null,
      corpusAccounting: pythonMode
        ? {
            freshDocumentCount: trainingResult.freshDocumentCount ?? corpusPreflight?.freshDocumentCount ?? null,
            replayDocumentCount: trainingResult.replayDocumentCount ?? corpusPreflight?.replayDocumentCount ?? null,
            trainTokensSeen: trainingResult.trainTokensSeen ?? corpusPreflight?.trainTokensSeen ?? null,
            replayTokensSeen: trainingResult.replayTokensSeen ?? corpusPreflight?.replayTokensSeen ?? null,
            validationTokensSeen: trainingResult.validationTokensSeen ?? corpusPreflight?.validationTokensSeen ?? null,
            trainBlockCount: trainingResult.trainBlockCount ?? corpusPreflight?.trainBlockCount ?? null,
            validationBlockCount:
              trainingResult.validationBlockCount ?? corpusPreflight?.validationBlockCount ?? null,
            replayShare:
              trainingResult.replayTokensSeen != null && trainingResult.trainTokensSeen
                ? trainingResult.replayTokensSeen / trainingResult.trainTokensSeen
                : null,
            corpusSplitMode: trainingResult.corpusSplit?.mode ?? corpusPreflight?.corpusSplitMode ?? null,
            validationShortfall:
              trainingResult.corpusSplit?.shortfall ?? corpusPreflight?.validationShortfall ?? null,
            corpusMode: config.trainCorpusMode,
            corpusStats: corpusStats ?? null,
            documentBoundary: trainingResult.documentBoundary ?? config.trainDocumentBoundary,
            eosTokenId: trainingResult.eosTokenId ?? null,
            tokensPresented: trainingResult.tokensSeen ?? null,
            uniqueTokens: trainingResult.trainTokensSeen ?? null,
          }
        : null,
      // Which checkpoint the trainer published (best-checkpoint selection vs the
      // final step). Recorded so the promotion decision is attributable to a
      // specific training step, not just "the run".
      checkpointSelection: pythonMode
        ? {
            selectBest: trainingResult.selectBest ?? null,
            selectedStep: trainingResult.selectedStep ?? null,
            selectedValidationLoss: trainingResult.selectedValidationLoss ?? null,
            finalStep: trainingResult.stepsCompleted ?? null,
          }
        : null,
      // Repetitive-generation check on the promoted model (recorded, never gated).
      generationQuality: generationQuality
        ? {
            version: generationQuality.version,
            ok: generationQuality.ok === true,
            aggregate: generationQuality.aggregate ?? null,
            samples: generationQuality.samples ?? [],
            promptCount: generationQuality.promptCount ?? null,
            promptBankVersion: generationQuality.promptBankVersion ?? null,
            promptIds: generationQuality.promptIds ?? [],
            decoding: generationQuality.decoding ?? null,
            modelFingerprint: generationQuality.modelFingerprint ?? null,
            error: generationQuality.error ?? null,
          }
        : null,
      activatedVersion: !pendingCandidate && pythonMode && decision.decision === "promoted" ? trainingResult.version : null,
      // Run linkage: Node run -> frozen dataset -> Python execution -> committed
      // candidate. Checkpoint path/version stay a secondary integrity check.
      runLinkage: pythonMode
        ? {
            nodeRunId: runId,
            pythonTrainingRunId: trainingResult.trainingRunId,
            pythonVersion: trainingResult.version,
            parentVersion: trainingResult.parentVersion,
            datasetId: snapshot.manifest.datasetId,
            datasetFile: snapshot.manifest.file,
            datasetHash: trainingResult.datasetHash,
            evaluationDatasetHash: candidateResult.datasetHash,
            checkpointPath: trainingResult.checkpointPath,
          }
        : null,
      trainerNotes: {
        note: trainingResult.note ?? (trainer?.kind === "stub" ? "stub trainer (placeholder kernels)" : null),
        checkpointPath: trainingResult.checkpointPath,
        articlesConsumed: commitConsumption,
        alreadyConsumedSkipped: consumption?.skipped?.length ?? 0,
        leakExcluded: snapshot.excluded.length,
      },
    });

    if (pendingCandidate) {
      logger.log &&
        logger.log(
          `[lifecycle] run ${runId} -> pending-decision (${pendingCandidate.kind}, candidate ${trainingResult.version}); active/working/consumption unchanged`,
        );
    } else {
      // A completed auto working advancement is fully settled: consumed, closed,
      // and permanently marker-complete. Without this, every restart would
      // re-close the run and rewrite completedAt even though nothing failed.
      if (workingAccepted) await updateManifest(manifestPath, manifest, { settled: true });
      logger.log && logger.log(`[lifecycle] run ${runId} -> ${decision.decision} (delta ${fmt(decision.improvement ?? decision.delta)})`);
    }
    return {
      decision,
      baseline: baselineResult,
      candidate: candidateResult,
      snapshot,
      plan,
      run: registry.getRun(runId),
      pendingCandidate,
      pendingDecisionHash,
    };
  } catch (err) {
    // Crash recovery. A crash after the promotion decision but before the
    // exactly-once consumption commit must be re-driven here; every step it
    // retries is durable and idempotent (publishing an already-committed version
    // is a no-op, activating the same version is a no-op, consumption skips what
    // is already consumed), so retrying never duplicates a version or a
    // consumption.
    if (runId) {
      try {
        manifestPath =
          manifestPath ?? path.join(options.paths?.snapshots ?? config.paths.snapshots, `${runId}-manifest.json`);
        const savedManifest = await readManifest(manifestPath);
        if (savedManifest?.evaluationOnly === true) {
          if (savedManifest.pendingCandidate) {
            const preserved = await updateManifest(manifestPath, savedManifest, {
              status: PENDING_DECISION_STATUS,
              error: err.message,
              settled: false,
            });
            const currentRun = registry.getRun(runId);
            if (!currentRun || currentRun.status !== PENDING_DECISION_STATUS) {
              await registry.completeRun(runId, {
                status: PENDING_DECISION_STATUS,
                promotionStatus: "pending-approval",
                note: `evaluation-only pending candidate preserved after run error: ${err.message}`,
              });
            }
            logger?.warn?.(`[lifecycle] preserved pending evaluation-only candidate for ${runId}: ${err.message}`);
            return {
              decision,
              baseline: baselineResult,
              candidate: candidateResult,
              snapshot,
              run: registry.getRun(runId),
              pendingCandidate: preserved.pendingCandidate,
              pendingDecisionHash: preserved.pendingDecisionHash,
            };
          }
          if (savedManifest?.workingAdvanced === true && savedManifest.decision !== "promoted") {
            if (savedManifest.consumed !== true) {
              await completeWorkingAdvancement({
                runId,
                savedManifest,
                manifestPath,
                trainer: t,
                options,
                commitConsumption,
                logger,
                settle: false,
              });
            }
            const after = await readManifest(manifestPath);
            if (after?.consumed === true) {
              await registry.completeRun(runId, {
                status: savedManifest.decision ?? "inconclusive",
                promotionStatus: savedManifest.decision ?? "inconclusive",
                note: "working advancement completed during evaluation-only crash recovery (stable pointer unchanged)",
                resultModelId: savedManifest.resultModelId ?? null,
                activatedVersion: null,
                workingAdvanced: true,
                workingVersion: savedManifest.workingVersion ?? savedManifest.resultVersion ?? null,
                evaluationOnly: true,
              });
              if (after.settled !== true) await updateManifest(manifestPath, after, { settled: true });
              logger?.warn?.(`[lifecycle] recovered evaluation-only working advancement for ${runId}: ${err.message}`);
              return {
                decision,
                baseline: baselineResult,
                candidate: candidateResult,
                snapshot,
                run: registry.getRun(runId),
                pendingCandidate: null,
                pendingDecisionHash: null,
              };
            }
            logger?.error && logger.error(`[lifecycle] evaluation-only working recovery of ${runId} did not commit consumption; left for inspection`);
            throw err;
          }
          if (producedStage(trainingResult, stagingSupported) && trainingResult?.version) {
            await discardRejected(t, trainingResult.version, runId, options, logger);
          }
          // A crash before the pending descriptor exists must still not be
          // treated as an ordinary promotion. Fall through to failure bookkeeping.
        } else if (savedManifest && savedManifest.decision === "promoted" && savedManifest.consumed === false) {
          await completePromotion({
            runId,
            savedManifest,
            manifestPath,
            trainer: t,
            trainerResult: trainingResult,
            options,
            commitConsumption,
            setActive,
            worker,
          });
          // `completePromotion` commits consumption but does not close the run;
          // record the terminal event here so the run is not left dangling.
          await registry.runEvent(runId, { status: "promoted", note: "promotion completed during crash recovery" });
        } else if (savedManifest?.workingAdvanced === true && savedManifest.consumed === false) {
          await completeWorkingAdvancement({
            runId,
            savedManifest,
            manifestPath,
            trainer: t,
            options,
            commitConsumption,
            logger,
          });
          await registry.runEvent(runId, {
            status: savedManifest.decision ?? "rejected",
            note: "working advancement completed during crash recovery (stable pointer unchanged)",
          });
        } else if (
          savedManifest &&
          (savedManifest.decision === "rejected" || savedManifest.decision === "inconclusive") &&
          savedManifest.consumed === false
        ) {
          // The candidate was rejected/inconclusive but the deferral bookkeeping
          // did not complete. The retry policy says the batch must NOT be
          // consumed: discard the staged candidate (idempotent) and defer the
          // batch (idempotent per run). The candidate is never published.
          if (producedStage(trainingResult, stagingSupported) && trainingResult?.version) {
            await discardRejected(t, trainingResult.version, runId, options, logger);
          }
          const ids = savedManifest.snapshotArticleIds ?? [];
          if (typeof store?.deferArticles === "function") {
            await store.deferArticles(ids, {
              runId,
              reason: savedManifest.deferralReason ?? `${savedManifest.decision} by promotion gate`,
              maxRetries: config.jobs.training.maxRejectedRetries,
              cooldownBaseMs: config.trainDeferralCooldownBaseMs,
              cooldownMaxMs: config.trainDeferralCooldownMaxMs,
            });
          }
          await updateManifest(manifestPath, savedManifest, { consumed: false, settled: true });
          await registry.runEvent(runId, {
            status: savedManifest.decision,
            note:
              savedManifest.decision === "inconclusive"
                ? "inconclusive batch deferred during crash recovery (not consumed)"
                : "rejection deferred during crash recovery (not consumed)",
          });
        } else if (
          savedManifest &&
          (savedManifest.decision === "promoted" || savedManifest.decision === "rejected") &&
          savedManifest.consumed === true
        ) {
          // The commit already completed; only a later bookkeeping step (model
          // event / run close) threw. Terminal state stands — do not fail it.
          await registry.runEvent(runId, {
            status: savedManifest.decision,
            note: "already consumed before the error; terminal state retained",
          });
        } else if (savedManifest && savedManifest.status === "failed") {
          // Already terminal; nothing to re-drive.
        } else {
          await registry.runEvent(runId, {
            status: "failed",
            note: "crash recovery: no completed decision to commit",
          });
        }
      } catch (recErr) {
        logger.error && logger.error(`[lifecycle] run ${runId} recovery error: ${recErr.message}`);
      }
    }
    if (runId) {
      if (manifestPath && manifest && optimizerCarryRecord) {
        try {
          manifest = await updateManifest(manifestPath, manifest, {
            status: "failed",
            error: err.message,
            optimizerCarry: {
              ...optimizerCarryRecord,
              rngStateRestored: trainingResult?.rngStateRestored === true || err.rngStateRestored === true,
              rngStateUnconfirmed: !(trainingResult?.rngStateRestored === true || err.rngStateRestored === true),
              rngStatePresent: trainingResult?.rngStatePresent ?? err.rngStatePresent ?? optimizerCarryRecord.rngStatePresent,
              rngStateSourceVersion: trainingResult?.rngStateSourceVersion ?? err.rngStateSourceVersion ?? optimizerCarryRecord.rngStateSourceVersion,
              rngStateSourceSha256: trainingResult?.rngStateSourceSha256 ?? err.rngStateSourceSha256 ?? optimizerCarryRecord.rngStateSourceSha256,
            },
            optimizerStepSemantics,
          });
        } catch (manifestErr) {
          logger.warn && logger.warn(`[lifecycle] could not persist failed optimizer-carry manifest: ${manifestErr.message}`);
        }
      }
      try {
        const after = await readManifest(manifestPath);
        // Never overwrite a terminal decision the recovery path just committed.
        if (!after || !(after.consumed === true && (after.decision === "promoted" || after.decision === "rejected"))) {
          await registry.runEvent(runId, { status: "failed", note: `training run failed: ${err.message}` });
        }
      } catch (eventErr) {
        logger.error && logger.error(`[lifecycle] could not record failure for ${runId}: ${eventErr.message}`);
      }
    }
    throw err;
  } finally {
    try {
      registry.releaseRunLock();
    } catch {
      // releasing a lock that is already gone is not a failure
    }
  }
}

async function ensureBaselineModel(registry) {
  const active = registry.getActiveModel();
  if (active) return modelHandle(active);
  // First promotion ladder: nothing exists yet, so the base model itself is the
  // baseline — registered so the run and evaluations reference a real modelId.
  const base = await registry.registerModel({ kind: "base", baseModel: config.ollamaModel });
  return modelHandle(base);
}

/**
 * The registry model that represents the committed Python parent version. It is
 * found by `meta.pythonVersion`, so the same modelId is reused across every run
 * in a lineage instead of registering a new baseline row each time.
 */
async function ensurePythonBaselineModel(registry, baseline) {
  const existing = registry
    .listModels()
    .find((m) => m.kind === "python" && m.meta?.pythonVersion === baseline.version);
  if (existing) return modelHandle(existing);
  const base = await registry.registerModel({
    kind: "python",
    baseModel: config.ollamaModel,
    checkpointPath: baseline.path,
    meta: { pythonVersion: baseline.version, adopted: true },
  });
  return modelHandle(base);
}

/** True when this run's trainer produced an unpublished staged candidate. */
function producedStage(trainingResult, stagingSupported) {
  return stagingSupported && trainingResult?.staged === true;
}

/**
 * Discard a rejected staged candidate while retaining its small provenance
 * record. Fail-soft: a discard problem must never turn a clean rejection into a
 * failed run, and the staged directory is re-swept on the next run anyway.
 */
async function discardRejected(trainer, version, runId, options, logger) {
  const recordDir = path.join(
    options.paths?.snapshots ?? config.paths.snapshots,
    "rejected",
    `${runId}-${version}`,
  );
  try {
    const discarded = await trainer.discardCandidate(version, {
      store: config.pythonStore ?? undefined,
      bin: config.pythonBin ?? undefined,
      recordDir,
    });
    if (typeof trainer.discardUncommittedCandidate === "function") {
      await trainer.discardUncommittedCandidate(version);
    }
    return discarded;
  } catch (err) {
    logger?.error && logger.error(`[lifecycle] discard of staged ${version} failed: ${err.message}`);
    return null;
  }
}

/**
 * Re-drive a working advancement after a crash. This never touches `active.json`.
 * It publishes the staged candidate if needed, restores the working pointer and
 * last-good anchor, commits consumption for the fresh batch, and settles the
 * manifest. Every step is idempotent.
 */
async function completeWorkingAdvancement({
  runId,
  savedManifest,
  manifestPath,
  trainer,
  options,
  commitConsumption,
  logger,
  settle = true,
}) {
  const version = savedManifest.workingVersion ?? savedManifest.resultVersion ?? null;
  if (!version) {
    await updateManifest(manifestPath, savedManifest, { status: "failed", error: "working recovery found no candidate version" });
    return null;
  }
  if (typeof trainer?.publishCandidate === "function" && savedManifest.published !== true) {
    await trainer.publishCandidate(version, {
      store: config.pythonStore ?? undefined,
      bin: config.pythonBin ?? undefined,
    });
  }
  if (savedManifest.workingLastGoodVersion && typeof trainer?.setWorkingLastGood === "function") {
    await trainer.setWorkingLastGood(savedManifest.workingLastGoodVersion, {
      ...(savedManifest.workingMeta ?? {}),
      reason: "rollback anchor restored during working recovery",
    });
  }
  if (typeof trainer?.setWorking === "function") {
    await trainer.setWorking(version, savedManifest.workingMeta ?? {});
  }
  const ids = savedManifest.freshArticleIds ?? savedManifest.snapshotArticleIds ?? [];
  const consumption = await commitConsumption(ids, runId, { checkpointRole: "working", version });
  await updateManifest(manifestPath, savedManifest, {
    consumed: true,
    published: true,
    activated: false,
    settled: settle,
    workingAdvanced: true,
    workingVersion: version,
  });
  logger?.log?.(`[lifecycle] working advancement for ${runId} recovered -> ${version}`);
  return { version, consumption };
}

/**
 * Re-drive the idempotent tail of a promotion after a crash: publish (no-op if
 * already committed), move the active pointer, complete the manifest, then
 * commit consumption last. The candidate version is read from the trainer result
 * when in-process, or from the manifest on a restart.
 */
async function completePromotion({
  runId,
  savedManifest,
  manifestPath,
  trainer,
  trainerResult,
  options,
  commitConsumption,
  setActive,
  worker,
  consumptionIds = null,
}) {
  const version = trainerResult?.version ?? savedManifest.resultVersion ?? null;
  if (!version) {
    await updateManifest(manifestPath, savedManifest, {
      status: "failed",
      error: "promotion recovery found no candidate version",
    });
    return null;
  }
  // Publish unless the manifest already records it as published. On a restart
  // there is no `trainerResult`, so the manifest's own `published` flag is the
  // signal that the `.tmp` candidate still needs committing. Publishing an
  // already-committed version is a no-op Python-side.
  let current = savedManifest;
  if (savedManifest.published !== true || producedStage(trainerResult, true)) {
    if (typeof trainer?.publishCandidate === "function") {
      await trainer.publishCandidate(version, {
        store: config.pythonStore ?? undefined,
        bin: config.pythonBin ?? undefined,
      });
    }
    // Persist publication before activation so a crash after the immutable
    // version exists cannot be mistaken for a safe pre-commit rejection.
    current = await updateManifest(manifestPath, current, {
      published: true,
      status: "approval-in-progress",
    });
  }
  await setActive(version, {
    store: config.pythonStore ?? undefined,
    bin: config.pythonBin ?? undefined,
    models: options.paths?.models ?? config.paths.models,
  });
  if (worker) await worker.reload();
  if (savedManifest.workingAdvanced === true && typeof trainer?.setWorking === "function") {
    if (savedManifest.workingLastGoodVersion && typeof trainer.setWorkingLastGood === "function") {
      await trainer.setWorkingLastGood(savedManifest.workingLastGoodVersion, savedManifest.workingMeta ?? {});
    }
    await trainer.setWorking(version, savedManifest.workingMeta ?? {});
  }
  // Accumulate: each write must carry forward everything already recorded, or a
  // later write would drop an earlier field (the whole file is rewritten).
  let next = await updateManifest(manifestPath, current, {
    resultVersion: version,
    published: true,
    activated: true,
    status: "promoted",
    consumed: false,
  });
  const consumption = await commitConsumption(
    consumptionIds ?? next.snapshotArticleIds ?? savedManifest.snapshotArticleIds ?? [],
    runId,
  );
  next = await updateManifest(manifestPath, next, { consumed: true });
  return consumption;
}

async function finalizeApprovedPending({ registry, store, manifest, manifestPath, logger = console }) {
  const pending = manifest.pendingCandidate;
  if (!pending) throw new Error("approved pending candidate is missing its durable descriptor");
  const workingApproval = pending.kind === "advance-working";
  const finalStatus = workingApproval ? pending.decision ?? "inconclusive" : "promoted";
  const now = new Date().toISOString();
  await registry.completeRun(manifest.runId, {
    status: finalStatus,
    promotionStatus: workingApproval ? pending.decision : "promoted",
    note: workingApproval
      ? "evaluation-only candidate approved; working advanced, active unchanged"
      : "evaluation-only candidate approved and promoted",
    resultModelId: pending.candidateModelId ?? null,
    activatedVersion: workingApproval ? null : pending.candidateVersion,
    workingAdvanced: workingApproval ? true : Boolean(pending.workingSupported),
    workingVersion: pending.workingSupported ? pending.candidateVersion : null,
  });
  const desiredModelStatus = workingApproval
    ? pending.decision === "inconclusive"
      ? "inconclusive"
      : "rejected"
    : "promoted";
  const currentModel = typeof registry.getModel === "function" ? registry.getModel(pending.candidateModelId) : null;
  if (currentModel?.status !== desiredModelStatus) {
    await registry.modelEvent(pending.candidateModelId, {
      status: desiredModelStatus,
      note: workingApproval
        ? "evaluation-only candidate approved for working advancement; active unchanged"
        : "evaluation-only candidate approved and promoted",
    });
  }
  try {
    await pendingContributionRecord(store, manifest);
  } catch (err) {
    logger?.warn?.(`[lifecycle] approved pending contribution record failed: ${err.message}`);
  }
  return updateManifest(manifestPath, manifest, {
    evaluationOnly: true,
    approvalStarted: true,
    settled: true,
    status: finalStatus,
    approvedAt: manifest.approvedAt ?? now,
    settledAt: manifest.settledAt ?? now,
    consumed: true,
    activated: !workingApproval,
    workingAdvanced: workingApproval ? true : Boolean(pending.workingSupported),
    workingVersion: pending.workingSupported ? pending.candidateVersion : null,
    workingLastGoodVersion: pending.workingLastGoodVersion ?? null,
    workingMeta: pending.workingMeta ?? null,
    activatedVersion: workingApproval ? null : pending.candidateVersion,
    published: true,
  });
}

/**
 * Explicitly approve a durable evaluation-only candidate. This NEVER mutates
 * active.json directly: it validates the immutable pending identity, then uses
 * the same publish/activate/consume helpers as normal lifecycle promotion.
 * Repeated approval is idempotent; stale or concurrent approval fails closed.
 */
export async function approvePendingCandidate({
  registry,
  store,
  trainer,
  runId,
  expected = {},
  options = {},
  logger = console,
  setActive = setActiveVersion,
  worker = null,
  markConsumed = null,
} = {}) {
  if (!registry || !store || !trainer) throw new Error("approvePendingCandidate requires registry, store and trainer");
  const t = assertTrainer(trainer);
  const dir = options.paths?.snapshots ?? config.paths.snapshots;
  const manifestPath = path.join(dir, `${runId}-manifest.json`);
  const commitConsumption =
    markConsumed ?? ((ids, id, meta = {}) => store.markConsumed(ids, { runId: id, ...meta }));
  if (!(await registry.acquireRunLock(config.runLockStaleMs))) {
    const err = new Error("cannot approve pending candidate: another training or approval operation holds RUN.lock");
    err.code = "RUN_LOCK_HELD";
    err.statusCode = 409;
    throw err;
  }
  try {
    let manifest = await readManifest(manifestPath);
    if (!manifest) {
      const err = new Error(`pending candidate manifest not found for ${runId}`);
      err.code = "PENDING_CANDIDATE_MISSING";
      err.statusCode = 404;
      throw err;
    }
    const pending = assertExpectedPendingIdentity(manifest, expected);
    if (manifest.consumed === true) {
      const finalized = await finalizeApprovedPending({ registry, store, manifest, manifestPath, logger });
      return { approved: true, alreadyCommitted: true, runId, pendingCandidate: pending, manifest: finalized };
    }
    if (!isPendingEvaluationManifest(manifest)) {
      const err = new Error(`run ${runId} is not an evaluation-only candidate pending approval`);
      err.code = "PENDING_CANDIDATE_STATE_INVALID";
      err.statusCode = 409;
      throw err;
    }
    const currentRun = typeof registry.getRun === "function" ? registry.getRun(runId) : null;
    if (currentRun?.status === "rejected" || manifest.operatorDecision === "rejected") {
      await finalizeRejectedPending({
        registry,
        store,
        manifest,
        manifestPath,
        reason: manifest.operatorReason ?? "pending candidate was already rejected",
        logger,
      });
      const err = new Error(`run ${runId} was explicitly rejected and cannot be approved`);
      err.code = "PENDING_CANDIDATE_REJECTED";
      err.statusCode = 409;
      throw err;
    }
    const commitProgressed =
      manifest.approvalStarted === true &&
      await approvalCommitProgressed({ manifest, pending, trainer: t });
    if (!commitProgressed) {
      await assertPendingDataStillIntact({
        registry,
        manifest,
        pending,
        store,
        trainer: t,
        evalDir: options.paths?.evaluation,
        validationBanksDir: options.paths?.validationBanks ?? config.paths.validationBanks,
      });
      manifest = await updateManifest(manifestPath, manifest, {
        approvalStarted: true,
        status: "approval-in-progress",
        approvedAt: manifest.approvedAt ?? new Date().toISOString(),
      });
    }
    if (pending.kind === "promote-stable") {
      const approvalManifest = {
        ...manifest,
        workingAdvanced: Boolean(pending.workingSupported),
        workingVersion: pending.workingSupported ? pending.candidateVersion : null,
        workingLastGoodVersion: pending.workingLastGoodVersion ?? null,
        workingMeta: pending.workingMeta ?? null,
      };
      await completePromotion({
        runId,
        savedManifest: approvalManifest,
        manifestPath,
        trainer: t,
        trainerResult: null,
        options,
        commitConsumption,
        setActive,
        worker,
        consumptionIds: pending.freshArticleIds ?? [],
      });
    } else if (pending.kind === "advance-working") {
      await completeWorkingAdvancement({
        runId,
        savedManifest: manifest,
        manifestPath,
        trainer: t,
        options,
        commitConsumption,
        logger,
        settle: false,
      });
    } else {
      const err = new Error(`unknown pending candidate kind ${pending.kind}`);
      err.code = "PENDING_CANDIDATE_STATE_INVALID";
      throw err;
    }
    const after = await readManifest(manifestPath);
    if (!after || after.consumed !== true) {
      const err = new Error(`approval of ${runId} did not commit consumption; left for inspection`);
      err.code = "PENDING_APPROVAL_INCOMPLETE";
      throw err;
    }
    const finalized = await finalizeApprovedPending({ registry, store, manifest: after, manifestPath, logger });
    return { approved: true, alreadyCommitted: false, runId, pendingCandidate: pending, manifest: finalized };
  } finally {
    try { registry.releaseRunLock(); } catch { /* already released */ }
  }
}

/**
 * Explicitly reject a pending evaluation-only candidate. The staged weights are
 * discarded with a retained audit record; fresh articles are deferred under the
 * existing rejection policy and are never consumed. active/working stay fixed.
 */
export async function rejectPendingCandidate({
  registry,
  store,
  trainer,
  runId,
  expected = {},
  reason = "operator rejected pending evaluation-only candidate",
  options = {},
  logger = console,
} = {}) {
  if (!registry || !store || !trainer) throw new Error("rejectPendingCandidate requires registry, store and trainer");
  const t = assertTrainer(trainer);
  const dir = options.paths?.snapshots ?? config.paths.snapshots;
  const manifestPath = path.join(dir, `${runId}-manifest.json`);
  if (!(await registry.acquireRunLock(config.runLockStaleMs))) {
    const err = new Error("cannot reject pending candidate: another training or approval operation holds RUN.lock");
    err.code = "RUN_LOCK_HELD";
    err.statusCode = 409;
    throw err;
  }
  try {
    let manifest = await readManifest(manifestPath);
    if (!manifest) {
      const err = new Error(`pending candidate manifest not found for ${runId}`);
      err.code = "PENDING_CANDIDATE_MISSING";
      err.statusCode = 404;
      throw err;
    }
    const pending = assertExpectedPendingIdentity(manifest, expected);
    if (manifest.status === "pending-rejected" && manifest.operatorDecision === "rejected" && manifest.settled === true) {
      const converged = await finalizeRejectedPending({
        registry,
        store,
        manifest,
        manifestPath,
        reason: manifest.operatorReason ?? reason,
        logger,
      });
      return { rejected: true, alreadyRejected: true, runId, pendingCandidate: pending, manifest: converged };
    }
    if (manifest.consumed === true || manifest.settled === true) {
      const err = new Error(`run ${runId} is already settled and cannot be rejected`);
      err.code = "PENDING_CANDIDATE_ALREADY_SETTLED";
      err.statusCode = 409;
      throw err;
    }
    if (manifest.approvalStarted === true) {
      let committed = false;
      try {
        committed = await approvalCommitProgressed({ manifest, pending, trainer: t });
      } catch (err) {
        logger?.warn?.(`[lifecycle] could not prove approval commit progress for ${runId}; treating as pre-commit: ${err.message}`);
        committed = false;
      }
      if (committed) {
        const err = new Error(`run ${runId} approval has already committed; rejection is no longer safe`);
        err.code = "PENDING_CANDIDATE_APPROVAL_STARTED";
        err.statusCode = 409;
        throw err;
      }
    }
    if (!isPendingEvaluationManifest(manifest)) {
      const err = new Error(`run ${runId} is not an evaluation-only candidate pending approval`);
      err.code = "PENDING_CANDIDATE_STATE_INVALID";
      err.statusCode = 409;
      throw err;
    }
    // Rejection is always safe: it does not publish, activate or consume. It
    // validates only the durable pending fingerprint, never mutable evidence
    // (an eval-set change or validation-bank rotation must not deadlock the
    // admission barrier).
    await discardRejected(t, pending.candidateVersion, runId, options, logger);
    if (typeof store.deferArticles === "function") {
      await store.deferArticles(pending.freshArticleIds ?? [], {
        runId,
        reason,
        maxRetries: config.jobs.training.maxRejectedRetries,
        cooldownBaseMs: config.trainDeferralCooldownBaseMs,
        cooldownMaxMs: config.trainDeferralCooldownMaxMs,
      });
    }
    const settled = await finalizeRejectedPending({
      registry,
      store,
      manifest,
      manifestPath,
      reason,
      logger,
    });
    return { rejected: true, runId, pendingCandidate: pending, manifest: settled };
  } finally {
    try { registry.releaseRunLock(); } catch { /* already released */ }
  }
}

async function finalizeRejectedPending({ registry, store, manifest, manifestPath, reason, logger = console }) {
  const pending = manifest.pendingCandidate;
  if (!pending) throw new Error("rejected pending candidate is missing its durable descriptor");
  const operatorReason = reason ?? manifest.operatorReason ?? "operator rejected pending evaluation-only candidate";
  await registry.completeRun(manifest.runId, {
    status: "rejected",
    promotionStatus: "operator-rejected",
    note: operatorReason,
    activatedVersion: null,
    workingAdvanced: false,
    workingVersion: null,
  });
  const currentModel = typeof registry.getModel === "function" ? registry.getModel(pending.candidateModelId) : null;
  if (currentModel?.status !== "rejected") {
    await registry.modelEvent(pending.candidateModelId, { status: "rejected", note: operatorReason });
  }
  try {
    await pendingContributionRecord(store, manifest, "rejected");
  } catch (err) {
    logger?.warn?.(`[lifecycle] rejected pending contribution record failed: ${err.message}`);
  }
  const now = new Date().toISOString();
  return updateManifest(manifestPath, manifest, {
    status: "pending-rejected",
    settled: true,
    settledAt: manifest.settledAt ?? now,
    approvalStarted: false,
    operatorDecision: "rejected",
    operatorReason,
    published: false,
    activated: false,
    consumed: false,
    workingAdvanced: false,
    workingVersion: null,
    activatedVersion: null,
  });
}

/**
 * Commit a durable evaluation record for a Python-path baseline or candidate.
 *
 * The smoke tests and the promotion gate read these records; previously the
 * Python path produced NO evaluation records at all (`evaluations.ndjson` stayed
 * empty), so a promotion could not be reconstructed from the ledger. Best-effort:
 * a record-writing failure must never fail an otherwise valid run — the run's
 * own manifest and model event remain the authoritative evidence.
 */
/**
 * ESTIMATED standard error of the mean per-token loss: sigma / sqrt(tokens).
 *
 * The frozen eval set packs into whole `seqLen` blocks and only the token count
 * is recorded, so a true per-block standard error is not available here. This is
 * a deliberately conservative estimate that makes the noise floor visible in the
 * run record and the report; it NEVER changes the promotion decision.
 */
export function estimatedLossStdErr(tokensSeen, sigma = config.evalLossTokenStd) {
  const n = Number(tokensSeen);
  const s = Number(sigma);
  if (!Number.isFinite(n) || n <= 0 || !Number.isFinite(s) || s <= 0) return null;
  return s / Math.sqrt(n);
}

async function recordPythonEvaluation(registry, {
  runId,
  kind,
  version,
  modelId = null,
  result,
  evalSet,
  identity = null,
  baselineResult = null,
  decision = null,
  trainingResult = null,
}) {
  if (!registry || typeof registry.recordEvaluation !== "function") return null;
  const evaluationSet = result?.evaluationSet ?? null;
  try {
    const evalRunId = `${runId}:${kind}`;
    const manifestHash = evalSet?.manifest
      ? createHash("sha256").update(JSON.stringify(evalSet.manifest)).digest("hex")
      : null;
    const items = (evalSet?.items ?? []).map((item) => ({
      articleId: item.articleId ?? null,
      promptId: item.promptId ?? null,
      contentHash: item.contentHash ?? null,
    }));
    const comparisonInputs = baselineResult && result
      ? {
          parent: {
            version: baselineResult.version ?? null,
            datasetHash: baselineResult.datasetHash ?? null,
            perDocument: baselineResult.perDocument ?? [],
            groups: baselineResult.groups ?? [],
          },
          candidate: {
            version: version ?? null,
            datasetHash: result.datasetHash ?? null,
            perDocument: result.perDocument ?? [],
            groups: result.groups ?? [],
          },
        }
      : null;
    const evidence = {
      schema: "sma/eval-evidence@1",
      evalRunId,
      kind,
      createdAt: new Date().toISOString(),
      evaluationSet: {
        datasetId: evalSet?.datasetId ?? null,
        datasetVersion: evalSet?.datasetVersion ?? null,
        file: evalSet?.file ?? null,
        fileHash: evalSet?.file ? computeFileHash(evalSet.file) : null,
        manifestHash,
        items,
      },
      metric: evaluationSet
        ? {
            name: "causal-cross-entropy",
            strategy: evaluationSet.strategy ?? null,
            sequenceLength: evaluationSet.sequenceLength ?? config.promoteEvalSeqLen,
            microBatch: config.promoteEvalMicroBatch,
            computeDtype: "float32",
          }
        : null,
      metricSignature: result?.metricSignature ?? null,
      model: {
        version: version ?? null,
        modelId,
        fingerprint: identity?.candidateKey ?? null,
        parentWeightFingerprint: identity?.parent?.weightFingerprint ?? null,
      },
      candidateIdentity: identity,
      trainingSeed: identity?.training?.seed ?? trainingResult?.trainingSeed ?? null,
      codeFingerprint: identity?.trainer?.fingerprint ?? trainingResult?.trainerCodeFingerprint?.digest ?? null,
      evaluationLoss: Number.isFinite(result?.loss) ? result.loss : null,
      perDocument: result?.perDocument ?? [],
      groups: result?.groups ?? [],
      comparisonInputs,
      paired: decision?.paired ?? null,
      bootstrap: decision?.paired
        ? {
            method: decision.paired.method ?? null,
            methodVersion: decision.paired.methodVersion ?? null,
            bootstrapSeed: decision.paired.bootstrapSeed ?? null,
            ciLevel: decision.paired.level ?? config.promoteCiLevel,
            samples: decision.paired.samples ?? config.promoteBootstrapSamples,
            minGroups: config.promoteMinGroups,
          }
        : null,
    };
    return await registry.recordEvaluation({
      evalRunId,
      runId,
      kind,
      version: version ?? null,
      modelId,
      at: new Date().toISOString(),
      loss: Number.isFinite(result?.loss) ? result.loss : null,
      ok: result?.ok === true,
      error: result?.ok === true ? null : (result?.error ?? null),
      datasetHash: result?.datasetHash ?? evaluationSet?.datasetHash ?? null,
      metricSignature: result?.metricSignature ?? null,
      metric: evidence.metric,
      tokenizerHash: evaluationSet?.tokenizerHash ?? null,
      documentCount: evaluationSet?.documentCount ?? null,
      blockCount: evaluationSet?.blockCount ?? null,
      tokensSeen: evaluationSet?.tokensSeen ?? null,
      lossStdErr: estimatedLossStdErr(evaluationSet?.tokensSeen),
      evaluationSetId: evalSet?.datasetId ?? null,
      evaluationSetVersion: evalSet?.datasetVersion ?? null,
      evaluationSetHash: evalSet?.file ? computeFileHash(evalSet.file) : null,
      candidateIdentity: identity,
      trainingSeed: evidence.trainingSeed,
      codeFingerprint: evidence.codeFingerprint,
      paired: decision?.paired ?? null,
      evidence,
    });
  } catch (err) {
    // records are provenance, not the gate
    return { error: err.message };
  }
}

/**
 * Complete any promotion/rejection that a crashed process left uncommitted.
 *
 * `executeFullRun`'s own catch re-drives the current run in-process, but a hard
 * process death leaves nobody to finish it: the version may already be published
 * and active while its consumption was never committed and its manifest never
 * closed. This scans the snapshot directory for run manifests stuck at
 * `decision` set / `consumed:false` and re-drives the idempotent tail
 * (publish → activate → consume). Every step is a no-op when already done, so it
 * is safe to run on every start.
 */
export async function recoverPendingPromotions({ registry, store, trainer = null, options = {}, logger = console, setActive = setActiveVersion, worker = null, ignoreLiveLock = false } = {}) {
  if (!registry) return [];
  if (!ignoreLiveLock) {
    const lock = typeof registry.runLockInfo === "function" ? registry.runLockInfo() : null;
    if (lock?.held && lock.ownerAlive) {
      logger?.warn?.("[lifecycle] pending-promotion recovery skipped: RUN.lock is held by a live process");
      return [];
    }
  }
  const dir = options.paths?.snapshots ?? config.paths.snapshots;
  let files = [];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith("-manifest.json"));
  } catch {
    return [];
  }
  const commitConsumption =
    options.markConsumed ?? ((ids, runId, meta = {}) => store.markConsumed(ids, { runId, ...meta }));
  const recovered = [];
  for (const file of files) {
    const manifestPath = path.join(dir, file);
    const m = await readManifest(manifestPath);
    if (!m || m.settled === true) continue;
    const evaluationOnlyManifest = m.evaluationOnly === true;
    const evaluationOnlyApproval = evaluationOnlyManifest && m.approvalStarted === true;
    const evaluationOnlyWorkingCommit =
      evaluationOnlyManifest && m.workingAdvanced === true && m.decision !== "promoted";
    if (m.consumed === true && !evaluationOnlyApproval && !evaluationOnlyWorkingCommit) continue;
    if (!evaluationOnlyManifest && m.decision !== "promoted" && m.decision !== "rejected" && m.decision !== "inconclusive") continue;
    // Evaluation-only candidates require a separate explicit approval. Never let
    // a generic restart/recovery sweep turn an unapproved one into an automatic
    // promotion. Once approval has actually started committing, however, finish
    // the idempotent tail so a restart cannot leave active/model/run inconsistent.
    if (m.evaluationOnly === true) {
      if (m.pendingCandidate && m.pendingDecisionHash !== hashJson(m.pendingCandidate)) {
        logger?.error && logger.error(`[lifecycle] pending candidate fingerprint mismatch for ${m.runId}; left for inspection`);
        continue;
      }
      const run = typeof registry.getRun === "function" ? registry.getRun(m.runId) : null;
      let commitProgressed = false;
      if (m.pendingCandidate && m.approvalStarted === true && trainer) {
        try {
          commitProgressed = await approvalCommitProgressed({ manifest: m, pending: m.pendingCandidate, trainer });
        } catch (err) {
          if (run?.status === "rejected" && m.consumed !== true) {
            try {
              await finalizeRejectedPending({
                registry,
                store,
                manifest: m,
                manifestPath,
                reason: m.operatorReason ?? "rejected pending evaluation-only candidate",
                logger,
              });
              recovered.push({ runId: m.runId, decision: "rejected", evaluationOnly: true });
            } catch (finalizeErr) {
              logger?.error && logger.error(`[lifecycle] committed rejection recovery of ${m.runId} failed: ${finalizeErr.message}`);
            }
            continue;
          }
          logger?.error && logger.error(`[lifecycle] cannot inspect approval progress for ${m.runId}: ${err.message}`);
          continue;
        }
      }
      if (m.pendingCandidate && run?.status === "rejected" && !commitProgressed) {
        try {
          await finalizeRejectedPending({
            registry,
            store,
            manifest: m,
            manifestPath,
            reason: m.operatorReason ?? "rejected pending evaluation-only candidate",
            logger,
          });
          recovered.push({ runId: m.runId, decision: "rejected", evaluationOnly: true });
        } catch (err) {
          logger?.error && logger.error(`[lifecycle] committed rejection recovery of ${m.runId} failed: ${err.message}`);
        }
        continue;
      }
      if (m.pendingCandidate && m.approvalStarted !== true) {
        // A durable but unapproved pending candidate remains an admission barrier.
        continue;
      }
      if (m.pendingCandidate && m.approvalStarted === true && commitProgressed) {
        try {
          if (m.consumed !== true) {
            if (m.pendingCandidate.kind === "promote-stable") {
              const approvalManifest = {
                ...m,
                workingAdvanced: Boolean(m.pendingCandidate.workingSupported),
                workingVersion: m.pendingCandidate.workingSupported ? m.pendingCandidate.candidateVersion : null,
                workingLastGoodVersion: m.pendingCandidate.workingLastGoodVersion ?? null,
                workingMeta: m.pendingCandidate.workingMeta ?? null,
              };
              await completePromotion({
                runId: m.runId,
                savedManifest: approvalManifest,
                manifestPath,
                trainer,
                trainerResult: null,
                options,
                commitConsumption,
                setActive,
                worker,
                consumptionIds: m.pendingCandidate.freshArticleIds ?? [],
              });
            } else if (m.pendingCandidate.kind === "advance-working") {
              await completeWorkingAdvancement({
                runId: m.runId,
                savedManifest: m,
                manifestPath,
                trainer,
                options,
                commitConsumption,
                logger,
                settle: false,
              });
            }
          }
          const after = await readManifest(manifestPath);
          if (after?.consumed === true) {
            await finalizeApprovedPending({ registry, store, manifest: after, manifestPath, logger });
            recovered.push({ runId: m.runId, decision: "approved", evaluationOnly: true });
          } else {
            logger?.error && logger.error(`[lifecycle] approved evaluation-only run ${m.runId} did not commit; left pending`);
          }
        } catch (err) {
          logger?.error && logger.error(`[lifecycle] evaluation-only approval recovery of ${m.runId} failed: ${err.message}`);
        }
        continue;
      }
      if (!m.pendingCandidate) {
        if (m.workingAdvanced === true && m.decision !== "promoted") {
          if (m.consumed !== true) {
            await completeWorkingAdvancement({
              runId: m.runId,
              savedManifest: m,
              manifestPath,
              trainer,
              options,
              commitConsumption,
              logger,
              settle: false,
            });
          }
          const after = await readManifest(manifestPath);
          if (after?.consumed === true) {
            await registry.completeRun(m.runId, {
              status: m.decision ?? "inconclusive",
              promotionStatus: m.decision ?? "inconclusive",
              note: "working advancement recovered after evaluation-only restart (stable pointer unchanged)",
              resultModelId: m.resultModelId ?? null,
              activatedVersion: null,
              workingAdvanced: true,
              workingVersion: m.workingVersion ?? m.resultVersion ?? null,
              evaluationOnly: true,
            });
            if (after.settled !== true) await updateManifest(manifestPath, after, { settled: true });
            recovered.push({ runId: m.runId, decision: m.decision, workingAdvanced: true, evaluationOnly: true });
          } else {
            logger?.error && logger.error(`[lifecycle] evaluation-only working recovery of ${m.runId} did not commit consumption; left for inspection`);
          }
          continue;
        }
        if (run && (m.decision === "rejected" || m.decision === "inconclusive") && run.status === m.decision) {
          const settled = await updateManifest(manifestPath, m, {
            settled: true,
            status: m.decision,
            consumed: false,
            activated: false,
            published: false,
          });
          recovered.push({ runId: m.runId, decision: m.decision, evaluationOnly: true });
          void settled;
          continue;
        }
        // Crash after staging/decision but before the pending descriptor. Never
        // promote; discard the stage and settle the run as failed.
        try {
          if (m.resultVersion && trainer && typeof trainer.discardCandidate === "function") {
            await discardRejected(trainer, m.resultVersion, m.runId, options, logger);
          }
          if ((m.decision === "rejected" || m.decision === "inconclusive") && typeof store?.deferArticles === "function") {
            await store.deferArticles(m.freshArticleIds ?? m.snapshotArticleIds ?? [], {
              runId: m.runId,
              reason: m.deferralReason ?? `${m.decision} by promotion gate`,
              maxRetries: config.jobs.training.maxRejectedRetries,
              cooldownBaseMs: config.trainDeferralCooldownBaseMs,
              cooldownMaxMs: config.trainDeferralCooldownMaxMs,
            });
          }
          await updateManifest(manifestPath, m, {
            status: "failed",
            settled: true,
            consumed: false,
            activated: false,
            published: false,
            error: "evaluation-only run interrupted before its pending descriptor was durable",
          });
          try {
            await registry.runEvent(m.runId, {
              status: "failed",
              note: "evaluation-only run interrupted before pending descriptor; stage discarded, batch not promoted",
            });
          } catch { /* run may already be terminal */ }
          recovered.push({ runId: m.runId, decision: "failed", evaluationOnly: true });
        } catch (err) {
          logger?.error && logger.error(`[lifecycle] evaluation-only pre-pending recovery of ${m.runId} failed: ${err.message}`);
        }
        continue;
      }
      continue;
    }
    try {
      if (m.decision !== "promoted" && m.workingAdvanced === true) {
        await completeWorkingAdvancement({
          runId: m.runId,
          savedManifest: m,
          manifestPath,
          trainer,
          options,
          commitConsumption,
          logger,
        });
        const after = await readManifest(manifestPath);
        if (!after || after.consumed !== true) {
          logger?.error && logger.error(`[lifecycle] working recovery of ${m.runId} did not commit consumption; left for inspection`);
          continue;
        }
        recovered.push({ runId: m.runId, decision: m.decision, workingAdvanced: true });
        continue;
      }
      if (m.decision === "promoted") {
        await completePromotion({
          runId: m.runId,
          savedManifest: m,
          manifestPath,
          trainer,
          trainerResult: null,
          options,
          commitConsumption,
          setActive,
          worker,
        });
        // `completePromotion` fails closed (status:failed, no consumption) when it
        // cannot name the candidate version. Do NOT report such a run as
        // recovered/consumed — read the manifest back and require the commit.
        const after = await readManifest(manifestPath);
        if (!after || after.consumed !== true) {
          logger?.error && logger.error(`[lifecycle] recovery of ${m.runId} did not commit consumption; left for inspection`);
          continue;
        }
      } else {
        // Rejected / inconclusive: the retry policy says the batch must NOT be
        // consumed. Defer it (idempotent per run) so it stays eligible for a
        // bounded retry alongside new material, then settle the manifest so it
        // is not re-scanned forever. `deferArticles` moves exhausted batches to
        // the replay pool rather than retiring them.
        const ids = m.snapshotArticleIds ?? [];
        if (typeof store?.deferArticles === "function") {
          await store.deferArticles(ids, {
            runId: m.runId,
            reason: m.deferralReason ?? `${m.decision} by promotion gate`,
            maxRetries: config.jobs.training.maxRejectedRetries,
            cooldownBaseMs: config.trainDeferralCooldownBaseMs,
            cooldownMaxMs: config.trainDeferralCooldownMaxMs,
          });
        }
        await updateManifest(manifestPath, m, { settled: true, consumed: false, activated: false });
        try {
          await registry.runEvent(m.runId, {
            status: m.decision,
            note:
              m.decision === "inconclusive"
                ? "inconclusive batch deferred on recovery (retry policy; not consumed)"
                : "rejected batch deferred on recovery (retry policy; not consumed)",
          });
        } catch { /* run may already be terminal */ }
        recovered.push({ runId: m.runId, decision: m.decision, deferred: true });
        continue;
      }
      try {
        await registry.runEvent(m.runId, {
          status: m.decision,
          note: "pending promotion recovered during run-lock acquisition",
        });
      } catch { /* run may already be terminal */ }
      recovered.push({ runId: m.runId, decision: m.decision });
    } catch (err) {
      logger?.error && logger.error(`[lifecycle] recovery of ${m.runId} failed: ${err.message}`);
    }
  }
  return recovered;
}

function terminalRunStatus(decision) {
  if (decision === "promoted") return "promoted";
  if (decision === "inconclusive") return "inconclusive";
  return "rejected";
}

function fmt(x) {
  return Number.isFinite(x) ? x.toFixed(4) : String(x ?? "n/a");
}

function flattenPlan(plan, snapshot) {
  return {
    at: new Date().toISOString(),
    source: plan.source ?? "validated",
    curriculum: plan.curriculum,
    datasetId: snapshot.manifest.datasetId,
    datasetVersion: snapshot.manifest.datasetVersion,
    recordCount: snapshot.manifest.recordCount,
    syntheticShare: snapshot.manifest.syntheticShare,
    leakExcluded: snapshot.excluded.length,
  };
}

async function persistPlan(record, dir = config.paths.plans) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `plan-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
  await writeFile(file, JSON.stringify(record, null, 2), "utf8");
  return file;
}