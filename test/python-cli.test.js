import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runJsonProcess } from "../src/brain/python-cli.js";

/**
 * Always-on Node<->subprocess contract test. It exercises the real spawn →
 * stdout-JSON -> exit-code path with the Node executable as the child, so it
 * runs everywhere and never depends on a Python toolchain or torch.
 */

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "test-support", "fake-brain.mjs");
const bin = process.execPath;

test("subprocess contract: spawn -> parsed stdout JSON", async () => {
  const out = await runJsonProcess({ bin, args: [FAKE, "status"] });
  assert.equal(out.ok, true);
  assert.equal(out.verb, "status");
  assert.equal(out.versions[0].version, "v001");
});

test("subprocess contract: non-zero exit rejects with stderr detail", async () => {
  await assert.rejects(runJsonProcess({ bin, args: [FAKE, "boom"] }), /exited 3: boom happened/);
});

test("subprocess contract: non-JSON stdout rejects", async () => {
  await assert.rejects(runJsonProcess({ bin, args: [FAKE, "garbage"] }), /did not emit a JSON object/);
});

test("subprocess contract: timeout rejects", async () => {
  await assert.rejects(runJsonProcess({ bin, args: [FAKE, "sleep"], timeoutMs: 250 }), /timed out after 250ms/);
});

test("subprocess contract: stderr lines are forwarded without breaking stdout parsing", async () => {
  const lines = [];
  const out = await runJsonProcess({
    bin,
    args: [FAKE, "telemetry"],
    onStderrLine: (line) => lines.push(line),
  });
  assert.equal(out.ok, true);
  assert.equal(out.verb, "telemetry");
  assert.ok(lines.includes("[sma] ordinary log"));
  assert.ok(lines.some((line) => line.includes('"seq":1')));
  assert.ok(lines.some((line) => line.includes('"seq":2')), "a split stderr chunk is reassembled into one line");
});


test("subprocess cancellation terminates the child and its process group", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-python-abort-"));
  const pidFile = path.join(dir, "pids.json");
  const script = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: grandchild.pid }));
    setInterval(() => {}, 1000);
  `;
  const controller = new AbortController();
  const run = runJsonProcess({
    bin: process.execPath,
    args: ["-e", script],
    env: process.env,
    signal: controller.signal,
  });
  const waitUntil = async (predicate, timeoutMs = 3_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  try {
    assert.equal(await waitUntil(() => existsSync(pidFile)), true, "child wrote its process-tree PIDs");
    const pids = JSON.parse(readFileSync(pidFile, "utf8"));
    controller.abort();
    await assert.rejects(run, (err) => err?.name === "AbortError");
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(await waitUntil(() => !alive(pids.parent) && !alive(pids.child)), true,
      "abort must terminate the spawned child and its descendant process");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
