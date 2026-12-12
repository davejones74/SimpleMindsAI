import { createReadStream } from "node:fs";
import { appendFile, mkdir, open, rename, unlink, copyFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { contentHashFor } from "./harness/fetcher.js";
import { explainFocusText } from "./discovery/mission-profile.js";
import { publisherIdentity } from "./dataset/source-identity.js";

const FRONTIER_DIR = "data/frontier";
export const FRONTIER_FILE = "frontier.ndjson";
const FRONTIER_DELTA_FILE = "frontier-delta.ndjson";

async function* ndjsonLines(file) {
  const rl = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
  }
}

async function fsyncDirectory(dir) {
  // fsync the directory entry so the rename survives a crash. Directory fsync
  // is not portable (notably Windows), so unsupported platforms are explicitly
  // reported as not synced rather than silently claimed durable.
  if (process.platform === "win32") return false;
  let handle = null;
  try {
    handle = await open(dir, "r");
    await handle.sync();
    return true;
  } catch (err) {
    if (["EINVAL", "EISDIR", "ENOTSUP", "EPERM", "EBADF"].includes(err.code)) return false;
    throw err;
  } finally {
    try { await handle?.close(); } catch { /* already closed */ }
  }
}

// Canonical URL: lowercase scheme+host, sort path segments, preserve query params as-is
// (no removal, no reordering assumption). Deterministic form for deduplication.
function canonicalURL(urlString) {
  try {
    const u = new URL(urlString);
    // Lowercase scheme and host
    const scheme = u.protocol.toLowerCase();
    const host = u.host.toLowerCase();
    // Path: keep as-is (no normalization assumed); split into segments for deterministic ordering
    let path = u.pathname; // keep trailing slash behavior
    // Sort query param keys deterministically, preserve values
    const searchParams = u.search;
    let query = "";
    if (searchParams.toString()) {
      const sortedKeys = [...searchParams.keys()].sort();
      const entries = sortedKeys.map((key) => `${key}=${searchParams.get(key)}`);
      query = "?" + entries.join("&");
    }
    // Reconstruct: ensure no duplicate slashes, clean up
    const canonical = `${scheme}//${host}${path}${query}`;
    return canonical;
  } catch {
    return null;
  }
}

// Frontier URL state
const URL_STATE = {
  QUEUED: "queued",
  IN_PROGRESS: "in-progress",
  VISITED: "visited",
  DEFERRED: "deferred",
  FAILED: "failed",
  REJECTED: "rejected",
  QUARANTINED: "quarantined",
};

// Frontier record per URL
function makeFrontierRecord(url, state, depth, parent, seed, metadata = {}) {
  return {
    url,
    state,
    depth: depth ?? 0,
    parent: parent ?? null,
    seed: seed ?? null, // original CRAWL_URL that led to this URL
    retries: metadata.retries ?? 0,
    lastError: metadata.lastError ?? null,
    lastErrorAt: metadata.lastErrorAt ?? null,
    claimedAt: metadata.claimedAt ?? null,
    completedAt: metadata.completedAt ?? null,
    discoveryProvenance: metadata.discoveryProvenance ?? null, // { type: "link_extraction", parentUrl, depth }
    contentHash: metadata.contentHash ?? null, // populated after fetch; separate from URL dedup
    // Conditional-HTTP validators captured on the last successful fetch.
    etag: metadata.etag ?? null,
    lastModified: metadata.lastModified ?? null,
    // Scheduling metadata (resilient acquisition):
    lastFetchedAt: metadata.lastFetchedAt ?? null,
    nextCrawlAt: metadata.nextCrawlAt ?? null, // rediscovery TTL deadline (VISITED)
    nextAttemptAt: metadata.nextAttemptAt ?? null, // independent retry backoff (DEFERRED)
    rediscoveries: metadata.rediscoveries ?? 0,
    rediscovery: metadata.rediscovery ?? false, // true when the current claim is a re-visit
    // Admission lifecycle: one request identity per acquisition generation.
    generation: metadata.generation ?? 0,
    requestId: metadata.requestId ?? null,
    payloadDigest: metadata.payloadDigest ?? null,
    // Source resolution (archive.org details -> real full-text download). The
    // resolved URL is reused across retries so the admission identity cannot
    // drift if item metadata changes between attempts.
    resolvedUrl: metadata.resolvedUrl ?? null,
    lastResolvedUrl: metadata.lastResolvedUrl ?? null,
    resolution: metadata.resolution ?? null,
    requeues: metadata.requeues ?? [],
    focusClass: metadata.focusClass ?? null,
    focusAudit: metadata.focusAudit ?? null,
  };
}

// Frontier class — manages persistent URL frontier
export class Frontier {
  constructor(opts = {}) {
    this.dir = opts.dir ?? FRONTIER_DIR;
    this.state = opts.state ?? new Map(); // in-memory Map<url, record>
    this.initialized = false;
    // Per-publisher claim counters for fairness. Process-local observation and
    // scheduling state only: it is never persisted and never excludes a host.
    this.publisherClaims = new Map();
    this.lastClaimedPublisher = null;
    // Serialise full snapshots so two callers can never race the same temp file.
    // `#mutationSeq` changes on every durable mutation; a snapshot captured
    // before a concurrent mutation must not delete the newer delta.
    this.#persistChain = Promise.resolve();
    this.#mutationSeq = 0;
    this.lastPersistStats = null;
  }

  #persistChain;
  #mutationSeq;

