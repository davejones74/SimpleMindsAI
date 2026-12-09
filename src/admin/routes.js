import express from "express";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { changeFeed as defaultFeed } from "./change-feed.js";
import { readPythonStore, readPythonTrainState } from "./python-store.js";
import { createWorkspaceRegistry } from "./workspace.js";
import { probeTeacher } from "./teacher.js";
import {
  bestCheckpoint,
  bestCheckpointForHash,
  bestFrozenEvaluation,
  bestValidationPoint,
  classifyTrend,
  computeChartScales,
  computeContributionSummary,
  deriveRunEvents,
  deriveSeries,
  downsample,
  mergeChain,
  selectEffectiveVersion,
  summarizeRunOutcomes,
} from "./metrics.js";
import { config } from "../config.js";
import { buildKnowledgePipeline, getRunMembership, getArticleTrainingHistory, readinessCacheKey } from "./knowledge-pipeline.js";
import { validateBlueprint } from "./public/brain/schema.js";
import { buildKnowledgeAccumulation } from "./knowledge-accumulation.js";
import { projectArticle } from "../storage/article-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const MAX_BLUEPRINT_BYTES = 50 * 1024 * 1024;

// A readiness cache miss runs the model-free packed trainer preflight. The
// measured production sample is about 5.6s; 30s leaves normal headroom while
// keeping the admin request well below the Python runner default (300s).
const READINESS_DEADLINE_MS = 30_000;
const READINESS_CACHE_TTL_MS = 15_000;
const READINESS_CACHE_MAX_ENTRIES = 16;
const MAX_ARTICLE_PAGE_SIZE = 200;

