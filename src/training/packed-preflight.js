import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runPython } from "../brain/python-cli.js";
import { isAbort, throwIfAborted } from "../jobs/cancel.js";

/**
 * Read-only packed-corpus preflight.
 *
 * This invokes the SAME `sma.brain corpus-info` command used by the Python
 * trainer's preflight. It loads only the parent tokenizer and packs the exact
 * rows into the block layout the trainer would see; it never loads the model,
 * creates a snapshot, starts a run or writes to the brain store.
 */
export async function preflightPackedRows({
  rows,
  pythonStorePath = null,
  parentVersion = null,
  seqLen = 128,
  valBlocks = 0,
  validationPolicy = "document-source-disjoint",
  requireProspective = false,
  run = runPython,
  signal = null,
} = {}) {
  throwIfAborted(signal);
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, code: "NO_ELIGIBLE_MATERIAL", error: "no rows to pack" };
  }
  if (!parentVersion) {
    return { ok: false, code: "NO_PARENT", error: "no committed parent version for packed preflight" };
  }

  const dir = mkdtempSync(path.join(tmpdir(), "sma-readiness-pack-"));
  const file = path.join(dir, "corpus.jsonl");
  try {
    writeFileSync(file, rows.map((row) => JSON.stringify({
      articleId: row.articleId,
      text: row.text,
      ...(row.contentHash ? { contentHash: row.contentHash } : {}),
      corpusRole: row.corpusRole ?? "train",
    })).join("\n") + "\n", "utf8");
    const args = [
      "corpus-info",
      "--parent", String(parentVersion),
      "--corpus", file,
      "--seq-len", String(seqLen),
      "--val-blocks", String(valBlocks),
      "--validation-policy", String(validationPolicy),
    ];
    if (requireProspective) args.push("--require-prospective-validation");
    const result = await run(args, { store: pythonStorePath ?? undefined, signal });
    throwIfAborted(signal);
    return result;
  } catch (err) {
    if (signal?.aborted || isAbort(err)) throw err;
    return { ok: false, code: "PACKED_PREFLIGHT_FAILED", error: err.message };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
