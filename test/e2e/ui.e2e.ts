/// <reference lib="dom" />
import { expect, request as playwrightRequest, test, type BrowserContext, type Locator, type Page } from "playwright/test";

import { stackConfig } from "../stack/config.js";

/**
 * The web UI end to end, through the ui container (nginx, /api forwarded), in
 * a headless Chromium, on the throwaway stack. One signed-in page, in order,
 * like a person using it: the admin's dashboard and crawls, search, documents,
 * then the viewer. Runs after the proofs (playwright.config.ts), which leave
 * the AUB copy's three versions and a few dead letters behind.
 *
 * The test site's page /page/7 is made to answer 500 every time before the
 * crawls start, so an error is really there to see in red on the dashboard.
 */
const config = stackConfig();
const { adminPassword, viewerPassword } = config.credentials;
const FAILING_PATH = "/page/7";

test.describe.configure({ mode: "serial" });

let context: BrowserContext;
let page: Page;
const consoleLines: string[] = [];

const log = (message: string) => console.log(`${new Date().toISOString()} INFO  [e2e-ui] ${message}`);

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ viewport: { width: 1400, height: 1000 }, baseURL: config.urls.ui });
  page = await context.newPage();
  page.on("console", (msg) => consoleLines.push(`${msg.type()}: ${msg.text()}`));
  page.on("pageerror", (error) => consoleLines.push(`PAGE ERROR: ${error.message}`));
});

// The shared page isn't the `page` fixture, so its screenshot on failure is taken here.
// eslint-disable-next-line no-empty-pattern -- Playwright wants the fixtures argument destructured
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    const path = testInfo.outputPath("failure.png");
    await page.screenshot({ path, fullPage: true }).catch(() => {});
    await testInfo.attach("screenshot", { path, contentType: "image/png" }).catch(() => {});
    await testInfo.attach("browser console", { body: consoleLines.slice(-60).join("\n"), contentType: "text/plain" });
  }
});

test.afterAll(async () => {
  const errors = consoleLines.filter((line) => line.startsWith("PAGE ERROR"));
  log(`${consoleLines.length} browser console lines, ${errors.length} page errors`);
  await context?.close();
});

/** The dashboard card of the local test site. */
const testRow = (): Locator => page.locator(".card", { has: page.locator(".card-header", { hasText: "Local test site" }) });
const deadLetters = (): Locator => page.locator(".card", { has: page.locator(".card-header", { hasText: "Failed jobs (dead-letter queue)" }) });

async function signIn(username: string, password: string): Promise<void> {
  await page.fill("#username", username);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
}

/** Starts a crawl from the dashboard's form; returns the crawl id the success message names. */
async function startCrawlInForm(options: { pages: number; depth: number; mode: "incremental" | "full" }): Promise<string> {
  await page.selectOption("#crawl-site", "testsite");
  await page.fill("#crawl-pages", String(options.pages));
  await page.fill("#crawl-depth", String(options.depth));
  await page.selectOption("#crawl-mode", options.mode);
  const form = page.locator("form.card-body");
  await form.locator("button[type=submit]").click();
  const started = form.locator(".alert-success", { hasText: "started" });
  await expect(started).toBeVisible({ timeout: 60_000 });
  const text = await started.innerText();
  const crawlId = /Crawl (\S+) \((incremental|full)\) started/.exec(text)?.[1];
  expect(crawlId, text).toBeTruthy();
  expect(text).toContain(`(${options.mode})`);
  log(`crawl started from the form: ${text}`);
  return crawlId!;
}

// ---- signed out, the admin ------------------------------------------------------

test("signed out: / goes to /login", async () => {
  await page.goto("/");
  await page.waitForURL("**/login");
  expect(page.url()).toMatch(/\/login$/);
});

test("a wrong password: an error, still on /login", async () => {
  await signIn("admin", "wrong-password");
  await expect(page.getByText("Wrong username or password.")).toBeVisible();
  expect(page.url()).toMatch(/\/login$/);
});

test("admin signs in: the dashboard", async () => {
  await signIn("admin", adminPassword);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.locator(".navbar-text")).toContainText("admin");
});

for (const name of ["AUB Catalogue 2026-27", "Stanford ExploreCourses", "Yale University Catalog"]) {
  test(`a row for ${name}`, async () => {
    await expect(page.locator(".card-header", { hasText: name })).toHaveCount(1);
  });
}

test("the queue length and the active workers, shown once", async () => {
  await expect(page.getByText("queue length")).toHaveCount(1);
  await expect(page.getByText("active workers")).toHaveCount(1);
});

test("the admin sees the start-crawl form", async () => {
  await expect(page.getByText("Start a crawl")).toBeVisible();
});

test("the admin sees the failed-jobs list (the proofs left dead letters in it)", async () => {
  await expect(deadLetters()).toBeVisible();
  await expect(deadLetters().getByRole("button", { name: "Retry" }).first()).toBeVisible();
});

