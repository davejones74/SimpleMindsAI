#!/usr/bin/env node
/**
 * Offline Stage 1/2 benchmark. Never points at the production store.
 *
 * Run from the repository root:
 *   node scripts/benchmark-dashboard-stage12.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { ArticleStore } from "../src/storage/article-store.js";

const COUNT = 500;
const RAW_TEXT = "raw source material not needed by ordinary list views. ".repeat(500);
const TEXT = "Curated article text used by ordinary list views. ".repeat(12);
const dir = mkdtempSync(path.join(tmpdir(), "sma-stage12-bench-"));
let store = null;
try {
  store = await ArticleStore.open(dir);
  for (let i = 0; i < COUNT; i += 1) {
    await store.ingestArticle({
      text: `${TEXT}${i}`,
      domain: i % 2 ? "even" : "odd",
      rawText: RAW_TEXT,
      sourceUrl: `https://example.test/${i}`,
    });
  }
  const measure = (label, fn) => {
    const started = performance.now();
    const value = fn();
    const elapsed = performance.now() - started;
    const bytes = Buffer.byteLength(JSON.stringify(value));
    console.log(`${label} elapsed_ms=${elapsed.toFixed(2)} bytes=${bytes}`);
    return value;
  };
  measure("list_with_rawText_50", () => store.articlesPage({ limit: 50, order: "desc" }));
  const first = measure("list_projection_50", () => store.articlesPage({ limit: 50, order: "desc", includeRawText: false }));
  measure("list_projection_second_page", () => store.articlesPage({ after: first.nextCursor, limit: 50, order: "desc", includeRawText: false }));
  measure("list_projection_filtered", () => store.articlesPage({ limit: 50, order: "desc", includeRawText: false, domain: "even" }));
  console.log(`dataset_articles=${COUNT} rawText_chars=${RAW_TEXT.length}`);
} finally {
  try { await store?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
}
