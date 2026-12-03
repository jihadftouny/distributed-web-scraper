import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CRAWL_MODE_OPTIONS, StartCrawlForm } from "./StartCrawlForm";

/** The start-crawl form (admin only), rendered on the server side of React (no browser needed). */
describe("<StartCrawlForm>", () => {
  const html = renderToStaticMarkup(<StartCrawlForm sites={[{ id: "aub", name: "AUB Catalogue 2026-27", render: "static" }]} />);

  it("has a mode select (ADR-018): incremental first and chosen, then full", () => {
    expect(html).toContain('<label for="crawl-mode" class="form-label small">Mode</label>');
    expect(html).toMatch(/<select id="crawl-mode"[^>]*>.*<\/select>/);
    const options = [...html.matchAll(/<option value="(incremental|full)"( selected="")?>([^<]+)<\/option>/g)].map((m) => [m[1], Boolean(m[2]), m[3]]);
    expect(options).toEqual([
      ["incremental", true, "Incremental"],
      ["full", false, "Full"],
    ]);
  });

  it("explains the chosen mode under the select", () => {
    const hint = /<div id="crawl-mode-hint" class="form-text">([^<]*)<\/div>/.exec(html)?.[1];
    expect(hint?.replace(/&#x27;/g, "'")).toBe(CRAWL_MODE_OPTIONS[0]!.hint);
  });
});
