import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArticleStore } from "../src/storage/article-store.js";
import { RegistryStore } from "../src/storage/registry-store.js";
import { JobSupervisor } from "../src/jobs/supervisor.js";
import { JobStore, JOB_STATUS } from "../src/jobs/job-store.js";
import { config } from "../src/config.js";
import { acquireReviewLock } from "../src/jobs/review-lock.js";

/**
 * Continuous jobs must surface a stall — a rejection streak, or a learning pass
 * that acquires nothing — instead of silently churning (the run-46..run-52
 * failure: seven rejected runs staging the same version, no visible error).
 * Training is perpetual, so a rejection streak is a visible signal and a backoff,
 * never a terminal stop; these tests drive the ACTUAL worker lifecycle, not just
 * the config flags.
 */

const tmp = () => path.join(mkdtempSync(path.join(tmpdir(), "sma-resilience-")));

// These tests exercise job lifecycle mechanics with tiny fixtures; content
// quality is covered by the dedicated review-gate tests.
config.review.gateContent = false;

const EVAL_SEED = [{ promptId: "q1", prompt: "2+2?", completion: "four" }];

async function seededStore(n = 3) {
  const store = await ArticleStore.open(tmp());
  for (let i = 0; i < n; i++) {
    const a = await store.ingestArticle({ text: `Resilience article ${i} with enough reasoning prose.`, domain: "reasoning" });
    await store.recordReview({ articleId: a.articleId, verdict: "approve", authority: "human" });
  }
  return store;
}

