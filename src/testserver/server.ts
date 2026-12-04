import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { createLogger } from "../shared/logger.js";

const log = createLogger("testserver");

/**
 * A small local website for proving things without touching real sites:
 * the shared rate limit (M2), the scaling benchmark (M8) and, from M4, the
 * failure scenarios (delays and errors on demand).
 *
 * Pages form a tree: "/" links to /page/1../page/<fanout>, and /page/n links
 * to its children n*fanout+1..n*fanout+fanout, up to `pages` pages. Every
 * request is recorded with its arrival time, so a test can check how fast the
 * crawler really hit the site.
 *
 * Failures on demand (M4), counted per path, so a URL can fail N times and
 * then work:
 *   /scenario/timeout/<id>?times=2&hangMs=15000   no answer for hangMs (longer than the crawler waits), N times
 *   /scenario/throttle/<id>?times=2&retryAfter=3  429 with Retry-After, N times
 *   /scenario/flaky/<id>?times=2&status=503        that status, N times
 *   /scenario/always-fail/<id>?status=500          that status, every time
 *   any page: ?delay=<ms>                          answers after a delay
 * After its N failures a scenario URL answers 200 with a small page.
 *
 * Redirects (Step 5a, ADR-007), to prove the browser checks every hop:
 *   /scenario/redirect/<id>?to=<url>&status=302    a redirect to `to` (path or full URL)
 *   /scenario/script-nav/<id>?to=<url>             a page whose own script navigates to `to`,
 *                                                  then shows #ready after 300 ms if it is still there
 *
 * Versions (Step 5b, ADR-008). The brief allows serving local copies and
 * editing them between crawls:
 *   /scenario/doc/<id>          a small document (site header, menu, footer, a heading,
 *                               a paragraph, a data table, a list of links)
 *   /scenario/served-time/<id>  the same document, plus the time it was served (in a script
 *                               and in the footer), and no ETag: its raw HTML differs on every
 *                               visit while its content doesn't, like AUB's pages
 *   /scenario/empty/<id>        a page with no title and no content (fails validation)
 * The tree pages and /scenario/doc send an ETag and a Last-Modified, and
 * answer 304 with no body when the crawler sends back a match
 * (If-None-Match, or If-Modified-Since when no ETag is sent).
 * Between crawls, control routes change pages:
 *   /__edit?path=/scenario/doc/a&text=...       that page's paragraph now reads `text`
 *   /__remove?path=/scenario/doc/b&status=404    that page now answers 404 (or 410; or 500 every time:
 *                                                the e2e test's error in red on the dashboard)
 *
 * Copies of real pages (Step 6, the export's document with several versions):
 *   /copies/<name>/<id>         a saved copy of a real page, from copies/<name>.html next to
 *                               this file, clearly labelled as a copy (its title, a notice, a
 *                               comment saying where it came from). Sent with an ETag and a
 *                               Last-Modified like /scenario/doc; <id> gives each run its own URL.
 *   /__replace?path=/copies/aub-admissions/x&find=...&with=...
 *                               from now on that page is served with `find` replaced by `with`
 *                               (every occurrence); replacements add up, in order. Answers 409,
 *                               and changes nothing, when `find` isn't on the page.
 * /__reset clears them, with the request log.
 */
export interface TestServerOptions {
  port?: number;
  /** Pages in the tree, "/" not counted. */
  pages?: number;
  /** Links per page. */
  fanout?: number;
  /** Added to every page response, in ms. */
  latencyMs?: number;
}

export interface RequestRecord {
  method: string;
  path: string;
  /** Arrival time, ms since the epoch. */
  at: number;
  userAgent: string | null;
  /** What the server answered (set when the answer is sent; null for a request still open or cut off). */
  status: number | null;
}

