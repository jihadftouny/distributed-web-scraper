# Distributed Web Scraper — Phase 1

A distributed, fault-tolerant web crawler that extracts, cleans, versions and serves course-catalog data through an authenticated API and a web UI. OnRamp "AI-Enhanced Senior Track" individual assignment, Phase 1.

**Theme: how AI/CS is taught** — two classes of sites:

| Slot | Site | Why it's in |
|---|---|---|
| A (static) | [AUB catalog](https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/default.aspx) | Server-rendered catalog pages |
| B (JS-rendered) | [Stanford ExploreCourses](https://explorecourses.stanford.edu/) | Course search is a JS app |
| C (500+ paginated) | [Yale catalog](https://catalog.yale.edu/) | CourseLeaf catalog, thousands of pages |
| ext | LAU catalog | Extension site, added after the core |

Compliance is checked before any code is written: robots.txt and terms of service per site, a descriptive User-Agent with a contact address, per-domain rate limits shared across all workers. Details in `docs/report-notes.md` §7.

## Quickstart

```bash
docker compose up --build
```

One command from a clean checkout starts everything: Postgres, Redis, the API (http://localhost:3000/health), a worker and the local test site. Configuration comes from environment variables — see `.env.example` (all values have working defaults; copy to `.env` only to override).

## Scaling workers

```bash
docker compose up --build --scale worker=4
```

Workers are stateless containers sharing only the queue (Redis) and the database. Rate limits are enforced per domain across all workers through a shared token bucket in Redis, so scaling workers never means hammering a site.

## Development

```bash
npm install
npm run dev:api      # API with reload
npm run dev:worker   # worker with reload
npm run lint         # eslint
npm test             # vitest: unit tests, plus integration tests when Redis and Postgres run
npm run build        # compile TypeScript to dist/
```

## Crawl a site

```bash
docker compose up -d --build --scale worker=4      # Postgres, Redis, the test site and 4 workers
npm run crawl -- --site aub --max-pages 20 --max-depth 2 --wait
```

The command creates a crawl in Redis and queues its start URLs; the workers do the rest, and `--wait` prints progress until every URL is done or failed. Sites: `aub` (static HTML), `stanford` (headless browser), `yale` (static), `testsite` (the local test site). Each one is a settings object in `src/crawler/sites/`.

Every URL is normalized, checked against the site's scope and its robots.txt before it is queued, and against robots.txt again right before it is fetched. Every request to a site, from any worker, first takes a token from that site's bucket in Redis (one Lua script checks and takes it in one step), so the site sees at most one request per gap however many workers run. Raw pages land in the `pages_raw` table, one row per URL. `LOG_LEVEL=debug` shows every decision.

## The data: documents and versions

Each page is cleaned into documents: scripts, styles, menus, footers and ads removed, the content kept as ordered blocks (headings, paragraphs, lists, tables). A page is one document on AUB and Yale; on Stanford, one course is one document, identified by its course code. Every document is checked against a Zod schema before it is saved; an invalid one is logged and recorded in `rejections`, never saved.

On a re-crawl the saved ETag and Last-Modified are sent back, so an unchanged page can answer 304 and isn't downloaded again. Otherwise the hash of the cleaned content decides: a document gets a new row in `versions` (with its `blocks` and `links`) only when its content changed. A page that now answers 404 or 410 gets a version marked removed; nothing is ever deleted. Running a job twice adds nothing.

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

## Proofs (against the local test site, never a real one)

```bash
npm run prove:rate       # 8 concurrent fetchers stay under the shared rate limit (Redis needed)
npm run prove:kill       # docker kill a worker mid-job: nothing lost, nothing duplicated
npm run prove:failures   # timeout, 429 with Retry-After, an always-failing URL, a retry from the dead-letter queue
npm run prove:versions   # crawl, edit one page, re-crawl: version 2 for it, none for unchanged pages, a 404 marked removed
```

`prove:kill`, `prove:failures` and `prove:versions` drive the compose stack (`docker compose up -d --build` first).

## Layout

- `src/api/`: HTTP API (Fastify). Auth and endpoints arrive in M6.
- `src/worker/`: the crawl worker: takes jobs from the queue and runs `crawlOne()` on each.
- `src/queue/`: the job queue (BullMQ), the Redis frontier (the shared seen-set) and the dead-letter queue.
- `src/crawler/`: the crawler core: site settings, URL normalization, scope, robots.txt, parsing, fetching, the rate limit, retry decisions, cleaning into blocks, documents and their validation, storage (raw pages, versions), and `crawlOne()` (everything that happens to one URL).
- `src/testserver/`: the local test site, with delays and failures on demand.
- `src/cli/`: `crawl`, `dlq` and the `prove:*` commands.
- `src/shared/`: config, logger, database pool and migrations.
- `test/fixtures/`: saved real pages and robots.txt files the unit tests run on.
- `docker/browser-cache/`: where a slow connection can pre-download the worker's browser (see its README).
- `docs/decisions.md`: architecture decision records (one per main choice).
- `docs/report-notes.md`: running notes the final report is assembled from.
