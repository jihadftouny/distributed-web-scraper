import type { SiteConfig } from "../types.js";

/**
 * The local test site (src/testserver): used for the rate-limit proof, the
 * failure scenarios and the scaling benchmark, so none of them stress a real
 * site. Its address differs between the host (localhost) and the compose
 * network (testserver), hence a function of the base URL.
 */
export function testSite(baseUrl: string, minIntervalMs: number): SiteConfig {
  const base = new URL(baseUrl);
  return {
    id: "testsite",
    name: "Local test site",
    startUrls: [new URL("/", base).toString()],
    allowedHosts: [base.hostname],
    allowedPathPrefixes: ["/"],
    deniedPathPrefixes: ["/__"],
    skipQueryUrls: false,
    lowercasePath: false,
    forceHttps: false,
    render: "static",
    fetchTimeoutMs: 10_000,
    minIntervalMs,
    selectors: { title: "title" },
  };
}
