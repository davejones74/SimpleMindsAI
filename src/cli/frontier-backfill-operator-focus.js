import { Frontier } from "../frontier.js";
import { config } from "../config.js";

function parseArgs(argv) {
  const out = { dryRun: true, dir: null, maxPerSeed: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") out.dryRun = false;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--dir") out.dir = argv[++i] ?? null;
    else if (arg === "--max-per-seed") out.maxPerSeed = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log("Usage: node src/cli/frontier-backfill-operator-focus.js [--dry-run|--apply] [--dir PATH] [--max-per-seed N]");
  console.log("Default is dry-run. --apply is required to mutate the frontier.");
  process.exit(0);
}

const frontier = new Frontier({ dir: args.dir ?? config.paths.frontier });
await frontier.init();
const result = await frontier.backfillOperatorSeedFocus({
  dryRun: args.dryRun,
  maxPerSeed: Number.isFinite(args.maxPerSeed) ? args.maxPerSeed : config.crawlMaxLinksPerPage,
});
console.log(JSON.stringify(result, null, 2));
