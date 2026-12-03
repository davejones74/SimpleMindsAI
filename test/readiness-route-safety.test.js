import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { ArticleStore } from "../src/storage/article-store.js";
import { RegistryStore } from "../src/storage/registry-store.js";
import { GovernanceStore } from "../src/admin/governance-store.js";
import { ChangeFeed } from "../src/admin/change-feed.js";
import { attachAdmin } from "../src/admin/routes.js";
import { Frontier } from "../src/frontier.js";

const tmp = () => mkdtempSync(path.join(tmpdir(), "sma-readiness-route-"));

async function harness(readiness = {}) {
  const dirs = [tmp(), tmp(), tmp(), tmp()];
  const store = await ArticleStore.open(dirs[0]);
  const registry = await RegistryStore.open(dirs[1]);
  const governance = await GovernanceStore.open(dirs[2]);
  const changeFeed = new ChangeFeed();
  const frontier = new Frontier({ dir: dirs[3] });
  await frontier.init();
  const app = express();
  app.use(express.json());
  attachAdmin({
    app,
    store,
    registry,
    governance,
    chat: { identity: () => ({}), respond: async () => ({}) },
    changeFeed,
    pythonStorePath: null,
    frontier,
    logger: { log() {} },
    readiness,
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async get(pathname) {
      const res = await fetch(`${base}${pathname}`);
      return { status: res.status, body: await res.json() };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await store.close();
      await registry.close();
      await governance.close();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("readiness route: concurrent identical requests share one calculation", async () => {
  const pending = deferred();
  let calls = 0;
  const h = await harness({
    build: async () => {
      calls++;
      return pending.promise;
    },
  });
  try {
    const first = h.get("/api/admin/knowledge-pipeline");
    const second = h.get("/api/admin/knowledge-pipeline");
    while (calls === 0) await new Promise((r) => setTimeout(r, 1));
    // Let the second HTTP request reach the route before releasing the work.
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(calls, 1);
    pending.resolve({ readiness: { ready: true }, marker: "shared" });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.body.marker, "shared");
    assert.equal(b.body.marker, "shared");
    assert.equal(calls, 1);
  } finally {
    await h.close();
  }
});

test("readiness route: different readiness keys remain independent", async () => {
  const pending = new Map();
  const calls = [];
  const h = await harness({
    build: async ({ strictFreshOnly }) => {
      calls.push(strictFreshOnly);
      const d = deferred();
      pending.set(strictFreshOnly ? "strict" : "default", d);
      return d.promise;
    },
  });
  try {
    const normal = h.get("/api/admin/knowledge-pipeline");
    const strict = h.get("/api/admin/knowledge-pipeline?strictFreshOnly=1");
    while (pending.size < 2) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(calls.sort(), [false, true]);
    pending.get("default").resolve({ readiness: { ready: true }, marker: "default" });
    pending.get("strict").resolve({ readiness: { ready: true }, marker: "strict" });
    const [a, b] = await Promise.all([normal, strict]);
    assert.equal(a.body.marker, "default");
    assert.equal(b.body.marker, "strict");
  } finally {
    await h.close();
  }
});

test("readiness route: successful results cache for the TTL and expire", async () => {
  let now = 1_000;
  let calls = 0;
  const h = await harness({
    now: () => now,
    cacheTtlMs: 100,
    build: async () => ({ readiness: { ready: true }, marker: `result-${++calls}` }),
  });
  try {
    const first = await h.get("/api/admin/knowledge-pipeline");
    const second = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(first.body.marker, "result-1");
    assert.equal(second.body.marker, "result-1");
    assert.equal(second.body.cached, true);
    assert.equal(calls, 1);

    now += 101;
    const third = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(third.body.marker, "result-2");
    assert.equal(third.body.cached, undefined);
    assert.equal(calls, 2);
  } finally {
    await h.close();
  }
});

test("readiness route: timeout aborts, returns 503, and can be retried", async () => {
  const pending = deferred();
  let calls = 0;
  let signal;
  let mode = "pending";
  const h = await harness({
    deadlineMs: 25,
    build: async (args) => {
      calls++;
      signal = args.signal;
      if (mode === "pending") return pending.promise;
      return { readiness: { ready: true }, marker: "retry-ok" };
    },
  });
  try {
    const timedOut = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(timedOut.status, 503);
    assert.match(timedOut.body.error, /timed out/);
    assert.equal(signal.aborted, true);
    assert.equal(calls, 1);

    mode = "ok";
    const retry = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(retry.status, 200);
    assert.equal(retry.body.marker, "retry-ok");
    assert.equal(calls, 2);
    pending.resolve({ readiness: { ready: true }, marker: "late" });
  } finally {
    await h.close();
  }
});

test("readiness route: concurrent refreshes share one calculation", async () => {
  const pending = deferred();
  let calls = 0;
  let mode = "ok";
  const h = await harness({
    build: async () => {
      calls++;
      if (mode === "refresh") return pending.promise;
      return { readiness: { ready: true }, marker: "initial" };
    },
  });
  try {
    await h.get("/api/admin/knowledge-pipeline");
    mode = "refresh";
    const first = h.get("/api/admin/knowledge-pipeline?refresh=1");
    const second = h.get("/api/admin/knowledge-pipeline?refresh=1");
    while (calls < 2) await new Promise((r) => setTimeout(r, 1));
    // Let both HTTP requests reach the route before releasing the shared work.
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(calls, 2);
    pending.resolve({ readiness: { ready: true }, marker: "refreshed" });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.body.marker, "refreshed");
    assert.equal(b.body.marker, "refreshed");
    assert.equal(calls, 2);
  } finally {
    await h.close();
  }
});

test("readiness route: a normal request during refresh joins the refresh instead of serving old READY", async () => {
  const pending = deferred();
  let calls = 0;
  let mode = "ok";
  const h = await harness({
    build: async () => {
      calls++;
      if (mode === "refresh") return pending.promise;
      return { readiness: { ready: true }, marker: "initial" };
    },
  });
  try {
    await h.get("/api/admin/knowledge-pipeline");
    mode = "refresh";
    const refresh = h.get("/api/admin/knowledge-pipeline?refresh=1");
    while (calls < 2) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 25));
    const normal = h.get("/api/admin/knowledge-pipeline");
    await new Promise((r) => setTimeout(r, 25));
    pending.resolve({ readiness: { ready: true }, marker: "refreshed" });
    const [a, b] = await Promise.all([refresh, normal]);
    assert.equal(a.body.marker, "refreshed");
    assert.equal(b.body.marker, "refreshed");
    assert.equal(calls, 2);
  } finally {
    await h.close();
  }
});

