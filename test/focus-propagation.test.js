import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Frontier } from "../src/frontier.js";
import { runCrawlCycle } from "../src/harness/crawler.js";

const OPERATOR_SEED_AUDIT = {
  policyVersion: "operator-seed-focus-v1",
  signals: ["seed"],
  negativeSignals: [],
  strongSignals: 1,
  weakSignals: 0,
  threshold: 0.08,
};

let server;
let base;

before(async () => {
  server = http.createServer((req, res) => {
    const origin = `http://${req.headers.host}`;
    const p = new URL(req.url, origin).pathname;
    const page = (links) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<html><body>${links.map((href) => `<a href="${origin}${href}">link</a>`).join(" ")}</body></html>`);
    };
    if (p === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (p === "/focus-parent") return page(["/focus-child"]);
    if (p === "/focus-child") return page(["/focus-grandchild"]);
    if (p === "/focus-grandchild") return page([]);
    if (p === "/broad-parent") return page(["/broad-child"]);
    if (p === "/broad-child") return page([]);
    if (p === "/promote-parent") return page(["/promote-child"]);
    if (p === "/promote-child") return page([]);
    if (p === "/reject-parent") return page(["/reject-child"]);
    if (p === "/reject-child") return page([]);
    if (p === "/hub-parent") return page(["/hub-existing-1", "/hub-existing-2", "/hub-existing-3"]);
    if (p === "/broad-sibling") return page([]);
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("nope");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((r) => server.close(r)));

const tmp = () => mkdtempSync(path.join(tmpdir(), "sma-focus-prop-"));
const freshFrontier = async () => {
  const f = new Frontier({ dir: tmp() });
  await f.init();
  return f;
};
const seedAudit = () => ({ ...OPERATOR_SEED_AUDIT });

test("generic operator-seed focus propagates to eligible children for one hop only", async () => {
  const f = await freshFrontier();
  await f.enqueue(`${base}/focus-parent`, { depth: 0, focusClass: "focus", focusAudit: seedAudit() });
  await f.enqueue(`${base}/broad-sibling`, { depth: 0, focusClass: "broad" });

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 2 });

  const child = f.get(`${base}/focus-child`);
  const sibling = f.get(`${base}/broad-sibling`);
  assert.equal(child.state, "queued");
  assert.equal(child.focusClass, "focus");
  assert.equal(child.focusAudit.policyVersion, "operator-seed-focus-propagation-v1");
  assert.equal(child.focusAudit.parentUrl, `${base}/focus-parent`);
  assert.equal(sibling.focusClass, "broad");

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 2 });
  assert.equal(f.get(`${base}/focus-child`).state, "visited", "focused child is scheduled before broad work");
  assert.equal(f.get(`${base}/broad-sibling`).state, "queued");

  const grandchild = f.get(`${base}/focus-grandchild`);
  assert.equal(grandchild.state, "queued");
  assert.equal(grandchild.focusClass, "broad", "one-hop propagation must not recurse");
  assert.equal(grandchild.focusAudit, null);
});

test("broad parents continue producing broad children", async () => {
  const f = await freshFrontier();
  await f.enqueue(`${base}/broad-parent`, { depth: 0 });
  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 2 });

  const child = f.get(`${base}/broad-child`);
  assert.equal(child.state, "queued");
  assert.equal(child.focusClass, "broad");
  assert.equal(child.focusAudit, null);
});

test("focus propagation respects the existing depth boundary", async () => {
  const f = await freshFrontier();
  await f.enqueue(`${base}/focus-parent`, { depth: 0, focusClass: "focus", focusAudit: seedAudit() });

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 1 });
  assert.equal(f.get(`${base}/focus-child`).focusClass, "focus");

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 1 });
  assert.equal(f.get(`${base}/focus-grandchild`), null);
});

test("existing queued broad child is promoted without duplication and focus survives restart", async () => {
  const dir = tmp();
  const f = new Frontier({ dir });
  await f.init();
  await f.enqueue(`${base}/promote-parent`, { depth: 0, focusClass: "focus", focusAudit: seedAudit() });
  await f.enqueue(`${base}/promote-child`, { depth: 0 });
  const before = f.summary().total;

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 2 });

  const promoted = f.get(`${base}/promote-child`);
  assert.equal(f.summary().total, before, "promotion must not create a duplicate record");
  assert.equal(promoted.focusClass, "focus");
  assert.equal(promoted.focusAudit.policyVersion, "operator-seed-focus-propagation-v1");

  const reloaded = new Frontier({ dir });
  await reloaded.init();
  assert.equal(reloaded.get(`${base}/promote-child`).focusClass, "focus");
});

test("rejected children are not revived or promoted by focus propagation", async () => {
  const f = await freshFrontier();
  await f.enqueue(`${base}/reject-parent`, { depth: 0, focusClass: "focus", focusAudit: seedAudit() });
  await f.enqueue(`${base}/reject-child`, { depth: 0 });
  await f.markRejected(`${base}/reject-child`, { reason: "test-rejected" });

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 2 });

  const rejected = f.get(`${base}/reject-child`);
  assert.equal(rejected.state, "rejected");
  assert.equal(rejected.focusClass, null);
});

test("already-focused children keep their original audit", async () => {
  const f = await freshFrontier();
  const originalAudit = { policyVersion: "existing-policy", signals: ["existing"] };
  await f.enqueue(`${base}/promote-parent`, { depth: 0, focusClass: "focus", focusAudit: seedAudit() });
  await f.enqueue(`${base}/promote-child`, { depth: 0, focusClass: "focus", focusAudit: originalAudit });

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 2 });

  const child = f.get(`${base}/promote-child`);
  assert.equal(child.focusClass, "focus");
  assert.deepEqual(child.focusAudit, originalAudit);
});

test("focus promotion is bounded by maxLinksPerPage", async () => {
  const f = await freshFrontier();
  await f.enqueue(`${base}/hub-parent`, { depth: 0, focusClass: "focus", focusAudit: seedAudit() });
  for (const n of [1, 2, 3]) {
    await f.enqueue(`${base}/hub-existing-${n}`, { depth: 0, focusClass: "broad" });
  }

  await runCrawlCycle({ frontier: f, allowPrivate: true, maxDepth: 2, maxLinksPerPage: 2 });

  assert.equal(f.get(`${base}/hub-existing-1`).focusClass, "focus");
  assert.equal(f.get(`${base}/hub-existing-2`).focusClass, "focus");
  assert.equal(f.get(`${base}/hub-existing-3`).focusClass, "broad");
});

test("broad publisher fairness is unchanged for non-focused work", async () => {
  const f = await freshFrontier();
  await f.enqueue("https://a.example/1", { depth: 0 });
  await f.enqueue("https://a.example/2", { depth: 0 });
  await f.enqueue("https://b.example/1", { depth: 0 });

  const first = await f.claimNext();
  const second = await f.claimNext();
  assert.notEqual(new URL(first.record.url).hostname, new URL(second.record.url).hostname);
  const third = await f.claimNext();
  assert.equal(new URL(third.record.url).hostname, "a.example");
});
