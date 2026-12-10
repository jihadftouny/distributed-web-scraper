# Testing

A layered regression harness: every change is checked by the same commands on a laptop and in CI, from pure unit tests to a browser driving the whole stack. The point is to build on it: each change adds or updates a test at the right layer.

## The rule

**Every change adds or updates a test at the right layer, and nothing merges unless `npm run verify` passes.** ("Which layer" is answered in [How to add a test](#how-to-add-a-test).) CI runs the same layers on every push and pull request (below).

## The layers

| Layer | Command | What it covers | Needs | Tests | Time (this laptop) |
|---|---|---|---|---|---|
| lint | `npm run lint` (+ `ui`) | eslint on the crawler, the API, the tests and the UI | nothing | | ~4 s |
| typecheck | `npm run typecheck` | `tsc` over `src/` **and every test file** (`tsconfig.typecheck.json`; the build's `tsconfig.json` leaves tests out) | nothing | | ~2 s |
| build | `npm run build` (+ `ui`) | `dist/` and the UI's bundle | nothing | | ~5 s |
| **unit** | `npm run test:unit` | pure functions: normalization, robots.txt, scope, backoff and retry decisions, cleaning, documents and hashes, parsing saved real pages, auth, config, OpenAPI, the committed export, the export's name redaction, the harness's guards; Phase 2: the Yale course split, chunking, the model adapters against a fake, citation checks, fusion, the graph's extraction checks, the batch and re-ask paths, close match, re-ranking, the eval metrics | nothing (Postgres and Redis are pointed at a closed port) | 332 | ~2.5 s (target 30 s) |
| **ui** | `npm run test:ui` | the UI package: formatting, polling and its cleanup, the API client, content blocks, the start-crawl form | `npm --prefix ui install` once | 23 | ~1.5 s (target 30 s) |
| **integration** | `npm run test:integration` | real Postgres, Redis, BullMQ and Chromium: the document store and versioning, the queue, frontier and dead letters, the rate-limit bucket, `startCrawl`, every API route (supertest), the browser's redirect checks; Phase 2: indexing, the cache, re-indexing, retrieval filters, cited answers and a model job on a real worker (fake models), the graph's storage, updates, scope, walk, batch, re-ask and link edges | Postgres on `localhost:5432` and Redis on `localhost:6379` (`docker compose up -d db redis`), Chromium (`npx playwright install --only-shell chromium`) | 114 | ~4.5 s (target 2 min) |
| **smoke** | `npm run test:smoke` | the whole stack, alive and wired: `/health` (queue, workers), both logins, every endpoint in the OpenAPI document with no token, as viewer and as admin, `/docs`, the UI through nginx and `/api` forwarded, a 5-page crawl that finishes with done = admitted | Docker | 30 | ~2 s after the stack is up (target 2 min) |
| **e2e** | `npm run test:e2e` | Playwright in Chromium through the UI (30 checks), and the brief's behaviours through the `prove:*` commands (5) | Docker, Chromium | 35 | ~75 s after the stack is up (target 5 min) |
| e2e-full | `npm run test:e2e:full` | the same, with the proofs at the sizes `docs/usage.md` and the report quote (opt-in) | Docker, Chromium | 35 | ~75 s after the stack is up |
| **verify** | `npm run verify` | all of the above except e2e-full, in that order, stopping at the first failure, with a summary table | all of the above | 534 | ~2.6 min, the stack's build and start (~60 s) included |

The smoke and e2e layers start a **throwaway test stack** first (about a minute: the images are built from your working tree with Docker's cache) and take it down with its data at the end. `npm run verify` starts it once for both. The stack's start isn't counted in their targets.

### Running them

```bash
npm install && npm --prefix ui install        # once
docker compose up -d db redis                  # for integration (its own database and Redis db, below)
npx playwright install --only-shell chromium   # once, for the browser test and e2e

npm run verify                     # everything, the merge gate
npm run test:unit                  # seconds; run it while you work
npm run test:integration
npm run test:smoke                 # starts the test stack, runs, stops it
KEEP_STACK=1 npm run test:e2e      # ...and leaves the stack up for the next run
npm run test:stack:up              # the test stack by hand: up / status / down
npm run test:stack:down

npx vitest run --project unit src/crawler/normalize.test.ts            # one file
npx playwright test -c test/e2e/playwright.config.ts -g "search"        # some e2e tests (stack up)
npx playwright test -c test/e2e/playwright.config.ts --headed --project ui --no-deps   # watch the browser
npx playwright show-report playwright-report                            # the last e2e report
```

Every layer logs as it goes: `npm run verify` writes each layer's full output to `test-results/logs/<layer>.log`; a failed e2e test leaves a screenshot (and a trace, `npx playwright show-trace`) in `test-results/e2e/`; all of it is git-ignored. The summary table ends every run:

```
layer          result  tests       time    target
-------------  ------  ----------  ------  -------------
lint           PASS    -           3.5 s
typecheck      PASS    -           2.0 s
build          PASS    -           4.9 s
unit           PASS    225 passed  2.3 s   < 30 s (met)
ui             PASS    22 passed   1.4 s   < 30 s (met)
integration    PASS    79 passed   4.3 s   < 120 s (met)
(stack start)  PASS    -           60.3 s  not counted
smoke          PASS    26 passed   1.8 s   < 120 s (met)
e2e            PASS    35 passed   74.2 s  < 300 s (met)

PASS: lint, typecheck, build, unit, ui, integration, smoke, e2e in 2.6 min. Logs: test-results/logs/
```

(Dec 3, 2026, on the laptop, with the real stack running beside it.)

Dec 10, 2026 (Phase 2 done, `main` and `p2-report`): unit 332, ui 23, integration 114, smoke 30, e2e 35: **534**, the counts in the table above. The live-demo branch `p2-live-demo` adds 5 unit tests (337, 539 in all).

Dec 7, 2026 (Phase 2 Part A, branch `p2-part-a`): unit 266, ui 22, integration 85, smoke 26, e2e 35: **434**. The first `verify` run had one e2e failure, "filter a row's URLs by result" (it read the table before the "done" filter's refetch landed: 1 row, the failed one from the previous filter); `npm run test:e2e` alone right after passed 35 of 35. A test race in a Phase 1 UI test, untouched by Part A; left as is, to fix with a wait on the filtered rows if it shows again.

### One known flake, and how `verify` handles it

On this Windows laptop, about one vitest run in ten (seen in the integration layer) stops with `Unhandled Rejection: Error: Channel closed` (`ERR_IPC_CHANNEL_CLOSED`) although no test failed: vitest's worker pool (vitest 3.2's forks pool, tinypool 1.1) forwards a message to a test worker whose IPC channel has already closed. It isn't tied to any test: bisected on Dec 3, it happens without the browser test, without the rate-limit test, with files run one at a time, without isolation and without console interception, and it happened before this harness changed any test; the threads pool crashes outright instead. `npm run verify` reruns a command **once** when its output has exactly that signature and no failed test, logs a warning, and marks the layer `(rerun 1x: vitest IPC race)` in the table; a real failure is never rerun. Run on its own (`npm run test:integration`), just run it again. CI runs on Linux.

## Your real data is safe

The real data is the running stack's Postgres database `scraper` (the crawls, the export's source) and its Redis db 0 (the queue, the crawls, the dead letters). **No test layer writes to it or reads from it.**

| Layer | Postgres | Redis | Stack |
|---|---|---|---|
| unit | none: `DATABASE_URL` and `REDIS_URL` point at a closed port (`vitest.config.ts`), so a stray connection fails at once | none | none |
| integration | the database **`scraper_test`** (`TEST_DATABASE_URL`, default `postgres://postgres:postgres@localhost:5432/scraper_test`), dropped, re-created and migrated at the start of every run | **db 15** (`TEST_REDIS_URL`, default `redis://localhost:6379/15`), emptied at the start of every run | none |
| smoke, e2e | the test stack's own Postgres (database `scraper_test`, in tmpfs) | the test stack's own Redis (in tmpfs) | **`scraper-test`**: its own compose project, containers, network, ports and credentials |

**The throwaway stack** is `docker-compose.yml` plus `docker-compose.test.yml`, run as the compose project `scraper-test`, beside the real one (`distributed-web-scraper`, volumes `pgdata` and `redisdata`, never touched):
- its own ports, on 127.0.0.1 only: API 3100, UI 8180, test site 4200, Postgres 55432, Redis 56379 (`TEST_API_PORT`, `TEST_UI_PORT`, `TEST_SITE_PORT`, `TEST_DB_PORT`, `TEST_REDIS_PORT`);
- no volumes: Postgres and Redis live in tmpfs, so `down` leaves nothing behind;
- its own credentials, made at random each time it starts (or taken from `TEST_JWT_SECRET`, `TEST_ADMIN_PASSWORD`, `TEST_VIEWER_PASSWORD`, as CI does) and kept in `.test-stack/stack.json` (git-ignored) only while it runs. Its `env_file` is reset, so your `.env` never reaches it, and no credential is in a committed file;
- built from your working tree, so smoke and e2e test the code you're about to merge, not the images the real stack runs;
- the test harness hands the `prove:*` commands it runs an environment aimed at it (`COMPOSE_PROJECT_NAME`, `COMPOSE_FILE`, `DATABASE_URL`, `REDIS_URL`, `TEST_SERVER_HOST_URL`), so even their `docker compose` and `docker kill` calls land on the test project.

**The guards** refuse to run rather than risk it:
- integration (`test/support/services.ts`, checked in the global setup and again in every test worker): the database's name must end in `_test`, and the Redis URL must name a db other than 0. `DATABASE_URL` and `REDIS_URL` (your app settings, maybe from `.env`) are never read by it.
- smoke and e2e (`test/stack/config.ts`, checked by the stack commands and both layers' setup): the compose project can't be the real one's and must have `test` in its name; no test port may be one the real stack publishes (its defaults 3000, 8080, 4100, 5432, 6379, or whatever `PORT`, `UI_PORT`, `TEST_SERVER_HOST_PORT`, `DB_PORT`, `REDIS_PORT` say); the database name must end in `_test`.
- both guards have unit tests (`test/stack/guards.test.ts`).

**Nothing is left behind.** Each integration test deletes the rows and keys it wrote (`test/support/cleanup.ts`); the integration project's teardown fails the run and lists anything left in the data tables or the test Redis db.

## Fast by design

No test crawls "everything". Every crawl in every layer is the local test site, a handful of pages (smoke 5, the e2e crawls 5 to 25, the kill proof 20), never a real site (the brief's rule: tests run on saved HTML, never live sites) and never the scaling benchmark (`npm run bench` stays a separate, manual command). The test stack makes the proofs quick through settings, not code paths of their own:
- a **4 s job lock** with a stalled check every 1.5 s (`WORKER_LOCK_MS`, `WORKER_STALLED_CHECK_MS`; production keeps 30 s and 15 s), so a killed worker's jobs come back in about 6 s instead of about 50;
- a **loose rate limit** on the test site (one request per 20 ms, `TEST_SITE_INTERVAL_MS`) and a 1.5 s test-site timeout (`TEST_SITE_TIMEOUT_MS`), so the timeout scenarios don't wait 5 s each;
- smaller proof runs: `prove:kill --workers 2 --pages 20 --latency-ms 1200`, `prove:rate --requests 16 --gap-ms 200`. `npm run test:e2e:full` runs the sizes `docs/usage.md` quotes (4 workers, 60 pages, 24 requests; the kill's pages answer after 1.4 s rather than 1.5 s, under the test stack's 1.5 s test-site timeout).

## CI

`.github/workflows/ci.yml`, the same commands as above:
- **checks**, on every push and every pull request: lint, typecheck, build, `test:unit`, `test:integration` (Redis and Postgres service containers, `TEST_DATABASE_URL` and `TEST_REDIS_URL` as above, `REQUIRE_INTEGRATION=1` so a missing service fails instead of skipping), the UI's lint, tests and build, and every container image.
- **stack**, on pushes to `main` and on pull requests: random test credentials masked into the environment, `npm run test:stack:up` (the throwaway stack built from the commit), then smoke and the **default** e2e layer (the full UI suite and the proofs at their small sizes; `e2e:full` stays local and opt-in). On failure it uploads `test-results/` (logs, screenshots, the stack's container logs) and `playwright-report/`. The stack is always taken down.
- **ci**: the one check to require on `main`: it passes when checks passed and stack passed or was skipped.

## Requirement map

Every requirement of the brief and every rubric line, and the tests that prove it. Paths are under `src/` unless they start with `test/` or `ui/`. ✅ proved by a test · 🟡 partly (says what's missing) · ⬜ not provable by a test (said why).

### Ground rules, sites and compliance

| Requirement | Proved by |
|---|---|
| No secrets in the repository; a `.env.example` | ✅ `api/config.test.ts` (".env.example (committed): the names only, never a value for a secret"; empty secrets generated at start-up) |
| One command from a clean checkout | 🟡 CI builds every image (`docker compose build`) and the stack job starts the whole system from the same `docker-compose.yml` (with the test override), then smoke checks every container answers. A literal `docker compose up` on a clean machine with no override isn't run by a test. |
| No AI extraction; parse with conventional code | ⬜ a code-review fact, not a behaviour; the parsers' tests (`crawler/parse.test.ts`, `crawler/clean.test.ts`) run Cheerio on saved pages |
| Site A static, B JavaScript-rendered, C 500+ pages | 🟡 A and B: `crawler/parse.test.ts`, `crawler/clean.test.ts` and `crawler/documents.test.ts` on saved AUB, Yale and rendered Stanford pages; the browser path on the test site (`crawler/browser.integration.test.ts`). C's 500+ pages are the benchmark's 601 test pages and the real crawl (`npm run bench`, report notes §6): no test crawls 500 pages, on purpose (speed). |
| robots.txt honoured | ✅ `crawler/robots.test.ts` (the sites' real robots.txt files), `crawler/crawler.test.ts`, `queue/startCrawl.integration.test.ts` (a refused start URL is never queued), `crawler/browser.integration.test.ts` (a refused redirect never reaches the site) |
| Terms of service | ⬜ read by a person (report notes §7) |
| A descriptive User-Agent with a contact | 🟡 `shared/config.test.ts` (the default User-Agent); the test site records each request's User-Agent but no test asserts what it received |
| No logins, paywalls, CAPTCHAs, bot-detection bypass | ⬜ a site-selection fact (report notes §7) |

### Task 1, environment

| Requirement | Proved by |
|---|---|
| CI on every push: linter, unit tests, container builds | ✅ `.github/workflows/ci.yml` (checks job) |
| Each component in its own container; `--scale worker=4`; settings from env | ✅ the test stack runs every component in its own container; `prove:kill` scales the workers (2 by default, 4 in `test:e2e:full`); `shared/config.test.ts`, `api/config.test.ts`, `worker/settings.test.ts` |
| Unit tests: URL normalization | ✅ `crawler/normalize.test.ts` |
| Unit tests: robots.txt checks | ✅ `crawler/robots.test.ts` |
| Unit tests: change detection | ✅ `crawler/documents.test.ts` (content hash of the cleaned content), `crawler/fetcher.test.ts` (ETag / Last-Modified), `crawler/crawler.test.ts` (crawl modes); end to end in `crawler/versioning.integration.test.ts` |
| Unit tests: HTML cleaning, on saved HTML files | ✅ `crawler/clean.test.ts` on `test/fixtures/` (saved AUB, Yale, Stanford pages) |

### Task 2, scraping

| Requirement | Proved by |
|---|---|
| Plain HTTP and a headless browser, chosen per site | 🟡 `crawler/browser.integration.test.ts` (the browser path), `crawler/crawler.test.ts`, `crawler/fetcher.test.ts`; no test asserts a site's `render` setting picks the browser for Stanford and plain fetch for the others |
| An HTML parsing library, not regex | ✅ `crawler/parse.test.ts` (Cheerio on saved pages) |
| Normalized URLs; a seen-set shared by all workers | ✅ `crawler/normalize.test.ts`; `queue/redisFrontier.integration.test.ts` (six workers find one link at once: exactly one queues it) |
| Limits by domain, depth and page count | ✅ `crawler/scope.test.ts`, `crawler/frontier.test.ts`, `queue/redisFrontier.integration.test.ts`; smoke's crawl stops at its 5 pages |
| robots.txt before every fetch | ✅ as above, plus every redirect hop: `crawler/browser.integration.test.ts` |
| A per-domain rate limit shared by all workers | ✅ `crawler/ratelimit.integration.test.ts` (8 workers, one bucket); e2e `prove:rate` (the test site's own arrival times) |
| Backoff with jitter on 429, 503 and connection errors; Retry-After | ✅ `crawler/backoff.test.ts`, `crawler/retry.test.ts`, `crawler/ratelimit.integration.test.ts` (Retry-After pauses the host for every worker); e2e `prove:failures` |
| A content hash per page; skip what's unchanged | ✅ `crawler/documents.test.ts`, `crawler/documentStore.integration.test.ts`, `crawler/versioning.integration.test.ts`; e2e `prove:versions` |
| Re-crawl: only changed pages get a new version; ETag / Last-Modified, else the hash | ✅ `crawler/versioning.integration.test.ts`; e2e `prove:versions` (304, no new version; the served-time page re-downloaded, no new version) |
| Local copies edited between crawls | ✅ `testserver/server.test.ts` (`/__replace`); e2e `prove:aub-copy` (three real versions) |

### Task 3, distributed workers and fault tolerance

| Requirement | Proved by |
|---|---|
| A job queue | ✅ `queue/*.integration.test.ts` (real BullMQ); every e2e crawl |
| Separate, stateless worker containers | ✅ e2e `prove:kill` (one container killed, the others finish its jobs); smoke (`/health` lists the workers) |
| Idempotent writes: a job that runs twice changes nothing | ✅ `crawler/documentStore.integration.test.ts` (five saves of one document at once: one version), `crawler/versioning.integration.test.ts`; e2e `prove:versions` (crawl 3 adds no row), `prove:kill` (rows = distinct URLs = admitted) |
| A worker killed mid-task: picked up, nothing lost or duplicated | ✅ e2e `prove:kill` |
| A network timeout: backoff, then success or the dead-letter queue | ✅ e2e `prove:failures` (2a, 2b); `crawler/backoff.test.ts` |
| Throttling (429): backoff, Retry-After honoured | ✅ e2e `prove:failures` (3); `crawler/backoff.test.ts` |
| A URL that always fails: the dead-letter queue after N attempts, with its error | ✅ e2e `prove:failures` (4); e2e UI (a test-site page answering 500, shown in red with "4 attempts") |
| The dead-letter queue: URL, last error, attempts; admins retry | ✅ `queue/deadLetters.integration.test.ts`, `api/crawls.integration.test.ts`, smoke (`/dlq` and its retry are admin-only), e2e `prove:failures` (DLQ retry) and the UI's Retry button |
| The scaling benchmark (1, 2, 4 workers, a chart, where the speedup stops) | 🟡 `bench/results.test.ts` (the arithmetic, the CSV, the chart); the benchmark itself is `npm run bench`, kept out of every test layer on purpose (minutes long) |
| Bonus: autoscaling on queue length | ⬜ not built |

### Task 4, data

| Requirement | Proved by |
|---|---|
| Raw HTML, status code and fetch time stored | ✅ `crawler/documentStore.integration.test.ts` (PgPageStore), `api/documents.integration.test.ts` (`/pages/:id/raw`); smoke; e2e (the raw page as text) |
| Cleaning keeps title, headings, paragraphs, lists, tables as blocks; removes scripts, styles, menus, footers, ads | ✅ `crawler/clean.test.ts` |
| Every document validated; invalid ones rejected with a logged reason | ✅ `crawler/documents.test.ts` (validateDocument), `crawler/versioning.integration.test.ts` (an invalid page: one rejection row, never saved); e2e `prove:versions` |
| A document's fields (ID, URL, site, title, blocks, hash, crawl time, version) and site-specific fields | ✅ `crawler/documents.test.ts` (Stanford's course code), `export/committed.test.ts` (every exported document) |
| One extra content type: tables as rows and columns | ✅ `crawler/clean.test.ts`, `export/committed.test.ts`, `ui/src/components/Blocks.test.tsx`; e2e (the AUB copy's table shown as a table) |
| Versioning: new version on change, old ones kept, disappeared pages marked removed | ✅ `crawler/documentStore.integration.test.ts`, `crawler/versioning.integration.test.ts`; e2e `prove:versions`, `prove:aub-copy` and the UI's version picker |
| Links stored per page (source, target, text) | ✅ `crawler/documentStore.integration.test.ts`, `export/committed.test.ts` |

### Task 5, API

| Requirement | Proved by |
|---|---|
| OpenAPI / Swagger | ✅ `api/openapi.test.ts`; smoke (`/docs`, `/openapi.json` on the running stack) |
| Authentication on every endpoint but health; admin and viewer; admins can call everything | ✅ `api/auth.test.ts`, `api/auth.integration.test.ts` (every endpoint against its documented role); smoke (the same matrix on the running stack, through every endpoint in the live document) |
| The endpoints (crawls, raw pages, documents filterable and paginated, versions, search, dead letters and retry, health) | ✅ `api/crawls.integration.test.ts`, `api/documents.integration.test.ts`, `api/search.integration.test.ts`; smoke |
| Start a crawl, full or incremental | ✅ `api/crawls.integration.test.ts`, `queue/startCrawl.integration.test.ts`, `crawler/crawler.test.ts`; e2e (one crawl of each mode from the UI) |
| Search on a real full-text index (not `LIKE`), highlighted snippets | ✅ `api/search.integration.test.ts` (`EXPLAIN` shows the GIN index), `api/queries/search.test.ts` (snippets as safe HTML); e2e (`<mark>` in the results) |
| Health: queue length and active workers | ✅ `api/crawls.integration.test.ts`, `queue/queueStatus.integration.test.ts`; smoke |

### Task 6, UI

| Requirement | Proved by |
|---|---|
| Login, with admin and viewer views | ✅ e2e (both logins, a wrong password, the viewer's read-only view and its 403s, sign out, reload, a 401 while polling) |
| Dashboard: progress, queue length, active workers, errors, updating live | ✅ e2e (a crawl started through the API appears with no reload; errors in red with their reason; filter by result); `ui/src/polling.test.ts` |
| Admins start crawls and retry failed jobs | ✅ e2e (a crawl of each mode, a dead-letter retry); `ui/src/pages/dashboard/StartCrawlForm.test.tsx` |
| Search with snippets and a site filter | ✅ e2e (snippets, the site filter, page 2) |
| Document page: cleaned content, source URL, version history | ✅ e2e (a document's page; the AUB copy's 3 versions, version 1 on request; the raw page as text) |

### Deliverables and rubric

| Line | Proved by |
|---|---|
| CI passing | ✅ the workflow above |
| README: setup, scaling workers | ⬜ documentation |
| Sample export: 100+ cleaned documents per site, one with several versions | ✅ `export/committed.test.ts` (the committed files), `export/export.test.ts`, `export/export.integration.test.ts` |
| No instructor's name and no email address in the Stanford export (Stanford's terms restrict republishing; Dec 4) | ✅ `export/redact.test.ts` (both forms, no role, several instructors, two meetings on a line, names and emails in descriptions and notes, never a bare word, unchanged when no names), `export/committed.test.ts` (the committed file). The saved Stanford page (`test/fixtures/stanford-search-cs.rendered.html`) carries placeholder names ("Instructor, A. (PI)") |
| Report and video | ⬜ documents |
| Distributed workers and fault tolerance (25) | ✅ e2e `prove:kill`, `prove:failures`; the DLQ tests above |
| Scraping module (20): static and JS pages, shared per-domain rate limit, robots.txt, backoff, re-crawls of changed pages only | ✅ / 🟡 as in Task 2 (the per-site `render` choice isn't asserted) |
| Data processing and storage (15) | ✅ as in Task 4 |
| Environment and CI (10): history, CI, one-command start, tests | ✅ CI and tests; 🟡 the one-command start (above) |
| API (10) | ✅ as in Task 5 |
| Web UI (5) | ✅ as in Task 6 |

### Gaps, honestly

- **The real sites are never crawled by a test** (the brief's rule, and the owner's): AUB's, Yale's and Stanford's selectors are tested on saved pages, so if a site changes its markup, no test notices until a real crawl does.
- **Stanford's real browser wait** (its footer appearing after the reload script) is tested only on a saved rendered page and on the test site's script page.
- **No test asserts each site's `render` setting** (browser for Stanford, plain for the others).
- **No test asserts the User-Agent the sites receive**, though the test site records it.
- **A literal `docker compose up` from a clean checkout** isn't run by a test; CI builds every image and starts the same compose file with the test override.
- **The 500+ page site and the scaling benchmark** are shown by `npm run bench` and real crawls, not a test layer (too slow).
- **Autoscaling** (the bonus) isn't built.

## How to add a test

**Which layer:**

| You changed | Add or update | Name it |
|---|---|---|
| A pure function (normalization, scope, parsing, cleaning, hashes, retry decisions, formatting, config) | a **unit** test next to it | `src/<area>/<file>.test.ts` |
| A UI component, hook or the API client | a **ui** test | `ui/src/<file>.test.ts(x)` |
| SQL, a migration, the queue, Redis scripts, an API route, the browser | an **integration** test | `src/<area>/<file>.integration.test.ts` |
| A new endpoint | its integration test, **and** a line in smoke's `INPUTS` (`test/smoke/stack.smoke.test.ts`): smoke fails on an endpoint it has no input for | |
| How containers fit together (compose, nginx, the API's start-up, health) | a **smoke** check | `test/smoke/*.smoke.test.ts` |
| Anything a person does in the UI, or a behaviour that needs the workers (failures, versions, killing a worker) | an **e2e** test or a `prove:*` step | `test/e2e/*.e2e.ts` |
| A bug | a test that fails before the fix, at the lowest layer that can show it | |

Prefer the lowest layer that can show the behaviour: a unit test runs in milliseconds, an e2e test in seconds and needs the whole stack.

**Fixtures and helpers:**
- Saved real pages and robots.txt files: `test/fixtures/` (the brief: tests on saved HTML, never live sites). Add a page there and read it with `readFileSync`; never fetch a real site from a test.
- The local test site (`src/testserver/server.ts`): `startTestServer()` in-process for integration tests, the `testserver` container in the stack. It fails on demand (`/scenario/timeout|throttle|flaky|always-fail/...`), edits pages between crawls (`/__edit`, `/__remove?path=...&status=404|500`, `/__replace`) and records every request (`/__requests`).
- The API with real services: `createTestApi()` (`test/support/api.ts`): the real Express app, a queue of its own, test accounts, `token(role)`, `newSite()`.
- Services: import `DATABASE_URL`, `REDIS_URL` and the `*Available()` probes from `test/support/services.ts`, never from `process.env`. Skip with `describe.skipIf(!available)`; CI and `verify` set `REQUIRE_INTEGRATION=1`, so a missing service fails there.
- e2e: credentials and URLs from `stackConfig()` (`test/stack/config.ts`); a proof is `prove("<file>", args)` plus `expectPass()` (`test/e2e/proofs.e2e.ts`).

**Clean up what you write.** An integration test writes under a site of its own (`test-<random>`, or `api.newSite()`) or a URL prefix of its own, and deletes it in `afterAll` with `test/support/cleanup.ts` (`deleteSiteRows`, `deleteRowsUnder`, `deleteCrawlKeys`, `deleteKeysUnder`). The integration teardown fails the run and lists anything left.

**Keep it fast.** A handful of pages, the local test site only, no sleeps where a poll will do (`expect.poll`, `waitFor`), and short timings from settings, not from code paths of their own. If a check can only be slow, put it behind `E2E_FULL=1` (`npm run test:e2e:full`).

**Log.** Tests and harness scripts log each step in the project's log style (`createLogger`, or a `<time> INFO [scope] message key=value` line), so a failed run can be read from its log.