  #markMutation() {
    this.#mutationSeq += 1;
  }

  async init() {
    if (this.initialized) return;
    await mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, FRONTIER_FILE);
    // A temp file is only meaningful while a persist is in progress. If the
    // process died before the atomic rename, the old base file is authoritative
    // and the abandoned temp must not be mistaken for it.
    try { await unlink(file + ".tmp"); } catch { /* none */ }
    try {
      for await (const line of ndjsonLines(file)) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line);
          // Rehydrate; validate essential fields
          if (record.url && record.state) {
            const canonical = canonicalURL(record.url);
            if (canonical) {
              if (!Number.isSafeInteger(record.generation) || record.generation < 0) record.generation = 0;
              if (record.requestId == null) record.requestId = null;
              if (record.payloadDigest == null) record.payloadDigest = null;
              this.state.set(canonical, record);
            }
          }
        } catch {
          // skip malformed lines (resilient read)
        }
      }
    } catch {
      // no frontier file yet — first run
    }
    // Hot-path mutations are appended here so a claim/visit does not rewrite
    // the entire frontier. Replay them after the base file on startup.
    try {
      for await (const line of ndjsonLines(path.join(this.dir, FRONTIER_DELTA_FILE))) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line);
          if (record.url && record.state) {
            const canonical = canonicalURL(record.url);
            if (canonical) this.state.set(canonical, record);
          }
        } catch { /* skip corrupt delta line */ }
      }
    } catch { /* no delta */ }
    this.initialized = true;
  }

  // Idempotent enqueue: returns the canonical key; if URL already tracked,
  // does not re-enqueue. If URL failed with exhausted retries, may re-enqueue
  // only when `force` is set.
  async enqueue(url, { depth = 0, parent = null, seed = null, force = false, maxRetries = 2, discoveryProvenance = null, focusClass = null, focusAudit = null } = {}) {
    if (!this.initialized) await this.init();
    const canonical = canonicalURL(url);
    if (!canonical) return null;

    const existing = this.state.get(canonical);
    if (existing) {
      // Gateway-rejected and quarantined work is terminal. Neither force nor a
      // subsequent discovery may silently revive it in the same frontier.
      if (existing.state === URL_STATE.REJECTED || existing.state === URL_STATE.QUARANTINED) return null;
      // Idempotency: already visited (completed) => never re-enqueue.
      if (existing.state === URL_STATE.VISITED && existing.completedAt) return null;
      // Failed with retries exhausted => terminal unless explicitly forced.
      if (existing.state === URL_STATE.FAILED && (existing.retries ?? 0) >= maxRetries && !force) {
        return null;
      }
      // Already pending or awaiting a retry => nothing to do.
      if (existing.state === URL_STATE.QUEUED || existing.state === URL_STATE.IN_PROGRESS) return null;
      if (existing.state === URL_STATE.DEFERRED && !force) return null;
    }

    const record = makeFrontierRecord(url, URL_STATE.QUEUED, depth, parent, seed, {
      discoveryProvenance,
      // Preserve validators/hash across an explicit forced re-enqueue so the
      // refetch can still be conditional (and return 304 when unchanged).
      etag: existing?.etag ?? null,
      lastModified: existing?.lastModified ?? null,
      lastFetchedAt: existing?.lastFetchedAt ?? null,
      contentHash: existing?.contentHash ?? null,
      generation: existing?.generation ?? 0,
      requestId: existing?.requestId ?? null,
      payloadDigest: existing?.payloadDigest ?? null,
      lastResolvedUrl: existing?.lastResolvedUrl ?? null,
      requeues: Array.isArray(existing?.requeues) ? existing.requeues : [],
      focusClass: focusClass ?? existing?.focusClass ?? null,
      focusAudit: focusAudit ?? existing?.focusAudit ?? null,
    });
    this.state.set(canonical, record);
    await this.#appendDelta([record]);
    return canonical;
  }

  /**
   * Set mission focus metadata on an existing QUEUED record. Used for operator
   * seed URLs that were enqueued before the focus profile existed, so a priority
   * seed is not stranded behind a large broad queue.
   */
  async setFocusClass(url, { focusClass = "focus", audit = null, persist = true } = {}) {
    if (!this.initialized) await this.init();
    const canonical = canonicalURL(url);
    if (!canonical) return false;
    const record = this.state.get(canonical);
    if (!record || record.state !== URL_STATE.QUEUED) return false;
    record.focusClass = focusClass;
    record.focusAudit = audit ?? record.focusAudit ?? null;
    this.#markMutation();
    if (persist) await this.persist();
    return true;
  }

  /**
   * Promote an existing QUEUED broad record to focus without duplicating it.
   * Used only for approved one-hop operator-seed focus propagation. Terminal
   * records are never revived; an already-focused record is left untouched so
   * its original operator/mission audit remains authoritative.
   */
  async promoteQueuedFocus(url, { focusClass = "focus", audit = null } = {}) {
    if (!this.initialized) await this.init();
    const canonical = canonicalURL(url);
    if (!canonical) return false;
    const record = this.state.get(canonical);
    if (!record || record.state !== URL_STATE.QUEUED) return false;
    if (record.focusClass === "focus") return false;
    record.focusClass = focusClass;
    record.focusAudit = audit ?? null;
    await this.#appendDelta([record]);
    return true;
  }

  /**
   * Backfill existing QUEUED broad records that are direct, demonstrable
   * descendants of an operator-focus seed. This is intentionally separate from
   * live link extraction: it repairs the forward-only gap for operator seeds
   * fetched before focus propagation was deployed.
   *
   * Qualification is provenance-based only: a QUEUED broad record must have
   * matching parent and link-extraction provenance pointing at a seed whose
   * focus audit is operator-seed-focus-v1, the same seed identity, and exactly
   * one level more depth. Missing or contradictory provenance fails closed.
   * Direct children only; descendants of focused children are never promoted.
   */
  async backfillOperatorSeedFocus({
    dryRun = true,
    maxPerSeed = Number.POSITIVE_INFINITY,
    at = null,
    policyVersion = "operator-seed-focus-backfill-v1",
  } = {}) {
    if (!this.initialized) await this.init();
    const now = at ?? new Date().toISOString();
    const operatorSeeds = new Map();
    for (const [canonical, record] of this.state.entries()) {
      if (record.focusClass === "focus" && record.focusAudit?.policyVersion === "operator-seed-focus-v1") {
        operatorSeeds.set(canonical, record);
      }
    }

    const candidates = [];
    for (const [canonical, record] of this.state.entries()) {
      const directParent = canonicalURL(record.parent ?? "");
      const provenanceParent = canonicalURL(record.discoveryProvenance?.parentUrl ?? "");
      const seed = canonicalURL(record.seed ?? "");
      if (!operatorSeeds.has(directParent) && !operatorSeeds.has(provenanceParent) && !operatorSeeds.has(seed)) continue;
      candidates.push({ canonical, record, directParent, provenanceParent, seed });
    }

    const report = {
      dryRun: Boolean(dryRun),
      at: now,
      policyVersion,
      maxPerSeed: Number.isFinite(Number(maxPerSeed)) ? Number(maxPerSeed) : null,
      operatorSeeds: [...operatorSeeds.values()].map((record) => ({
        url: record.url,
        state: record.state,
        focusClass: record.focusClass,
        focusAuditPolicy: record.focusAudit?.policyVersion ?? null,
        depth: record.depth,
      })),
      totals: {
        candidateRecords: candidates.length,
        examined: 0,
        qualifying: 0,
        promoted: 0,
        alreadyFocused: 0,
        excluded: 0,
        perSeedLimited: 0,
      },
      byPublisher: {},
      byProvenance: {},
      bySeed: {},
      exclusions: {},
      records: [],
    };

    const seenPerSeed = new Map();
    for (const { record, directParent, provenanceParent, seed } of candidates) {
      if (record.focusClass === "focus" && directParent && directParent === provenanceParent && seed === directParent && operatorSeeds.has(directParent)) {
        seenPerSeed.set(directParent, (seenPerSeed.get(directParent) ?? 0) + 1);
      }
    }
    const bump = (obj, key) => { obj[key] = (obj[key] ?? 0) + 1; };
    for (const candidate of candidates) {
      const { record, directParent, provenanceParent, seed } = candidate;
      const parent = operatorSeeds.get(directParent) ?? operatorSeeds.get(provenanceParent) ?? operatorSeeds.get(seed);
      const publisher = publisherIdentity(record.url)?.publisherDomain ?? publisherIdentity(record.url)?.host ?? "unknown";
      const provenanceType = record.discoveryProvenance?.type ?? "missing";
      const base = {
        url: record.url,
        state: record.state,
        focusClass: record.focusClass ?? null,
        depth: record.depth,
        parent: record.parent ?? null,
        seed: record.seed ?? null,
        publisher,
        provenanceType,
      };
      const exclude = (reason) => {
        report.totals.excluded += 1;
        bump(report.exclusions, reason);
        report.records.push({ ...base, action: "excluded", reason });
      };

      if (record.focusClass === "focus") {
        report.totals.alreadyFocused += 1;
        report.records.push({ ...base, action: "already-focused", reason: "already-focus" });
        continue;
      }
      report.totals.examined += 1;
      if (record.state !== URL_STATE.QUEUED) { exclude(`state:${record.state}`); continue; }
      if (record.focusClass !== "broad") { exclude("not-broad"); continue; }
      if (!directParent || !provenanceParent) { exclude("missing-parent-or-provenance"); continue; }
      if (directParent !== provenanceParent) { exclude("ambiguous-parent"); continue; }
      if (!parent) { exclude("parent-not-operator-focus"); continue; }
      if (record.discoveryProvenance?.type !== "link_extraction") { exclude("not-link-extraction"); continue; }
      if (seed !== directParent) { exclude("seed-mismatch"); continue; }
      if (Number(record.depth) !== Number(parent.depth) + 1) { exclude("depth-mismatch"); continue; }
      const seen = seenPerSeed.get(directParent) ?? 0;
      if (seen >= maxPerSeed) {
        report.totals.perSeedLimited += 1;
        bump(report.exclusions, "per-seed-limit");
        report.records.push({ ...base, action: "excluded", reason: "per-seed-limit" });
        continue;
      }
      seenPerSeed.set(directParent, seen + 1);
      report.totals.qualifying += 1;
      bump(report.byPublisher, publisher);
      bump(report.byProvenance, provenanceType);
      bump(report.bySeed, parent.url);
      const audit = {
        policyVersion,
        signals: ["operator-seed-backfill"],
        negativeSignals: [],
        strongSignals: 1,
        weakSignals: 0,
        threshold: 0.08,
        parentUrl: parent.url,
        seedUrl: parent.url,
        backfilledAt: now,
      };
      if (!dryRun) {
        const promoted = await this.promoteQueuedFocus(record.url, { focusClass: "focus", audit });
        if (promoted) report.totals.promoted += 1;
      }
      report.records.push({
        ...base,
        action: dryRun ? "would-promote" : "promoted",
        reason: "direct-operator-seed-child",
        audit,
      });
    }
    if (!dryRun) {
      report.totals.qualifying = report.totals.promoted;
    }
    return report;
  }

  /** True when the URL is already tracked in the frontier (any state). */
  has(url) {
    const canonical = canonicalURL(url);
    return canonical ? this.state.has(canonical) : false;
  }

  /** Read a frontier record by URL (any state), or null. */
  get(url) {
    const canonical = canonicalURL(url);
    return canonical ? this.state.get(canonical) ?? null : null;
  }

  // Claim next URL: mark in-progress, return the record, advance state.
  //
  // Ordering matters for resilience: brand-new QUEUED work is always claimed
  // BEFORE due retries, which are claimed BEFORE due rediscoveries. Revisiting a
  // VISITED URL (rediscovery TTL) can therefore never starve newly discovered
  // URLs. A retry is only claimable once its independent `nextAttemptAt` has
  // elapsed; a rediscovery only once `nextCrawlAt` has elapsed.
  async claimNext({ maxRetries = 2, now = Date.now(), rediscoveryEnabled = false } = {}) {
    if (!this.initialized) await this.init();

    const claim = async (canonical, record, rediscovery) => {
      record.state = URL_STATE.IN_PROGRESS;
      record.claimedAt = new Date(now).toISOString();
      record.rediscovery = rediscovery;
      await this.#appendDelta([record]);
      return { canonical, record, rediscovery };
    };

    // 1) Brand-new work. Mission-focused queued URLs go first; broad URLs follow,
    // so an operator focus backfill actually changes what is fetched next.
    // Broad work is selected by least-claimed canonical publisher, with the
    // previous publisher used only as a tie-breaker. This is a fairness hint, not
    // an exclusion: a single-publisher frontier still progresses.
    const publisherOf = (url) => publisherIdentity(url)?.publisherDomain
      ?? publisherIdentity(url)?.host
      ?? "unknown";
    const registerClaim = (record) => {
      const publisher = publisherOf(record.url);
      this.publisherClaims.set(publisher, (this.publisherClaims.get(publisher) ?? 0) + 1);
      this.lastClaimedPublisher = publisher;
    };
    let firstBroad = null;
    const firstByPublisher = new Map();
    for (const [canonical, record] of this.state.entries()) {
      if (record.state !== URL_STATE.QUEUED) continue;
      if (record.focusClass === "focus") {
        registerClaim(record);
        return claim(canonical, record, false);
      }
      if (!firstBroad) firstBroad = [canonical, record];
      const publisher = publisherOf(record.url);
      if (!firstByPublisher.has(publisher)) firstByPublisher.set(publisher, [canonical, record]);
    }
    let broad = null;
    let broadScore = Infinity;
    for (const [publisher, candidate] of firstByPublisher) {
      const claims = this.publisherClaims.get(publisher) ?? 0;
      const score = claims * 2 + (publisher === this.lastClaimedPublisher ? 1 : 0);
      if (score < broadScore) {
        broad = candidate;
        broadScore = score;
      }
    }
    broad = broad ?? firstBroad;
    if (broad) {
      registerClaim(broad[1]);
      return claim(broad[0], broad[1], false);
    }
    // 2) Due retries with retries remaining.
    for (const [canonical, record] of this.state.entries()) {
      if (record.state === URL_STATE.DEFERRED && (record.retries ?? 0) < maxRetries) {
        const due = record.nextAttemptAt ? new Date(record.nextAttemptAt).getTime() <= now : true;
        if (due) return claim(canonical, record, false);
      }
    }
    // 3) Due rediscoveries (TTL elapsed) — only after new work.
    if (rediscoveryEnabled) {
      for (const [canonical, record] of this.state.entries()) {
        if (record.state === URL_STATE.VISITED && record.nextCrawlAt) {
          if (new Date(record.nextCrawlAt).getTime() <= now) return claim(canonical, record, true);
        }
      }
    }
    return null; // nothing available
  }

  /**
   * Persist the admission identity on the in-progress frontier record. The
   * identity is deterministic for the generation, but persisting it makes crash
   * recovery auditable and prevents a later code/config drift from silently
   * changing the request under the same generation.
   */
  async recordAdmission(canonical, { requestId, payloadDigest } = {}) {
    const record = this.state.get(canonical);
    if (!record) return false;
    if (typeof requestId === "string") record.requestId = requestId;
    if (typeof payloadDigest === "string") record.payloadDigest = payloadDigest;
    await this.#appendDelta([record]);
    return true;
  }

  /**
   * Persist the source-resolution decision on an in-progress record. The
   * resolved URL is the actual acquisition target; the original details URL
   * remains `record.url` for provenance.
   */
  async recordResolution(canonical, {
    resolvedUrl = null,
    itemId = null,
    languages = null,
    textFile = null,
    cleanText = false,
    status = null,
    at = null,
  } = {}) {
    const record = this.state.get(canonical);
    if (!record) return false;
    const now = at ?? new Date().toISOString();
    record.resolvedUrl = resolvedUrl ?? null;
    record.resolution = {
      status: status ?? (resolvedUrl ? "resolved" : null),
      itemId,
      resolvedUrl: resolvedUrl ?? null,
      languages: languages ?? null,
      textFile: textFile ?? null,
      cleanText: Boolean(cleanText),
      at: now,
    };
    await this.#appendDelta([record]);
    return true;
  }

  /**
   * Explicitly re-queue a VISITED/FAILED URL for a fresh acquisition attempt.
   *
   * This is deliberately NOT part of idempotent enqueue: normal discovery must
   * never revive completed work. An operator uses it for remediation after a bad
   * extraction, and the transition is recorded on the record for audit.
   */
  async requeueVisited(canonicalOrUrl, { reason = null, actor = "operator", at = null } = {}) {
    if (!this.initialized) await this.init();
    const canonical = canonicalURL(canonicalOrUrl) ?? canonicalOrUrl;
    const record = this.state.get(canonical);
    if (!record) return false;
    if (record.state === URL_STATE.REJECTED || record.state === URL_STATE.QUARANTINED) return false;
    if (record.state === URL_STATE.QUEUED || record.state === URL_STATE.IN_PROGRESS) return true;
    if (record.state !== URL_STATE.VISITED && record.state !== URL_STATE.FAILED) return false;

    const now = at ?? new Date().toISOString();
    const entry = {
      type: "requeue",
      at: now,
      actor,
      reason,
      previousState: record.state,
      previousCompletedAt: record.completedAt ?? null,
      previousLastError: record.lastError ?? null,
      previousContentHash: record.contentHash ?? null,
      previousResolvedUrl: record.resolvedUrl ?? null,
    };
    record.requeues = Array.isArray(record.requeues) ? record.requeues : [];
    record.requeues.push(entry);
    record.state = URL_STATE.QUEUED;
    record.completedAt = null;
    record.claimedAt = null;
    record.nextCrawlAt = null;
    record.nextAttemptAt = null;
    record.rediscovery = false;
    record.retries = 0;
    record.lastError = "operator-requeue";
    record.lastErrorAt = now;
    // The prior fetch's validators/hash describe the OLD target. They must never
    // make a conditional request for the new one.
    record.etag = null;
    record.lastModified = null;
    record.contentHash = null;
    record.resolvedUrl = null;
    record.resolution = null;
    record.requestId = null;
    record.payloadDigest = null;
    this.#markMutation();
    await this.persist();
    return true;
  }

  /**
   * Annotate existing QUEUED frontier records with a mission-focus class. New
   * discovery candidates are already gated before enqueue; this closes the gap
   * for the large pre-existing broad queue.
   */
  async annotateFocus({ terms = [], phrases = [], minScore = 0.08, dryRun = false, at = null } = {}) {
    if (!this.initialized) await this.init();
    const profile = { mode: "enforce", terms, phrases, minScore };
    const counts = { examined: 0, focus: 0, broad: 0, changed: 0 };
    for (const record of this.state.values()) {
      if (record.state !== URL_STATE.QUEUED) continue;
      counts.examined++;
      const decision = explainFocusText(record.url, { ...profile, policyVersion: "frontier-focus-v2" });
      const score = decision.score;
      const focusClass = decision.qualified && score >= minScore ? "focus" : "broad";
      if (focusClass === "focus") counts.focus++;
      else counts.broad++;
      if (record.focusClass !== focusClass) {
        record.focusClass = focusClass;
        record.focusScoredAt = at ?? new Date().toISOString();
        record.focusScore = score;
        record.focusAudit = {
          policyVersion: decision.policyVersion,
          signals: decision.signals,
          negativeSignals: decision.negativeSignals,
          strongSignals: decision.strongSignals,
          weakSignals: decision.weakSignals,
          threshold: decision.threshold,
        };
        counts.changed++;
      }
    }
    if (!dryRun && counts.changed > 0) {
      this.#markMutation();
      await this.persist();
    }
    return counts;
  }

  // Mark URL as gateway-rejected. This is terminal and cannot be re-enqueued.
  async markRejected(canonical, { reason = null, requestId = undefined, payloadDigest = undefined } = {}) {
    return this.#markTerminal(canonical, URL_STATE.REJECTED, { reason, requestId, payloadDigest });
  }

  // Mark URL as quarantined by a contradictory/protocol-violating admission.
  async markQuarantined(canonical, { reason = null, requestId = undefined, payloadDigest = undefined } = {}) {
    return this.#markTerminal(canonical, URL_STATE.QUARANTINED, { reason, requestId, payloadDigest });
  }

  /**
   * A cap rejection is not a terminal frontier decision. The request was
   * refused only because the current sealed epoch is full; the URL remains
   * valid work for the next epoch. Preserve the rejection in an audit trail and
   * return the URL to QUEUED without incrementing fetch retries.
   */
  async deferCapRejected(canonical, { epoch = null, reason = "cap", at = null } = {}) {
    const record = this.state.get(canonical);
    if (!record) return false;
    const now = at ?? new Date().toISOString();
    const entry = {
      type: "cap-deferred",
      at: now,
      epoch,
      reason,
      previousState: record.state,
      previousLastError: record.lastError ?? null,
      previousLastErrorAt: record.lastErrorAt ?? null,
      previousCompletedAt: record.completedAt ?? null,
      previousRequestId: record.requestId ?? null,
      previousPayloadDigest: record.payloadDigest ?? null,
      previousGeneration: record.generation ?? 0,
    };
    record.capDeferrals = Array.isArray(record.capDeferrals) ? record.capDeferrals : [];
    record.capDeferrals.push(entry);
    record.state = URL_STATE.QUEUED;
    record.claimedAt = null;
    record.completedAt = null;
    record.nextCrawlAt = null;
    record.nextAttemptAt = null;
    record.rediscovery = false;
    record.lastError = "cap-deferred";
    record.lastErrorAt = now;
    // A new epoch derives a new request identity from the URL + generation.
    record.requestId = null;
    record.payloadDigest = null;
    this.#markMutation();
    await this.persist();
    return true;
  }

  /**
   * A rolling-quota/rate/domain/storage deferral is transient. Keep the URL
   * claimable and retain a tiny bounded summary per URL instead of an unbounded
   * array. The request decision is not written by the rolling store, so the same
   * request identity can be retried when capacity returns.
   */
  async deferAdmission(canonical, {
    reason = "quota",
    policyVersion = null,
    retryAfterMs = null,
    quotaUsed = null,
    quotaLimit = null,
    at = null,
  } = {}) {
    const record = this.state.get(canonical);
    if (!record) return false;
    const now = at ?? new Date().toISOString();
    const prior = record.admissionDeferral ?? null;
    record.admissionDeferral = {
      reason,
      policyVersion,
      retryAfterMs,
      quotaUsed,
      quotaLimit,
      at: prior?.at ?? now,
      lastAt: now,
      count: (prior?.count ?? 0) + 1,
      nextAttemptAt: retryAfterMs != null
        ? new Date(new Date(now).getTime() + retryAfterMs).toISOString()
        : null,
    };
    record.state = URL_STATE.QUEUED;
    record.claimedAt = null;
    record.completedAt = null;
    record.nextCrawlAt = null;
    record.nextAttemptAt = null;
    record.rediscovery = false;
    record.lastError = "admission-deferred";
    record.lastErrorAt = now;
    record.requestId = null;
    record.payloadDigest = null;
    this.#markMutation();
    await this.persist();
    return true;
  }

  /**
   * Recover URLs terminally rejected solely because an admission epoch's cap was
   * exhausted. Never touches quarantined entries or rejections for any other
   * reason. The previous audit fields are retained on the record and in the
   * recovery ledger; the durable rewrite is a single Frontier.persist().
   */
  async recoverCapRejected({ epoch = null, reason = "admission-cap-exhausted", now = Date.now(), dryRun = false, auditFile = "cap-recovery.ndjson", includeUrls = false } = {}) {
    if (!this.initialized) await this.init();
    const at = new Date(now).toISOString();
    const candidates = [];
    for (const [canonical, record] of this.state.entries()) {
      if (record.state !== URL_STATE.REJECTED || record.lastError !== "cap") continue;
      candidates.push({
        canonical,
        url: record.url,
        previousState: record.state,
        previousLastError: record.lastError,
        previousLastErrorAt: record.lastErrorAt ?? null,
        previousCompletedAt: record.completedAt ?? null,
        previousRequestId: record.requestId ?? null,
        previousPayloadDigest: record.payloadDigest ?? null,
        previousGeneration: record.generation ?? 0,
        previousRetries: record.retries ?? 0,
      });
    }
    const urls = candidates.map((c) => c.url);
    const urlSample = urls.slice(0, 10);
    if (dryRun || candidates.length === 0) {
      return { recovered: candidates.length, dryRun, at, epoch, urlSample, ...(includeUrls ? { urls } : {}) };
    }

    const batch = {
      type: "cap-recovery",
      at,
      epoch,
      reason,
      count: candidates.length,
      urls: candidates.map((c) => ({ url: c.url, previousCompletedAt: c.previousCompletedAt, previousRequestId: c.previousRequestId })),
    };
    await this.#appendRecoveryLedger(auditFile, batch);

    for (const candidate of candidates) {
      const record = this.state.get(candidate.canonical);
      if (!record) continue;
      record.recoveryHistory = Array.isArray(record.recoveryHistory) ? record.recoveryHistory : [];
      record.recoveryHistory.push({
        type: "cap-rejected-recovery",
        at,
        epoch,
        reason,
        previousState: candidate.previousState,
        previousLastError: candidate.previousLastError,
        previousLastErrorAt: candidate.previousLastErrorAt,
        previousCompletedAt: candidate.previousCompletedAt,
        previousRequestId: candidate.previousRequestId,
        previousPayloadDigest: candidate.previousPayloadDigest,
        previousGeneration: candidate.previousGeneration,
        previousRetries: candidate.previousRetries,
      });
      record.state = URL_STATE.QUEUED;
      record.claimedAt = null;
      record.completedAt = null;
      record.nextCrawlAt = null;
      record.nextAttemptAt = null;
      record.rediscovery = false;
      record.lastError = null;
      record.lastErrorAt = null;
      record.retries = 0;
      // The new epoch derives a fresh request identity. The old identity is
      // preserved in recoveryHistory.
      record.requestId = null;
      record.payloadDigest = null;
    }
    this.#markMutation();
    await this.persist();
    return {
      recovered: candidates.length,
      dryRun: false,
      at,
      epoch,
      urlSample,
      auditFile,
      ...(includeUrls ? { urls } : {}),
    };
  }

  async #appendRecoveryLedger(auditFile, record) {
    const file = path.join(this.dir, auditFile);
    await mkdir(this.dir, { recursive: true });
    await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
  }

  /** Count URLs currently terminal for the admission cap (diagnostics only). */
  capRejectedCount() {
    let count = 0;
    for (const record of this.state.values()) {
      if (record.state === URL_STATE.REJECTED && record.lastError === "cap") count += 1;
    }
    return count;
  }

  async #markTerminal(canonical, state, { reason = null, requestId = undefined, payloadDigest = undefined } = {}) {
    const record = this.state.get(canonical);
    if (!record) return false;
    const now = new Date().toISOString();
    record.state = state;
    record.completedAt = now;
    record.claimedAt = null;
    record.nextCrawlAt = null;
    record.nextAttemptAt = null;
    record.rediscovery = false;
    record.lastError = reason ?? state;
    record.lastErrorAt = now;
    if (typeof requestId === "string") record.requestId = requestId;
    if (typeof payloadDigest === "string") record.payloadDigest = payloadDigest;
    this.#markMutation();
    await this.persist();
    return true;
  }

  // Mark URL as visited (completed fetch). `nextCrawlAt` schedules the next
  // rediscovery; `etag`/`lastModified` are the validators for a conditional
  // refetch. A 304 (notModified) keeps the existing contentHash.
  async markVisited(canonical, {
    contentHash = null,
    etag = undefined,
    lastModified = undefined,
    nextCrawlAt = undefined,
    // Accepted for call-site clarity; the visit is fully described by
    // lastFetchedAt + validators + nextCrawlAt.
    notModified = false,
    rediscovery = false,
    fetchOutcome = "ok",
    advanceGeneration = false,
  } = {}) {
    const record = this.state.get(canonical);
    if (!record) return false;
    if (record.state === URL_STATE.REJECTED || record.state === URL_STATE.QUARANTINED) return false;
    const now = new Date().toISOString();
    record.state = URL_STATE.VISITED;
    record.completedAt = now;
    record.lastFetchedAt = now;
    if (contentHash) record.contentHash = contentHash;
    if (etag !== undefined) record.etag = etag;
    if (lastModified !== undefined) record.lastModified = lastModified;
    if (nextCrawlAt !== undefined) record.nextCrawlAt = nextCrawlAt;
    if (rediscovery) record.rediscoveries = (record.rediscoveries ?? 0) + 1;
    record.retries = 0; // reset on successful visit
    record.lastError = null;
    record.nextAttemptAt = null;
    record.claimedAt = null;
    record.rediscovery = false;
    // Preserve the resolved target as audit, but clear the in-flight field so a
    // later rediscovery resolves fresh metadata instead of reusing a stale URL.
    if (record.resolvedUrl) record.lastResolvedUrl = record.resolvedUrl;
    record.resolvedUrl = null;
    if (advanceGeneration) {
      record.generation = (record.generation ?? 0) + 1;
      record.requestId = null;
      record.payloadDigest = null;
    }
    await this.#appendDelta([record]);
    return true;
  }

  // Mark URL as failed with reason. A retryable failure schedules an independent
  // exponential backoff (`nextAttemptAt`) so a failed URL never blocks other
  // work; once retries are exhausted the URL is terminal FAILED.
  async markFailed(canonical, {
    reason = null,
    error = null,
    incrementRetries = true,
    maxRetries = 2,
    backoffBaseMs = null,
    backoffMaxMs = null,
    now = Date.now(),
  } = {}) {
    const record = this.state.get(canonical);
    if (!record) return false;
    if (record.state === URL_STATE.REJECTED || record.state === URL_STATE.QUARANTINED) return false;
    record.lastError = error ?? reason ?? "fetch_failed";
    record.lastErrorAt = new Date(now).toISOString();
    record.claimedAt = null;
    record.rediscovery = false;
    if (incrementRetries) {
      record.retries = (record.retries ?? 0) + 1;
      // Retries remaining => DEFERRED (claimable again once backoff elapses).
      // Only once retries are exhausted is the URL terminal FAILED. The previous
      // logic assigned FAILED on the FIRST failure, which `claimNext` never
      // returns — so a single transient fetch error (e.g. a DNS blip) would
      // strand the URL and the whole frontier would report "no sources".
      if (record.retries >= maxRetries) {
        record.state = URL_STATE.FAILED;
        record.nextAttemptAt = null;
      } else {
        record.state = URL_STATE.DEFERRED;
        if (Number.isFinite(backoffBaseMs) && backoffBaseMs > 0) {
          const cap = Number.isFinite(backoffMaxMs) && backoffMaxMs > 0 ? backoffMaxMs : backoffBaseMs;
          const delay = Math.min(backoffBaseMs * 2 ** (record.retries - 1), cap);
          record.nextAttemptAt = new Date(now + delay).toISOString();
        } else {
          record.nextAttemptAt = null;
        }
      }
    } else {
      record.state = URL_STATE.FAILED;
      record.nextAttemptAt = null;
    }
    await this.#appendDelta([record]);
    return true;
  }

  // Stale claim recovery: any in-progress older than timeout → deferred
  async recoverStaleClaims({ claimTimeoutMs = 30000 } = {}) {
    if (!this.initialized) await this.init();
    const now = Date.now();
    let changed = false;
    for (const [, record] of this.state.entries()) {
      if (record.state === URL_STATE.IN_PROGRESS && record.claimedAt) {
        const claimedAt = new Date(record.claimedAt).getTime();
        if (now - claimedAt > claimTimeoutMs) {
          record.state = URL_STATE.DEFERRED;
          record.lastError = "stale_claim_recovered";
          record.lastErrorAt = new Date().toISOString();
          changed = true;
        }
      }
    }
    if (changed) {
      this.#markMutation();
      await this.persist();
    }
  }

  // Append changed records without rewriting the whole frontier. The base file
  // remains a valid checkpoint; the delta is replayed on startup and compacted
  // by the next explicit full persist().
  async #appendDelta(records) {
    const list = (Array.isArray(records) ? records : [records]).filter(Boolean);
    if (!list.length) return;
    this.#markMutation();
    await mkdir(this.dir, { recursive: true });
    await appendFile(
      path.join(this.dir, FRONTIER_DELTA_FILE),
      list.map((record) => JSON.stringify(record)).join("\n") + "\n",
      "utf8",
    );
  }

  // Persist frontier to NDJSON by streaming one record at a time. Never build
  // the whole frontier (or a joined array of lines) as a JavaScript string:
  // that hits V8's ~512 MiB string limit on a large accumulated frontier.
  async persist() {
    const run = async () => {
      if (!this.initialized) await this.init();
      const file = path.join(this.dir, FRONTIER_FILE);
      const tmpFile = file + ".tmp";
      const startSeq = this.#mutationSeq;
      let recordCount = 0;
      let bytesWritten = 0;
      let handle = null;
      try {
        await mkdir(this.dir, { recursive: true });
        handle = await open(tmpFile, "w");
        for (const record of this.state.values()) {
          // Omit null/undefined values for clean NDJSON; keep essential fields only
          const clean = {
            url: record.url,
            state: record.state,
            depth: record.depth,
            parent: record.parent,
            seed: record.seed,
            retries: record.retries,
            lastError: record.lastError,
            lastErrorAt: record.lastErrorAt,
            claimedAt: record.claimedAt,
            completedAt: record.completedAt,
            discoveryProvenance: record.discoveryProvenance,
            contentHash: record.contentHash,
            etag: record.etag ?? null,
            lastModified: record.lastModified ?? null,
            lastFetchedAt: record.lastFetchedAt ?? null,
            nextCrawlAt: record.nextCrawlAt ?? null,
            nextAttemptAt: record.nextAttemptAt ?? null,
            rediscoveries: record.rediscoveries ?? 0,
            rediscovery: record.rediscovery ?? false,
            generation: record.generation ?? 0,
            requestId: record.requestId ?? null,
            payloadDigest: record.payloadDigest ?? null,
            resolvedUrl: record.resolvedUrl ?? null,
            lastResolvedUrl: record.lastResolvedUrl ?? null,
            resolution: record.resolution ?? null,
            focusClass: record.focusClass ?? null,
            focusAudit: record.focusAudit ?? null,
            focusScore: record.focusScore ?? null,
            focusScoredAt: record.focusScoredAt ?? null,
            ...(Array.isArray(record.requeues) && record.requeues.length ? { requeues: record.requeues } : {}),
            ...(Array.isArray(record.recoveryHistory) && record.recoveryHistory.length
              ? { recoveryHistory: record.recoveryHistory }
              : {}),
            ...(Array.isArray(record.capDeferrals) && record.capDeferrals.length
              ? { capDeferrals: record.capDeferrals }
              : {}),
            ...(record.admissionDeferral ? { admissionDeferral: record.admissionDeferral } : {}),
          };
          const buffer = Buffer.from(JSON.stringify(clean) + "\n", "utf8");
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesWritten: written } = await handle.write(buffer, offset, buffer.length - offset, null);
            if (!written) throw new Error(`frontier persist made no progress at record ${recordCount + 1}`);
            offset += written;
          }
          recordCount += 1;
          bytesWritten += buffer.length;
        }
        await handle.sync();
        const stat = await handle.stat();
        if (stat.size !== bytesWritten) {
          throw new Error(`frontier temp size ${stat.size} != written ${bytesWritten}`);
        }
      } catch (err) {
        try { await handle?.close(); } catch { /* already closed */ }
        handle = null;
        try { await unlink(tmpFile); } catch { /* no temp */ }
        err.operation = "frontier.persist";
        err.recordCount = recordCount;
        err.bytesWritten = bytesWritten;
        err.frontierDir = this.dir;
        throw err;
      } finally {
        try { await handle?.close(); } catch { /* already closed */ }
      }

      // Replace the authoritative file only after a complete, fsynced temp file.
      // If mutations happened while the snapshot was being written, keep the
      // delta: the snapshot may not contain them, and a later persist compacts.
      const maxAttempts = 3;
      let replaced = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await rename(tmpFile, file);
          replaced = true;
          break;
        } catch (err) {
          if (attempt === maxAttempts) {
            try { await unlink(tmpFile); } catch { /* no temp */ }
            err.operation = "frontier.persist.rename";
            err.recordCount = recordCount;
            err.bytesWritten = bytesWritten;
            throw err;
          }
          // On Windows, EPERM/ENOENT can occur if destination is locked.
          // Fall back to copy + unlink (still atomic from reader perspective).
          if (err.code === "EPERM" || err.code === "ENOENT") {
            try {
              await copyFile(tmpFile, file);
              await unlink(tmpFile);
              replaced = true;
              break;
            } catch (copyErr) {
              if (attempt === maxAttempts) {
                try { await unlink(tmpFile); } catch { /* no temp */ }
                copyErr.operation = "frontier.persist.copy";
                copyErr.recordCount = recordCount;
                copyErr.bytesWritten = bytesWritten;
                throw copyErr;
              }
              await new Promise((r) => setTimeout(r, 50 * attempt));
            }
          } else {
            await new Promise((r) => setTimeout(r, 50 * attempt));
          }
        }
      }
      if (!replaced) throw new Error("frontier persist did not replace the authoritative file");
      const directorySynced = await fsyncDirectory(this.dir).catch((err) => {
        err.operation = "frontier.persist.fsync-directory";
        err.recordCount = recordCount;
        err.bytesWritten = bytesWritten;
        throw err;
      });
      const deltaPreserved = this.#mutationSeq !== startSeq;
      if (!deltaPreserved) {
        try {
          await unlink(path.join(this.dir, FRONTIER_DELTA_FILE));
          await fsyncDirectory(this.dir);
        } catch { /* no delta or unsupported directory sync */ }
      }
      this.lastPersistStats = {
        records: recordCount,
        bytes: bytesWritten,
        generation: startSeq,
        mutationSeq: this.#mutationSeq,
        directorySynced,
        deltaPreserved,
        tempFile: tmpFile,
        at: new Date().toISOString(),
      };
      return this.lastPersistStats;
    };
    // Queue snapshots. A failed earlier snapshot must not poison later attempts.
    const queued = this.#persistChain.then(run, run);
    this.#persistChain = queued.catch(() => {});
    return queued;
  }

  // State summary for diagnostics
  publisherClaimSummary() {
    return [...this.publisherClaims.entries()]
      .map(([publisher, claims]) => ({ publisher, claims }))
      .sort((a, b) => b.claims - a.claims || a.publisher.localeCompare(b.publisher));
  }

  summary() {
    const counts = {
      queued: 0,
      inProgress: 0,
      visited: 0,
      deferred: 0,
      failed: 0,
      rejected: 0,
      quarantined: 0,
    };
    const retryDist = { 0: 0, 1: 0, 2: 0, 3: 0 };
    const now = Date.now();
    let rediscoveryDue = 0;
    let deferredDue = 0;
    let nextDueAt = null;
    const considerDue = (iso) => {
      const t = iso ? new Date(iso).getTime() : NaN;
      if (!Number.isFinite(t)) return;
      if (nextDueAt == null || t < nextDueAt) nextDueAt = t;
    };
    for (const record of this.state.values()) {
      switch (record.state) {
        case URL_STATE.QUEUED: counts.queued++; break;
        case URL_STATE.IN_PROGRESS: counts.inProgress++; break;
        case URL_STATE.VISITED: counts.visited++; break;
        case URL_STATE.DEFERRED: counts.deferred++; break;
        case URL_STATE.FAILED: counts.failed++; break;
        case URL_STATE.REJECTED: counts.rejected++; break;
        case URL_STATE.QUARANTINED: counts.quarantined++; break;
        default: break;
      }
      const r = record.retries ?? 0;
      if (r in retryDist) retryDist[r]++;
      if (record.state === URL_STATE.VISITED && record.nextCrawlAt) {
        considerDue(record.nextCrawlAt);
        if (new Date(record.nextCrawlAt).getTime() <= now) rediscoveryDue++;
      } else if (record.state === URL_STATE.DEFERRED) {
        const due = record.nextAttemptAt ? new Date(record.nextAttemptAt).getTime() <= now : true;
        if (due) deferredDue++;
        if (record.nextAttemptAt) considerDue(record.nextAttemptAt);
      }
    }
    return {
      ...counts,
      total: this.state.size,
      // Distribution of retry counts for failed/deferred
      retryDist,
      // Rediscovery / retry scheduling diagnostics.
      deferredDue, // DEFERRED whose independent backoff has elapsed (claimable now)
      rediscoveryDue, // VISITED whose TTL has elapsed (claimable now)
      nextDueAt: nextDueAt == null ? null : new Date(nextDueAt).toISOString(),
    };
  }

  // Clear all persisted frontier data
  async clear() {
    await mkdir(this.dir, { recursive: true });
    const filePath = path.join(this.dir, FRONTIER_FILE);
    try {
      await unlink(filePath);
    } catch {
      // file doesn't exist, that's fine
    }
    this.state.clear();
  }
}

// Export a convenience: seed the frontier from CRAWL_URLS config
export async function seedFrontierFromConfig(frontier, config) {
  const urls = config.crawlUrls ?? [];
  if (!urls.length) return;
  for (const url of urls) {
    const canonical = await frontier.enqueue(url, { depth: 0, seed: url });
    if (canonical) {
      // Mark as queued from seed
      const record = frontier.state.get(canonical);
      if (record) {
        record.seed = url;
      }
    }
  }
}

// Export canonicalization utility
export { canonicalURL };