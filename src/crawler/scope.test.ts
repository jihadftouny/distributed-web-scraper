import { describe, expect, it } from "vitest";

import { checkScope } from "./scope.js";
import { aub } from "./sites/aub.js";
import { stanford } from "./sites/stanford.js";
import { yale } from "./sites/yale.js";

describe("checkScope", () => {
  it("keeps catalogue pages on AUB and refuses the rest of aub.edu", () => {
    expect(checkScope("https://www.aub.edu/registrar/catalogue2026-27/ug/pages/fas.aspx", aub)).toEqual({ inScope: true });
    expect(checkScope("https://www.aub.edu/president/oeo-titleix/pages/default.aspx", aub)).toEqual({
      inScope: false,
      reason: "outside-allowed-paths",
    });
  });

  it("refuses every query-string URL on AUB", () => {
    expect(checkScope("https://www.aub.edu/registrar/catalogue2026-27/ug/pages/fas.aspx?x=1", aub)).toEqual({
      inScope: false,
      reason: "query-string",
    });
  });

  it("refuses other hosts (the domain limit)", () => {
    expect(checkScope("https://www.yale.edu/", yale)).toEqual({ inScope: false, reason: "other-host" });
  });

  it("keeps Stanford search pages (they need their query) but never the login page", () => {
    expect(checkScope("https://explorecourses.stanford.edu/search?page=1&q=CS&view=catalog", stanford)).toEqual({ inScope: true });
    expect(checkScope("https://explorecourses.stanford.edu/login?redirect=x", stanford)).toEqual({
      inScope: false,
      reason: "denied-path",
    });
  });

  it("skips files that aren't web pages", () => {
    expect(checkScope("https://www.aub.edu/registrar/catalogue2026-27/ug/documents/undergraduatecombined.pdf", aub)).toEqual({
      inScope: false,
      reason: "not-a-web-page",
    });
  });
});