export interface TestServer {
  url: string;
  port: number;
  requests(): RequestRecord[];
  reset(): void;
  close(): Promise<void>;
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const pages = options.pages ?? 600;
  const fanout = options.fanout ?? 10;
  const latencyMs = options.latencyMs ?? 0;
  let records: RequestRecord[] = [];
  /** Requests seen per scenario path, to fail the first N. */
  let scenarioHits = new Map<string, number>();
  /** Pages edited between crawls (/__edit): path -> the new paragraph text. */
  let edits = new Map<string, string>();
  /** Pages removed between crawls (/__remove): path -> the status they answer now. */
  let removed = new Map<string, number>();
  /** When each edited page last changed, for its Last-Modified; the others changed when the server started. */
  let changedAt = new Map<string, number>();
  /** Copies edited between crawls (/__replace): path -> the replacements, in order. */
  let replacements = new Map<string, Replacement[]>();
  const copies = loadCopies();
  const startedAt = Date.now();

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      log.error("handler failed", { path: req.url, error });
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://testserver");
    const path = url.pathname;

    // Control routes: not part of the "site", not recorded.
    if (path === "/__requests") return sendJson(res, records);
    if (path === "/__reset") {
      records = [];
      scenarioHits = new Map();
      edits = new Map();
      removed = new Map();
      changedAt = new Map();
      replacements = new Map();
      return sendJson(res, { reset: true });
    }
    if (path === "/__replace") {
      const target = url.searchParams.get("path") ?? "";
      const find = url.searchParams.get("find") ?? "";
      const replacement = { find, with: url.searchParams.get("with") ?? "" };
      const current = copyHtml(target);
      if (current === null) return sendJson(res, { error: `${target} is not a copy (/copies/<name>/<id>)` }, 404);
      const matches = find === "" ? 0 : current.split(find).length - 1;
      if (matches === 0) {
        log.warn("replace: text not on the page; nothing changed", { path: target, find });
        return sendJson(res, { error: "the text to replace is not on the page", path: target, find }, 409);
      }
      replacements.set(target, [...(replacements.get(target) ?? []), replacement]);
      changedAt.set(target, Date.now());
      log.info("copy edited", { path: target, find, with: replacement.with, matches });
      return sendJson(res, { replaced: target, matches });
    }
    if (path === "/__edit") {
      const target = url.searchParams.get("path") ?? "";
      const text = url.searchParams.get("text") ?? "Edited.";
      edits.set(target, text);
      changedAt.set(target, Date.now());
      log.info("page edited", { path: target, text });
      return sendJson(res, { edited: target, text });
    }
    if (path === "/__remove") {
      const target = url.searchParams.get("path") ?? "";
      const status = Number(url.searchParams.get("status") ?? 404);
      removed.set(target, status);
      log.info("page removed", { path: target, status });
      return sendJson(res, { removed: target, status });
    }

    const record: RequestRecord = { method: req.method ?? "GET", path: url.pathname + url.search, at: Date.now(), userAgent: req.headers["user-agent"] ?? null, status: null };
    records.push(record);
    res.on("finish", () => {
      record.status = res.statusCode;
    });
    log.debug("request", { method: req.method, path: url.pathname + url.search });

    if (path === "/robots.txt") return sendText(res, 200, "User-agent: *\nDisallow: /__\nAllow: /\n");
    if (latencyMs > 0) await sleep(latencyMs);
    const delay = Number(url.searchParams.get("delay") ?? 0);
    if (delay > 0) await sleep(delay);

    if (/^\/scenario\/redirect\/[\w-]+$/.test(path)) {
      const to = url.searchParams.get("to") ?? "/";
      log.info("scenario", { kind: "redirect", path, to });
      res.writeHead(Number(url.searchParams.get("status") ?? 302), { location: to });
      res.end();
      return;
    }
    if (/^\/scenario\/script-nav\/[\w-]+$/.test(path)) {
      const to = url.searchParams.get("to") ?? "/";
      log.info("scenario", { kind: "script-nav", path, to });
      return sendHtml(res, 200, scriptNavHtml(to));
    }

    const scenario = /^\/scenario\/(timeout|throttle|flaky|always-fail)\/[\w-]+$/.exec(path);
    if (scenario) return handleScenario(scenario[1]!, path, url.searchParams, res);

