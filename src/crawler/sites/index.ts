import type { SiteConfig } from "../types.js";
import { aub } from "./aub.js";
import { stanford } from "./stanford.js";
import { testSite } from "./testsite.js";
import { yale } from "./yale.js";

/**
 * Every site the crawler knows, by id. Adding a site = one new file + one line here.
 *
 * The local test site's address and gap come from the environment
 * (TEST_SITE_URL, default http://localhost:4100; TEST_SITE_INTERVAL_MS,
 * default 200; TEST_SITE_TIMEOUT_MS, default 5000): it is "localhost" on the
 * host and "testserver" in compose.
 */
export const SITES: Readonly<Record<string, SiteConfig>> = {
  aub,
  stanford,
  yale,
  testsite: testSite(
    process.env.TEST_SITE_URL ?? "http://localhost:4100",
    Number(process.env.TEST_SITE_INTERVAL_MS ?? 200),
    Number(process.env.TEST_SITE_TIMEOUT_MS ?? 5000),
  ),
};

export function getSite(id: string): SiteConfig | undefined {
  return SITES[id];
}