test("readiness route: failed refresh cannot leave the previous READY result usable", async () => {
  let calls = 0;
  let mode = "ok";
  const h = await harness({
    build: async () => {
      calls++;
      if (mode === "fail") throw new Error("refresh failed");
      return { readiness: { ready: true }, marker: mode === "new" ? "new-ready" : "old-ready" };
    },
  });
  try {
    const old = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(old.body.marker, "old-ready");
    mode = "fail";
    const failed = await h.get("/api/admin/knowledge-pipeline?refresh=1");
    assert.equal(failed.status, 400);
    mode = "new";
    const normal = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(normal.status, 200);
    assert.equal(normal.body.marker, "new-ready");
    assert.equal(calls, 3);
  } finally {
    await h.close();
  }
});

test("readiness route: late completion cannot overwrite a newer successful result", async () => {
  const late = deferred();
  let calls = 0;
  let mode = "late";
  const h = await harness({
    deadlineMs: 25,
    build: async () => {
      calls++;
      if (mode === "late") return late.promise;
      return { readiness: { ready: true }, marker: "new-ready" };
    },
  });
  try {
    const timedOut = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(timedOut.status, 503);
    mode = "ok";
    const newer = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(newer.body.marker, "new-ready");
    late.resolve({ readiness: { ready: true }, marker: "late-old" });
    await new Promise((r) => setTimeout(r, 10));
    const after = await h.get("/api/admin/knowledge-pipeline");
    assert.equal(after.body.marker, "new-ready");
    assert.equal(calls, 2);
  } finally {
    await h.close();
  }
});