    const gone = removed.get(path);
    if (gone !== undefined) return sendHtml(res, gone, pageHtml(-1, "Not found", []));
    const note = edits.get(path);

    const copy = copyHtml(path);
    if (copy !== null) return sendVersioned(req, res, path, copy);

    const doc = /^\/scenario\/(doc|served-time|empty)\/([\w-]+)$/.exec(path);
    if (doc) {
      const [, kind, id] = doc;
      if (kind === "doc") return sendVersioned(req, res, path, docHtml(id!, note));
      if (kind === "served-time") return sendHtml(res, 200, docHtml(id!, note, new Date().toISOString()));
      return sendHtml(res, 200, "<!doctype html><html><head><title></title></head><body></body></html>");
    }

    if (path === "/") return sendVersioned(req, res, path, pageHtml(0, "Test site home", childrenOf(0, pages, fanout), note));
    const match = /^\/page\/(\d+)$/.exec(path);
    if (match) {
      const n = Number(match[1]);
      if (n >= 1 && n <= pages) return sendVersioned(req, res, path, pageHtml(n, `Test page ${n}`, childrenOf(n, pages, fanout), note));
    }
    return sendHtml(res, 404, pageHtml(-1, "Not found", []));
  }

  /**
   * A page with validators: its ETag is a hash of its HTML (so an edit
   * changes it), its Last-Modified the time of its last edit. A request that
   * sends back a match gets 304 and no body.
   */
  function sendVersioned(req: IncomingMessage, res: ServerResponse, path: string, html: string): void {
    const etag = `"${createHash("sha1").update(html).digest("hex").slice(0, 16)}"`;
    const modifiedAt = changedAt.get(path) ?? startedAt;
    const lastModified = new Date(modifiedAt).toUTCString();
    const headers = { etag, "last-modified": lastModified };
    if (notModified(req, etag, modifiedAt)) {
      log.debug("not modified", { path, etag });
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" });
    res.end(html);
  }

  /** A copy's page as it is served now (its replacements applied), or null when the path isn't a known copy. */
  function copyHtml(path: string): string | null {
    const match = /^\/copies\/([\w-]+)\/[\w-]+$/.exec(path);
    const original = match ? copies.get(match[1]!) : undefined;
    if (original === undefined) return null;
    return (replacements.get(path) ?? []).reduce((html, r) => html.split(r.find).join(r.with), original);
  }

  async function handleScenario(kind: string, path: string, params: URLSearchParams, res: ServerResponse): Promise<void> {
    const hit = (scenarioHits.get(path) ?? 0) + 1;
    scenarioHits.set(path, hit);
    const times = Number(params.get("times") ?? 2);
    const failing = kind === "always-fail" || hit <= times;
    log.info("scenario", { kind, path, hit, failing });
    if (!failing) return sendHtml(res, 200, pageHtml(-1, `Scenario ${path} recovered on request ${hit}`, []));

    switch (kind) {
      case "timeout":
        // Say nothing for longer than the crawler waits; it gives up (a network timeout).
        await sleep(Number(params.get("hangMs") ?? 15_000));
        if (!res.destroyed) sendHtml(res, 200, pageHtml(-1, "Too late", []));
        return;
      case "throttle":
        res.writeHead(429, { "content-type": "text/plain", "retry-after": params.get("retryAfter") ?? "3" });
        res.end("Too Many Requests");
        return;
      default: {
        const status = Number(params.get("status") ?? (kind === "flaky" ? 503 : 500));
        sendHtml(res, status, pageHtml(-1, `Scenario ${kind} failing with ${status}`, []));
      }
    }
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://localhost:${port}`;
  log.info("listening", { url, pages, fanout, latencyMs, copies: [...copies.keys()].join(",") || "none" });

  return {
    url,
    port,
    requests: () => [...records],
    reset: () => {
      records = [];
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

interface Replacement {
  find: string;
  with: string;
}

/**
 * The saved copies of real pages: copies/<name>.html next to this file
 * (src/testserver/copies; the build copies the folder into dist/testserver).
 */
export function loadCopies(dir: URL = new URL("./copies/", import.meta.url)): Map<string, string> {
  const copies = new Map<string, string>();
  if (!existsSync(dir)) {
    log.warn("no copies folder: /copies/* answers 404", { dir: dir.pathname });
    return copies;
  }
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".html")).sort()) {
    const html = readFileSync(new URL(file, dir), "utf8");
    copies.set(file.slice(0, -".html".length), html);
    log.debug("copy loaded", { name: file, bytes: Buffer.byteLength(html) });
  }
  return copies;
}

/** A page whose script tries to go elsewhere at once, then marks itself #ready if it's still there. */
function scriptNavHtml(to: string): string {
  const target = JSON.stringify(to).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><title>Script navigation</title></head><body><p id="origin">The page before the script's navigation</p><script>location.href = ${target}; setTimeout(() => document.body.insertAdjacentHTML("beforeend", '<div id="ready">still here</div>'), 300);</script></body></html>`;
}

/**
 * HTTP's rule: If-None-Match decides when it is sent (any listed ETag
 * matches: not modified); otherwise If-Modified-Since does (not changed since
 * that time, to the second, as HTTP dates carry no milliseconds).
 */
function notModified(req: IncomingMessage, etag: string, modifiedAt: number): boolean {
  const ifNoneMatch = req.headers["if-none-match"];
  if (ifNoneMatch !== undefined) return ifNoneMatch.split(",").some((tag) => tag.trim() === etag || tag.trim() === "*");
  const ifModifiedSince = Date.parse(req.headers["if-modified-since"] ?? "");
  return !Number.isNaN(ifModifiedSince) && Math.floor(modifiedAt / 1000) * 1000 <= ifModifiedSince;
}

/**
 * A small document with the furniture cleaning has to remove (site header,
 * menu, footer) and the structure it has to keep (headings, a paragraph, a
 * data table, a list of links, one on the site and one elsewhere).
 * With `servedAt`, the time it was served goes into a script and the footer:
 * the raw HTML changes on every visit, the cleaned content doesn't.
 */
function docHtml(id: string, note: string | undefined, servedAt?: string): string {
  const time = servedAt ? `<script>var servedAt = "${servedAt}";</script>` : "";
  return `<!doctype html><html><head><title>Document ${escapeHtml(id)}</title>${time}</head><body>
<header><a href="/">Local test site</a></header>
<nav><a href="/">Home</a> <a href="/page/1">Page 1</a></nav>
<main>
<h1>Document ${escapeHtml(id)}</h1>
<p>${escapeHtml(note ?? "The first version of this document.")}</p>
<h2>Courses</h2>
<table>
<thead><tr><th>Code</th><th>Title</th><th>Credits</th></tr></thead>
<tbody><tr><td>TEST 101</td><td>Crawling politely</td><td>3</td></tr><tr><td>TEST 102</td><td>Keeping versions</td><td>3</td></tr></tbody>
</table>
<ul><li><a href="/page/1">A page on this site</a></li><li><a href="https://example.org/elsewhere">A page elsewhere</a></li></ul>
</main>
<footer>Local test site${servedAt ? `. Served at ${servedAt}` : ""}</footer>
</body></html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function childrenOf(n: number, pages: number, fanout: number): number[] {
  const first = n * fanout + 1;
  const children: number[] = [];
  for (let c = first; c < first + fanout && c <= pages; c++) children.push(c);
  return children;
}

function pageHtml(n: number, title: string, children: number[], note?: string): string {
  const links = children.map((c) => `<li><a href="/page/${c}">Page ${c}</a></li>`).join("");
  return `<!doctype html><html><head><title>${title}</title></head><body>
<h1>${title}</h1>
<p>${note === undefined ? `Synthetic page ${n} of the local test site. It exists to test the crawler, not to be read.` : escapeHtml(note)}</p>
<ul>${links}</ul>
<p><a href="/">Home</a></p>
</body></html>`;
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

function sendJson(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
