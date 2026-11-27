import { describe, expect, it } from "vitest";

import { normalizeUrl } from "./normalize.js";

describe("normalizeUrl", () => {
  it("lowercases scheme and host, resolves '..' and drops the #fragment", () => {
    expect(normalizeUrl("HTTPS://Catalog.Yale.edu/a/../b#top")).toBe("https://catalog.yale.edu/b");
  });

  it("drops the fragment Yale uses on subject links (#courseinventory)", () => {
    expect(normalizeUrl("/ycps/subjects-of-instruction/astronomy/#courseinventory", "https://catalog.yale.edu/ycps/")).toBe(
      "https://catalog.yale.edu/ycps/subjects-of-instruction/astronomy/",
    );
  });

  it("resolves relative links against the page they came from", () => {
    expect(normalizeUrl("fas.aspx", "https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/default.aspx")).toBe(
      "https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/fas.aspx",
    );
  });

  it("drops the default port and keeps a non-default one", () => {
    expect(normalizeUrl("https://catalog.yale.edu:443/ycps/")).toBe("https://catalog.yale.edu/ycps/");
    expect(normalizeUrl("http://localhost:8080/x")).toBe("http://localhost:8080/x");
  });

  it("sorts query parameters, so the same search in another order is the same URL", () => {
    const fromStanfordPage = normalizeUrl(
      "search?q=CS&view=catalog&filter-term-Winter=on&academicYear=&filter-departmentcode-CS=on&page=1&filter-coursestatus-Active=on",
      "https://explorecourses.stanford.edu/search?view=catalog&page=0&q=CS",
    );
    const sameSearchOtherOrder = normalizeUrl(
      "https://explorecourses.stanford.edu/search?view=catalog&academicYear=&page=1&q=CS&filter-departmentcode-CS=on&filter-coursestatus-Active=on&filter-term-Winter=on",
    );
    expect(fromStanfordPage).toBe(sameSearchOtherOrder);
    expect(fromStanfordPage).toBe(
      "https://explorecourses.stanford.edu/search?academicYear=&filter-coursestatus-Active=on&filter-departmentcode-CS=on&filter-term-Winter=on&page=1&q=CS&view=catalog",
    );
  });

  it("removes tracking parameters and an empty '?'", () => {
    expect(normalizeUrl("https://catalog.yale.edu/ycps/?utm_source=x&utm_campaign=y")).toBe("https://catalog.yale.edu/ycps/");
    expect(normalizeUrl("https://catalog.yale.edu/ycps/?")).toBe("https://catalog.yale.edu/ycps/");
  });

  it("lowercases the path only when asked (AUB's SharePoint ignores case)", () => {
    const url = "https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/default.aspx";
    expect(normalizeUrl(url)).toBe(url);
    expect(normalizeUrl(url, undefined, { lowercasePath: true })).toBe(
      "https://www.aub.edu/registrar/catalogue2026-27/ug/pages/default.aspx",
    );
  });

  it("upgrades http to https only when asked (Yale's menus link to http://)", () => {
    expect(normalizeUrl("http://catalog.yale.edu/ycps/")).toBe("http://catalog.yale.edu/ycps/");
    expect(normalizeUrl("http://catalog.yale.edu/ycps/", undefined, { forceHttps: true })).toBe("https://catalog.yale.edu/ycps/");
    expect(normalizeUrl("http://catalog.yale.edu:80/ycps/", undefined, { forceHttps: true })).toBe("https://catalog.yale.edu/ycps/");
  });

  it("drops credentials in the URL", () => {
    expect(normalizeUrl("https://user:secret@catalog.yale.edu/ycps/")).toBe("https://catalog.yale.edu/ycps/");
  });

  it("returns null for anything that isn't an http(s) page", () => {
    expect(normalizeUrl("mailto:registrar@example.edu")).toBeNull();
    expect(normalizeUrl("javascript:void(0)")).toBeNull();
    expect(normalizeUrl("tel:+15555550100")).toBeNull();
    expect(normalizeUrl("not a url")).toBeNull();
  });

  it("is stable: normalizing twice changes nothing", () => {
    const once = normalizeUrl("HTTPS://Catalog.Yale.edu/ycps/?b=2&a=1#x");
    expect(once).not.toBeNull();
    expect(normalizeUrl(once as string)).toBe(once);
  });
});
