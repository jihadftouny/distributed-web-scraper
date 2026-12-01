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
      return sendJson(res, { reset: true });
    }

    records.push({ method: req.method ?? "GET", path: url.pathname + url.search, at: Date.now(), userAgent: req.headers["user-agent"] ?? null });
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

    if (path === "/") return sendHtml(res, 200, pageHtml(0, "Test site home", childrenOf(0, pages, fanout)));
    const match = /^\/page\/(\d+)$/.exec(path);
    if (match) {
      const n = Number(match[1]);
      if (n >= 1 && n <= pages) return sendHtml(res, 200, pageHtml(n, `Test page ${n}`, childrenOf(n, pages, fanout)));
    }
    return sendHtml(res, 404, pageHtml(-1, "Not found", []));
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
  log.info("listening", { url, pages, fanout, latencyMs });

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

/** A page whose script tries to go elsewhere at once, then marks itself #ready if it's still there. */
function scriptNavHtml(to: string): string {
  const target = JSON.stringify(to).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><title>Script navigation</title></head><body><p id="origin">The page before the script's navigation</p><script>location.href = ${target}; setTimeout(() => document.body.insertAdjacentHTML("beforeend", '<div id="ready">still here</div>'), 300);</script></body></html>`;
}

function childrenOf(n: number, pages: number, fanout: number): number[] {
  const first = n * fanout + 1;
  const children: number[] = [];
  for (let c = first; c < first + fanout && c <= pages; c++) children.push(c);
  return children;
}

function pageHtml(n: number, title: string, children: number[]): string {
  const links = children.map((c) => `<li><a href="/page/${c}">Page ${c}</a></li>`).join("");
  return `<!doctype html><html><head><title>${title}</title></head><body>
<h1>${title}</h1>
<p>Synthetic page ${n} of the local test site. It exists to test the crawler, not to be read.</p>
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

function sendJson(res: ServerResponse, value: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
