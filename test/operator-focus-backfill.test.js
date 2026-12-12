import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Frontier } from "../src/frontier.js";

const SEED_AUDIT = {
  policyVersion: "operator-seed-focus-v1",
  signals: ["seed"],
  negativeSignals: [],
  strongSignals: 1,
  weakSignals: 0,
  threshold: 0.08,
};

const tmp = () => mkdtempSync(path.join(tmpdir(), "sma-focus-backfill-"));

async function fresh() {
  const dir = tmp();
  const frontier = new Frontier({ dir });
  await frontier.init();
  return { dir, frontier };
}

async function addOperatorSeed(frontier, url) {
  await frontier.enqueue(url, { depth: 0, focusClass: "focus", focusAudit: { ...SEED_AUDIT } });
  await frontier.markVisited(url, { nextCrawlAt: "2026-12-19T00:00:00.000Z" });
}

async function addChild(frontier, {
  url,
  parent,
  seed = parent,
  depth = 1,
  focusClass = "broad",
  provenance = true,
  state = "queued",
  focusAudit = null,
}) {
  await frontier.enqueue(url, {
    depth,
    parent,
    seed,
    focusClass,
    focusAudit,
    discoveryProvenance: provenance
      ? { type: "link_extraction", parentUrl: parent, depth: depth - 1, trust: "seed" }
      : null,
  });
  if (state === "rejected") await frontier.markRejected(url, { reason: "test" });
  if (state === "visited") await frontier.markVisited(url);
  if (state === "deferred") await frontier.markFailed(url, { maxRetries: 2, incrementRetries: true });
  if (state === "failed") await frontier.markFailed(url, { maxRetries: 1, incrementRetries: true });
}

test("backfill identifies direct operator-seed children and fails closed on ambiguous provenance", async () => {
  const { frontier: f } = await fresh();
  const seed = "https://seed.example/topic";
  const unrelated = "https://other.example/page";
  await addOperatorSeed(f, seed);
  await f.enqueue(unrelated, { depth: 0, focusClass: "broad" });

  await addChild(f, { url: "https://child.example/queued", parent: seed });
  await addChild(f, { url: "https://child.example/focused", parent: seed, focusClass: "focus", focusAudit: { policyVersion: "existing-policy" } });
  await addChild(f, { url: "https://child.example/rejected", parent: seed, state: "rejected" });
  await addChild(f, { url: "https://child.example/visited", parent: seed, state: "visited" });
  await addChild(f, { url: "https://child.example/deferred", parent: seed, state: "deferred" });
  await addChild(f, { url: "https://child.example/failed", parent: seed, state: "failed" });
  await addChild(f, { url: "https://child.example/missing-provenance", parent: seed, provenance: false });
  await f.enqueue("https://child.example/ambiguous-parent", { depth: 1, parent: seed, seed, focusClass: "broad", discoveryProvenance: { type: "link_extraction", parentUrl: "https://else.example/page" } });
  await addChild(f, { url: "https://child.example/seed-mismatch", parent: seed, seed: "https://else.example/page" });
  await addChild(f, { url: "https://child.example/depth-mismatch", parent: seed, depth: 2 });
  await f.enqueue("https://child.example/grandchild", {
    depth: 2,
    parent: "https://child.example/queued",
    seed,
    focusClass: "broad",
    discoveryProvenance: { type: "link_extraction", parentUrl: "https://child.example/queued", depth: 1, trust: "seed" },
  });

  const result = await f.backfillOperatorSeedFocus({ dryRun: true });

  assert.equal(result.dryRun, true);
  assert.equal(result.totals.promoted, 0);
  assert.equal(result.totals.qualifying, 1);
  assert.deepEqual(result.records.filter((r) => r.action === "would-promote").map((r) => r.url), ["https://child.example/queued"]);
  assert.equal(result.totals.alreadyFocused, 1);
  assert.equal(result.byPublisher["child.example"], 1);
  assert.equal(result.byProvenance.link_extraction, 1);
  assert.equal(result.bySeed[seed], 1);
  assert.equal(result.records.find((r) => r.url === "https://child.example/rejected").reason, "state:rejected");
  assert.equal(result.records.find((r) => r.url === "https://child.example/visited").reason, "state:visited");
  assert.equal(result.records.find((r) => r.url === "https://child.example/deferred").reason, "state:deferred");
  assert.equal(result.records.find((r) => r.url === "https://child.example/failed").reason, "state:failed");
  assert.equal(result.records.find((r) => r.url === "https://child.example/missing-provenance").reason, "missing-parent-or-provenance");
  assert.equal(result.records.find((r) => r.url === "https://child.example/ambiguous-parent").reason, "ambiguous-parent");
  assert.equal(result.records.find((r) => r.url === "https://child.example/seed-mismatch").reason, "seed-mismatch");
  assert.equal(result.records.find((r) => r.url === "https://child.example/depth-mismatch").reason, "depth-mismatch");
  assert.equal(result.records.find((r) => r.url === "https://child.example/grandchild").reason, "seed-mismatch");
  assert.equal(f.get("https://other.example/page").focusClass, "broad");
  assert.deepEqual(f.get("https://child.example/focused").focusAudit, { policyVersion: "existing-policy" });
  assert.equal(f.get("https://child.example/queued").focusClass, "broad", "dry-run must not mutate");
});

