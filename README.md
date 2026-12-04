# Distributed Web Scraper — Phase 1

A distributed, fault-tolerant web crawler that extracts, cleans, versions and serves course-catalog data through an authenticated API and a web UI. OnRamp "AI-Enhanced Senior Track" individual assignment, Phase 1.

**The Phase 1 report:** [`docs/report/`](docs/report/): [PDF](docs/report/report.pdf) · [HTML](docs/report/report.html) · [Markdown](docs/report/report.md)

**Theme: how AI/CS is taught** — two classes of sites:

| Slot | Site | Why it's in |
|---|---|---|
| A (static) | [AUB catalog](https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/default.aspx) | Server-rendered catalog pages |
| B (JS-rendered) | [Stanford ExploreCourses](https://explorecourses.stanford.edu/) | Course search is a JS app |
| C (500+ paginated) | [Yale catalog](https://catalog.yale.edu/) | CourseLeaf catalog, thousands of pages |
| next | LAU catalog | Not in Phase 1: the first site to add next (report §6.7) |

Compliance is checked before any code is written: robots.txt and terms of service per site, a descriptive User-Agent with a contact address, per-domain rate limits shared across all workers. Details in `docs/report-notes.md` §7.

## Quickstart

```bash
docker compose up --build
```

One command from a clean checkout starts everything: Postgres, Redis, the API (http://localhost:3000/health, Swagger at http://localhost:3000/docs), a worker, the local test site and the web UI (**http://localhost:8080**). Configuration comes from environment variables — see `.env.example` (every value has a working default; copy it to `.env` only to override).

**No secret is in the repository** (ADR-019). `.env.example` lists the API's token secret and the two passwords with empty values, so with no `.env` the API makes its own at start-up: a random token secret (never logged) and two random passwords, printed once in its log. They change at every start. To sign in, read them from the log, or choose your own in `.env` (git-ignored; a value set there always wins):

```bash
docker compose logs api | grep password    # "admin password (generated, ...): ..." and the viewer's
```

## Scaling workers

```bash
docker compose up --build --scale worker=4
```

Workers are stateless containers sharing only the queue (Redis) and the database. Rate limits are enforced per domain across all workers through a shared token bucket in Redis, so scaling workers never means hammering a site.

## Development

```bash
npm install
cp .env.example .env # once: dev:api reads .env (set the secret and passwords there, or leave them empty: generated, printed at start)
npm run dev:api      # API with reload
npm run dev:worker   # worker with reload
npm run lint         # eslint
npm run typecheck    # tsc over the code and every test file
npm run build        # compile TypeScript to dist/
```

## Tests

A layered regression harness, one command per layer; **`docs/testing.md`** has what each covers, how long it takes, the requirement map (every line of the brief and the rubric, and the test that proves it) and how to add a test.

```bash
npm run test:unit          # pure tests, no services (seconds)
npm run test:ui            # the UI package's tests
npm run test:integration   # real Postgres, Redis and Chromium, on a database and Redis db of their own
npm run test:smoke         # a throwaway stack: health, logins, every endpoint by role, a tiny crawl
npm run test:e2e           # Playwright through the UI, and the prove:* commands as steps
npm run verify             # all of them in order, stopping at the first failure: the merge gate
```

**Your real data is never touched by a test.** Integration tests use the database `scraper_test` and Redis db 15; smoke and e2e build and start a separate compose project (`scraper-test`: its own containers, ports, credentials, and data in tmpfs) beside the real stack, and take it down afterwards (`KEEP_STACK=1` keeps it). Guards refuse to run against the real database, Redis db or stack.

### Contributing

- **Every change adds or updates a test at the right layer** (`docs/testing.md`, "How to add a test").
- **Nothing merges unless `npm run verify` passes.** CI runs the same layers: lint, typecheck, build, unit, integration and the UI on every push; smoke and e2e on the throwaway stack for `main` and pull requests.

## Crawl a site

```bash
docker compose up -d --build --scale worker=4      # Postgres, Redis, the test site and 4 workers
npm run crawl -- --site aub --max-pages 20 --max-depth 2 --wait
```

The command creates a crawl in Redis and queues its start URLs; the workers do the rest, and `--wait` prints progress until every URL is done or failed. `--mode full` downloads every page again; the default, `--mode incremental`, sends back each page's saved ETag and Last-Modified so an unchanged page can answer 304 (ADR-018). Either way a document gets a new version only when its cleaned content changed. Sites: `aub` (static HTML), `stanford` (headless browser), `yale` (static), `testsite` (the local test site). Each one is a settings object in `src/crawler/sites/`.

Every URL is normalized, checked against the site's scope and its robots.txt before it is queued, and against robots.txt again right before it is fetched. Every request to a site, from any worker, first takes a token from that site's bucket in Redis (one Lua script checks and takes it in one step), so the site sees at most one request per gap however many workers run. Raw pages land in the `pages_raw` table, one row per URL. `LOG_LEVEL=debug` shows every decision.

## The data: documents and versions

Each page is cleaned into documents: scripts, styles, menus, footers and ads removed, the content kept as ordered blocks (headings, paragraphs, lists, tables). A page is one document on AUB and Yale; on Stanford, one course is one document, identified by its course code. Every document is checked against a Zod schema before it is saved; an invalid one is logged and recorded in `rejections`, never saved.

On a re-crawl the saved ETag and Last-Modified are sent back, so an unchanged page can answer 304 and isn't downloaded again. Otherwise the hash of the cleaned content decides: a document gets a new row in `versions` (with its `blocks` and `links`) only when its content changed. A page that now answers 404 or 410 gets a version marked removed; nothing is ever deleted. Running a job twice adds nothing.

**The sample data export** (`export/`, committed): one JSON Lines file per site, each line one cleaned document at its latest version (id, URL, site, title, blocks, content hash, crawl time, version, course code, links), the document with the most content changes with all its versions (`several-versions.json`: a copy of a real AUB page, below), and a README with the counts, the command and what changed in each version. Read-only; Postgres must be up.

```bash
npm run export                      # export/aub.jsonl, stanford.jsonl, yale.jsonl, several-versions.json, README.md
npm run export -- --limit 120       # the first 120 documents per site only
```

One process, no workers (to try a site's settings):

```bash
docker compose up -d db redis
npx playwright install --only-shell chromium         # once: the headless browser for Stanford
npm run crawl -- --site yale --max-pages 5 --local --dry-run   # --dry-run: pages are logged, not saved
```

## When things fail

- **Retries:** network errors, timeouts, 429 and 5xx are retried with exponential backoff and jitter (about 1 s, 2 s, 4 s), or after the site's `Retry-After` if that is longer; a `Retry-After` also pauses that site for every worker. 4 attempts in all.
- **A dead worker:** each job holds a 30 s lock that its worker renews; if the worker dies, another worker takes the job back once the lock runs out. Writes are idempotent (one row per URL), so a job that runs twice changes nothing.
- **Dead-letter queue:** a job that runs out of attempts, or fails in a way that isn't worth retrying, stays in the failed list with its URL, last error and attempt count.

```bash
npm run dlq -- list                 # what failed, and why
npm run dlq -- retry <jobId>        # send one back to the queue (fresh attempts)
npm run dlq -- retry --all          # all of them
```

## The web UI

Open **http://localhost:8080** after `docker compose up --build` and sign in with one of the two accounts. The passwords are the ones in your `.env` (`ADMIN_PASSWORD`, `VIEWER_PASSWORD`) or, if you didn't set them, the ones the API printed at start-up (`docker compose logs api | grep password`; new ones at every start). The login page says so too.

| Account | Sees |
|---|---|
| `admin` | everything a viewer sees, plus the start-crawl form (site, page limit, depth, incremental or full) and the failed jobs with a Retry button each |
| `viewer` | read-only |

- **Dashboard:** one row per site with its latest crawl's progress (done and failed out of admitted) and its URLs filtered by result, errors in red with their reason; the queue length and active workers once. It asks the API again every 5 seconds.
- **Search:** keyword search with a site filter and page numbers; the matched words are highlighted.
- **Documents:** every document, 20 at a time ("Next page"); a document shows its cleaned content (tables as tables), its source URL, its version history (pick a version to see it) and, on request, the raw page as text.

React (built with Vite) and Bootstrap, in its own container: nginx serves the built pages and forwards `/api/*` to the API with `/api` stripped, so the browser sees one address and the login cookie goes with every call (ADR-015 to ADR-017). The browser console logs every API call with its status and time; `docker compose logs ui` shows every request nginx served. The session lasts an hour; after that any call answers 401 and the UI goes back to the login page.

Working on the UI (its own package in `ui/`, with the API running on :3000, from compose or `npm run dev:api`):

```bash
cd ui
npm install
npm run dev     # http://localhost:5173, /api/* forwarded to localhost:3000 like nginx does
npm run lint
npm test        # vitest: formatting, polling and its cleanup, the API client, the content blocks
npm run build   # type-check, then dist/
```

## The API: log in and call it

Express, documented with OpenAPI: **http://localhost:3000/docs** (Swagger UI) and `/openapi.json`. Every endpoint except `/health` and login needs a token. Two accounts are made at start-up from the settings (`ADMIN_USERNAME`/`ADMIN_PASSWORD`, `VIEWER_USERNAME`/`VIEWER_PASSWORD`; an empty password is generated and printed once in the API's log, ADR-019); passwords are kept only as bcrypt hashes.

`POST /auth/login` returns a JWT that lasts an hour and also sets it in an HttpOnly, SameSite=Strict cookie. A browser (and Swagger: run login once with "Try it out") sends the cookie by itself; scripts send the returned token as a Bearer token (Swagger's Authorize button). No token, or an expired one: 401. A viewer on an admin endpoint: 403.

```bash
# The passwords: your .env's, or the ones in `docker compose logs api | grep password`
VIEWER_PASSWORD='...'; ADMIN_PASSWORD='...'

# The browser way: a cookie jar
curl -c cookies.txt -H 'Content-Type: application/json' \
     -d "{\"username\":\"viewer\",\"password\":\"$VIEWER_PASSWORD\"}" http://localhost:3000/auth/login
curl -b cookies.txt 'http://localhost:3000/search?q=machine+learning&site=aub'

# The script way: the token from the login answer
TOKEN=$(curl -s -H 'Content-Type: application/json' \
     -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASSWORD\"}" http://localhost:3000/auth/login | jq -r .token)
curl --oauth2-bearer "$TOKEN" -H 'Content-Type: application/json' -d '{"site":"aub","maxPages":20}' http://localhost:3000/crawls
```

| Method | Path | Role | What it does |
|---|---|---|---|
| GET | `/health` | public | Postgres and Redis reachable, queue length, the workers connected (503 when degraded) |
| POST | `/auth/login` | public | Sign in: the token, and the cookie |
| GET | `/auth/me` | viewer | Who is signed in, and until when |
| POST | `/auth/logout` | viewer | Clears the cookie |
| GET | `/sites` | viewer | The sites the crawler knows: id, name, static or browser (the UI's dashboard rows and start-crawl form) |
| GET | `/crawls` | viewer | Recent crawls, newest first, with progress (`?site=aub&limit=1`: that site's latest) |
| POST | `/crawls` | admin | Start a crawl: `{"site": "aub", "maxPages": 20, "maxDepth": 2, "mode": "incremental"}` (`mode`: `incremental`, the default, or `full`; the same code as `npm run crawl`) |
| GET | `/crawls/:id` | viewer | A crawl's progress and its URLs by result (`?result=failed` by default, with each one's last error; `done`, `pending`, `all`) |
| GET | `/pages/:id/raw` | viewer | A raw page: its HTML and fetch details (as JSON) |
| GET | `/documents` | viewer | Cleaned documents at their latest version, `?site=`, `?removed=true\|false` |
| GET | `/documents/:id` | viewer | One document: its blocks, links, source URL and raw page id (`?version=2` for an older one) |
| GET | `/documents/:id/versions` | viewer | Its version history, newest first |
| GET | `/search?q=` | viewer | Full-text search with highlighted snippets, `?site=` (web-search syntax: `"a phrase"`, `or`, `-excluded`) |
| GET | `/dlq` | admin | Failed jobs: URL, last error, attempts (`?crawlId=`) |
| POST | `/dlq/:id/retry` | admin | Send one back to the queue with fresh attempts (the same code as `npm run dlq -- retry`) |

An admin can call every viewer endpoint too. **Paging:** `/documents` continues after the last document seen: pass the answer's `nextAfter` as `?after=` (`nextAfter` is null on the last page). `/search` uses page numbers, `?page=2&limit=20`, with the `total`. A document's `id` is its site and document key, base64url-encoded: use it as the lists return it.

## Proofs (against the local test site, never a real one)

```bash
npm run prove:rate       # 8 concurrent fetchers stay under the shared rate limit (Redis needed)
npm run prove:kill       # docker kill a worker mid-job: nothing lost, nothing duplicated
npm run prove:failures   # timeout, 429 with Retry-After, an always-failing URL, a retry from the dead-letter queue
npm run prove:versions   # crawl, edit one page, re-crawl: version 2 for it, none for unchanged pages, a 404 marked removed
npm run prove:aub-copy   # a copy of a real AUB page, crawled 3 times with a real edit between crawls: 3 versions
```

`prove:kill`, `prove:failures`, `prove:versions` and `prove:aub-copy` drive the compose stack (`docker compose up -d --build` first).

**A document with several real versions.** The real catalogs didn't change between our crawls, so the test site serves a copy of a real AUB page, the undergraduate admissions page with its deadlines table (`src/testserver/copies/aub-admissions.html`, saved Dec 2, 2026). It is labelled as a copy in its title and first paragraph, lives at the test site's address (`/copies/aub-admissions/<run>`, site `testsite`), and its links still point to aub.edu. `prove:aub-copy` crawls it three times through the queue and the workers and edits it on the test server between crawls (`/__replace`): one deadline changes, then a paragraph is added. Each crawl makes a new version with its blocks (the table included) and links; `npm run export` then picks it for `several-versions.json`.

## The scaling benchmark (the local test site only)

```bash
npm run bench                          # 601 test pages with 1, 2 and 4 workers, twice, at the configured rate limit and a looser one
npm run bench -- --repeats 3 --latency-ms 1500 --loose-interval-ms 0   # other settings; 0 skips the looser limit
npm run bench -- --chart-only          # redraw the chart from the CSV
```

It drives the compose stack (`docker compose up -d` first, nothing else crawling): it restarts the test site with a delay before every page, scales the workers for each run, starts a new crawl and waits until every page is done or failed, then writes `docs/benchmark/runs.csv` and `docs/benchmark/scaling.svg`. Each run records the wall time, pages per minute, how the jobs split across the workers, how long each job held its worker slot, and what the site itself received. At the end the test site and the workers go back to how it found them. The results and what they mean: `docs/report-notes.md` §6.

## Layout

- `ui/`: the web UI, its own package: `src/api.ts` the API client, `src/auth.tsx` who's signed in, `src/hooks.ts` and `src/polling.ts` loading and polling, `src/pages/` the pages; `Dockerfile` and `nginx.conf` its container.
- `src/api/`: the HTTP API (Express): `app.ts` wires the routes (`routes/`), `auth.ts` the logins and roles, `schemas.ts` every input and output in Zod, `openapi.ts` the document built from them, `queries/` the SQL behind documents and search.
- `src/worker/`: the crawl worker: takes jobs from the queue and runs `crawlOne()` on each.
- `src/queue/`: the job queue (BullMQ), the Redis frontier (the shared seen-set), the dead-letter queue, `startCrawl()` (shared by the CLI and the API) and the queue's status (length, workers).
- `src/crawler/`: the crawler core: site settings, URL normalization, scope, robots.txt, parsing, fetching, the rate limit, retry decisions, cleaning into blocks, documents and their validation, storage (raw pages, versions), and `crawlOne()` (everything that happens to one URL).
- `src/testserver/`: the local test site, with delays and failures on demand, and `copies/`: saved copies of real pages it serves, labelled as copies (the build copies them into `dist/`).
- `src/cli/`: `crawl`, `dlq`, `export`, `bench` and the `prove:*` commands.
- `src/bench/`: the scaling benchmark's arithmetic (the site's request log, the CSV, the means) and its chart (a plain SVG).
- `src/export/`: the sample data export (reads the documents and their versions, writes `export/`).
- `export/`: the sample data export itself.
- `src/shared/`: config, logger, database pool and migrations.
- `docker/browser-cache/`: where a slow connection can pre-download the worker's browser (see its README).
- `test/`: the test harness: `support/` (the integration tests' services, guard and clean-up), `stack/` (the throwaway test stack and its guard), `smoke/`, `e2e/` (Playwright), `run.ts` (the layers and `verify`), `fixtures/` (saved real pages). `docker-compose.test.yml`: the test stack's override.
- `docs/testing.md`: the test layers, how to run them, the requirement map, how to add a test.
- `docs/decisions.md`: architecture decision records (one per main choice).
- `docs/report/`: **the Phase 1 report**, in three formats with the same content: `report.pdf`, `report.html` (open it in a browser) and `report.md` (readable here on GitHub).
- `docs/report-notes.md`: running notes the final report is assembled from.
- `docs/benchmark/`: the scaling benchmark's runs (`runs.csv`) and chart (`scaling.svg`).
