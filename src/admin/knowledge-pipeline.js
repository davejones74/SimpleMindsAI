import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { config as defaultConfig } from "../config.js";
import { collectRowsFromArticles, trimReplayToFreshTarget, summarizeSubjectBalance, summarizeSubjectDistribution } from "../dataset/snapshot.js";
import { loadActiveValidationBank } from "../dataset/validation-bank.js";
import { applyDiversityCaps } from "../dataset/diversity.js";
import { measureDocuments } from "../training/tokenizer-measurement.js";
import { loadEvaluationSet, makeEvalGuard } from "../dataset/evaluation-set.js";
import { historicallyExposedArticleIds } from "../training/exposure.js";
import { replayShareWithinTolerance, selectReplayWithinBudget } from "../training/replay-budget.js";
import { computeTrainingBudget } from "../training/budget.js";
import { preflightPackedRows } from "../training/packed-preflight.js";
import { isAbort, throwIfAborted } from "../jobs/cancel.js";

const SCHEMA = "sma/knowledge-pipeline@1";
const SELECTION_VERSION = "training-selection-v2";
const QUEUE_STATUSES = ["INGESTED", "PENDING_REVIEW", "REVIEWED", "REJECTED", "RETIRED", "UNRESOLVED", "QUARANTINED"];

function tokenizerPathFor(storeRoot) {
  if (!storeRoot) return null;
  for (const pointer of ["active.json", "working.json"]) {
    try {
      const rec = JSON.parse(readFileSync(path.join(storeRoot, pointer), "utf8"));
      if (!rec?.version) continue;
      const candidate = path.join(storeRoot, rec.version, "tokenizer.json");
      if (existsSync(candidate)) return candidate;
    } catch { /* try next */ }
  }
  return null;
}

function safeReadRows(file) {
  if (!file || !existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip corrupt tail */ }
  }
  return out;
}

function lastRun(registry) {
  try {
    const runs = registry?.listRuns?.() ?? [];
    return runs.length ? runs[runs.length - 1] : null;
  } catch { return null; }
}