// ---- crawls on the dashboard --------------------------------------------------------

test("start a crawl in full mode: a crawl id, and the site's row shows it as full", async () => {
  const crawlId = await startCrawlInForm({ pages: 5, depth: 1, mode: "full" });
  await expect(testRow().locator(".card-header")).toContainText(`crawl ${crawlId} (full)`, { timeout: 15_000 });
});

test("start a crawl in incremental mode: a crawl id, and the site's row shows it as incremental", async () => {
  const crawlId = await startCrawlInForm({ pages: 5, depth: 1, mode: "incremental" });
  await expect(testRow().locator(".card-header")).toContainText(`crawl ${crawlId} (incremental)`, { timeout: 15_000 });
});

let failingCrawlId = "";

test("the dashboard updates by itself (polling): a crawl started elsewhere appears, no reload", async () => {
  // From now on the test site's /page/7 answers 500 every time.
  const broken = await fetch(`${config.urls.site}/__remove?path=${encodeURIComponent(FAILING_PATH)}&status=500`);
  expect(broken.ok).toBe(true);

  await page.evaluate(() => Object.assign(window, { e2eNoReload: true }));
  const polls: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/crawls?site=testsite")) polls.push(req.url());
  });

  // Started through the API, not the page: the page can only learn about it by asking again.
  const api = await playwrightRequest.newContext({ baseURL: config.urls.api });
  const login = await api.post("/auth/login", { data: { username: "admin", password: adminPassword } });
  expect(login.status()).toBe(200);
  const started = await api.post("/crawls", { data: { site: "testsite", maxPages: 25, maxDepth: 2, mode: "incremental" } });
  expect(started.status()).toBe(201);
  failingCrawlId = ((await started.json()) as { crawl: { id: string } }).crawl.id;
  await api.dispose();
  log(`crawl ${failingCrawlId} started through the API (25 pages, ${FAILING_PATH} answers 500)`);

  await expect(testRow().locator(".card-header")).toContainText(`crawl ${failingCrawlId}`, { timeout: 15_000 });
  expect(await page.evaluate(() => (window as unknown as { e2eNoReload?: boolean }).e2eNoReload)).toBe(true);
  expect(polls.length, "the row asked the API again by itself").toBeGreaterThanOrEqual(1);
});

test("errors in red on the site's row: the failing URL with its reason and attempts", async () => {
  // 4 attempts with backoff (a few seconds), then the next poll.
  await expect(testRow().locator(".card-header")).toContainText("finished", { timeout: 60_000 });
  const failedRow = testRow().locator("tbody tr", { hasText: FAILING_PATH });
  await expect(failedRow).toHaveCount(1, { timeout: 15_000 });
  for (const cell of await failedRow.locator("td").all()) await expect(cell).toHaveClass(/text-danger/);
  await expect(failedRow.locator("td").nth(1)).toHaveText("failed");
  await expect(failedRow.locator("td").nth(2)).toContainText("500");
  await expect(failedRow.locator("td").nth(2)).toContainText("4 attempts");
  await page.screenshot({ path: test.info().outputPath("dashboard-admin.png"), fullPage: true });
});

test("filter a row's URLs by result: done, all, errors", async () => {
  const select = testRow().locator("select");
  const rows = testRow().locator("tbody tr");

  await select.selectOption("done");
  await expect(rows.first()).toBeVisible();
  const doneResults = await rows.locator("td:nth-child(2)").allInnerTexts();
  expect(doneResults.length).toBeGreaterThan(1);
  expect(new Set(doneResults)).toEqual(new Set(["done"]));

  await select.selectOption("all");
  await expect.poll(async () => rows.count()).toBe(doneResults.length + 1);
  await expect(testRow().locator("td.text-danger", { hasText: FAILING_PATH })).toHaveCount(1);

  await select.selectOption("failed");
  await expect(rows).toHaveCount(1);
});

test("retry a dead letter from the dashboard: back in the queue", async () => {
  const retry = deadLetters().locator("tr", { hasText: FAILING_PATH }).getByRole("button", { name: "Retry" }).first();
  await expect(retry).toBeVisible({ timeout: 15_000 });
  await retry.click();
  await expect(deadLetters().locator(".alert-success", { hasText: "back in the queue" })).toBeVisible({ timeout: 15_000 });
});

// ---- search ---------------------------------------------------------------------------

test("search: results with the matched words highlighted", async () => {
  await page.click("a.nav-link:has-text('Search')");
  await page.fill("input[name=q]", "synthetic page");
  await page.click("form button[type=submit]");
  await expect(page.locator("li mark").first()).toBeVisible();
  await expect(page.locator("p.text-body-secondary", { hasText: "result" })).toBeVisible();
});

