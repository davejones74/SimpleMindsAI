#!/usr/bin/env node
/**
 * Isolated large-frontier persistence stress test.
 *
 * This intentionally exceeds the ~512 MiB V8 string limit that the old
 * `lines.join("\n")` implementation hit. It creates a synthetic frontier in a
 * throwaway directory, never touching production state. Run explicitly:
 *
 *   node scripts/frontier-persistence-stress.mjs --records 6 --record-mb 96
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import readline from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { Frontier, FRONTIER_FILE } from "../src/frontier.js";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const records = Math.max(1, arg("--records", 6));
const recordMb = Math.max(1, arg("--record-mb", 96));
const dir = await mkdtemp(path.join(tmpdir(), "sma-frontier-stress-"));
const f = new Frontier({ dir });
f.initialized = true;
const blob = "x".repeat(recordMb * 1024 * 1024);
for (let i = 0; i < records; i += 1) {
  f.state.set(`https://stress.example.test/${i}`, {
    url: `https://stress.example.test/${i}`,
    state: "queued",
    depth: 0,
    parent: blob,
    seed: null,
    retries: 0,
  });
}
const started = Date.now();
try {
  const result = await f.persist();
  const observed = await stat(path.join(dir, FRONTIER_FILE));
  const reloaded = new Frontier({ dir });
  await reloaded.init();
  let lineCount = 0;
  for await (const line of readline.createInterface({ input: createReadStream(path.join(dir, FRONTIER_FILE)), crlfDelay: Infinity })) {
    if (line.trim()) lineCount += 1;
  }
  console.log(JSON.stringify({
    ok: true,
    records: result.records,
    bytes: result.bytes,
    observedBytes: observed.size,
    reloadedRecords: reloaded.state.size,
    lineCount,
    elapsedMs: Date.now() - started,
    rssBytes: process.memoryUsage().rss,
    dir,
  }, null, 2));
  if (result.records !== records || reloaded.state.size !== records || lineCount !== records) process.exitCode = 1;
} catch (err) {
  console.error(JSON.stringify({ ok: false, name: err.name, message: err.message, operation: err.operation, stack: err.stack, dir }, null, 2));
  process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
