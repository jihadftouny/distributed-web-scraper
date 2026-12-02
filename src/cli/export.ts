import { parseArgs } from "node:util";

import { exportAll } from "../export/export.js";
import { loadConfig } from "../shared/config.js";
import { createPool } from "../shared/db.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * The sample data export (the brief's deliverable), from the database.
 *
 *   npm run export -- [--out export] [--sites aub,stanford,yale] [--limit 120]
 *                     [--versions-site testsite --versions-key <document key>]
 *                     [--versions-note "how it got its versions"]
 *
 * Writes <out>/<site>.jsonl per site, <out>/several-versions.json (the
 * document with the most versions unless one is named) and <out>/README.md.
 * Read-only: it never writes to the database.
 */

const log = createLogger("export-cli");
const USAGE =
  'Usage: npm run export -- [--out export] [--sites aub,stanford,yale] [--limit N] [--versions-site <site> --versions-key <key>] [--versions-note "..."]';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: "export" },
      sites: { type: "string", default: "aub,stanford,yale" },
      limit: { type: "string" },
      "versions-site": { type: "string" },
      "versions-key": { type: "string" },
      "versions-note": { type: "string" },
    },
  });
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error(`--limit must be a whole number of at least 1 (got "${values.limit}").\n${USAGE}`);
  if ((values["versions-site"] === undefined) !== (values["versions-key"] === undefined)) throw new Error(`--versions-site and --versions-key go together.\n${USAGE}`);
  const sites = values.sites.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (sites.length === 0) throw new Error(`--sites names no site.\n${USAGE}`);

  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  const versionsOf = values["versions-site"] ? { site: values["versions-site"], documentKey: values["versions-key"]! } : undefined;
  const args = process.argv.slice(2);
  const command = args.length > 0 ? `npm run export -- ${args.join(" ")}` : "npm run export";
  log.info("export command", { command });

  const pool = createPool(config.DATABASE_URL);
  try {
    const result = await exportAll(pool, { outDir: values.out, sites, limit, versionsOf, versionsNote: values["versions-note"], command });
    for (const s of result.sites) console.log(`${s.site.padEnd(10)} ${String(s.documents).padStart(5)} documents  ${(s.bytes / 1_000_000).toFixed(1)} MB  ${values.out}/${s.file}`);
    if (result.versions) console.log(`several versions: ${result.versions.site} ${result.versions.documentKey} (${result.versions.versions.length} versions)  ${values.out}/${result.versions.file}`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  log.error("export stopped with an error", { error });
  process.exitCode = 1;
});