test("search: the site filter", async () => {
  await page.locator("form select").selectOption("testsite");
  await page.waitForURL(/site=testsite/);
  await expect(page.locator("p.text-body-secondary", { hasText: "on testsite" })).toBeVisible();
  for (const badge of await page.locator("ol li .badge").allInnerTexts()) expect(badge).toBe("testsite");
});

test("search: page 2", async () => {
  await page.locator(".pagination .page-link", { hasText: "2" }).click();
  await page.waitForURL(/page=2/);
  await expect(page.locator("p.text-body-secondary", { hasText: "page 2 of" })).toBeVisible();
  await expect(page.locator("li mark").first()).toBeVisible();
});

// ---- documents ---------------------------------------------------------------------------

test("a document's page: its title, source URL and cleaned content", async () => {
  await page.locator("li a.fs-5").first().click();
  await page.waitForURL(/\/documents\//);
  await expect(page.getByText("Version history")).toBeVisible();
  await expect(page.locator("article h1")).not.toBeEmpty();
  await expect(page.locator("article", { hasText: "Source:" }).locator("a").first()).toHaveAttribute("href", /^http:\/\/testserver:4100\//);
  expect(await page.locator("article p").count()).toBeGreaterThan(0);
});

test("the documents list: Next page continues after the last one (?after=)", async () => {
  await page.click("a.nav-link:has-text('Documents')");
  await expect(page.locator("tbody tr").first()).toBeVisible();
  const first = await page.locator("tbody tr td a").first().getAttribute("href");
  await page.getByRole("button", { name: "Next page" }).click();
  await page.waitForURL(/after=/);
  await expect.poll(async () => page.locator("tbody tr td a").first().getAttribute("href")).not.toBe(first);
});

let aubCopyId = "";

test("the AUB copy: 3 versions in its history; version 1 shown on request, its table as a table", async () => {
  const found = await page.evaluate(async () => {
    let after = "";
    for (let i = 0; i < 50; i++) {
      const res = await fetch(`/api/documents?site=testsite&limit=100${after ? `&after=${after}` : ""}`);
      const body = (await res.json()) as { items: Array<{ id: string; title: string; version: number }>; nextAfter: string | null };
      const hit = body.items.find((d) => d.title.includes("a copy of an AUB catalogue page") && d.version === 3);
      if (hit) return hit;
      if (!body.nextAfter) return null;
      after = body.nextAfter;
    }
    return null;
  });
  expect(found, "prove:aub-copy left a document at version 3").not.toBeNull();
  aubCopyId = found!.id;
  await page.goto(`/documents/${aubCopyId}`);
  await expect(page.getByText("Version 3 of 3")).toBeVisible();
  const versions = page.locator(".list-group-item");
  await expect(versions).toHaveCount(3);
  await versions.last().click(); // the oldest
  await page.waitForURL(/version=1/);
  await expect(page.getByText("Version 1 of 3")).toBeVisible();
  expect(await page.locator("article table").count()).toBeGreaterThan(0);
  await page.screenshot({ path: test.info().outputPath("document-versions.png"), fullPage: true });
});

test("the raw page, shown as text, not rendered", async () => {
  await page.getByRole("button", { name: "Show the raw page (as text)" }).click();
  const pre = page.locator("pre");
  await expect(pre).toBeVisible();
  expect((await pre.innerText()).toLowerCase()).toMatch(/<!doctype html|<html/);
});

// ---- signing out, the viewer ---------------------------------------------------------------

test("sign out: back to /login, the page the user was on forgotten", async () => {
  await page.click("button:has-text('Sign out')");
  await page.waitForURL("**/login");
  expect(await page.evaluate(() => (history.state as { usr?: unknown } | null)?.usr ?? null)).toBeNull();
});

test("the viewer signs in: no start-crawl form", async () => {
  await signIn("viewer", viewerPassword);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByText("queue length")).toBeVisible();
  await expect(page.getByText("Start a crawl")).toHaveCount(0);
});

test("the viewer: no failed-jobs list, no Retry", async () => {
  await expect(page.getByText("Failed jobs (dead-letter queue)")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
});

test("the viewer: the read-only note", async () => {
  await expect(page.getByText("Signed in as a viewer: read-only.")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("dashboard-viewer.png"), fullPage: true });
});

test("the viewer: GET /dlq is 403", async () => {
  const status = await page.evaluate(async () => (await fetch("/api/dlq")).status);
  expect(status).toBe(403);
});

test("the viewer: POST /crawls is 403", async () => {
  const status = await page.evaluate(
    async () => (await fetch("/api/crawls", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ site: "testsite", maxPages: 1 }) })).status,
  );
  expect(status).toBe(403);
});

test("a reload keeps the session (the cookie, GET /auth/me)", async () => {
  await page.reload();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  expect(page.url()).not.toMatch(/\/login$/);
});

test("a 401 while polling (the cookie gone, as when the hour runs out) sends the user to /login", async () => {
  await context.clearCookies();
  await page.waitForURL("**/login", { timeout: 15_000 });
});