function fileFingerprint(file) {
  if (!file) return null;
  try {
    const stat = statSync(file);
    return `${file}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

export function createSnapshotFingerprintCache() {
  return { scans: 0, entries: new Map() };
}

const defaultSnapshotFingerprintCache = createSnapshotFingerprintCache();

function latestSnapshotFingerprint(dir, cache = defaultSnapshotFingerprintCache) {
  if (!dir) return null;
  let dirStat;
  try {
    dirStat = statSync(dir);
  } catch {
    cache.entries.delete(dir);
    return null;
  }
  const dirKey = `${dirStat.mtimeMs}:${dirStat.ctimeMs}:${dirStat.size}`;
  const cached = cache.entries.get(dir);
  if (cached && cached.dirKey === dirKey) {
    if (cached.latestFile) {
      try {
        const latestStat = statSync(cached.latestFile);
        const latestFingerprint = `${cached.latestFile}:${latestStat.size}:${latestStat.mtimeMs}`;
        if (latestFingerprint === cached.fingerprint) return cached.fingerprint;
        cached.fingerprint = latestFingerprint;
        return latestFingerprint;
      } catch {
        // The cached latest file disappeared; fall through to a directory scan.
      }
    } else {
      return cached.fingerprint;
    }
  }
  cache.scans += 1;
  try {
    const files = readdirSync(dir)
      .filter((name) => /^dataset-.*\.jsonl$/.test(name))
      .map((name) => ({ name, file: path.join(dir, name), at: statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    if (!files.length) {
      cache.entries.set(dir, { dirKey, latestFile: null, fingerprint: null });
      return null;
    }
    const latest = files[0];
    const fingerprint = fileFingerprint(latest.file);
    cache.entries.set(dir, { dirKey, latestFile: latest.file, fingerprint });
    return fingerprint;
  } catch {
    cache.entries.delete(dir);
    return null;
  }
}

function directoryFingerprint(dir) {
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => fileFingerprint(path.join(dir, name)) ?? `${name}:missing`)
      .join("|");
  } catch {
    return null;
  }
}

/**
 * Cache key for /api/admin/knowledge-pipeline.
 *
 * Readiness is derived from the live store, selection policy, validation bank
 * and the latest run/snapshot state. Caching only totalArticles/trainable was
 * insufficient: a validation-bank change or a run/snapshot status transition
 * could leave an outdated READY response visible for the full TTL.
 */
export function readinessCacheKey({
  workspaceId = null,
  store = null,
  config = defaultConfig,
  strictFreshOnly = false,
  snapshotsDir = config.paths?.snapshots ?? null,
  validationBanksDir = config.paths?.validationBanks ?? null,
  evaluationDir = config.paths?.evaluation ?? null,
  pythonStorePath = config.pythonStore ?? null,
  runs = [],
  jobs = [],
  runLock = null,
  snapshotCache = defaultSnapshotFingerprintCache,
} = {}) {
  const stats = store?.getStats?.() ?? null;
  const selection = {
    strictFreshOnly: Boolean(strictFreshOnly),
    snapshotLimit: config.snapshotLimit,
    snapshotIncludeConsumed: config.snapshotIncludeConsumed,
    trainMinFreshTokens: config.trainMinFreshTokens,
    trainMinDistinctSources: config.trainMinDistinctSources,
    trainReplaySelectionEnabled: config.trainReplaySelectionEnabled,
    trainReplayRequestedPercent: config.trainReplayRequestedPercent,
    trainReplayPercent: config.trainReplayPercent,
    trainReplayTolerancePoints: config.trainReplayTolerancePoints,
    trainCorpusMode: config.trainCorpusMode,
    trainCorpusMinChars: config.trainCorpusMinChars,
    trainCorpusMinSentenceRatio: config.trainCorpusMinSentenceRatio,
    trainCorpusMaxFallbackTokenShare: config.trainCorpusMaxFallbackTokenShare,
    trainMergeSourceRawText: config.trainMergeSourceRawText,
    trainSupportedLanguages: config.trainSupportedLanguages,
    trainLanguageMinConfidence: config.trainLanguageMinConfidence,
    trainLanguageUnknownPolicy: config.trainLanguageUnknownPolicy,
    trainValidationPolicy: config.trainValidationPolicy,
    trainValidationRequireProspective: config.trainValidationRequireProspective,
    trainMaxSourceTokenShare: config.trainMaxSourceTokenShare,
    trainMaxPublisherTokenShare: config.trainMaxPublisherTokenShare,
    curatorMaxUnitsPerSource: config.curatorMaxUnitsPerSource,
    trainRequireProseQuality: config.trainRequireProseQuality,
    trainRequireMissionFocus: config.trainRequireMissionFocus,
    trainMinUniqueTokens: config.trainMinUniqueTokens,
    trainMinSteps: config.trainMinSteps,
    trainTargetEpochs: config.trainTargetEpochs,
    trainMaxSteps: config.trainMaxSteps,
    trainSeqLen: config.trainSeqLen,
    trainDocumentBoundary: config.trainDocumentBoundary,
    trainMinEligible: config.jobs?.training?.minEligible ?? 1,
    trainSubjectBalanceEnabled: config.trainSubjectBalanceEnabled,
    trainSubjectBalanceTargetDocuments: config.trainSubjectBalanceTargetDocuments,
    trainSubjectBalanceTargetTokens: config.trainSubjectBalanceTargetTokens,
    trainSubjectBalanceMix: config.trainSubjectBalanceMix,
    trainSubjectBalanceStrict: config.trainSubjectBalanceStrict,
    evalDatasetId: config.evalDatasetId,
    broadEvalDatasetId: config.broadEvalDatasetId,
    promoteBroadEvalSet: config.promoteBroadEvalSet,
    trainValBlocks: config.trainValBlocks,
    validationBank: config.validationBank,
  };
  const runState = (runs ?? []).map((run) => `${run.runId}:${run.status}:${run.datasetFile ?? ""}`).join("|");
  // Job logs/progress are not readiness inputs. Include only stable job identity
  // and state; training preflight tokens are included when they exist.
  const jobState = (jobs ?? []).map((job) => `${job.jobId}:${job.kind}:${job.status}:${job.kind === "training" ? (job.meta?.tokens ?? "") : ""}`).join("|");
  const pointerState = pythonStorePath
    ? `${fileFingerprint(path.join(pythonStorePath, "active.json"))}:${fileFingerprint(path.join(pythonStorePath, "working.json"))}`
    : null;
  return JSON.stringify({
    workspaceId,
    stats,
    selection,
    snapshots: latestSnapshotFingerprint(snapshotsDir, snapshotCache),
    validationBank: validationBanksDir ? fileFingerprint(path.join(validationBanksDir, "active.json")) : null,
    evaluation: directoryFingerprint(evaluationDir),
    pointers: pointerState,
    runs: runState,
    jobs: jobState,
    runLock: runLock ? { held: runLock.held === true, ownerAlive: runLock.ownerAlive === true, runId: runLock.runId ?? null } : null,
  });
}

/**
 * Authoritative knowledge pipeline view.
 *
 * Fresh-trainable and ready-for-training are computed by the SAME selector
 * functions the lifecycle uses (collection, validation-bank exclusion, actual
 * tokenizer measurement and diversity caps), not by a second simplified count.
 */
export async function buildKnowledgePipeline({
  store,
  registry,
  frontier = null,
  supervisor = null,
  config = defaultConfig,
  pythonStorePath = null,
  tokenizerPath = null,
  measure = measureDocuments,
  packedPreflight = preflightPackedRows,
  snapshotsDir = null,
  strictFreshOnly = false,
  signal = null,
} = {}) {
  throwIfAborted(signal);
  if (!store?.getStats) throw new Error("buildKnowledgePipeline requires the article store");
  const stats = store.getStats();
  const runs = registry?.listRuns?.() ?? [];
  let evalGuard = null;
  try {
    const evalDir = config.paths.evaluation;
    const sets = [];
    sets.push(await loadEvaluationSet({ datasetId: config.evalDatasetId, dir: evalDir, seed: null }));
    if (config.promoteBroadEvalSet) {
      sets.push(await loadEvaluationSet({ datasetId: config.broadEvalDatasetId, dir: evalDir, seed: null }));
    }
    evalGuard = makeEvalGuard(sets.filter((set) => set?.items?.length));
  } catch { evalGuard = null; }
  const latestRun = runs.length ? runs[runs.length - 1] : null;
  const learning = supervisor?.activeJobOfKind?.("learning") ?? null;
  const training = supervisor?.activeJobOfKind?.("training") ?? null;
  const review = supervisor?.activeJobOfKind?.("review") ?? null;
  const runLock = typeof registry?.runLockInfo === "function" ? registry.runLockInfo() : null;
  const now = Date.now();

  // Lifecycle prefers unexposed rows when prospective validation is required;
  // the readiness selector MUST use the same preference or it selects a
  // different 512-row window from the same store.
  const priorExposed = config.trainValidationPolicy === "document-source-disjoint"
    ? historicallyExposedArticleIds(registry, store)
    : null;
  const collected = collectRowsFromArticles(store, {
    limit: config.snapshotLimit,
    replayPercent: strictFreshOnly ? 0 : config.trainReplayPercent,
    validationBlocks: 0,
    corpusMode: config.trainCorpusMode,
    deferValidationPartition: true,
    historicalArticleIds: priorExposed,
    evalGuard,
    strictFreshOnly,
  });

  let rows = collected.rows;
  let freshIds = [...collected.freshArticleIds];
  let replayIds = [...collected.replayArticleIds];
  let bankRemovedArticles = 0;
  let bank = null;
  if (config.validationBank?.enabled) {
    try { bank = loadActiveValidationBank({ dir: config.paths.validationBanks }); } catch { bank = null; }
    if (bank) {
      const reservedIds = new Set(bank.manifest.articleIds ?? []);
      const reservedSources = new Set(bank.manifest.sourceIds ?? []);
      const removed = new Set();
      rows = rows.filter((row) => {
        const drop = reservedIds.has(row.articleId) || (row.sourceId && reservedSources.has(row.sourceId));
        if (drop) removed.add(row.articleId);
        return !drop;
      });
      freshIds = freshIds.filter((id) => !removed.has(id));
      replayIds = replayIds.filter((id) => !removed.has(id));
      bankRemovedArticles = removed.size;
    }
  }

  // Match lifecycle order: the estimate-based replay trim happens BEFORE the
  // tokenizer-measured source/publisher cap pass. Applying caps first can make a
  // publisher look less concentrated and report a batch the trainer cannot use.
  if (replayIds.length > 0 && config.trainReplayPercent > 0) {
    const trimmed = trimReplayToFreshTarget(rows, {
      replayPercent: config.trainReplayPercent,
      validationArticleIds: bank?.manifest?.articleIds ?? null,
    });
    rows = trimmed.rows;
    replayIds = trimmed.replayRows.map((row) => row.articleId);
    freshIds = freshIds.filter((id) => rows.some((row) => row.articleId === id));
  }
  const trainingRows = rows.filter((row) => row.corpusRole !== "validation");
  const tokenizerPathResolved = tokenizerPath ?? tokenizerPathFor(pythonStorePath ?? config.pythonStore);
  let measured = { authoritative: false, reason: "tokenizer unavailable", documents: [] };
  if (tokenizerPathResolved && trainingRows.length) {
    try {
      const out = await measure(trainingRows.map((row) => ({ itemId: row.articleId, text: row.text })), {
        tokenizerPath: tokenizerPathResolved,
        seqLen: config.trainSeqLen,
        signal,
      });
      measured = { authoritative: true, reason: null, documents: out.documents ?? [], totalTokens: out.totalTokens ?? 0 };
    } catch (err) {
      if (signal?.aborted || isAbort(err)) throw err;
      measured = { authoritative: false, reason: err.message, documents: [] };
    }
  }
  const tokenById = new Map((measured.documents ?? []).map((row) => [row.itemId, Number(row.tokens) || 0]));
  let measuredRows = trainingRows.map((row) => ({
    ...row,
    measuredTokens: measured.authoritative ? (tokenById.get(row.articleId) ?? 0) : undefined,
  }));
  // Match the lifecycle tokenizer-authoritative replay budget before applying
  // source/publisher caps.
  let replayBudget = null;
  if (measured.authoritative && replayIds.length && config.trainReplayPercent > 0) {
    const freshRowsForBudget = measuredRows.filter((row) => row.corpusRole !== "replay");
    const replayRowsForBudget = measuredRows.filter((row) => row.corpusRole === "replay");
    const freshTokensForBudget = freshRowsForBudget.reduce((n, row) => n + (row.measuredTokens ?? 0), 0);
    const replayTokensForBudget = replayRowsForBudget.reduce((n, row) => n + (row.measuredTokens ?? 0), 0);
    const check = replayShareWithinTolerance({
      freshTokens: freshTokensForBudget,
      replayTokens: replayTokensForBudget,
      replayPercent: config.trainReplayPercent,
      tolerancePoints: config.trainReplayTolerancePoints,
    });
    replayBudget = { share: check.share, withinTolerance: check.withinTolerance, removedRows: 0 };
    if (!check.withinTolerance) {
      const selected = selectReplayWithinBudget({
        replayRows: replayRowsForBudget,
        tokenById,
        freshTokens: freshTokensForBudget,
        replayPercent: config.trainReplayPercent,
      });
      const keptReplayIds = new Set(selected.keptRows.map((row) => row.articleId));
      measuredRows = measuredRows.filter((row) => row.corpusRole !== "replay" || keptReplayIds.has(row.articleId));
      replayIds = [...keptReplayIds];
      replayBudget.removedRows = selected.removedRows;
      replayBudget.afterShare = selected.replayShare;
    }
  }
  const capped = applyDiversityCaps(measuredRows, {
    maxFallbackTokenShare: config.trainCorpusMaxFallbackTokenShare,
    maxSourceTokenShare: config.trainMaxSourceTokenShare,
    maxPublisherTokenShare: config.trainMaxPublisherTokenShare,
    maxUnitsPerSource: config.curatorMaxUnitsPerSource,
  });
  const keptIds = new Set(capped.kept.map((row) => row.articleId));
  const freshRows = capped.kept.filter((row) => row.corpusRole !== "replay");
  const replayRows = capped.kept.filter((row) => row.corpusRole === "replay");
  const packedRows = [...capped.kept, ...(bank?.rows ?? [])];
  const pythonStoreRoot = pythonStorePath ?? config.pythonStore ?? null;
  const packed = await packedPreflight({
    rows: packedRows,
    pythonStorePath: pythonStoreRoot,
    parentVersion: trainingParentVersion(pythonStoreRoot),
    seqLen: config.trainSeqLen,
    valBlocks: config.trainValBlocks,
    validationPolicy: config.trainValidationPolicy,
    requireProspective: config.trainValidationRequireProspective,
    signal,
  });
  const packedOk = Boolean(packed?.ok);
  const packedFreshTokens = packedOk && Number.isFinite(Number(packed.freshTokensSeen))
    ? Number(packed.freshTokensSeen) : null;
  const packedTrainTokens = packedOk && Number.isFinite(Number(packed.trainTokensSeen))
    ? Number(packed.trainTokensSeen) : null;
  const packedReplayTokens = packedOk && Number.isFinite(Number(packed.replayTokensSeen))
    ? Number(packed.replayTokensSeen) : null;
  const packedValidationBlocks = packedOk && Number.isFinite(Number(packed.validationBlockCount))
    ? Number(packed.validationBlockCount) : null;
  const packedTrainBlockCount = packedOk && Number.isFinite(Number(packed.trainBlockCount))
    ? Number(packed.trainBlockCount) : null;
  const freshPublisherIds = [...new Set(freshRows.map((row) => row.publisherId).filter(Boolean))].sort();
  const freshSubjectIds = [...new Set(freshRows.map((row) => row.domain).filter(Boolean))].sort();
  const subjectBalance = config.trainSubjectBalanceEnabled
    ? summarizeSubjectBalance(collected.stats?.subjectBalance, freshRows)
    : null;
  const freshSubjectDistribution = config.trainSubjectBalanceEnabled
    ? summarizeSubjectDistribution(freshRows)
    : null;
  const tokenFor = (row) => measured.authoritative ? Number(row.measuredTokens ?? 0) : Math.ceil(String(row.text ?? "").length / 4);
  let freshTokens = packedFreshTokens ?? freshRows.reduce((n, row) => n + tokenFor(row), 0);
  let replayTokens = packedReplayTokens ?? replayRows.reduce((n, row) => n + tokenFor(row), 0);
  let freshArticleIds = freshRows.map((row) => row.articleId);
  let replayArticleIds = replayRows.map((row) => row.articleId);
  const selectorFreshArticleIds = [...freshArticleIds];
  const selectorFreshTokens = freshTokens;
  const selectorReplayArticleIds = [...replayArticleIds];
  const selectorReplayTokens = replayTokens;
  const snapshotSelection = await latestSnapshotSelection({
    dir: snapshotsDir ?? config.paths.snapshots,
    tokenizerPath: tokenizerPathResolved,
    measure,
    seqLen: config.trainSeqLen,
    signal,
  });
  // A snapshot is the last *training batch*, not the next batch. Once the run
  // that consumed it has completed, its fresh IDs are historical; an
  // unregistered file left behind by a stopped/failed attempt is not a pending
  // batch either. Readiness must describe the current selector supply that the
  // next lifecycle call will use; a snapshot is reported separately and never
  // substituted for that supply.
  const snapshotIsHistorical = Boolean(snapshotSelection) && snapshotSelection.freshArticleIds.length > 0
    && snapshotSelection.freshArticleIds.every((id) => {
      const article = typeof store.getArticle === "function" ? store.getArticle(id) : null;
      return Boolean(article?.consumedAt);
    });
  const snapshotRun = snapshotSelection
    ? (runs ?? []).find((run) => run.datasetFile && path.resolve(run.datasetFile) === path.resolve(snapshotSelection.file)) ?? null
    : null;
  const snapshotRunActive = Boolean(snapshotRun) && ["created", "running", "evaluating"].includes(snapshotRun.status);
  const snapshotStatus = !snapshotSelection
    ? null
    : snapshotRunActive
      ? "current"
      : snapshotIsHistorical || snapshotRun
        ? "historical"
        : "abandoned";
  const snapshotReason = !snapshotSelection
    ? null
    : snapshotIsHistorical
      ? "fresh rows are already consumed"
      : snapshotRunActive
        ? "associated with an active training run"
        : snapshotRun
          ? `last associated run is ${snapshotRun.status}`
          : "no registered training run owns this snapshot; treated as abandoned";
  const snapshotInfo = snapshotSelection ? {
    at: snapshotSelection.at,
    file: snapshotSelection.file,
    datasetId: path.basename(snapshotSelection.file).replace(/\.jsonl$/, ""),
    sha256: snapshotSelection.sha256,
    status: snapshotStatus,
    freshArticles: snapshotSelection.freshArticleIds.length,
    freshTokens: snapshotSelection.freshTokens,
    replayArticles: snapshotSelection.replayArticleIds.length,
    replayTokens: snapshotSelection.replayTokens,
    historical: snapshotIsHistorical,
    usableForNextRun: snapshotRunActive && !snapshotIsHistorical,
    associatedRun: snapshotRun ? { runId: snapshotRun.runId, status: snapshotRun.status } : null,
    reason: snapshotReason,
  } : null;
  const requiredFreshTokens = Number(config.trainMinFreshTokens) || 0;
  const validationBlocks = packedValidationBlocks ?? bank?.manifest?.selectedBlocks ?? null;
  const requiredValidationBlocks = Number(config.trainValBlocks) || 0;
  const validationBankReady = !config.validationBank?.enabled
    || (bank?.rows?.length > 0 && validationBlocks !== null && validationBlocks >= requiredValidationBlocks);
  const validationBankEvalOverlap = Boolean(evalGuard && bank?.rows?.some((row) => evalGuard.contains(row)));
  const evalReady = !config.evalDatasetId || Boolean(evalGuard);
  const validationReady = validationBankReady && !validationBankEvalOverlap;
  const minEligible = Number(config.jobs?.training?.minEligible ?? 1);
  const minEligibleReady = Number(stats.trainable ?? 0) >= minEligible;
  const trainingActive = Boolean(training);
  const runLockActive = Boolean(runLock?.held && runLock.ownerAlive);
  const freshSourceIds = new Set(rows
    .filter((row) => freshIds.includes(row.articleId))
    .map((row) => row.sourceId ?? row.articleId));
  const requiredDistinctSources = Number(config.trainMinDistinctSources) || 0;
  const sourceDiversityReady = requiredDistinctSources <= 0 || freshSourceIds.size >= requiredDistinctSources;
  const minimumTokens = Number(config.trainMinUniqueTokens) || 0;
  const trainingTokens = freshTokens + replayTokens;
  const minimumTokensReady = minimumTokens <= 0 || trainingTokens >= minimumTokens;
  const trainMinSteps = Number(config.trainMinSteps) || 0;
  let trainingBudget = null;
  if (packedOk && Number.isInteger(packedTrainBlockCount) && packedTrainBlockCount > 0) {
    try {
      trainingBudget = computeTrainingBudget({
        trainBlockCount: packedTrainBlockCount,
        targetEpochs: config.trainTargetEpochs,
        maxSteps: config.trainMaxSteps,
        microBatch: config.trainMicroBatch,
        gradAccum: config.trainGradAccum,
        minSteps: trainMinSteps,
        seqLen: config.trainSeqLen,
      });
    } catch (err) {
      trainingBudget = { error: err.message, meetsMinimum: false };
    }
  }
  const trainingStepsReady = trainMinSteps <= 0 || Boolean(trainingBudget?.meetsMinimum);
  const subjectBalanceReady = !config.trainSubjectBalanceEnabled ||
    config.trainSubjectBalanceStrict !== true ||
    (subjectBalance?.missingDocuments ?? 0) === 0;
  const blockers = [];
  if (!measured.authoritative) blockers.push({ code: "tokenizer", message: measured.reason });
  if (!packedOk) blockers.push({ code: "packed-preflight", message: packed?.error ?? packed?.code ?? "packed trainer preflight failed" });
  if (packedOk && (!Number.isInteger(packedTrainBlockCount) || packedTrainBlockCount <= 0)) {
    blockers.push({ code: "packed-corpus", message: "training corpus does not form one packed block" });
  }
  if (trainingActive) blockers.push({ code: "training-active", message: "a training job is already active" });
  if (runLockActive) blockers.push({ code: "training-lock", message: `RUN.lock held by ${runLock?.host ?? "another process"}${runLock?.runId ? ` (run ${runLock.runId})` : ""}` });
  if (!minEligibleReady) blockers.push({ code: "eligible-material", message: `${stats.trainable ?? 0}/${minEligible} trainable article(s)` });
  if (!evalReady) blockers.push({ code: "eval-set", message: "configured evaluation set could not be loaded" });
  if (!validationBankReady) blockers.push({ code: "validation-bank", message: `validation bank ${validationBlocks ?? 0}/${requiredValidationBlocks} block(s)` });
  if (validationBankEvalOverlap) blockers.push({ code: "validation-bank-eval-overlap", message: "validation bank overlaps the frozen evaluation set" });
  if (!sourceDiversityReady) blockers.push({ code: "source-diversity", message: `${freshSourceIds.size}/${requiredDistinctSources} distinct source(s)` });
  if (freshTokens < requiredFreshTokens) blockers.push({ code: "fresh-tokens", message: `${freshTokens}/${requiredFreshTokens} fresh token(s)` });
  if (!subjectBalanceReady) {
    blockers.push({
      code: "subject-balance",
      message: `subject-balanced fresh supply is short for: ${(subjectBalance?.missingSubjects ?? []).join(", ") || "unknown"}`,
    });
  }
  if (!minimumTokensReady) blockers.push({ code: "training-tokens", message: `${trainingTokens}/${minimumTokens} training token(s)` });
  if (!trainingStepsReady) blockers.push({ code: "training-steps", message: trainMinSteps <= 0 ? "training step preflight unavailable" : (trainingBudget?.minimumReason ?? `planned steps do not meet TRAIN_MIN_STEPS=${trainMinSteps}`) });
  const missingFreshTokens = Math.max(0, requiredFreshTokens - freshTokens);
  const trainingFreshTokens = training?.status === "waiting" && Number.isFinite(Number(training.meta?.tokens))
    ? Number(training.meta.tokens)
    : null;
  const trainingPreflightMissing = trainingFreshTokens == null ? null : Math.max(0, requiredFreshTokens - trainingFreshTokens);
  const ready = blockers.length === 0;
  const limitingCondition = blockers[0]?.code ?? "ready";

  const byStatus = stats.byStatus ?? {};
  const awaitingReview = (byStatus.INGESTED ?? 0) + (byStatus.PENDING_REVIEW ?? 0) + (byStatus.UNRESOLVED ?? 0);
  const reviewedCompleted = (byStatus.REVIEWED ?? 0) + (byStatus.REJECTED ?? 0) + (byStatus.RETIRED ?? 0) + (byStatus.QUARANTINED ?? 0);
  const queues = {
    collected: stats.totalArticles ?? 0,
    awaitingReview,
    reviewed: reviewedCompleted,
    freshTrainable: freshArticleIds.length,
    replayEligible: stats.replayEligible ?? 0,
    deferred: stats.deferredFresh ?? 0,
    quarantined: byStatus.QUARANTINED ?? 0,
    rejected: byStatus.REJECTED ?? 0,
    retired: byStatus.RETIRED ?? 0,
    consumed: stats.uniqueConsumed ?? 0,
  };

  const exclusions = {
    contentQuality: collected.stats?.contentQualityExcludedReasons ?? {},
    contentQualityTotal: collected.stats?.contentQualityExcluded ?? 0,
    samples: collected.stats?.contentQualityExcludedSamples ?? [],
    sourceCap: capped.removedByReason?.["source-cap"] ?? 0,
    publisherCap: capped.removedByReason?.["publisher-cap"] ?? 0,
    sourceUnitCap: capped.removedByReason?.["source-unit-cap"] ?? 0,
    sourceCapArticleIds: (capped.removed ?? []).filter((item) => item.reason === "source-cap").map((item) => item.articleId),
    publisherCapArticleIds: (capped.removed ?? []).filter((item) => item.reason === "publisher-cap").map((item) => item.articleId),
    sourceUnitCapArticleIds: (capped.removed ?? []).filter((item) => item.reason === "source-unit-cap").map((item) => item.articleId),
    validationBankArticles: bankRemovedArticles,
    strictFresh: collected.stats?.strictFresh ?? null,
    collectedFreshBeforeCaps: collected.freshArticleIds.length,
    collectedReplayBeforeCaps: collected.replayArticleIds.length,
  };

  const learningProgress = learning?.progress ?? {};
  const discovery = learningProgress.discovery?.bootstrap ?? null;
  const funnel = {
    discovered: frontier?.summary?.().total ?? frontier?.summary?.()?.total ?? null,
    frontier: frontier ? {
      ...frontier.summary(),
      publisherClaims: typeof frontier.publisherClaimSummary === "function" ? frontier.publisherClaimSummary().slice(0, 25) : [],
    } : null,
    rawDocs: learningProgress.rawDocs ?? null,
    ingested: learningProgress.ingested ?? null,
    reviewed: learningProgress.reviewed ?? null,
    trainableReported: stats.trainable ?? null,
    proseAndContentEligible: collected.freshArticleIds.length,
    capEligible: freshArticleIds.length,
    freshTokens,
    conversion: {
      reviewedToProseEligible: stats.reviewed ? collected.freshArticleIds.length / stats.reviewed : null,
      proseToCapEligible: collected.freshArticleIds.length ? freshArticleIds.length / collected.freshArticleIds.length : null,
    },
    discovery,
    exclusions,
  };

  const latestRunAt = latestRun?.completedAt ?? latestRun?.startedAt ?? null;
  const lastTrainingAt = runs.filter((run) => run.status === "promoted" || run.status === "rejected" || run.status === "inconclusive").at(-1)?.completedAt ?? null;
  const noProgressStreak = learningProgress.noProgressStreak ?? learning?.meta?.noProgressStreak ?? 0;
  const stalls = [];
  if (learning) {
    stalls.push({
      stage: "discovery/acquisition",
      status: learning.status,
      phase: learning.phase,
      lastProgressAt: learning.updatedAt ?? null,
      noProgressStreak,
      limitingCondition: learning.phase === "waiting-for-new-material" || noProgressStreak > 0 ? "no-new-material" : null,
      nextAttemptAt: learning.meta?.nextAttemptAt ?? null,
    });
  }
  if (review) {
    stalls.push({ stage: "review", status: review.status, phase: review.phase, lastProgressAt: review.updatedAt ?? null, pending: stats.pendingReview ?? 0, nextAttemptAt: review.meta?.nextAttemptAt ?? null });
  }
  if (training) {
    stalls.push({ stage: "training", status: training.status, phase: training.phase, lastProgressAt: training.updatedAt ?? null, limitingCondition, missingFreshTokens });
  }
  if (!training) stalls.push({ stage: "training", status: "absent", limitingCondition: "no-training-job" });

  const integrityWarnings = [];
  const statusTotal = QUEUE_STATUSES.reduce((n, key) => n + (byStatus[key] ?? 0), 0);
  if (statusTotal !== (stats.totalArticles ?? 0)) {
    integrityWarnings.push(`status totals ${statusTotal} do not reconcile with collected ${stats.totalArticles ?? 0}`);
  }
  if (new Set(freshArticleIds).size !== freshArticleIds.length) integrityWarnings.push("duplicate article IDs in fresh-trainable selection");
  if (freshArticleIds.length > (stats.trainable ?? 0)) integrityWarnings.push("fresh-trainable selection exceeds store trainable count");
  if (!measured.authoritative) integrityWarnings.push(`fresh-token count is estimated: ${measured.reason}`);
  if (trainingFreshTokens != null && Math.abs(trainingFreshTokens - freshTokens) > 1) {
    integrityWarnings.push(`selector fresh tokens (${freshTokens}) differ from the training preflight (${trainingFreshTokens})`);
  }

  return {
    schema: SCHEMA,
    at: new Date(now).toISOString(),
    lineage: {
      active: readPointer(pythonStorePath ?? config.pythonStore, "active.json"),
      working: readPointer(pythonStorePath ?? config.pythonStore, "working.json"),
      lastGood: readPointer(pythonStorePath ?? config.pythonStore, "working-last-good.json"),
      latestRun: latestRun ? { runId: latestRun.runId, status: latestRun.status, completedAt: latestRun.completedAt, startedAt: latestRun.startedAt } : null,
      lastTrainingAt,
    },
    queues,
    readiness: {
      ready,
      limitingCondition,
      freshArticles: freshArticleIds.length,
      freshTokens,
      freshPublishers: freshPublisherIds.length,
      freshPublisherIds,
      freshSubjects: freshSubjectIds.length,
      freshSubjectIds,
      subjectBalance,
      freshSubjectDistribution,
      selectorFreshArticles: selectorFreshArticleIds.length,
      selectorFreshTokens,
      selectorFreshArticleIds,
      selectionVersion: SELECTION_VERSION,
      replaySelectionEnabled: Boolean(config.trainReplaySelectionEnabled),
      replayRequestedPercent: Number(config.trainReplayRequestedPercent ?? config.trainReplayPercent ?? 0),
      replayEffectivePercent: Number(config.trainReplayPercent ?? 0),
      replayShareOfTotalTokens: (freshTokens + replayTokens) > 0 ? replayTokens / (freshTokens + replayTokens) : 0,
      selectionSource: "selector",
      strictFreshOnly: Boolean(strictFreshOnly),
      strictFresh: collected.stats?.strictFresh ?? null,
      selectionAt: null,
      snapshot: snapshotInfo,
      lastSnapshot: snapshotInfo,
      requiredFreshTokens,
      missingFreshTokens,
      freshDistinctSources: freshSourceIds.size,
      requiredDistinctSources,
      minimumTrainingTokens: minimumTokens,
      minimumTokensReady,
      packedPreflight: packed ? {
        ok: packedOk,
        code: packed.code ?? null,
        error: packed.error ?? null,
        trainBlockCount: packedTrainBlockCount,
        trainTokensSeen: packedTrainTokens,
        freshTokensSeen: packedFreshTokens,
        replayTokensSeen: packedReplayTokens,
        validationBlockCount: packedValidationBlocks,
      } : null,
      trainingMinSteps: trainMinSteps,
      trainingBudget,
      trainingStepsReady,
      minEligible,
      minEligibleReady,
      trainingActive,
      runLock: runLock ? { held: runLock.held === true, ownerAlive: runLock.ownerAlive === true, runId: runLock.runId ?? null } : null,
      blockingReasons: blockers,
      trainingPreflightTokens: trainingFreshTokens,
      trainingPreflightMissingTokens: trainingPreflightMissing,
      replayArticles: replayArticleIds.length,
      replayTokens,
      selectorReplayArticles: selectorReplayArticleIds.length,
      selectorReplayTokens,
      combinedTokens: freshTokens + replayTokens,
      measuredWithTokenizer: measured.authoritative,
      measurementReason: measured.reason,
      replayBudget,
      validationBank: {
        enabled: Boolean(config.validationBank?.enabled),
        bankVersion: bank?.manifest?.bankVersion ?? null,
        blocks: validationBlocks,
        requiredBlocks: requiredValidationBlocks,
        ready: validationReady,
      },
      freshArticleIds,
      replayArticleIds,
    },
    exclusions,
    funnel,
    stalls,
    integrity: { ok: integrityWarnings.length === 0, warnings: integrityWarnings },
    jobs: {
      learning: learning ? { jobId: learning.jobId, status: learning.status, phase: learning.phase, note: learning.note, progress: learning.progress, meta: learning.meta } : null,
      review: review ? { jobId: review.jobId, status: review.status, phase: review.phase, note: review.note, progress: review.progress, meta: review.meta } : null,
      training: training ? { jobId: training.jobId, status: training.status, phase: training.phase, note: training.note, progress: training.progress, meta: training.meta } : null,
    },
  };
}

async function latestSnapshotSelection({ dir = defaultConfig.paths.snapshots, tokenizerPath = null, measure = measureDocuments, seqLen = defaultConfig.trainSeqLen, signal = null } = {}) {
  try {
    throwIfAborted(signal);
    const files = readdirSync(dir)
      .filter((name) => /^dataset-.*\.jsonl$/.test(name))
      .map((name) => ({ name, at: statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    if (!files.length) return null;
    const file = path.join(dir, files[0].name);
    const raw = readFileSync(file);
    const sha256 = createHash("sha256").update(raw).digest("hex");
    const rows = safeReadRows(file);
    const freshRows = rows.filter((row) => row.corpusRole !== "replay" && row.corpusRole !== "validation");
    const replayRows = rows.filter((row) => row.corpusRole === "replay");
    if (!freshRows.length) return null;
    let tokenById = new Map();
    let measured = false;
    if (tokenizerPath) {
      const out = await measure([...freshRows, ...replayRows].map((row) => ({ itemId: row.articleId, text: row.text })), { tokenizerPath, seqLen, signal });
      tokenById = new Map((out.documents ?? []).map((row) => [row.itemId, Number(row.tokens) || 0]));
      measured = true;
    }
    const tokensFor = (row) => measured ? (tokenById.get(row.articleId) ?? 0) : Math.ceil(String(row.text ?? "").length / 4);
    return {
      at: new Date(files[0].at).toISOString(),
      file,
      sha256,
      freshArticleIds: freshRows.map((row) => row.articleId),
      replayArticleIds: replayRows.map((row) => row.articleId),
      freshTokens: freshRows.reduce((n, row) => n + tokensFor(row), 0),
      replayTokens: replayRows.reduce((n, row) => n + tokensFor(row), 0),
      measured,
    };
  } catch (err) {
    if (signal?.aborted || isAbort(err)) throw err;
    return null;
  }
}

function readPointer(storeRoot, file) {
  if (!storeRoot) return null;
  try { return JSON.parse(readFileSync(path.join(storeRoot, file), "utf8")); } catch { return null; }
}

function trainingParentVersion(storeRoot) {
  if (!storeRoot) return null;
  for (const name of ["working.json", "active.json"]) {
    const pointer = readPointer(storeRoot, name);
    const version = pointer?.version;
    if (version && existsSync(path.join(storeRoot, version, "COMMITTED"))) return version;
  }
  return null;
}

/** Exact immutable-ish run membership from the contribution ledger/snapshot. */
export function getRunMembership({ store, registry, runId, snapshotsDir = null } = {}) {
  if (!runId) throw new Error("getRunMembership requires runId");
  const contributions = (store?.listContributions?.() ?? []).filter((c) => c.runId === runId);
  const contribution = contributions.at(-1) ?? null;
  const run = (registry?.listRuns?.() ?? []).find((r) => r.runId === runId) ?? null;
  const file = run?.datasetFile ?? (snapshotsDir ? path.join(snapshotsDir, `${runId}.jsonl`) : null);
  const rows = safeReadRows(file).map((row) => ({
    articleId: row.articleId,
    contentHash: row.contentHash ?? null,
    role: row.corpusRole ?? "train",
    sourceUrl: row.sourceUrl ?? null,
    sourceId: row.sourceId ?? null,
    publisherId: row.publisherId ?? null,
    textLength: String(row.text ?? "").length,
  }));
  return {
    runId,
    run: run ? { status: run.status, baseModelVersion: run.baseModelVersion, datasetId: run.datasetId, datasetVersion: run.datasetVersion, datasetFile: run.datasetFile } : null,
    contribution,
    counts: {
      fresh: contribution?.freshArticleIds?.length ?? rows.filter((r) => r.role === "train").length,
      replay: contribution?.replayArticleIds?.length ?? rows.filter((r) => r.role === "replay").length,
      validation: rows.filter((r) => r.role === "validation").length,
    },
    rows,
    source: contribution ? "training-contribution" : rows.length ? "snapshot" : "unavailable",
  };
}

/** Article-centric training history, including rejected candidates. */
export function getArticleTrainingHistory({ store, articleId } = {}) {
  if (!articleId) throw new Error("getArticleTrainingHistory requires articleId");
  const rows = (store?.listContributions?.() ?? []).filter((c) =>
    (c.freshArticleIds ?? []).includes(articleId) || (c.replayArticleIds ?? []).includes(articleId),
  );
  return {
    articleId,
    appearances: rows.map((c) => ({
      runId: c.runId,
      decision: c.decision,
      version: c.version,
      parentVersion: c.parentVersion,
      role: (c.freshArticleIds ?? []).includes(articleId) ? "fresh" : "replay",
      at: c.at,
    })),
  };
}