/** Bounded article-list page size; invalid values use the default of 50. */
export function clampArticleLimit(value, { defaultValue = 50, max = MAX_ARTICLE_PAGE_SIZE } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return defaultValue;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

/**
 * Admin portal backend — REST + SSE mounted onto the EXISTING server.
 *
 * Every mutation goes through a validated Node service (ArticleStore,
 * governance services) and then emits a change-feed event. The browser NEVER
 * writes files and NEVER reads them directly; it only calls these endpoints.
 * SSE carries live deltas; the REST `/overview` is the authoritative snapshot a
 * client re-reads whenever it reconnects or is told to resync.
 *
 * Workspaces: the portal is bound to ONE live, writable store (`development`,
 * the process store). Extra workspaces are allow-listed in config and opened
 * READ-ONLY; a request selects one with `?workspace=<id>` (or the
 * `x-sma-workspace` header). Inspection-only workspaces refuse every mutation
 * with 403 and never run seeding writes on read endpoints.
 */
export function attachAdmin({ app, store, registry, governance, chat, conversations = null, changeFeed = defaultFeed, pythonStorePath = null, workspaces = [], supervisor = null, domainRegistry = null, frontier = null, blueprintPath = config.paths.blueprint, logger = console, readiness = {} }) {
  const workspaceRegistry = createWorkspaceRegistry({
    store,
    registry,
    governance,
    chat,
    conversations,
    pythonStorePath,
    workspaces,
    domainRegistry,
  });

  const router = express.Router();
  router.use(express.json({ limit: "2mb" }));

  const ok = (res, data) => res.json(data ?? { ok: true });
  const fail = (res, err, code = err?.statusCode ?? 400) => res.status(code).json({ error: err?.message ?? String(err) });

  const asyncRoute = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => fail(res, err));

  const emit = (type, data) => changeFeed.emit(type, data);

  // Long-running lifecycle work (learning/training/fresh-brain) is owned by a
  // single supervisor bound to the live writable development store. Inspection
  // workspaces can read job history but never start or stop work.
  const requireSupervisor = (res) => {
    if (!supervisor) {
      res.status(503).json({ error: "job supervisor is not available in this deployment" });
      return null;
    }
    return supervisor;
  };

  const identity = (w, py) => ({
    id: w.id,
    label: w.label,
    kind: w.kind,
    readOnly: w.readOnly,
    root: py?.root ?? w.paths?.pythonStore ?? null,
    activeVersion: py?.activeVersion ?? null,
  });

  /**
   * Advisory evaluation-set warnings, read from the most recent run that
   * recorded any. This is a pure registry read (no file is opened, nothing is
   * created), so an inspection-only workspace reports exactly what its ledger
   * holds. These are warnings, never a gate: promotion is still decided solely
   * by the causal-LM loss gate.
   */
  const evaluationAdvisories = (registry) => {
    const runs = registry.listRuns();
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i];
      const warnings = Array.isArray(run?.evaluationWarnings) ? run.evaluationWarnings : null;
      if (!warnings || !warnings.length) continue;
      return { warnings, runId: run.runId, size: run.evaluationSetSize ?? null, at: run.completedAt ?? run.startedAt ?? null };
    }
    return { warnings: [], runId: null, size: null, at: null };
  };

  // -------------------------------------------------------- workspace list
  // Registered BEFORE the resolver so the catalogue is itself workspace-free.
  router.get("/workspaces", asyncRoute(async (_req, res) => {
    ok(res, { default: workspaceRegistry.defaultId, workspaces: workspaceRegistry.list() });
  }));

  // Resolve the selected workspace for every other route. Default keeps the
  // existing single-store behaviour: `development`.
  router.use((req, res, next) => {
    const id = String(req.query.workspace ?? req.get("x-sma-workspace") ?? workspaceRegistry.defaultId);
    workspaceRegistry.get(id)
      .then((w) => { req.workspace = w; next(); })
      .catch((err) => fail(res, err));
  });

  // A mutation attempted against an inspection-only workspace is refused with a
  // clear reason — never silently routed to the development store.
  const blockWrites = (req, res, next) => {
    if (req.workspace?.readOnly) {
      return res.status(403).json({ error: `workspace '${req.workspace.id}' is inspection-only; this action is disabled` });
    }
    next();
  };

  // ------------------------------------------------------------- overview
  router.get("/overview", asyncRoute(async (req, res) => {
    const w = req.workspace;
    // Seeding is a write: only the development workspace may do it. An
    // inspection view reports whatever the store actually contains.
    if (!w.readOnly) {
      await w.mission.init();
      await w.strategy.init();
    }
    const stats = w.services.store.getStats();
    const py = readPythonStore(w.pythonStorePath);
    const activeModel = w.services.registry.getActiveModel();
    const cycles = w.reviewCycles.list();
    if (!w.readOnly) await w.reviewCycles.ensureForConsumption(stats.uniqueConsumed);
    ok(res, {
      generatedAt: new Date().toISOString(),
      workspace: identity(w, py),
      articles: stats,
      legacy: w.services.store.legacyInfo(),
      pythonStore: py,
      registry: {
        activeModel: activeModel
          ? { modelId: activeModel.modelId, status: activeModel.status, createdAt: activeModel.createdAt }
          : null,
        runCount: w.services.registry.listRuns().length,
        snapshotCount: w.services.registry.listSnapshots().length,
        evaluationCount: w.services.registry.listEvaluations().length,
      },
      // Actual learning contribution: "appeared in a batch" vs "contributed to
      // a promoted model", plus retained-after-rejection material. This is the
      // honest measure of the knowledge-contribution objective, never a claim
      // that every trained article influenced the active brain.
      contribution: computeContributionSummary({
        contributions: typeof w.services.store.listContributions === "function" ? w.services.store.listContributions() : [],
        eligibleUniqueArticles: stats.reviewed ?? 0,
      }),
      evaluation: evaluationAdvisories(w.services.registry),
      mission: { primary: w.mission.primary(), secondary: w.mission.secondary() },
      strategy: w.strategy.active(),
      reviewCycles: cycles,
      currentReviewCycle: w.reviewCycles.current(),
      reviewInterval: w.reviewCycles.interval(),
      // Acquisition observability: the live frontier's authoritative counts,
      // including due retries and due rediscoveries (Slice 7).
      frontier: frontier ? frontier.summary() : null,
      changeSeq: changeFeed.currentSeq(),
    });
  }));

  // ------------------------------------------------------ knowledge pipeline
  const readinessBuild = readiness.build ?? buildKnowledgePipeline;
  const readinessNow = readiness.now ?? Date.now;
  const readinessDeadlineMs = readiness.deadlineMs ?? READINESS_DEADLINE_MS;
  const readinessCacheTtlMs = readiness.cacheTtlMs ?? READINESS_CACHE_TTL_MS;
  const readinessCacheMaxEntries = readiness.cacheMaxEntries ?? READINESS_CACHE_MAX_ENTRIES;
  // Cache per readiness key. A readiness key includes the workspace and all
  // selector/snapshot/validation/run/lock inputs; different keys must not evict
  // or invalidate each other. Entries are bounded and expire after the TTL.
  const readinessCache = new Map();
  // Same-key calculations share one promise. The entry is removed in finally,
  // and a timed-out/superseded calculation cannot write the cache because the
  // write only happens inside this entry's race winner.
  const readinessInFlight = new Map();
  const cacheReadiness = (key, value) => {
    readinessCache.delete(key);
    readinessCache.set(key, { at: readinessNow(), value });
    while (readinessCache.size > readinessCacheMaxEntries) {
      readinessCache.delete(readinessCache.keys().next().value);
    }
  };
  const readinessTimeoutError = () => {
    const err = new Error(`readiness calculation timed out after ${readinessDeadlineMs}ms`);
    err.code = "READINESS_TIMEOUT";
    err.statusCode = 503;
    return err;
  };
  router.get("/knowledge-pipeline", asyncRoute(async (req, res) => {
    const w = req.workspace;
    const refresh = req.query?.refresh === "1";
    const strictFreshOnly = req.query?.strictFreshOnly === "1";
    const activeJobs = ["learning", "training", "review"]
      .map((kind) => supervisor?.activeJobOfKind?.(kind) ?? null)
      .filter(Boolean);
    const key = readinessCacheKey({
      workspaceId: w.id,
      store: w.services.store,
      config,
      strictFreshOnly,
      snapshotsDir: w.paths?.snapshots ?? config.paths.snapshots,
      validationBanksDir: config.paths.validationBanks,
      evaluationDir: config.paths.evaluation,
      pythonStorePath: w.pythonStorePath ?? pythonStorePath,
      runs: w.services.registry.listRuns(),
      jobs: activeJobs,
      runLock: w.services.registry.runLockInfo?.() ?? null,
    });

    // A refresh invalidates this key before any work starts. An ordinary
    // request arriving during the refresh therefore cannot fall back to the
    // previous READY result: it either joins the refresh or starts another.
    if (refresh) readinessCache.delete(key);
    if (!refresh) {
      const cached = readinessCache.get(key);
      if (cached && readinessNow() - cached.at < readinessCacheTtlMs) {
        return ok(res, { ...cached.value, cached: true });
      }
      if (cached) readinessCache.delete(key);
    }

    let flight = readinessInFlight.get(key);
    if (!flight) {
      const controller = new AbortController();
      const entry = { controller, timedOut: false, promise: null };
      let timer = null;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          entry.timedOut = true;
          controller.abort();
          reject(readinessTimeoutError());
        }, readinessDeadlineMs);
      });
      const buildPromise = Promise.resolve().then(() => readinessBuild({
        store: w.services.store,
        registry: w.services.registry,
        frontier,
        supervisor,
        config,
        pythonStorePath: w.pythonStorePath ?? pythonStorePath,
        snapshotsDir: w.paths?.snapshots ?? config.paths.snapshots,
        strictFreshOnly,
        signal: controller.signal,
      }));
      entry.promise = Promise.race([buildPromise, deadline])
        .then((value) => {
          if (entry.timedOut || controller.signal.aborted) throw readinessTimeoutError();
          cacheReadiness(key, value);
          return value;
        })
        .catch((err) => {
          if (refresh) readinessCache.delete(key);
          throw entry.timedOut ? readinessTimeoutError() : err;
        })
        .finally(() => {
          clearTimeout(timer);
          if (readinessInFlight.get(key) === entry) readinessInFlight.delete(key);
        });
      readinessInFlight.set(key, entry);
      flight = entry;
    }
    const value = await flight.promise;
    ok(res, value);
  }));

  router.post("/knowledge-pipeline/recover", blockWrites, asyncRoute(async (req, res) => {
    const w = req.workspace;
    const sup = requireSupervisor(res);
    if (!sup) return;
    const actions = [];
    const learning = sup.activeJobOfKind("learning");
    if (!learning) {
      actions.push({ action: "start-learning", job: await sup.startLearning({ mode: "continuous" }) });
    }
    const stats = w.services.store.getStats();
    const review = sup.activeJobOfKind("review");
    if (!review && (stats.pendingReview ?? 0) > 0) {
      actions.push({ action: "start-review", job: await sup.startReview({ mode: "continuous" }) });
    }
    ok(res, { actions, note: "recovery uses normal supervisor job creation; training thresholds were not changed" });
  }));

  router.get("/training-runs/:runId/articles", asyncRoute(async (req, res) => {
    const w = req.workspace;
    ok(res, getRunMembership({
      store: w.services.store,
      registry: w.services.registry,
      runId: req.params.runId,
      snapshotsDir: w.paths?.snapshots ?? config.paths.snapshots,
    }));
  }));

  // ------------------------------------------------- knowledge accumulation
  router.get("/knowledge-accumulation", asyncRoute(async (req, res) => {
    const w = req.workspace;
    ok(res, await buildKnowledgeAccumulation({
      store: w.services.store,
      registry: w.services.registry,
      pythonStorePath: w.pythonStorePath,
      supervisor,
      config,
    }));
  }));

  // ------------------------------------------------------------- articles
  router.get("/articles", asyncRoute(async (req, res) => {
    const { after = null, limit, status, importance, consumed, domain } = req.query;
    // The portal lists newest-first; other store callers keep the ascending
    // default, so the direction is fixed here rather than in the store.
    const order = req.query.order === "asc" ? "asc" : "desc";
    ok(res, req.workspace.services.store.articlesPage({
      after,
      limit: clampArticleLimit(limit),
      status: status || undefined,
      importance: importance || undefined,
      consumed: consumed === undefined ? undefined : consumed === "true",
      domain: domain || undefined,
      order,
      includeRawText: false,
    }));
  }));

  router.get("/articles/:articleId/training-history", asyncRoute(async (req, res) => {
    ok(res, getArticleTrainingHistory({ store: req.workspace.services.store, articleId: req.params.articleId }));
  }));

  // Explicit raw-text access. Ordinary list/detail responses deliberately omit
  // this large provenance field.
  router.get("/articles/:articleId/raw-text", asyncRoute(async (req, res) => {
    const a = req.workspace.services.store.getArticle(req.params.articleId);
    if (!a) return fail(res, new Error("unknown article"), 404);
    if (typeof a.rawText !== "string") return fail(res, new Error("raw text unavailable"), 404);
    ok(res, { articleId: a.articleId, rawText: a.rawText });
  }));

  router.get("/articles/:articleId", asyncRoute(async (req, res) => {
    const s = req.workspace.services.store;
    const a = s.getArticle(req.params.articleId);
    if (!a) return fail(res, new Error("unknown article"), 404);
    ok(res, { ...projectArticle(a), reviews: s.reviewsFor(a.articleId), events: s.events.filter((e) => e.articleId === a.articleId) });
  }));

  router.post("/articles/select-for-review", blockWrites, asyncRoute(async (req, res) => {
    const ids = await req.workspace.services.store.selectForReview({ limit: Number(req.body?.limit) || 500 });
    emit("articles.selected", { count: ids.length });
    ok(res, { selected: ids });
  }));

  router.post("/articles/:articleId/importance", blockWrites, asyncRoute(async (req, res) => {
    const a = await req.workspace.services.store.setImportance(req.params.articleId, req.body?.importance);
    emit("article.updated", { articleId: a.articleId, field: "importance", value: a.importance });
    ok(res, a);
  }));

  router.post("/articles/:articleId/status", blockWrites, asyncRoute(async (req, res) => {
    const a = await req.workspace.services.store.setStatus(req.params.articleId, req.body?.status, { reason: req.body?.reason ?? null });
    emit("articles.status", { articleId: a.articleId, status: a.status });
    ok(res, a);
  }));

  router.post("/articles/:articleId/request-review", blockWrites, asyncRoute(async (req, res) => {
    const a = await req.workspace.services.store.requestReview(req.params.articleId, { reason: req.body?.reason ?? null });
    emit("articles.review-requested", { articleId: a.articleId });
    ok(res, a);
  }));

  router.post("/articles/:articleId/review", blockWrites, asyncRoute(async (req, res) => {
    const b = req.body ?? {};
    const result = await req.workspace.services.store.recordReview({
      articleId: req.params.articleId,
      verdict: b.verdict,
      score: b.score,
      rationale: b.rationale,
      authority: b.authority ?? "human",
      reviewerModel: b.reviewerModel,
      reviewerVersion: b.reviewerVersion,
      rubricVersion: b.rubricVersion,
      suggestedImportance: b.suggestedImportance,
      reviewCycleId: b.reviewCycleId,
    });
    emit("article.reviewed", { articleId: req.params.articleId, applied: result.applied, status: result.article.status });
    ok(res, result);
  }));

  // ---------------------------------------------------------------- chat
  router.get("/chat/identity", asyncRoute(async (req, res) => ok(res, req.workspace.services.chat.identity())));
  router.get("/chat/conversations", asyncRoute(async (req, res) => {
    const w = req.workspace;
    const list = w.services.chat.listConversations?.({ workspace: w.id }) ?? [];
    ok(res, list);
  }));
  router.post("/chat/conversations", blockWrites, asyncRoute(async (req, res) => {
    const w = req.workspace;
    const v = req.body?.version ?? null;
    try {
      const c = await w.services.chat.createConversation({ version: v, workspace: w.id });
      ok(res, c);
    } catch (err) {
      fail(res, err, 400);
    }
  }));
  router.get("/chat/conversations/:id", asyncRoute(async (req, res) => {
    const w = req.workspace;
    const c = w.services.chat.getConversation?.(req.params.id) ?? null;
    if (!c) return fail(res, new Error("conversation not found"), 404);
    ok(res, c);
  }));
  router.post("/chat", blockWrites, asyncRoute(async (req, res) => {
    const message = String(req.body?.message ?? "").trim();
    if (!message) return fail(res, new Error("message required"));
    try {
      const out = await req.workspace.services.chat.respond(message, {
        version: req.body?.version ?? null,
        conversationId: req.body?.conversationId ?? null,
      });
      emit("chat.message", { at: out.at ?? new Date().toISOString() });
      ok(res, out);
    } catch (err) {
      fail(res, err, req.workspace.services.chat.isUnavailable(err) ? 503 : 502);
    }
  }));

  // -------------------------------------------------------------- mission
  router.get("/mission", asyncRoute(async (req, res) => {
    const w = req.workspace;
    if (!w.readOnly) await w.mission.init();
    ok(res, { primary: w.mission.primary(), secondary: w.mission.secondary(), versions: w.mission.versions("secondary"), proposals: pendingProposals(w.services.governance, "mission") });
  }));
  router.post("/mission/secondary", blockWrites, asyncRoute(async (req, res) => {
    await req.workspace.mission.init();
    const rec = await req.workspace.mission.applyDirect("secondary", { text: req.body?.text, rationale: req.body?.rationale });
    emit("mission.updated", { kind: "secondary", version: rec.version });
    ok(res, rec);
  }));
  router.post("/mission/primary", blockWrites, asyncRoute(async (req, res) => {
    await req.workspace.mission.init();
    const rec = await req.workspace.mission.applyDirect("primary", { text: req.body?.text, rationale: req.body?.rationale, actor: req.body?.actor ?? "operator" });
    emit("mission.updated", { kind: "primary", version: rec.version });
    ok(res, rec);
  }));
  router.post("/mission/proposals", blockWrites, asyncRoute(async (req, res) => {
    await req.workspace.mission.init();
    const rec = await req.workspace.mission.proposeChange("secondary", { text: req.body?.text, rationale: req.body?.rationale });
    emit("mission.proposed", { proposalId: rec.proposalId });
    ok(res, rec);
  }));
  router.post("/mission/proposals/:proposalId/approve", blockWrites, asyncRoute(async (req, res) => {
    await req.workspace.mission.init();
    const rec = await req.workspace.mission.approveProposal(req.params.proposalId, { reviewCycleId: req.body?.reviewCycleId });
    emit("mission.updated", { kind: "secondary", version: rec.version, fromProposal: req.params.proposalId });
    ok(res, rec);
  }));
  router.post("/mission/proposals/:proposalId/reject", blockWrites, asyncRoute(async (req, res) => {
    const rec = await req.workspace.mission.rejectProposal(req.params.proposalId, { reason: req.body?.reason });
    emit("mission.proposal-rejected", { proposalId: rec.proposalId });
    ok(res, rec);
  }));

  // ------------------------------------------------------------- strategy
  router.get("/strategy", asyncRoute(async (req, res) => {
    const w = req.workspace;
    if (!w.readOnly) await w.strategy.init();
    ok(res, { active: w.strategy.active(), versions: w.strategy.versions(), proposals: pendingProposals(w.services.governance, "strategy") });
  }));
  router.post("/strategy", blockWrites, asyncRoute(async (req, res) => {
    await req.workspace.strategy.init();
    const rec = await req.workspace.strategy.applyDirect({ strategy: req.body?.strategy, rationale: req.body?.rationale });
    emit("strategy.updated", { version: rec.version });
    ok(res, rec);
  }));
  router.post("/strategy/proposals", blockWrites, asyncRoute(async (req, res) => {
    await req.workspace.strategy.init();
    const rec = await req.workspace.strategy.proposeChange({ strategy: req.body?.strategy, rationale: req.body?.rationale });
    emit("strategy.proposed", { proposalId: rec.proposalId });
    ok(res, rec);
  }));
  router.post("/strategy/proposals/:proposalId/approve", blockWrites, asyncRoute(async (req, res) => {
    await req.workspace.strategy.init();
    const rec = await req.workspace.strategy.approveProposal(req.params.proposalId, { reviewCycleId: req.body?.reviewCycleId });
    emit("strategy.updated", { version: rec.version, fromProposal: req.params.proposalId });
    ok(res, rec);
  }));
  router.post("/strategy/proposals/:proposalId/reject", blockWrites, asyncRoute(async (req, res) => {
    const rec = await req.workspace.strategy.rejectProposal(req.params.proposalId, { reason: req.body?.reason });
    emit("strategy.proposal-rejected", { proposalId: rec.proposalId });
    ok(res, rec);
  }));

  // -------------------------------------------------------- review cycles
  router.get("/review-cycles", asyncRoute(async (req, res) => {
    const w = req.workspace;
    const stats = w.services.store.getStats();
    if (!w.readOnly) await w.reviewCycles.ensureForConsumption(stats.uniqueConsumed);
    ok(res, { interval: w.reviewCycles.interval(), cycles: w.reviewCycles.list(), uniqueConsumed: stats.uniqueConsumed });
  }));
  router.post("/review-cycles/ensure", blockWrites, asyncRoute(async (req, res) => {
    const w = req.workspace;
    const uniqueConsumed = Number(req.body?.uniqueConsumed ?? w.services.store.getStats().uniqueConsumed);
    const rec = await w.reviewCycles.ensureForConsumption(uniqueConsumed);
    if (rec) emit("review-cycle.opened", { reviewCycleId: rec.reviewCycleId });
    ok(res, { cycle: rec });
  }));
  router.post("/review-cycles/:reviewCycleId/close", blockWrites, asyncRoute(async (req, res) => {
    const rec = await req.workspace.reviewCycles.close(req.params.reviewCycleId, { notes: req.body?.notes, proposalIds: req.body?.proposalIds });
    emit("review-cycle.closed", { reviewCycleId: req.params.reviewCycleId });
    ok(res, rec);
  }));

  // --------------------------------------------------------- trends & metrics
  // Effective version resolution: explicit ?version= wins, else the active
  // committed version, else the latest committed trainable version. Only the
  // selected version's own lineage is read in full (versions sharing its
  // packing dataset hash), so the endpoint stays cheap on multi-version stores.
  router.get("/metrics", asyncRoute(async (req, res) => {
    const w = req.workspace;
    const py = readPythonStore(w.pythonStorePath);
    const requested = req.query.version ? String(req.query.version) : null;
    if (!py.available) {
      ok(res, { workspace: identity(w, py), available: false, reason: py.reason ?? "python store unavailable", segments: [], markers: [] });
      return;
    }
    if (py.versions.length === 0) {
      ok(res, { workspace: identity(w, py), available: true, reason: "no committed versions yet", segments: [], markers: [] });
      return;
    }
    const sel = selectEffectiveVersion(py.versions, { requested, active: py.active, allowNotFound: true });
    if (!sel) return fail(res, new Error(`unknown version: ${requested}`), 404);
    const selected = py.versions.find((v) => v.version === sel.effective);
    const thresholds = config.trend;
    const maxPoints = 1000;
    const pyByVersion = new Map(py.versions.map((v) => [v.version, v]));
    const finiteNum = (value) => (Number.isFinite(value) ? value : null);

    const chainHash = selected?.trainState?.datasetHash ?? null;
    const lineageVersions = py.versions.filter(
      (v) => v.committed && v.trainState?.datasetHash === chainHash,
    );
    // Each lineage member trained from step 0. Without an offset, a later
    // segment silently overwrites an earlier one on the shared step axis. Give
    // each segment a cumulative step offset so the chain is a readable SEQUENCE
    // of trainings, and report any residual same-step overlap honestly.
    let runningOffset = 0;
    const segments = lineageVersions.map((v) => {
      const trainState = readPythonTrainState(v.version, w.pythonStorePath) ?? null;
      const series = deriveSeries(trainState);
      const seg = {
        version: v.version,
        committedAt: v.committedAt ?? null,
        stepOffset: runningOffset,
        parentVersion: trainState?.parentVersion ?? null,
        tokensSeen: finiteNum(trainState?.tokensSeen),
        initialTrainLoss: finiteNum(trainState?.initialTrainLoss),
        finalTrainLoss: finiteNum(trainState?.finalTrainLoss),
        wallSeconds: finiteNum(trainState?.runtime?.wallSeconds),
        stoppedEarly: trainState?.stoppedEarly ?? null,
        stopReason: trainState?.stopReason ?? null,
        ...series,
      };
      const span = Number.isInteger(series.stepsCompleted) && series.stepsCompleted > 0 ? series.stepsCompleted : 0;
      runningOffset += Math.max(1, span);
      return seg;
    });
    const versionOffset = new Map(segments.map((s) => [s.version, s.stepOffset]));

    // Full, un-downsampled observation sets. The chart chain is decimated for
    // rendering; the verdict must still see every finite observation so a best
    // value cannot disappear between sampled points.
    const validationAll = segments
      .flatMap((s) => s.validationSeries.map((p) => ({ step: p.step + s.stepOffset, loss: p.loss, version: s.version })))
      .sort((a, b) => a.step - b.step);
    const trainingAll = segments
      .flatMap((s) => s.trainingSeries.map((p) => ({ step: p.step + s.stepOffset, loss: p.loss, version: s.version })))
      .sort((a, b) => a.step - b.step);

    const validationChain = mergeChain(
      segments.map((s) => ({ version: s.version, series: s.validationSeries, stepOffset: s.stepOffset })),
      maxPoints,
    );
    const trainingChain = mergeChain(
      segments.map((s) => ({ version: s.version, series: s.trainingSeries, stepOffset: s.stepOffset })),
      maxPoints,
    );

    // Events: EVERY recorded run, whether or not it produced a version. Joining
    // through the durable candidate model keeps the outcome, the version and the
    // frozen-set loss readable after a restart — the completion patch that the
    // process held never made it to runs.ndjson.
    const modelsByRun = new Map(
      w.services.registry.listModels().filter((m) => m.trainingRunId).map((m) => [m.trainingRunId, m]),
    );
    const events = deriveRunEvents(w.services.registry.listRuns(), [...modelsByRun.values()]);
    for (const e of events) {
      const pv = e.version ? pyByVersion.get(e.version) : null;
      // Only published versions have a readable train-state. Rejected candidates
      // deliberately have no version directory, so these stay null rather than
      // being inferred from the frozen evaluation score.
      e.trainingSteps = pv?.trainState?.computedStepsCompleted ?? pv?.trainState?.stepsCompleted ?? null;
      e.validationLoss = pv?.trainState?.finalValidationLoss ?? null;
      e.versionCommittedAt = pv?.committedAt ?? null;
      if (e.tokensSeen == null && Number.isFinite(pv?.trainState?.tokensSeen)) {
        e.tokensSeen = pv.trainState.tokensSeen;
      }
    }

    // Step placement is retained for backward compatibility with older clients
    // and with `markers`. It is NOT a measurement for runs outside the selected
    // lineage: every such run receives the same lineage-end fallback. The new
    // run-events chart therefore uses run sequence/timestamp, never this field.
    const stepsByVersion = new Map(lineageVersions.map((v) => [v.version, v]));
    const lineageStepsEnd = lineageVersions.reduce((acc, v) => {
      const s = v.trainState?.computedStepsCompleted ?? v.trainState?.stepsCompleted;
      return Number.isInteger(s) && s > 0 ? Math.max(acc, s - 1) : acc;
    }, null);
    const lineageEnd = validationChain.to ?? trainingChain.to ?? lineageStepsEnd ?? null;
    for (const e of events) {
      const seg = e.version ? stepsByVersion.get(e.version) : null;
      const offset = e.version ? versionOffset.get(e.version) ?? 0 : 0;
      const ownSteps = seg?.trainState?.computedStepsCompleted ?? seg?.trainState?.stepsCompleted;
      const own = Number.isInteger(ownSteps) && ownSteps > 0
        ? ownSteps - 1
        : null;
      e.step = own !== null ? offset + own : lineageEnd;
      e.stepBasis = own !== null ? "run-final-step" : "lineage-end";
      e.inLineage = Boolean(e.version && stepsByVersion.has(e.version));
    }

    // `markers` is the frozen-eval-set subset. It remains for backward
    // compatibility, but the new chart draws from `events` so runs without a
    // recorded loss stay visible in a dedicated strip instead of on a fake y.
    const markers = events
      .filter((e) => Number.isFinite(e.loss) && Number.isInteger(e.step))
      .map((e) => ({
        runId: e.runId,
        version: e.version,
        loss: e.loss,
        status: e.outcome,
        promotionStatus: e.outcome,
        activatedVersion: e.activatedVersion,
        trainedAt: e.trainedAt,
        datasetHash: e.datasetHash,
        evaluationDatasetHash: e.evaluationDatasetHash ?? null,
        tokensSeen: e.tokensSeen,
        step: e.step,
      }));

    const training = segments.map((s) => ({
      version: s.version,
      stepOffset: s.stepOffset,
      points: downsample(s.trainingSeries, maxPoints),
    }));

    // Two independent y-scales: the in-run/held-out curve and the frozen-eval-set
    // markers are different measurements and must never share an axis.
    const scales = computeChartScales({
      validation: validationChain.points,
      training: trainingChain.points,
      markers,
    });

    const eventsByVersion = new Map();
    for (const e of events) {
      if (!e.version) continue;
      const list = eventsByVersion.get(e.version) ?? [];
      list.push(e);
      eventsByVersion.set(e.version, list);
    }
    const runHealth = summarizeRunOutcomes(events);
    const lineageRunHealth = summarizeRunOutcomes(events.filter((e) => e.inLineage));

    let bestValidation = bestValidationPoint(validationAll);
    if (!bestValidation) {
      // A version may record only its closing validation loss (no periodic
      // history). That is still a real measurement; keep it, but its step is
      // unknown rather than invented.
      bestValidation = segments
        .filter((s) => Number.isFinite(s.finalValidationLoss))
        .reduce((best, s) => {
          const point = { version: s.version, loss: s.finalValidationLoss, step: null };
          return best === null || point.loss < best.loss ? point : best;
        }, null);
    }
    if (bestValidation) {
      bestValidation.datasetHash = chainHash;
      bestValidation.source = "held-out-validation";
    }
    const bestFrozen = bestFrozenEvaluation(events);
    const validationEntries = segments.map((s) => ({
      version: s.version,
      loss: s.finalValidationLoss,
      datasetHash: chainHash,
      stepsCompleted: s.stepsCompleted,
    }));
    // The legacy `best` summary remains per-dataset-hash across both measurement
    // bases. `bestInLineage` is now validation-only: comparing a held-out
    // validation loss with a frozen evaluation-set loss would be invalid.
    const comparableEntries = validationEntries.concat(
      markers.map((m) => ({ version: m.version, loss: m.loss, datasetHash: m.datasetHash, runId: m.runId, source: "frozen-eval-set" })),
    );
    const committed = py.versions.filter((v) => v.committed);
    const committedTimes = segments.map((s) => s.committedAt).filter(Boolean).sort();
    const lineage = {
      datasetHash: chainHash,
      scope: "same-training-corpus-hash",
      segmentCount: segments.length,
      committedVersionCount: committed.length,
      distinctDatasetHashes: new Set(committed.map((v) => v.trainState?.datasetHash).filter(Boolean)).size,
      otherVersionsOutsideLineage: chainHash
        ? committed.filter((v) => v.trainState?.datasetHash && v.trainState.datasetHash !== chainHash).length
        : null,
      fromStep: validationChain.from ?? trainingChain.from ?? null,
      toStep: validationChain.to ?? trainingChain.to ?? null,
      committedFrom: committedTimes[0] ?? null,
      committedTo: committedTimes[committedTimes.length - 1] ?? null,
      runs: lineageRunHealth,
    };
    const activeModel = w.services.registry.getActiveModel();

    ok(res, {
      schema: "sma/trends@2",
      workspace: identity(w, py),
      available: true,
      generatedAt: new Date().toISOString(),
      storePath: py.root,
      requestedVersion: sel.requested,
      effectiveVersion: sel.effective,
      isDefaultVersion: sel.default,
      thresholds,
      datasetHash: chainHash,
      segments: segments.map((s) => ({
        version: s.version,
        committedAt: s.committedAt,
        stepOffset: s.stepOffset,
        parentVersion: s.parentVersion,
        tokensSeen: s.tokensSeen,
        initialTrainLoss: s.initialTrainLoss,
        finalTrainLoss: s.finalTrainLoss,
        wallSeconds: s.wallSeconds,
        stoppedEarly: s.stoppedEarly,
        stopReason: s.stopReason,
        stepsCompleted: s.stepsCompleted,
        resumedFromStep: s.resumedFromStep,
        evalEvery: s.evalEvery,
        sampling: s.sampling,
        trainingSamples: s.trainingSeries.length,
        validationSamples: s.validationSeries.length,
        initialValidationLoss: s.initialValidationLoss,
        finalValidationLoss: s.finalValidationLoss,
        isEffective: s.version === sel.effective,
        runs: summarizeRunOutcomes(eventsByVersion.get(s.version) ?? []),
      })),
      chain: {
        points: validationChain.points,
        fromStep: validationChain.from,
        toStep: validationChain.to,
        collisions: validationChain.collisions,
        stepBasis: "cumulative-lineage-step",
      },
      scales,
      training,
      markers,
      events,
      lineage,
      runHealth,
      bestValidation,
      bestFrozenEvaluation: bestFrozen,
      evaluationSet: evaluationSetSummary(w),
      activeModel: activeModel
        ? {
            modelId: activeModel.modelId,
            status: activeModel.status,
            createdAt: activeModel.createdAt ?? null,
            pythonVersion: activeModel.meta?.pythonVersion ?? null,
          }
        : null,
      best: bestCheckpoint(comparableEntries),
      // One validation-based checkpoint comparable to the selected lineage.
      bestInLineage: bestCheckpointForHash(validationEntries, chainHash),
      trend: classifyTrend(validationAll, trainingAll, thresholds),
    });
  }));

  // ---------------------------------------------------- training history
  router.get("/training-history", asyncRoute(async (req, res) => {
    const w = req.workspace;
    const py = readPythonStore(w.pythonStorePath);
    const runs = w.services.registry.listRuns();
    const models = w.services.registry.listModels();
    // Durable join: the run completion patch is intentionally NOT written back
    // to runs.ndjson (the registration line is immutable; terminal state lives
    // in run-events). The promotion decision and frozen-set score are durably
    // recorded on the candidate model + its model-event, so join through it to
    // keep the view truthful after a restart.
    const modelsByRun = new Map(models.filter((m) => m.trainingRunId).map((m) => [m.trainingRunId, m]));
    // A registry model's `checkpointPath` points at the version DIRECTORY
    // (e.g. ...\store\v004), so the version name is basename(checkpointPath),
    // not basename(dirname(...)) — the latter yields the store dir ("store")
    // and produced false discrepancy warnings. Prefer the explicit
    // `meta.pythonVersion` when present.
    // Lifecycle-aware classification, NOT a raw set difference. A rejected
    // candidate deliberately has an allocation record but no published
    // directory; a staged candidate lives in `vNNN.tmp`; a pruned version keeps
    // a tombstone. Only an UNEXPLAINED terminal-state mismatch is a conflict.
    const nodeByVersion = new Map();
    for (const m of models) {
      const v = m.meta?.pythonVersion ?? (m.checkpointPath ? path.basename(m.checkpointPath) : null);
      if (v && !nodeByVersion.has(v)) nodeByVersion.set(v, m.status);
    }
    const pyByVersion = new Map(py.versions.map((v) => [v.version, v]));
    const stagedVersions = new Set((py.staged ?? []).map((s) => s.version));
    const prunedVersions = new Set((py.pruned ?? []).map((p) => p.version));
    const allocatedVersions = new Set(py.allocatedVersions ?? []);
    const conflicts = [];
    const lifecycle = { published: 0, staged: 0, pruned: 0, discarded: 0, adopted: 0, allocatedOnly: 0, expected: 0 };
    if (!py.available) conflicts.push({ kind: "python-store-unavailable", detail: py.reason });
    else {
      for (const [version, status] of nodeByVersion) {
        const pv = pyByVersion.get(version);
        if (pv) {
          if (pv.committed) lifecycle.published += 1;
          else lifecycle.staged += 1;
          // A promoted Node model whose Python directory is not COMMITTED is a
          // genuine integrity conflict, not an expected intermediate state.
          if (status === "promoted" && !pv.committed) {
            conflicts.push({ kind: "promoted-version-not-committed", version });
          }
          continue;
        }
        if (stagedVersions.has(version)) lifecycle.staged += 1;
        else if (prunedVersions.has(version)) lifecycle.pruned += 1;
        else if (allocatedVersions.has(version)) lifecycle.discarded += 1;
        else { lifecycle.allocatedOnly += 1; conflicts.push({ kind: "registry-version-not-in-python-store", version }); }
      }
      for (const [version] of pyByVersion) {
        if (nodeByVersion.has(version)) continue;
        if (prunedVersions.has(version)) lifecycle.pruned += 1;
        else lifecycle.adopted += 1;
      }
    }
    lifecycle.expected =
      lifecycle.staged + lifecycle.pruned + lifecycle.discarded + lifecycle.adopted + lifecycle.allocatedOnly;
    const discrepancies = conflicts;
    ok(res, {
      workspace: identity(w, py),
      registry: {
        runs: runs.map((r) => toRun(r, modelsByRun.get(r.runId) ?? null)),
        models,
        evaluations: w.services.registry.listEvaluations(),
        activeModel: w.services.registry.getActiveModel(),
      },
      pythonStore: py,
      evaluationSet: evaluationSetSummary(w),
      lifecycle,
      discrepancies,
    });
  }));

  // ------------------------------------------------------------ jobs / learning
  router.get("/jobs", asyncRoute(async (_req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    ok(res, { jobs: sup.listJobs() });
  }));

  router.get("/jobs/:jobId", asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = sup.getJob(req.params.jobId);
    if (!job) return fail(res, new Error(`unknown job ${req.params.jobId}`), 404);
    ok(res, { job, log: sup.getLog(req.params.jobId, { limit: 200 }) });
  }));

  router.get("/jobs/:jobId/log", asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    ok(res, { jobId: req.params.jobId, log: sup.getLog(req.params.jobId, { after: req.query.after ?? null, limit: Number(req.query.limit) || 500 }) });
  }));

  router.post("/jobs/:jobId/stop", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = await sup.stop(req.params.jobId);
    emit("job.status", { jobId: job.jobId, status: job.status });
    ok(res, { job });
  }));

  router.post("/jobs/:jobId/pause", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = await sup.pause(req.params.jobId);
    emit("job.status", { jobId: job.jobId, status: job.status });
    ok(res, { job });
  }));

  router.post("/jobs/:jobId/resume", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = await sup.resume(req.params.jobId);
    emit("job.status", { jobId: job.jobId, status: job.status });
    ok(res, { job });
  }));

  // Explicit operator re-fetch of completed frontier work (e.g. after a bad
  // extraction). Normal enqueue remains idempotent and never revives VISITED.
  router.post("/frontier/requeue", blockWrites, asyncRoute(async (req, res) => {
    if (!frontier) return fail(res, new Error("frontier is unavailable"), 503);
    const url = String(req.body?.url ?? "").trim();
    if (!url) return fail(res, new Error("url is required"), 400);
    const reason = req.body?.reason ?? null;
    const requeued = await frontier.requeueVisited(url, { reason, actor: "operator" });
    if (!requeued) return fail(res, new Error("url is not a re-queueable frontier record"), 409);
    const record = frontier.get(url);
    emit("frontier.requeued", { url, reason });
    ok(res, { requeued: true, record });
  }));

  router.post("/learning/start", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = await sup.startLearning({
      mode: req.body?.mode,
      targetArticles: req.body?.targetArticles,
      maxRawDocs: req.body?.maxRawDocs,
      maxCycles: req.body?.maxCycles,
    });
    ok(res, { job });
  }));

  router.post("/learning/stop", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const active = sup.activeJobOfKind("learning");
    if (!active) return ok(res, { job: null, note: "no active learning job" });
    const job = await sup.stop(active.jobId);
    ok(res, { job });
  }));

  router.get("/training/pending-candidates", asyncRoute(async (_req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const pending = await sup.listPendingCandidates();
    ok(res, { pending });
  }));

  router.post("/training/pending-candidates/:runId/approve", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const result = await sup.approvePendingCandidate(req.params.runId, req.body?.expected ?? {});
    ok(res, result);
  }));

  router.post("/training/pending-candidates/:runId/reject", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const result = await sup.rejectPendingCandidate(
      req.params.runId,
      req.body?.expected ?? {},
      req.body?.reason,
    );
    ok(res, result);
  }));

  router.post("/training/start", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = await sup.startTraining({
      mode: req.body?.mode,
      parentVersion: req.body?.parentVersion ?? null,
      carryOptimizerFromParent: req.body?.carryOptimizerFromParent === true,
      strictFreshOnly: req.body?.strictFreshOnly === true,
      evaluationOnly: req.body?.evaluationOnly === true,
      evaluationOnlyScope: req.body?.evaluationOnlyScope === "promotion" ? "promotion" : "all",
      minEligible: req.body?.minEligible,
      maxRuntimeMs: req.body?.maxRuntimeMs,
    });
    ok(res, { job });
  }));

  router.post("/training/stop", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const active = sup.activeJobOfKind("training");
    if (!active) return ok(res, { job: null, note: "no active training job" });
    const job = await sup.stop(active.jobId);
    ok(res, { job });
  }));

  // Explicit backlog drain: review the current pending queue under the same
  // policy/cooldown/attempt rules as the perpetual learner (never a bypass).
  router.post("/review/start", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = await sup.startReview({ mode: req.body?.mode, limit: req.body?.limit });
    ok(res, { job });
  }));

  router.post("/review/stop", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const active = sup.activeJobOfKind("review");
    if (!active) return ok(res, { job: null, note: "no active review job" });
    const job = await sup.stop(active.jobId);
    ok(res, { job });
  }));

  router.get("/training/eligibility", asyncRoute(async (req, res) => {
    const stats = req.workspace.services.store.getStats();
    const minEligible = Number(req.query.minEligible) || config.jobs.training.minEligible;
    ok(res, {
      workspace: req.workspace.id,
      trainable: stats.trainable,
      minEligible,
      eligible: stats.trainable >= minEligible,
    });
  }));

  /**
   * Live telemetry is process-local and belongs to the single writable
   * development workspace. It is an authoritative reconnect snapshot; SSE
   * carries coalesced deltas. An inspection workspace must never display live
   * activity from a different store.
   */
  router.get("/training/telemetry", (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    if (typeof sup.telemetrySnapshot !== "function") {
      return res.status(503).json({ error: "live training telemetry is not available" });
    }
    const snapshot = sup.telemetrySnapshot();
    if (req.workspace.readOnly) {
      return ok(res, {
        ...snapshot,
        available: false,
        reason: "live telemetry is only available for the development workspace",
        changeSeq: changeFeed.currentSeq(),
      });
    }
    return ok(res, { ...snapshot, changeSeq: changeFeed.currentSeq() });
  });

  router.post("/brain/fresh", blockWrites, asyncRoute(async (req, res) => {
    const sup = requireSupervisor(res);
    if (!sup) return;
    const job = await sup.freshBrain({
      confirm: req.body?.confirm === true,
      config: req.body?.config,
      seed: req.body?.seed,
    });
    ok(res, { job });
  }));

  // ------------------------------------------------- teacher + brain versions
  router.get("/teacher", asyncRoute(async (_req, res) => {
    const result = await probeTeacher({
      endpoint: config.ollamaEndpoint,
      model: config.ollamaModel,
      expectedDigest: config.ollamaModelDigest,
      fixture: config.ollamaFixture,
      timeoutMs: config.ollamaReadinessTimeoutMs,
    });
    ok(res, result);
  }));

  router.get("/brain/blueprint", asyncRoute(async (_req, res) => {
    if (!blueprintPath || !existsSync(blueprintPath)) {
      res.status(404).json({
        available: false,
        reason: "no blueprint exported; run `npm run blueprint` first",
      });
      return;
    }
    let size = 0;
    try {
      size = statSync(blueprintPath).size;
    } catch (err) {
      return fail(res, new Error(`cannot stat blueprint: ${err.message}`), 500);
    }
    if (size > MAX_BLUEPRINT_BYTES) {
      return fail(res, new Error("blueprint is too large to serve safely"), 413);
    }
    let blueprint;
    try {
      blueprint = JSON.parse(readFileSync(blueprintPath, "utf8"));
    } catch (err) {
      res.status(422).json({
        available: false,
        error: "blueprint is not valid JSON",
        errors: [err.message],
      });
      return;
    }
    const validation = validateBlueprint(blueprint);
    if (!validation.ok) {
      res.status(422).json({
        available: false,
        error: "blueprint failed schema validation",
        errors: validation.errors,
      });
      return;
    }
    res.set("Cache-Control", "no-store");
    ok(res, {
      available: true,
      bytes: size,
      modifiedAt: new Date(statSync(blueprintPath).mtimeMs).toISOString(),
      schema: blueprint.schema,
      activeVersion: blueprint.source?.activeVersion ?? null,
      warnings: validation.warnings,
      blueprint,
    });
  }));

  router.get("/brain/versions", asyncRoute(async (req, res) => {
    const w = req.workspace;
    const py = readPythonStore(w.pythonStorePath);
    // The selector lists ONLY committed versions: those are the ones that
    // actually exist as working, servable, immutable checkpoints. A staged
    // candidate is not published, a training run is not an artifact, and a
    // pruned version has no weights left. All three are reported separately so
    // a shrunken store is not mistaken for missing history.
    ok(res, {
      workspace: identity(w, py),
      available: py.available,
      reason: py.reason ?? null,
      activeVersion: py.activeVersion ?? null,
      versions: (py.versions ?? []).map((v) => ({
        version: v.version,
        committed: Boolean(v.committed),
        committedAt: v.committedAt ?? null,
        artifactName: v.artifactName ?? null,
        artifactNameError: v.artifactNameError ?? null,
        parentVersion: v.trainState?.parentVersion ?? null,
        stepsCompleted: v.trainState?.computedStepsCompleted ?? v.trainState?.stepsCompleted ?? null,
        checkpointStepsCompleted: v.trainState?.checkpointStepsCompleted ?? null,
        initialValidationLoss: v.initialValidationLoss ?? null,
        finalValidationLoss: v.finalValidationLoss ?? null,
      })),
      // Not selectable: reported so the counts can be explained.
      staged: py.staged ?? [],
      pruned: py.pruned ?? [],
      counts: py.counts ?? null,
    });
  }));

  // ------------------------------------------------------------------ SSE
  router.get("/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const since = Number(req.query.since ?? 0) || 0;
    const { gap, events } = changeFeed.replay(since);
    res.write(`event: hello\ndata: ${JSON.stringify({ gap, currentSeq: changeFeed.currentSeq() })}\n\n`);
    if (gap) res.write(`event: resync\ndata: {"reason":"missed-window"}\n\n`);
    for (const e of events) res.write(`event: change\ndata: ${JSON.stringify(e)}\n\n`);
    const unsubscribe = changeFeed.subscribe((e) => res.write(`event: change\ndata: ${JSON.stringify(e)}\n\n`));
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 15000);
    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // ------------------------------------------------------------- domains
  router.get("/domains", asyncRoute(async (req, res) => {
    const w = req.workspace;
    if (w.readOnly) return fail(res, new Error("inspection-only workspace"), 403);
    const registry = w.services?.domainRegistry ?? w.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    const { policy, origin, after, limit: limitParam } = req.query;
    let domains = registry.list();
    if (policy) domains = domains.filter((d) => d.policy === policy);
    if (origin) domains = domains.filter((d) => d.origin === origin);
    domains.sort((a, b) => (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? ""));
    if (after) domains = domains.filter((d) => (d.lastSeenAt ?? "") > after);
    const limit = Number(limitParam) || 100;
    const items = domains.slice(0, limit);
    const nextCursor = domains.length > limit ? items[items.length - 1].domain : null;
    ok(res, { items, nextCursor, total: domains.length });
  }));

  router.post("/domains", blockWrites, asyncRoute(async (req, res) => {
    const registry = req.workspace.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    const { domain, origin = "manual" } = req.body ?? {};
    if (!domain) return fail(res, new Error("domain is required"), 400);
    const result = await registry.registerDomain(domain, { origin });
    if (!result.ok) return fail(res, new Error(result.reason), 400);
    ok(res, result);
  }));

  router.patch("/domains/:domain/policy", blockWrites, asyncRoute(async (req, res) => {
    const registry = req.workspace.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    const { policy, reason } = req.body ?? {};
    if (!["normal", "important", "blocked"].includes(policy)) return fail(res, new Error("invalid policy"), 400);
    const result = await registry.setPolicy(req.params.domain, policy, { reason });
    if (!result.ok) return fail(res, new Error(result.reason), 404);
    ok(res, result);
  }));

  router.post("/domains/:domain/block", blockWrites, asyncRoute(async (req, res) => {
    const registry = req.workspace.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    const { reason } = req.body ?? {};
    const result = await registry.blockDomain(req.params.domain, { reason });
    if (!result.ok) return fail(res, new Error(result.reason), 404);
    ok(res, result);
  }));

  router.post("/domains/:domain/unblock", blockWrites, asyncRoute(async (req, res) => {
    const registry = req.workspace.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    const result = await registry.unblockDomain(req.params.domain);
    if (!result.ok) return fail(res, new Error(result.reason), 404);
    ok(res, result);
  }));

  router.post("/domains/:domain/important", blockWrites, asyncRoute(async (req, res) => {
    const registry = req.workspace.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    const { important } = req.body ?? {};
    if (typeof important !== "boolean") return fail(res, new Error("important must be boolean"), 400);
    const result = await registry.setImportant(req.params.domain, important);
    if (!result.ok) return fail(res, new Error(result.reason), 404);
    ok(res, result);
  }));

  router.delete("/domains/:domain", blockWrites, asyncRoute(async (req, res) => {
    const registry = req.workspace.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    const result = await registry.removeDomain(req.params.domain);
    if (!result.ok) return fail(res, new Error(result.reason), 404);
    ok(res, result);
  }));

  router.get("/domains/stats", asyncRoute(async (req, res) => {
    const registry = req.workspace.domainRegistry;
    if (!registry) return fail(res, new Error("domain registry not available"), 503);
    ok(res, registry.getStats());
  }));

  app.use("/api/admin", router);
  const threeRoot = path.join(REPO_ROOT, "node_modules", "three");
  app.use("/admin/vendor/three", express.static(path.join(threeRoot, "build")));
  app.use("/admin/vendor/three-addons", express.static(path.join(threeRoot, "examples", "jsm")));
  app.use("/admin", express.static(path.join(__dirname, "public")));
  app.get("/admin/brain", (_req, res) => res.sendFile(path.join(__dirname, "public", "brain", "index.html")));
  app.get("/admin/*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

  logger.log?.(`admin portal mounted at /admin (api: /api/admin)`);
  return { router, workspaceRegistry, changeFeed, supervisor };
}

