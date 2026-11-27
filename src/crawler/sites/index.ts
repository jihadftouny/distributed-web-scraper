import type { SiteConfig } from "../types.js";
import { aub } from "./aub.js";
import { stanford } from "./stanford.js";
import { yale } from "./yale.js";

/** Every site the crawler knows, by id. Adding a site = one new file + one line here. */
export const SITES: Readonly<Record<string, SiteConfig>> = { aub, stanford, yale };

export function getSite(id: string): SiteConfig | undefined {
  return SITES[id];
}
