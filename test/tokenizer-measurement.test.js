import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

import { measureDocuments, runMeasure } from "../src/training/tokenizer-measurement.js";

test("measureDocuments delegates rows to the Python measurement contract", async () => {
  let seen = null;
  const run = async ({ payload }) => {
    seen = payload;
    return {
      schema: "sma/token-measurement@1",
      sequenceLength: payload.seqLen,
      documentCount: payload.rows.length,
      totalTokens: 300,
      blocksIfConcatenated: 2,
      droppedTokens: 44,
      documentsMeetingOneBlock: 1,
      documents: [{ itemId: payload.rows[0].itemId, tokens: 200, meetsOneBlock: true }],
    };
  };
  const result = await measureDocuments([
    { itemId: "a", text: "first" },
    { itemId: "b", text: "second" },
  ], { tokenizerPath: "/tmp/tokenizer.json", seqLen: 128, run });
  assert.equal(seen.tokenizerPath, "/tmp/tokenizer.json");
  assert.equal(seen.seqLen, 128);
  assert.equal(seen.rows.length, 2);
  assert.equal(result.blocksIfConcatenated, 2);
  assert.equal(result.documentsMeetingOneBlock, 1);
});

test("measureDocuments handles an empty cohort without spawning Python", async () => {
  const result = await measureDocuments([], {
    tokenizerPath: "/tmp/tokenizer.json",
    run: async () => { throw new Error("must not run"); },
  });
  assert.equal(result.documentCount, 0);
  assert.equal(result.totalTokens, 0);
  assert.equal(result.blocksIfConcatenated, 0);
});


test("runMeasure rejects a pre-aborted signal without spawning a child", async () => {
  const controller = new AbortController();
  controller.abort();
  let spawned = 0;
  const payload = { tokenizerPath: "/tmp/tokenizer.json", seqLen: 128, rows: [{ itemId: "a", text: "text" }] };

  await assert.rejects(
    runMeasure({
      bin: "/must/not/be/spawned",
      cwd: process.cwd(),
      timeoutMs: 1_000,
      signal: controller.signal,
      payload,
      spawnFn: () => {
        spawned += 1;
        throw new Error("spawn must not be called for an already-aborted signal");
      },
    }),
    (err) => err?.name === "AbortError",
  );
  assert.equal(spawned, 0, "no child process may be spawned after the signal is already aborted");
});

test("runMeasure aborting an in-flight measurement terminates its child", async () => {
  const controller = new AbortController();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const task = runMeasure({
      bin: process.execPath,
      cwd: process.cwd(),
      timeoutMs: 5_000,
      signal: controller.signal,
      payload: { tokenizerPath: "/tmp/tokenizer.json", seqLen: 128, rows: [] },
      spawnFn: () => child,
    });
    controller.abort();
    await assert.rejects(task, (err) => err?.name === "AbortError");
    if (child.exitCode === null && child.signalCode === null) await once(child, "close");
    assert.equal(child.signalCode, "SIGTERM");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