/**
 * Proposals are an append-only log of decisions; a proposal is one logical
 * record whose current status is the last line that mentions its id. Project
 * before filtering, or an approved proposal would still appear pending.
 */
function projectProposals(governance) {
  const byId = new Map();
  for (const rec of governance.list("proposals")) {
    byId.set(rec.proposalId, { ...(byId.get(rec.proposalId) ?? {}), ...rec });
  }
  return [...byId.values()];
}

function pendingProposals(governance, target) {
  return projectProposals(governance).filter((p) => p.target === target && p.status === "pending");
}

/** Read-only, best-effort summary of the frozen evaluation set on disk. */
function evaluationSetSummary(w) {
  const dir = w.paths?.evaluation ?? (w.kind === "development" ? config.paths.evaluation : null);
  if (!dir || !existsSync(dir)) return null;
  try {
    const files = readdirSync(dir)
      .filter((f) => statSync(path.join(dir, f)).isFile())
      .sort()
      .map((f) => {
        const buf = readFileSync(path.join(dir, f));
        return { file: f, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
      });
    return { dir, files };
  } catch {
    return null;
  }
}

function toRun(r, candidate = null) {
  const meta = candidate?.meta ?? {};
  const runLink = r.runLinkage ?? null;
  const baselineLoss = Number.isFinite(r.baselineEvaluation?.loss) ? r.baselineEvaluation.loss : null;
  const candidateLoss = Number.isFinite(r.trainedEvaluation?.loss) ? r.trainedEvaluation.loss : null;
  const trainedLoss = candidateLoss ?? (Number.isFinite(candidate?.evaluationScore) ? candidate.evaluationScore : null);
  const pythonVersion = runLink?.pythonVersion ?? meta.pythonVersion ?? r.baseModelVersion ?? null;
  const parentVersion = runLink?.parentVersion ?? meta.parentVersion ?? null;
  const promotionStatus = r.promotionStatus ?? candidate?.status ?? null;
  // Most recent run-event note (e.g. "run rejected", "interrupted ..."). The
  // richer promotion rationale lives on the candidate model-event (`candidate.note`);
  // this is the fallback when no candidate model was ever registered.
  const runNote = Array.isArray(r.events) && r.events.length ? (r.events.at(-1)?.note ?? null) : null;
  return {
    runId: r.runId,
    status: r.status,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    baseModel: r.baseModel,
    resultModelId: r.resultModelId ?? candidate?.modelId ?? null,
    datasetId: r.datasetId,
    datasetVersion: r.datasetVersion,
    recordCount: r.recordCount,
    trainerKind: r.trainerKind,
    examplesProcessed: r.examplesProcessed,
    baselineScore: r.baselineEvaluation?.score100 ?? r.baselineEvaluation?.score,
    trainedScore: r.trainedEvaluation?.score100 ?? r.trainedEvaluation?.score,
    // Loss gate (authoritative for the real brain) — surfaced for the Observatory.
    baselineLoss,
    trainedLoss,
    lossDelta: baselineLoss != null && trainedLoss != null ? baselineLoss - trainedLoss : null,
    evaluationDelta: r.evaluationDelta,
    promotionStatus,
    note: runNote,
    activatedVersion: r.activatedVersion ?? (candidate?.status === "promoted" ? meta.pythonVersion ?? null : null),
    tokensSeen: r.trainedEvaluation?.tokensSeen ?? runLink?.tokensSeen ?? meta.tokensSeen ?? null,
    datasetHash: runLink?.datasetHash ?? meta.datasetHash ?? null,
    pythonVersion,
    parentVersion,
    // Full Node->Python lineage; checkpoint path/version is a secondary check.
    runLinkage: runLink,
    // Data-aware budget and exact corpus accounting for the run. Null for
    // legacy runs or trainers that do not provide a preflight.
    trainingBudget: r.trainingBudget ?? null,
    corpusAccounting: r.corpusAccounting ?? null,
    // Durable candidate lineage, surfaced even when the run record predates the
    // in-memory completion patch. `note` is the registry's recorded promotion
    // rationale (includes the frozen-set baseline loss).
    candidate: candidate
      ? {
          modelId: candidate.modelId,
          status: candidate.status,
          evaluationScore: candidate.evaluationScore ?? null,
          checkpointPath: candidate.checkpointPath ?? null,
          parentModelId: candidate.parentModelId ?? null,
          datasetId: candidate.datasetId ?? null,
          avgTrainLoss: meta.avgLoss ?? null,
          datasetHash: meta.datasetHash ?? null,
          tokensSeen: meta.tokensSeen ?? null,
          pythonVersion: meta.pythonVersion ?? null,
          parentVersion: meta.parentVersion ?? null,
          adopted: meta.adopted ?? null,
          createdAt: candidate.createdAt ?? null,
          note: candidate.note ?? null,
          at: candidate.at ?? null,
        }
      : null,
  };
}
