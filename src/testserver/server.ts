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
      return sendJson(res, { reset: true });
    }

    records.push({ method: req.method ?? "GET", path: url.pathname + url.search, at: Date.now(), userAgent: req.headers["user-agent"] ?? null });
    log.debug("request", { method: req.method, path: url.pathname + url.search });

    if (path === "/robots.txt") return sendText(res, 200, "User-agent: *\nDisallow: /__\nAllow: /\n");
    if (latencyMs > 0) await sleep(latencyMs);

    if (path === "/") return sendHtml(res, 200, pageHtml(0, "Test site home", childrenOf(0, pages, fanout)));
    const match = /^\/page\/(\d+)$/.exec(path);
    if (match) {
      const n = Number(match[1]);
      if (n >= 1 && n <= pages) return sendHtml(res, 200, pageHtml(n, `Test page ${n}`, childrenOf(n, pages, fanout)));
    }
    return sendHtml(res, 404, pageHtml(-1, "Not found", []));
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
