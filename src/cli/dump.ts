import { parseArgs } from "node:util";

import { makeDump } from "../dump/dump.js";
import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * The database dump without people (src/dump/dump.ts).
 *
 *   npm run dump -- [--out docs/dump/scraper.dump]
 *
 * Restore: createdb scraper && pg_restore --no-owner -d scraper docs/dump/scraper.dump
 */

const log = createLogger("dump-cli");

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { out: { type: "string", default: "docs/dump/scraper.dump" } } });
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  log.info("dump command", { out: values.out });
  const result = await makeDump({ databaseUrl: config.DATABASE_URL, outFile: values.out });
  console.log(
    `dump written: ${values.out} (${(result.bytes / 1_000_000).toFixed(1)} MB)\n` +
      `names listed ${result.names} · replaced ${result.namesReplaced} · emails removed ${result.emailsRemoved}\n` +
      `blocks changed ${result.blocksChanged}, dropped ${result.blocksDropped}, table cells changed ${result.cellsChanged} · links dropped ${result.linksDropped} · raw pages changed ${result.pagesChanged}\n` +
      `check: ${result.columnsScanned} text columns scanned, no person left`,
  );
}

main().catch((error: unknown) => {
  log.error("dump stopped with an error", { error });
  process.exitCode = 1;
});
