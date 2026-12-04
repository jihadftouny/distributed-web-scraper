import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cleanHtml } from "../crawler/clean.js";
import { testSite } from "../crawler/sites/testsite.js";
import { loadCopies, startTestServer, type TestServer } from "./server.js";

/**
 * The test site's copies of real pages (/copies/<name>/<id>) and the control
 * that edits them between crawls (/__replace). No Redis or Postgres needed.
 */
let server: TestServer;

beforeAll(async () => {
  server = await startTestServer({ pages: 5 });
});

afterAll(async () => {
  await server?.close();
});

const get = (path: string, headers: Record<string, string> = {}) => fetch(`${server.url}${path}`, { headers });
const replace = (params: Record<string, string>) => fetch(`${server.url}/__replace?${new URLSearchParams(params)}`);

describe("the copy of a real AUB page", () => {
  const copy = loadCopies().get("aub-admissions");

  it("is there, and labelled as a copy: its title, a notice first in its content, and a comment naming the original", () => {
    expect(copy).toBeDefined();
    expect(copy).toContain("<title>Admissions (a copy of an AUB catalogue page, on the local test site)</title>");
    expect(copy).toContain("A COPY, NOT THE ORIGINAL");
    const blocks = cleanHtml(copy!, testSite("http://localhost:4100", 0));
    expect(blocks[0]).toMatchObject({ type: "paragraph", text: expect.stringMatching(/^A copy of an AUB catalogue page \(https:\/\/www\.aub\.edu\/.*It is not aub\.edu/) });
  });

  it("cleans, under the test site's settings, into the real page's blocks: its deadlines table among them", () => {
    const blocks = cleanHtml(copy!, testSite("http://localhost:4100", 0));
    expect(blocks.length).toBeGreaterThan(200);
    const deadlines = blocks.find((b) => b.type === "table" && b.header[0] === "For Regular Admission to:");
    expect(deadlines).toMatchObject({ header: ["For Regular Admission to:", "Deadline"] });
    expect(deadlines?.type === "table" && deadlines.rows).toContainEqual(["Fall term of academic year 2027-28", "December 20, 2026"]);
  });

  it("its links point to the original pages on aub.edu (or elsewhere), never back to the test site", () => {
    const hrefs = [...copy!.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
    const content = hrefs.filter((href) => href !== "/"); // the test site's own header and menu
    expect(content.length).toBeGreaterThan(10);
    for (const href of content) expect(href).toMatch(/^(https?:|mailto:)/);
    expect(content).toContain("https://www.aub.edu/admissions/Pages/Deadlines.aspx");
  });
});

describe("/copies/<name>/<id> and /__replace", () => {
  it("serves the copy with an ETag (304 when it comes back unchanged); an unknown copy is 404", async () => {
    const first = await get("/copies/aub-admissions/t1");
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("December 20, 2026");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(first.headers.get("last-modified")).not.toBeNull();
    expect((await get("/copies/aub-admissions/t1", { "if-none-match": etag })).status).toBe(304);
    expect((await get("/copies/no-such-copy/t1")).status).toBe(404);
  });

  it("an edit changes only that page, from the next request on: new text, new ETag, 200 for the old ETag", async () => {
    const before = await get("/copies/aub-admissions/t2");
    const oldEtag = before.headers.get("etag")!;
    await before.text();

    const res = await replace({ path: "/copies/aub-admissions/t2", find: "<td>December 20, 2026</td>", with: "<td>January 10, 2027</td>" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ replaced: "/copies/aub-admissions/t2", matches: 1 });

    const after = await get("/copies/aub-admissions/t2", { "if-none-match": oldEtag });
    expect(after.status).toBe(200);
    const html = await after.text();
    expect(html).toContain("<td>January 10, 2027</td>");
    expect(html).not.toContain("December 20, 2026");
    expect(after.headers.get("etag")).not.toBe(oldEtag);
    // Another run's copy of the same page is untouched.
    expect(await (await get("/copies/aub-admissions/t3")).text()).toContain("December 20, 2026");
  });

  it("edits add up in order; a text that isn't on the page is a 409 and changes nothing; /__reset undoes them", async () => {
    const path = "/copies/aub-admissions/t4";
    await replace({ path, find: "<td>December 20, 2026</td>", with: "<td>January 10, 2027</td>" });
    await replace({ path, find: "</table><p><br>For more information about deadlines", with: "</table><p>An added paragraph.</p><p><br>For more information about deadlines" });
    const missing = await replace({ path, find: "not on the page", with: "x" });
    expect(missing.status).toBe(409);
    expect((await replace({ path: "/scenario/doc/x", find: "a", with: "b" })).status).toBe(404);

    const html = await (await get(path)).text();
    expect(html).toContain("<td>January 10, 2027</td>");
    expect(html).toContain("<p>An added paragraph.</p>");

    await fetch(`${server.url}/__reset`);
    expect(await (await get(path)).text()).toContain("<td>December 20, 2026</td>");
  });

  it("control routes aren't recorded as requests to the site", async () => {
    await fetch(`${server.url}/__reset`);
    await replace({ path: "/copies/aub-admissions/t5", find: "<td>December 20, 2026</td>", with: "<td>January 10, 2027</td>" });
    await (await get("/copies/aub-admissions/t5")).text();
    expect(server.requests().map((r) => [r.path, r.status])).toEqual([["/copies/aub-admissions/t5", 200]]);
  });
});
