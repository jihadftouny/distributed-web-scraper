import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiError, apiFetch, errorText, query, setUnauthorizedHandler } from "./api";

/** The API client against a stubbed fetch: the address, the logging, and what a 401 does. */
describe("the API client", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const answer = (status: number, body: unknown) =>
    fetchMock.mockResolvedValueOnce(new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    for (const level of ["debug", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(() => {
    fetchMock.mockReset();
    setUnauthorizedHandler(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("calls /api/<path> on the page's own address and logs method, path, status and time", async () => {
    answer(200, { items: [] });
    await expect(api.sites()).resolves.toEqual({ items: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/sites", expect.objectContaining({ method: "GET", credentials: "same-origin" }));
    expect(console.info).toHaveBeenCalledWith(expect.stringMatching(/INFO {2}\[api\] request method=GET path=\/sites status=200 ms=\d+$/));
  });

  it("a 401 on any call ends the session (the handler runs); on login it is only a wrong password", async () => {
    const signedOut = vi.fn();
    setUnauthorizedHandler(signedOut);

    answer(401, { error: "the session has expired: sign in again" });
    await expect(api.deadLetters()).rejects.toMatchObject({ status: 401, message: "the session has expired: sign in again" });
    expect(signedOut).toHaveBeenCalledTimes(1);

    answer(401, { error: "wrong username or password" });
    await expect(api.login("admin", "nope")).rejects.toBeInstanceOf(ApiError);
    expect(signedOut).toHaveBeenCalledTimes(1);
  });

  it("a 400 names each wrong field; GET /health's 503 is still an answer", async () => {
    answer(400, { error: "invalid body", issues: [{ path: "maxPages", message: "Number must be greater than or equal to 1" }] });
    await expect(api.startCrawl({ site: "aub", maxPages: 0, maxDepth: 2, mode: "incremental" })).rejects.toThrow("invalid body: maxPages: Number must be greater than or equal to 1");

    answer(503, { status: "degraded", checks: { postgres: "down", redis: "ok" }, queue: null });
    await expect(api.health()).resolves.toMatchObject({ status: "degraded" });
  });

  it("starting a crawl sends the chosen mode in the JSON body (ADR-018)", async () => {
    answer(201, { crawl: { id: "c1", mode: "full" }, queued: 1, refused: [] });
    await expect(api.startCrawl({ site: "testsite", maxPages: 5, maxDepth: 0, mode: "full" })).resolves.toMatchObject({ crawl: { mode: "full" } });
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe("/api/crawls");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(init?.body))).toEqual({ site: "testsite", maxPages: 5, maxDepth: 0, mode: "full" });
  });

  it("no answer at all is an ApiError with status 0; a cancelled call is not logged as a failure", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(apiFetch("/crawls")).rejects.toMatchObject({ status: 0 });
    expect(console.error).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();
    fetchMock.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    await expect(apiFetch("/crawls", { signal: controller.signal })).rejects.toThrow("aborted");
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("query() leaves out what isn't set; errorText() falls back to the status", () => {
    expect(query({ site: "aub", after: undefined, q: "", limit: 20 })).toBe("?site=aub&limit=20");
    expect(query({})).toBe("");
    expect(errorText(null, 502)).toBe("HTTP 502");
  });
});
