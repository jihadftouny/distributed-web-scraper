import { describe, expect, it } from "vitest";

import { checkScope } from "../scope.js";
import { STANFORD_CS_PAGES, stanford } from "./stanford.js";

describe("stanford start URLs (Dec 10 re-crawl from Computer Science)", () => {
  it("keeps the home page first, then every CS results page once", () => {
    expect(stanford.startUrls[0]).toBe("https://explorecourses.stanford.edu/");
    expect(stanford.startUrls).toHaveLength(1 + STANFORD_CS_PAGES);
    expect(new Set(stanford.startUrls).size).toBe(stanford.startUrls.length);
    expect(stanford.startUrls[1]).toContain("filter-departmentcode-CS=on&page=0&");
    expect(stanford.startUrls.at(-1)).toContain(`&page=${STANFORD_CS_PAGES - 1}&`);
  });

  it("puts every start URL in scope", () => {
    for (const url of stanford.startUrls) expect(checkScope(url, stanford)).toEqual({ inScope: true });
  });
});
