#!/usr/bin/env node
/**
 * Read-only ArticleStore memory stress probe.
 *
 * Open a store (optionally the production ledger via a read-only mount/copy)
 * and report heap/RSS after loading. With --no-raw-text the caller opts into
 * the bounded-memory mode used by the perpetual CLI.
 *
 *   node --max-old-space-size=4096 scripts/article-store-memory-stress.mjs \
 *     --dir /var/lib/simpleminds/data/articles --no-raw-text
 */
import { ArticleStore } from "../src/storage/article-store.js";

const args = process.argv.slice(2);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const dir = value("--dir");
if (!dir) {
  console.error("usage: node scripts/article-store-memory-stress.mjs --dir <article-dir> [--no-raw-text]");
  process.exit(2);
}
const retainRawText = !args.includes("--no-raw-text");
const started = Date.now();
try {
  const store = await ArticleStore.open(dir, { readOnly: true, retainRawText });
  const mem = process.memoryUsage();
  let retainedRawText = 0;
  for (const article of store.articles.values()) if (article.rawText) retainedRawText += 1;
  console.log(JSON.stringify({
    ok: true,
    elapsedMs: Date.now() - started,
    articles: store.articles.size,
    articleOrder: store.articleOrder.length,
    reviews: store.reviews.size,
    events: store.events.length,
    consumption: store.consumption.length,
    rawSources: store.rawSources.size,
    retainRawText,
    articlesWithRawText: retainedRawText,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    rss: mem.rss,
  }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, name: err.name, message: err.message, stack: err.stack, elapsedMs: Date.now() - started }, null, 2));
  process.exit(1);
}
