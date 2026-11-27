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

One command from a clean checkout starts everything: Postgres, Redis, the API (http://localhost:3000/health) and a worker. Configuration comes from environment variables — see `.env.example` (all values have working defaults; copy to `.env` only to override).

## Scaling workers

```bash
docker compose up --build --scale worker=4
```

Workers are stateless containers sharing only the queue (Redis) and the database. Rate limits are enforced per domain across all workers through a shared token bucket, so scaling workers never means hammering a site.

## Development

```bash
npm install
npm run dev:api      # API with reload
npm run dev:worker   # worker with reload
npm run lint         # eslint
npm test             # vitest unit tests
npm run build        # compile TypeScript to dist/
```

## Crawl one site from the command line (M1, single process)

```bash
docker compose up -d db                      # Postgres only, published on 127.0.0.1:5432
npx playwright install --only-shell chromium # once: the headless browser for Stanford
npm run crawl -- --site aub --max-pages 20 --max-depth 2
npm run crawl -- --site yale --max-pages 5 --dry-run   # no database: pages are logged, not saved
```

Sites: `aub` (static HTML), `stanford` (headless browser), `yale` (static, 500+ pages). Each one is a settings object in `src/crawler/sites/`. Every URL is normalized, checked against the site's scope and its robots.txt before it is queued, and checked against robots.txt again right before it is fetched. Raw pages land in the `pages_raw` table, one row per URL. `LOG_LEVEL=debug` shows every decision.

M1 keeps a simple per-process gap between requests to a site (1 s, 2 s for Stanford). It is a placeholder: M2 replaces it with a token bucket in Redis shared by all workers.

## Layout

- `src/api/` — HTTP API (Fastify). Auth + endpoints arrive in M6.
- `src/worker/` — crawl worker. Queue wiring arrives in M3.
- `src/crawler/` — the crawler core: site settings, URL normalization, scope, robots.txt, parsing, the frontier, fetching, storage, and `crawlOne()` (everything that happens to one URL).
- `src/cli/` — the `npm run crawl` command (single process, M1).
- `src/shared/` — config, logger, database pool and migrations.
- `test/fixtures/` — saved real pages and robots.txt files the unit tests run on.
- `docs/decisions.md` — architecture decision records (one per main choice).
- `docs/report-notes.md` — running notes the final report is assembled from.