// A store whose reviewed material is never consumed and never shrinks, so we can
// observe the supervisor's OWN circuit breaker rather than the eligibility gate.
// Deferral/retirement is stubbed for the same reason: a rejected run normally
// retires its batch once the retry budget is exhausted (see
// `test/lifecycle.test.js`), which would empty the store mid-streak and hide the
// breaker this test exists to exercise.
function reusableStore(base, trainable, { freshPerCall = false } = {}) {
  let freshSeq = 0;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "markConsumed") return async () => ({ consumed: [], skipped: [] });
      if (prop === "listContributions") return () => [];
      if (prop === "deferArticles") return async () => ({ deferred: [], retired: [], skipped: [] });
      if (prop === "getStats") return () => ({ ...target.getStats(), trainable });
      if (freshPerCall && prop === "articlesPage") {
        return (args = {}) => {
          const page = target.articlesPage(args);
          if (args.consumed !== false || args.status !== "REVIEWED") return page;
          freshSeq += 1;
          const articleId = `art_resilience_fresh_${freshSeq}`;
          const text = `Fresh prospective resilience article ${freshSeq} with enough prose for a validation holdout. `.repeat(20);
          return {
            ...page,
            nextCursor: null,
            items: [
              ...page.items,
              {
                articleId,
                text,
                rawText: text,
                contentHash: `hash_${articleId}`,
                status: "REVIEWED",
                importance: "Normal",
                origin: "curated",
                domain: "reasoning",
                createdAt: new Date().toISOString(),
              },
            ],
          };
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

async function waitTerminal(sup, jobId, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const job = sup.getJob(jobId);
    if (job && job.terminal) return job;
    if (Date.now() - start > timeoutMs) throw new Error(`job ${jobId} did not finish (last: ${job?.status} / ${job?.phase})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 5) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met before timeout");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

function rejectingTrainerFactory() {
  let n = 1; // first candidate is v002, distinct from the v001 baseline
  return () => ({
    kind: "python",
    version: "py-1",
    resolveBaseline: async () => ({ version: "v001", path: "x/v001" }),
    resolveVersion: async (v) => ({ version: v, path: `x/${v}` }),
    train: async ({ runId }) => {
      n += 1;
      return {
        checkpointPath: `x/v${n}`,
        version: `v${String(n).padStart(3, "0")}`,
        parentVersion: "v001",
        trainingRunId: `trid-${n}`,
        nodeRunId: runId,
        datasetHash: "DH",
        recordsProcessed: 3,
        finalTrainLoss: 1.2,
        note: "python",
      };
    },
  });
}

const rejectingEval = async ({ version }) => {
  const loss = version === "v001" ? 1.0 : 2.0; // candidate always worse => rejected
  return {
    version,
    loss,
    datasetHash: "EVAL",
    ok: true,
    blockCount: 459,
    tokensSeen: 6000,
    evaluationSet: { datasetHash: "EVAL", blockCount: 459, tokensSeen: 6000 },
    // The enforce-mode gate needs paired per-document evidence to distinguish a
    // rejection from "inconclusive because no evidence was supplied".
    perDocument: Array.from({ length: 30 }, (_, i) => ({ articleId: `a${i}`, group: `g${i}`, tokens: 200, loss })),
  };
};

test("continuous training waits for new material after a rejection streak instead of hot-looping", async () => {
  const prevMax = config.jobs.training.maxConsecutiveRejections;
  const prevPoll = config.jobs.pollIntervalMs;
  const prevMinFresh = config.trainMinFreshTokens;
  config.jobs.training.maxConsecutiveRejections = 3;
  config.jobs.pollIntervalMs = 5;
  config.trainMinFreshTokens = 0;
  try {
    const store = reusableStore(await seededStore(3), 3, { freshPerCall: true });
    const registry = await RegistryStore.open(tmp());
    const jobDir = tmp();
    let activateCalls = 0;
    let trainCalls = 0;
    const factory = rejectingTrainerFactory();
    const sup = new JobSupervisor({
      store,
      registry,
      dir: jobDir,
      trainerFactory: () => {
        const t = factory();
        const inner = t.train;
        t.train = async (args) => { trainCalls += 1; return inner(args); };
        return t;
      },
      trainingDeps: {
        paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() },
        evalSeed: async () => EVAL_SEED,
        evaluateLoss: rejectingEval,
        setActive: async () => { activateCalls += 1; return {}; },
      },
    });
    await sup.init({ reconcile: false });

    const cap = config.jobs.training.maxConsecutiveRejections;
    const job = await sup.startTraining({ mode: "continuous", minEligible: 1 });
    await waitFor(() => ["repeated-rejection", "waiting-for-fresh-data"].includes(sup.getJob(job.jobId).phase), 10000);
    const mid = sup.getJob(job.jobId);
    assert.equal(mid.terminal, false, "continuous training must not terminate on a rejection streak");
    assert.ok(trainCalls >= 1, "the job must execute at least one rejected attempt");
    const callsAtCap = trainCalls;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(trainCalls, callsAtCap, "it must not hot-loop on the same ready material");

    await sup.stop(job.jobId);
    const done = await waitTerminal(sup, job.jobId);
    assert.equal(done.result.outcome, "stopped");
    assert.equal(activateCalls, 0, "a rejected candidate must never become active");

    await sup.close();
    await registry.close();
    await store.close();

    const events = readFileSync(path.join(jobDir, "job-events.ndjson"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      events.some((e) => e.phase === "repeated-rejection"),
      "the rejection streak must still be surfaced as a visible phase",
    );
  } finally {
    config.jobs.training.maxConsecutiveRejections = prevMax;
    config.jobs.pollIntervalMs = prevPoll;
    config.trainMinFreshTokens = prevMinFresh;
  }
});

test("continuous training respects the max-runtime guard", async () => {
  const prevMax = config.jobs.maxRuntimeMs;
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.maxRuntimeMs = 1000;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = reusableStore(await seededStore(3), 3);
    const registry = await RegistryStore.open(tmp());
    let fakeNow = 0;
    const factory = rejectingTrainerFactory();
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      clock: () => fakeNow,
      trainerFactory: () => {
        const t = factory();
        const inner = t.train;
        // Simulate a run that burns past the configured wall-clock budget.
        t.train = async (args) => { const r = await inner(args); fakeNow = 10_000; return r; };
        return t;
      },
      trainingDeps: {
        paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() },
        evalSeed: async () => EVAL_SEED,
        evaluateLoss: rejectingEval,
        setActive: async () => ({}),
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startTraining({ mode: "continuous", minEligible: 1 });
    const done = await waitTerminal(sup, job.jobId);
    assert.equal(done.result.outcome, "max-runtime");
    assert.equal(done.result.runs, 1);

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.maxRuntimeMs = prevMax;
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("per-job max runtime bounds a continuous session independently of the global guard", async () => {
  const prevMax = config.jobs.maxRuntimeMs;
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.maxRuntimeMs = 0;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = reusableStore(await seededStore(3), 3);
    const registry = await RegistryStore.open(tmp());
    let fakeNow = 0;
    const factory = rejectingTrainerFactory();
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      clock: () => fakeNow,
      trainerFactory: () => {
        const t = factory();
        const inner = t.train;
        t.train = async (args) => { const r = await inner(args); fakeNow = 10_000; return r; };
        return t;
      },
      trainingDeps: {
        paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() },
        evalSeed: async () => EVAL_SEED,
        evaluateLoss: rejectingEval,
        setActive: async () => ({}),
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startTraining({ mode: "continuous", minEligible: 1, maxRuntimeMs: 1000 });
    assert.equal(job.params.maxRuntimeMs, 1000);
    assert.ok(job.params.sessionStartedAt);
    const done = await waitTerminal(sup, job.jobId);
    assert.equal(done.result.outcome, "max-runtime");
    assert.equal(done.result.runs, 1);

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.maxRuntimeMs = prevMax;
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("per-job max runtime is enforced while waiting after a rejection streak", async () => {
  const prevMax = config.jobs.maxRuntimeMs;
  const prevPoll = config.jobs.pollIntervalMs;
  const prevRejections = config.jobs.training.maxConsecutiveRejections;
  const prevMinFresh = config.trainMinFreshTokens;
  config.jobs.maxRuntimeMs = 0;
  config.jobs.pollIntervalMs = 5;
  config.jobs.training.maxConsecutiveRejections = 1;
  config.trainMinFreshTokens = 0;
  try {
    const store = reusableStore(await seededStore(3), 3);
    const registry = await RegistryStore.open(tmp());
    const started = Date.now();
    const factory = rejectingTrainerFactory();
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      clock: () => Date.now() - started,
      trainerFactory: factory,
      trainingDeps: {
        paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() },
        evalSeed: async () => EVAL_SEED,
        evaluateLoss: rejectingEval,
        setActive: async () => ({}),
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startTraining({ mode: "continuous", minEligible: 1, maxRuntimeMs: 100 });
    const done = await waitTerminal(sup, job.jobId, 5000);
    assert.equal(done.result?.outcome, "max-runtime", JSON.stringify(done));
    assert.equal(done.result.runs, 1, "the rejection must not be followed by a second run after the boundary");

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.maxRuntimeMs = prevMax;
    config.jobs.pollIntervalMs = prevPoll;
    config.jobs.training.maxConsecutiveRejections = prevRejections;
    config.trainMinFreshTokens = prevMinFresh;
  }
});

test("continuous training waits for an evaluation-only candidate approval instead of failing", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  const snapshots = tmp();
  try {
    const store = reusableStore(await seededStore(3), 3);
    const registry = await RegistryStore.open(tmp());
    const jobDir = tmp();
    writeFileSync(path.join(snapshots, "run-test-pending-manifest.json"), JSON.stringify({
      runId: "run-test-pending",
      evaluationOnly: true,
      settled: false,
      status: "pending-decision",
      pendingDecisionHash: "test-pending-hash",
      pendingCandidate: {
        kind: "promote-stable",
        candidateVersion: "v999",
        parentVersion: "v001",
      },
    }, null, 2));
    let trainCalls = 0;
    const factory = rejectingTrainerFactory();
    const sup = new JobSupervisor({
      store,
      registry,
      dir: jobDir,
      trainerFactory: () => {
        const t = factory();
        const inner = t.train;
        t.train = async (args) => { trainCalls += 1; return inner(args); };
        return t;
      },
      trainingDeps: {
        paths: { snapshots, models: tmp(), plans: tmp(), evaluation: tmp() },
        evalSeed: async () => EVAL_SEED,
        evaluateLoss: rejectingEval,
        setActive: async () => ({}),
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startTraining({ mode: "continuous", minEligible: 1 });
    await waitFor(() => sup.getJob(job.jobId).phase === "waiting-for-candidate-approval", 5000);
    const live = sup.getJob(job.jobId);
    assert.equal(live.terminal, false, "pending approval must not terminate continuous learning");
    assert.equal(trainCalls, 0, "no training may start while approval is pending");

    await sup.stop(job.jobId);
    const done = await waitTerminal(sup, job.jobId);
    assert.equal(done.result.outcome, "stopped");
    const events = readFileSync(path.join(jobDir, "job-events.ndjson"), "utf8")
      .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.phase === "waiting-for-candidate-approval"));

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("continuous learning waits through a no-new-material streak instead of stopping", async () => {
  const prevNoProgress = config.jobs.learning.noProgressCycles;
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.learning.noProgressCycles = 2;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = await ArticleStore.open(tmp()); // empty: nothing becomes trainable
    const registry = await RegistryStore.open(tmp());
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      ollama: { model: "x", clean: async () => [{ text: "" }] }, // every unit is empty => nothing ingested
      scorer: { scoreOffline: async () => ({ verdict: "approve", score: 9 }) },
      learningDeps: {
        collectDocuments: async () => ({
          mode: "fixture",
          capability: "fixture-harvest",
          documents: [{ text: "A doc that yields no ingestable unit.", domain: "reasoning" }],
          failures: [],
        }),
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startLearning({ mode: "continuous", targetArticles: 5 });
    await waitFor(() => sup.getJob(job.jobId).phase === "waiting-for-new-material", 5000);
    const waiting = sup.getJob(job.jobId);
    assert.equal(waiting.status, JOB_STATUS.WAITING);
    assert.equal(waiting.terminal, false, "a no-new-material streak must never terminate continuous learning");
    assert.ok((waiting.progress?.cycle ?? 0) >= 3, "the wait must trigger after the configured stalled cycles");

    await sup.stop(job.jobId);
    const done = await waitTerminal(sup, job.jobId);
    assert.equal(done.result.outcome, "stopped");

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.learning.noProgressCycles = prevNoProgress;
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("continuous learning treats the article target as a milestone, not a stop", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  const prevBackoffBase = config.jobs.learning.waitBackoffBaseMs;
  const prevBackoffMax = config.jobs.learning.waitBackoffMaxMs;
  config.jobs.pollIntervalMs = 5;
  config.jobs.learning.waitBackoffBaseMs = 5;
  config.jobs.learning.waitBackoffMaxMs = 20;
  try {
    const store = await seededStore(3); // 3 trainable (human-reviewed, unconsumed)
    const registry = await RegistryStore.open(tmp());
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      ollama: { model: "x", clean: async () => [] },
      scorer: { scoreOffline: async () => ({ verdict: "approve", score: 9 }) },
      learningDeps: {
        collectDocuments: async () => ({ mode: "fixture", capability: "fixture-harvest", documents: [], failures: [] }),
      },
    });
    await sup.init({ reconcile: false });

    // target 1 is already exceeded by the 3 trainable articles.
    const job = await sup.startLearning({ mode: "continuous", targetArticles: 1 });

    // The target is a MILESTONE, not a stop: an empty discovery pass must not
    // terminate the job (it persists a non-terminal WAITING and keeps cycling).
    let milestoneSeen = false;
    for (let i = 0; i < 400 && !milestoneSeen; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const events = readFileSync(path.join(sup.dir, "job-events.ndjson"), "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
      milestoneSeen = events.some((e) => e.phase === "target-milestone");
    }
    assert.ok(milestoneSeen, "reaching the target is still reported as a milestone");

    const live = sup.getJob(job.jobId);
    assert.equal(live.terminal, false, "a continuous job must not stop on empty discovery");

    await sup.stop(job.jobId);
    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
    config.jobs.learning.waitBackoffBaseMs = prevBackoffBase;
    config.jobs.learning.waitBackoffMaxMs = prevBackoffMax;
  }
});

test("continuous training WAITS on a held RUN.lock; one-shot keeps the honest failure", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = reusableStore(await seededStore(3), 3);
    const registry = await RegistryStore.open(tmp());
    // Another co-operating process holds the run lock.
    assert.equal(await registry.acquireRunLock(10 * 60 * 1000), true);

    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      trainerFactory: () => ({
        kind: "python",
        train: async () => {
          throw new Error("must not train while RUN.lock is held");
        },
      }),
      trainingDeps: { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } },
    });
    await sup.init({ reconcile: false });

    const cont = await sup.startTraining({ mode: "continuous", minEligible: 1 });
    for (let i = 0; i < 400 && sup.getJob(cont.jobId).phase !== "waiting-for-lock"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const waiting = sup.getJob(cont.jobId);
    assert.equal(waiting.status, JOB_STATUS.WAITING);
    assert.equal(waiting.phase, "waiting-for-lock");
    assert.equal(waiting.terminal, false, "lock contention must never fail a continuous job");

    await sup.stop(cont.jobId);
    const stopped = await waitTerminal(sup, cont.jobId);
    assert.equal(stopped.result.outcome, "stopped");

    const one = await sup.startTraining({ mode: "one-shot", minEligible: 1 });
    const failed = await waitTerminal(sup, one.jobId);
    assert.equal(failed.status, JOB_STATUS.FAILED);
    assert.match(failed.error, /RUN\.lock/);

    registry.releaseRunLock();
    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("continuous learning does not exhaust its no-progress budget while reviews are merely cooling down", async () => {
  const prevNoProgress = config.jobs.learning.noProgressCycles;
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.learning.noProgressCycles = 2;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = await ArticleStore.open(tmp());
    const pending = await store.ingestArticle({ text: "A pending article dwelling in review cooldown.", domain: "reasoning", reviewRequested: true });
    await store.recordReview({ articleId: pending.articleId, verdict: "uncertain", authority: "teacher", score: 0 });

    const registry = await RegistryStore.open(tmp());
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      ollama: { model: "x", clean: async () => [{ text: "" }] }, // nothing ingestable
      scorer: { scoreOffline: async () => ({ verdict: "uncertain", score: 0 }) },
      learningDeps: {
        collectDocuments: async () => ({
          mode: "fixture",
          capability: "fixture-harvest",
          documents: [{ text: "A doc yielding no ingestable unit.", domain: "reasoning" }],
          failures: [],
        }),
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startLearning({ mode: "continuous", targetArticles: 5 });
    // Well past the (tiny) no-progress cap: a cooldown wait must not be counted.
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(sup.getJob(job.jobId).terminal, false, "a cooling backlog is a wait, not a stall");

    await sup.stop(job.jobId);
    const done = await waitTerminal(sup, job.jobId);
    assert.equal(done.result.outcome, "stopped");
    assert.ok(done.result.reviewSkippedCooldown >= 1, "the pass must report the cooling backlog it deferred");

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.learning.noProgressCycles = prevNoProgress;
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("review drain job: processes the whole pending backlog and reports it drained", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = await ArticleStore.open(tmp());
    for (let i = 0; i < 3; i++) {
      await store.ingestArticle({ text: `Drainable pending article number ${i}.`, domain: "reasoning", reviewRequested: true });
    }
    const registry = await RegistryStore.open(tmp());
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      scorer: { scoreOffline: async () => ({ verdict: "approve", score: 9, rationale: "fine" }) },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startReview({ mode: "drain" });
    const done = await waitTerminal(sup, job.jobId);
    assert.equal(done.result.outcome, "drained");
    assert.equal(done.result.reviewed, 3);
    assert.equal(store.getStats().reviewed, 3);
    assert.equal(store.getStats().pendingReview, 0);

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("review drain keeps going past a per-pass limit until no pending article is untouched", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = await ArticleStore.open(tmp());
    for (let i = 0; i < 5; i++) {
      await store.ingestArticle({ text: `Backlog article ${i} that must not be abandoned.`, domain: "reasoning", reviewRequested: true });
    }
    const registry = await RegistryStore.open(tmp());
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      scorer: { scoreOffline: async () => ({ verdict: "approve", score: 9, rationale: "fine" }) },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startReview({ mode: "drain", limit: 2 });
    const done = await waitTerminal(sup, job.jobId, 15000);
    assert.equal(done.result.outcome, "drained");
    assert.equal(done.result.reviewed, 5, "the limit caps a pass, not the whole drain");
    assert.equal(store.getStats().pendingReview, 0);

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("review drain waits through cooldown and revisits cooling articles until they are decided", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  const prevCooldown = config.review.cooldownMs;
  const prevAttempts = config.review.maxAttempts;
  config.jobs.pollIntervalMs = 5;
  config.review.cooldownMs = 20;
  config.review.maxAttempts = 2;
  try {
    const store = await ArticleStore.open(tmp());
    await store.ingestArticle({ text: "A cooling article the teacher cannot decide on first inspection.", domain: "reasoning", reviewRequested: true });
    const registry = await RegistryStore.open(tmp());
    const sup = new JobSupervisor({
      store,
      registry,
      dir: tmp(),
      scorer: { scoreOffline: async () => ({ verdict: "uncertain", score: 0, rationale: "meh" }) },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startReview({ mode: "drain" });
    const done = await waitTerminal(sup, job.jobId, 15000);
    assert.equal(done.result.outcome, "drained");
    assert.equal(store.getStats().pendingReview, 0, "a cooling article must be revisited, not left pending forever");
    assert.equal(store.getStats().retired, 1, "the second inconclusive attempt retires it");

    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
    config.review.cooldownMs = prevCooldown;
    config.review.maxAttempts = prevAttempts;
  }
});

test("reconcile: a stranded continuous training job is resumed and waits for validation material", async () => {
  const dir = tmp();
  const store = await seededStore(4);
  const registry = await RegistryStore.open(tmp());
  const js = await JobStore.open(dir);
  const job = await js.createJob({ kind: "training", mode: "continuous", params: { parentVersion: null, minEligible: 1 } });
  await js.jobEvent(job.jobId, { status: JOB_STATUS.WAITING, phase: "waiting-for-validation" });
  await js.close();

  const trainer = {
    kind: "python",
    version: "test",
    resolveBaseline: async () => ({ version: "v001", path: "x/v001" }),
    resolveVersion: async (v) => ({ version: v, path: `x/${v}` }),
    preflight: async () => ({ ok: false, code: "INSUFFICIENT_VALIDATION", error: "no prospective validation clusters" }),
    train: async () => { throw new Error("train must not be reached while validation material is insufficient"); },
  };
  const sup = new JobSupervisor({
    store,
    registry,
    dir,
    trainerFactory: () => trainer,
    trainingDeps: { paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() } },
  });
  await sup.init({ reconcile: true });
  await waitFor(() => sup.getJob(job.jobId).phase === "waiting-for-validation", 5000);
  const live = sup.getJob(job.jobId);
  assert.notEqual(live.status, JOB_STATUS.INTERRUPTED, "a restart must not interrupt continuous training");
  assert.equal(live.status, JOB_STATUS.WAITING);

  await sup.stop(job.jobId);
  await waitTerminal(sup, job.jobId);
  await sup.close();
  await store.close();
  await registry.close();
});

test("reconcile: a stranded review drain is resumed and finishes the backlog", async () => {
  const dir = tmp();
  const store = await ArticleStore.open(tmp());
  for (let i = 0; i < 3; i++) {
    await store.ingestArticle({ text: `Restart backlog article ${i} with enough prose.`, domain: "reasoning", reviewRequested: true });
  }
  const registry = await RegistryStore.open(tmp());
  const js = await JobStore.open(dir);
  const job = await js.createJob({ kind: "review", mode: "drain", params: { limit: 0 } });
  await js.jobEvent(job.jobId, { status: JOB_STATUS.RUNNING, phase: "review" });
  await js.close();

  const sup = new JobSupervisor({
    store,
    registry,
    dir,
    scorer: { scoreOffline: async () => ({ verdict: "approve", score: 9, rationale: "fine" }) },
  });
  await sup.init({ reconcile: true });
  const done = await waitTerminal(sup, job.jobId, 15000);
  assert.equal(done.result.outcome, "drained");
  assert.equal(store.getStats().pendingReview, 0);

  await sup.close();
  await store.close();
  await registry.close();
});

test("reconcile: an orphaned in-flight training run is marked interrupted while the continuous job resumes", async () => {
  const dir = tmp();
  const store = await seededStore(0); // resumes into waiting-for-eligible, no new run needed
  const registry = await RegistryStore.open(tmp());
  const orphan = await registry.createRun({ baseModel: "base-1", trainerKind: "python" });
  const js = await JobStore.open(dir);
  const job = await js.createJob({ kind: "training", mode: "continuous", params: { parentVersion: null, minEligible: 1 } });
  await js.jobEvent(job.jobId, { status: JOB_STATUS.RUNNING, phase: "training" });
  await js.close();

  const sup = new JobSupervisor({ store, registry, dir });
  await sup.init({ reconcile: true });
  await waitFor(() => sup.getJob(job.jobId).status === JOB_STATUS.WAITING, 5000);
  const live = sup.getJob(job.jobId);
  assert.notEqual(live.status, JOB_STATUS.INTERRUPTED, "the continuous job must resume");
  assert.equal(registry.getRun(orphan.runId).status, "failed", "the abandoned run is honestly marked interrupted");

  await sup.stop(job.jobId);
  await waitTerminal(sup, job.jobId);
  await sup.close();
  await store.close();
  await registry.close();
});

test("continuous learning logs and continues through network-only harvest failures", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = await ArticleStore.open(tmp());
    const registry = await RegistryStore.open(tmp());
    const jobDir = tmp();
    let calls = 0;
    const sup = new JobSupervisor({
      store,
      registry,
      dir: jobDir,
      learningDeps: {
        collectDocuments: async () => {
          calls += 1;
          return {
            mode: "real",
            capability: "configured-fetch",
            documents: [],
            failures: [{ url: `https://example.test/article-${calls}`, ok: false, reason: "FETCH_TIMEOUT" }],
          };
        },
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startLearning({ mode: "continuous", targetArticles: 5 });
    await waitFor(() => calls >= 3, 5000);
    const live = sup.getJob(job.jobId);
    assert.equal(live.terminal, false, "network failures must never terminate continuous learning");
    assert.equal(live.status, JOB_STATUS.RUNNING, "network failures must not pause continuous learning");

    await sup.stop(job.jobId);
    await waitTerminal(sup, job.jobId);
    await sup.close();
    await store.close();
    await registry.close();

    const events = readFileSync(path.join(jobDir, "job-events.ndjson"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.phase === "network-retry"), "the retry must be visible as a RUNNING phase");
    assert.equal(events.some((e) => e.status === JOB_STATUS.PAUSED), false, "a network failure must not emit PAUSED");

    const logs = readFileSync(path.join(jobDir, "job-log.ndjson"), "utf8");
    assert.match(logs, /network failure \(FETCH_TIMEOUT\)/, "the network failure must be logged with its reason");
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("continuous learning continues when a harvest throws a transient network error", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = await ArticleStore.open(tmp());
    const registry = await RegistryStore.open(tmp());
    const jobDir = tmp();
    let calls = 0;
    const sup = new JobSupervisor({
      store,
      registry,
      dir: jobDir,
      learningDeps: {
        collectDocuments: async () => {
          calls += 1;
          if (calls === 1) {
            const err = new Error("timed out after 15000ms");
            err.code = "FETCH_TIMEOUT";
            throw err;
          }
          return { mode: "real", capability: "configured-fetch", documents: [], failures: [] };
        },
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startLearning({ mode: "continuous", targetArticles: 5 });
    await waitFor(() => calls >= 2, 5000);
    const live = sup.getJob(job.jobId);
    assert.equal(live.terminal, false);
    assert.notEqual(live.status, JOB_STATUS.PAUSED, "a thrown network error must not pause continuous learning");

    await sup.stop(job.jobId);
    await waitTerminal(sup, job.jobId);
    await sup.close();
    await store.close();
    await registry.close();

    const events = readFileSync(path.join(jobDir, "job-events.ndjson"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.phase === "network-retry"));
    const logs = readFileSync(path.join(jobDir, "job-log.ndjson"), "utf8");
    assert.match(logs, /network error during learning cycle \(FETCH_TIMEOUT\)/);
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("continuous training continues through a transient network error", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  try {
    const store = reusableStore(await seededStore(3), 3);
    const registry = await RegistryStore.open(tmp());
    const jobDir = tmp();
    let attempts = 0;
    const sup = new JobSupervisor({
      store,
      registry,
      dir: jobDir,
      trainerFactory: () => ({
        kind: "python",
        version: "py-1",
        resolveBaseline: async () => {
          attempts += 1;
          const err = new Error("timed out after 15000ms");
          err.code = "FETCH_TIMEOUT";
          throw err;
        },
        resolveVersion: async (v) => ({ version: v, path: `x/${v}` }),
        train: async () => {
          throw new Error("train must not be reached after a transient baseline failure");
        },
      }),
      trainingDeps: {
        paths: { snapshots: tmp(), models: tmp(), plans: tmp(), evaluation: tmp() },
        evalSeed: async () => EVAL_SEED,
        evaluateLoss: rejectingEval,
        setActive: async () => ({}),
      },
    });
    await sup.init({ reconcile: false });

    const job = await sup.startTraining({ mode: "continuous", minEligible: 1 });
    await waitFor(() => attempts >= 2, 5000);
    const live = sup.getJob(job.jobId);
    assert.equal(live.terminal, false, "network failures must never terminate continuous training");
    assert.notEqual(live.status, JOB_STATUS.PAUSED, "network failures must not pause continuous training");

    await sup.stop(job.jobId);
    await waitTerminal(sup, job.jobId);
    await sup.close();
    await store.close();
    await registry.close();

    const events = readFileSync(path.join(jobDir, "job-events.ndjson"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.phase === "network-retry"));
    const logs = readFileSync(path.join(jobDir, "job-log.ndjson"), "utf8");
    assert.match(logs, /network error during training \(FETCH_TIMEOUT\)/);
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});


test("review job recovers from a transient REVIEW.lock and clears the waiting status", async () => {
  const prevPoll = config.jobs.pollIntervalMs;
  config.jobs.pollIntervalMs = 5;
  try {
    const dir = tmp();
    const store = await ArticleStore.open(dir);
    const text =
      "The steam engine converted thermal energy into mechanical work because pressure acted on a piston inside a cylinder. " +
      "When the valve opened, steam that had been heated in the boiler pushed the piston, and the motion was transferred to a wheel through a connecting rod. " +
      "Engineers of the era were concerned that the apparatus would waste fuel, but the improvements that followed were remarkable and changed industry. " +
      "Newcomen built the first practical engine in 1712, and Watt's separate condenser later made the engine dramatically more efficient. " +
      "The consequences reached far beyond the mine and the mill, reshaping transport, cities, and the economy of the following century.";
    await store.ingestArticle({ text, domain: "reasoning", reviewRequested: true });
    const registry = await RegistryStore.open(tmp());
    const sup = new JobSupervisor({
      store,
      registry,
      dir,
      scorer: { scoreOffline: async () => ({ verdict: "approve", score: 9, rationale: "fine" }) },
    });
    await sup.init({ reconcile: false });
    const lock = acquireReviewLock(dir, { staleMs: 600_000, owner: { jobId: "external", kind: "review" } });
    assert.ok(lock);
    const job = await sup.startReview({ mode: "drain" });
    await waitFor(() => sup.getJob(job.jobId).phase === "waiting-for-review-lock", 5000);
    assert.equal(sup.getJob(job.jobId).status, JOB_STATUS.WAITING);
    lock.release();
    const done = await waitTerminal(sup, job.jobId, 15000);
    assert.equal(done.status, JOB_STATUS.COMPLETED);
    assert.equal(done.result.outcome, "drained");
    const events = readFileSync(path.join(dir, "job-events.ndjson"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((e) => e.jobId === job.jobId);
    assert.ok(events.some((e) => e.phase === "review" && e.status === "running"), "the job must report running after acquiring the lock");
    await sup.close();
    await registry.close();
    await store.close();
  } finally {
    config.jobs.pollIntervalMs = prevPoll;
  }
});

test("stop sets the cooperative flag before the durable stop event completes", async () => {
  const store = await seededStore(1);
  const registry = await RegistryStore.open(tmp());
  const sup = new JobSupervisor({ store, registry, dir: tmp() });
  await sup.init({ reconcile: false });
  try {
    const job = await sup.jobStore.createJob({ kind: "training", mode: "continuous" });
    let releaseEvent;
    const originalEvent = sup.jobStore.jobEvent.bind(sup.jobStore);
    sup.jobStore.jobEvent = async (jobId, payload) => {
      if (payload?.status === JOB_STATUS.STOP_REQUESTED) {
        await new Promise((resolve) => { releaseEvent = resolve; });
      }
      return originalEvent(jobId, payload);
    };
    let resolveControl;
    const control = {
      controller: new AbortController(),
      shouldStop: false,
      shouldPause: false,
      networkPaused: false,
      shutdown: false,
      promise: new Promise((resolve) => { resolveControl = resolve; }),
    };
    sup.controls.set(job.jobId, control);
    const stopping = sup.stop(job.jobId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(control.shouldStop, true, "stop intent must be visible before STOP_REQUESTED is persisted");
    releaseEvent();
    resolveControl();
    await stopping;
  } finally {
    await sup.close();
    await registry.close();
    await store.close();
  }
});
