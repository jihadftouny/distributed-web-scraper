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

## Layout

- `src/api/` — HTTP API (Fastify). Auth + endpoints arrive in M6.
- `src/worker/` — crawl worker. Queue wiring arrives in M3.
- `src/shared/` — config, and later the crawler core, storage and schemas.
- `docs/decisions.md` — architecture decision records (one per main choice).
- `docs/report-notes.md` — running notes the final report is assembled from.
