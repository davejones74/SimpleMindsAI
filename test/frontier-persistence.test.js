import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Frontier, FRONTIER_FILE } from "../src/frontier.js";

const tempDir = () => mkdtemp(path.join(tmpdir(), "sma-frontier-persist-"));
const lines = (raw) => raw.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));

test("persist streams small frontier atomically and preserves record order", async () => {
  const dir = await tempDir();
  const f = new Frontier({ dir });
  await f.enqueue("https://example.test/one", { depth: 0 });
  await f.enqueue("https://example.test/two", { depth: 1 });
  await f.enqueue("https://example.test/three", { depth: 2 });
  const result = await f.persist();
  assert.equal(result.records, 3);
  assert.ok(result.bytes > 0);
  assert.equal(result.deltaPreserved, false);
  assert.equal(result.directorySynced, process.platform !== "win32");
  assert.equal(result.generation, 3);
  const raw = await readFile(path.join(dir, FRONTIER_FILE), "utf8");
  assert.deepEqual(lines(raw).map((r) => r.url), [
    "https://example.test/one",
    "https://example.test/two",
    "https://example.test/three",
  ]);
  assert.ok(!(await stat(path.join(dir, "frontier.ndjson.tmp")).then(() => true, () => false)));
  assert.ok(!(await stat(path.join(dir, "frontier-delta.ndjson")).then(() => true, () => false)));
  const reloaded = new Frontier({ dir });
  await reloaded.init();
  assert.equal(reloaded.state.size, 3);
  assert.equal(reloaded.state.get("https://example.test/two").depth, 1);
});

test("persist handles a substantially larger frontier without joining it", async () => {
  const dir = await tempDir();
  const f = new Frontier({ dir });
  for (let i = 0; i < 2000; i += 1) {
    await f.enqueue(`https://example.test/large/${i}`, { discoveryProvenance: { type: "link", parentUrl: "https://example.test/", blob: "x".repeat(2048) } });
  }
  const result = await f.persist();
  assert.equal(result.records, 2000);
  const raw = await readFile(path.join(dir, FRONTIER_FILE), "utf8");
  const parsed = lines(raw);
  assert.equal(parsed.length, 2000);
  assert.equal(parsed[0].url, "https://example.test/large/0");
  assert.equal(parsed[1999].url, "https://example.test/large/1999");
});

test("serialization failure midway keeps the previous valid snapshot and removes temp", async () => {
  const dir = await tempDir();
  const f = new Frontier({ dir });
  await f.enqueue("https://example.test/stable", { depth: 0 });
  await f.persist();
  const before = await readFile(path.join(dir, FRONTIER_FILE), "utf8");
  const record = f.state.get("https://example.test/stable");
  record.requeues = [{ bad: 1n }]; // JSON.stringify cannot serialize BigInt
  await assert.rejects(f.persist(), (err) => err.operation === "frontier.persist");
  assert.equal(await readFile(path.join(dir, FRONTIER_FILE), "utf8"), before);
  assert.equal(await stat(path.join(dir, "frontier.ndjson.tmp")).then(() => true, () => false), false);
});

test("failed atomic replacement leaves no temp and reports operation context", async () => {
  const dir = await tempDir();
  const f = new Frontier({ dir });
  await f.enqueue("https://example.test/rename", { depth: 0 });
  await rm(path.join(dir, FRONTIER_FILE), { force: true });
  await mkdir(path.join(dir, FRONTIER_FILE));
  await writeFile(path.join(dir, FRONTIER_FILE, "blocker"), "x");
  await assert.rejects(f.persist(), (err) => err.operation === "frontier.persist.rename");
  assert.equal(await stat(path.join(dir, "frontier.ndjson.tmp")).then(() => true, () => false), false);
});

test("abandoned temp file is discarded on startup; authoritative base survives", async () => {
  const dir = await tempDir();
  const f = new Frontier({ dir });
  await f.enqueue("https://example.test/base", { depth: 0 });
  await f.persist();
  await writeFile(path.join(dir, "frontier.ndjson.tmp"), "abandoned partial write", "utf8");
  const reloaded = new Frontier({ dir });
  await reloaded.init();
  assert.equal(reloaded.state.size, 1);
  assert.ok(reloaded.state.has("https://example.test/base"));
  assert.equal(await stat(path.join(dir, "frontier.ndjson.tmp")).then(() => true, () => false), false);
  await reloaded.enqueue("https://example.test/after", { depth: 1 });
  await reloaded.persist();
  assert.equal(lines(await readFile(path.join(dir, FRONTIER_FILE), "utf8")).length, 2);
});

test("concurrent mutation during persistence is not lost or duplicated", async () => {
  const dir = await tempDir();
  const f = new Frontier({ dir });
  for (let i = 0; i < 4; i += 1) {
    await f.enqueue(`https://example.test/big/${i}`, { parent: "x".repeat(8 * 1024 * 1024), depth: 0 });
  }
  const pending = f.persist();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await f.enqueue("https://example.test/concurrent", { depth: 1 });
  await pending;
  const reloaded = new Frontier({ dir });
  await reloaded.init();
  assert.equal(reloaded.state.size, 5);
  assert.ok(reloaded.state.has("https://example.test/concurrent"));
  assert.equal([...reloaded.state.keys()].filter((url) => url === "https://example.test/concurrent").length, 1);
});

test("multiple persistence requests are serialised and compacted once", async () => {
  const dir = await tempDir();
  const f = new Frontier({ dir });
  for (let i = 0; i < 10; i += 1) await f.enqueue(`https://example.test/multi/${i}`, { depth: 0 });
  const results = await Promise.all(Array.from({ length: 5 }, () => f.persist()));
  assert.equal(results.length, 5);
  assert.ok(results.every((result) => result.records === 10));
  const reloaded = new Frontier({ dir });
  await reloaded.init();
  assert.equal(reloaded.state.size, 10);
  assert.ok(!(await stat(path.join(dir, "frontier-delta.ndjson")).then(() => true, () => false)));
});