test("backfill applies once, preserves seed audit, survives restart, and is idempotent", async () => {
  const { dir, frontier: f } = await fresh();
  const seed = "https://seed.example/topic";
  const child = "https://child.example/queued";
  await addOperatorSeed(f, seed);
  await addChild(f, { url: child, parent: seed });
  const before = f.summary().total;

  const applied = await f.backfillOperatorSeedFocus({ dryRun: false });
  assert.equal(applied.totals.promoted, 1);
  assert.equal(applied.totals.qualifying, 1);
  const promoted = f.get(child);
  assert.equal(promoted.focusClass, "focus");
  assert.equal(promoted.focusAudit.policyVersion, "operator-seed-focus-backfill-v1");
  assert.equal(promoted.focusAudit.parentUrl, seed);
  assert.equal(f.summary().total, before, "backfill must not duplicate records");
  assert.deepEqual(f.get(seed).focusAudit, { ...SEED_AUDIT });

  const again = await f.backfillOperatorSeedFocus({ dryRun: false });
  assert.equal(again.totals.promoted, 0);
  assert.equal(again.totals.alreadyFocused, 1);

  const reloaded = new Frontier({ dir });
  await reloaded.init();
  assert.equal(reloaded.get(child).focusClass, "focus");
  assert.equal(reloaded.get(child).focusAudit.policyVersion, "operator-seed-focus-backfill-v1");
});

test("backfill is bounded per seed and leaves the next broad child untouched", async () => {
  const { frontier: f } = await fresh();
  const seed = "https://seed.example/topic";
  await addOperatorSeed(f, seed);
  for (const n of [1, 2, 3]) await addChild(f, { url: `https://child.example/${n}`, parent: seed });

  const result = await f.backfillOperatorSeedFocus({ dryRun: false, maxPerSeed: 2 });

  assert.equal(result.totals.promoted, 2);
  assert.equal(result.totals.perSeedLimited, 1);
  assert.equal(f.get("https://child.example/1").focusClass, "focus");
  assert.equal(f.get("https://child.example/2").focusClass, "focus");
  assert.equal(f.get("https://child.example/3").focusClass, "broad");

  const again = await f.backfillOperatorSeedFocus({ dryRun: false, maxPerSeed: 2 });
  assert.equal(again.totals.promoted, 0);
  assert.equal(f.get("https://child.example/3").focusClass, "broad", "repeated execution must not exceed the per-seed limit");
});

test("pre-existing focused direct children consume the per-seed backfill budget", async () => {
  const { frontier: f } = await fresh();
  const seed = "https://seed.example/topic";
  await addOperatorSeed(f, seed);
  await addChild(f, { url: "https://child.example/existing-focus", parent: seed, focusClass: "focus", focusAudit: { policyVersion: "existing-policy" } });
  await addChild(f, { url: "https://child.example/queued-1", parent: seed });
  await addChild(f, { url: "https://child.example/queued-2", parent: seed });

  const result = await f.backfillOperatorSeedFocus({ dryRun: false, maxPerSeed: 2 });

  assert.equal(result.totals.promoted, 1);
  assert.equal(result.totals.perSeedLimited, 1);
  assert.equal(f.get("https://child.example/existing-focus").focusAudit.policyVersion, "existing-policy");
  assert.equal(f.get("https://child.example/queued-1").focusClass, "focus");
  assert.equal(f.get("https://child.example/queued-2").focusClass, "broad");
});

test("backfilled focus is selected before broad work and broad fairness remains", async () => {
  const { frontier: f } = await fresh();
  const seed = "https://seed.example/topic";
  await addOperatorSeed(f, seed);
  await addChild(f, { url: "https://child.example/focus", parent: seed });
  await f.enqueue("https://a.example/1", { depth: 0, focusClass: "broad" });
  await f.enqueue("https://a.example/2", { depth: 0, focusClass: "broad" });
  await f.enqueue("https://b.example/1", { depth: 0, focusClass: "broad" });

  await f.backfillOperatorSeedFocus({ dryRun: false });
  const first = await f.claimNext();
  assert.equal(first.record.url, "https://child.example/focus");
  const second = await f.claimNext();
  const third = await f.claimNext();
  assert.notEqual(new URL(second.record.url).hostname, new URL(third.record.url).hostname);
});
