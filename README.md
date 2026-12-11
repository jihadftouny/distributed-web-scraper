# Distributed Web Scraper

[![ci](https://github.com/jihadftouny/distributed-web-scraper/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jihadftouny/distributed-web-scraper/actions/workflows/ci.yml)

A distributed, fault-tolerant crawler for university course catalogs. Stateless workers share a Redis job queue and one rate limit per site, clean every page into versioned documents in Postgres, and serve them through an authenticated API and a web UI. OnRamp AI-Enhanced Senior Track, individual assignment, Phases 1 and 2.

**Phase 2 track: Track 1, GraphRAG** (declared Mon Dec 7, 2026). The Phase 1 submission, as it stood at the deadline, is tagged `phase-1-submission`.

> [!NOTE]
> **The report, Phases 1 and 2, is in [`docs/report/`](docs/report/): [`report.pdf`](docs/report/report.pdf)** (18 pages: Phase 1 in sections 1 to 7, Phase 2 in sections 8 to 17). The same report is also there as [`report.html`](docs/report/report.html) (download it and open it in a browser) and [`report.md`](docs/report/report.md) (readable here on GitHub).

**Stack:** TypeScript on Node 22 · BullMQ on Redis 7 · Postgres 17 · Playwright (Chromium) for pages rendered by JavaScript · Express with OpenAPI · React, Vite and Bootstrap behind nginx · Docker Compose · GitHub Actions

## Deliverables

| Deliverable | Where |
|---|---|
| Report (Phases 1 and 2) | [`docs/report/report.pdf`](docs/report/report.pdf); Phase 2 is sections 8 to 17 |
| Phase 2 video (10:41) | [`docs/video/phase2-video.mp4`](docs/video/phase2-video.mp4) (Git LFS, see below) |
| Database dump (index and graph) | [`docs/dump/scraper.dump`](docs/dump/scraper.dump) (Git LFS; restore steps in report §17 and [`docs/usage.md`](docs/usage.md#the-database-dump)) |
| Phase 2 evaluation, ontology, prompts | [`eval/questions.json`](eval/questions.json) and [`eval/results/`](eval/results/) · [`graph/ontology.md`](graph/ontology.md) · [`src/rag/prompts.ts`](src/rag/prompts.ts), [`src/graph/prompts.ts`](src/graph/prompts.ts) |
| Setup and scaling the workers | [Quick start](#quick-start) and [Scale the workers](#scale-the-workers), below |
| Sample data export | [`export/`](export/): 905 cleaned documents (AUB 200, Stanford 107, Yale 598), and a document with all its versions ([`several-versions.json`](export/several-versions.json)) |
| CI | the badge above; [`.github/workflows/ci.yml`](.github/workflows/ci.yml) |
| Design decisions | [`docs/decisions.md`](docs/decisions.md): ADR-001 to ADR-038 (Phase 1: 001 to 019; Phase 2: 020 to 038), each with the alternative it rejected |
| Phase 2 report material | The report's sections 8 to 17; the measured facts behind them are in [`docs/report-notes.md`](docs/report-notes.md#phase-2-notes-part-a-built-dec-7-night-not-yet-walked-through) (Parts A, B and C) |
| Tests | [`docs/testing.md`](docs/testing.md): 554 tests in five layers (Dec 11), and a map from every line of the brief to the test that proves it |
| Scaling benchmark | [`docs/benchmark/`](docs/benchmark/) (`runs.csv`, `scaling.svg`); the results are in report §6.6 |

The video and the dump are stored with [Git LFS](https://git-lfs.com): run `git lfs install` once before cloning to get them (without it they arrive as small pointer files), or download them from their pages on GitHub.

## Architecture

![Architecture: ui, api, N stateless workers, redis, db and the test site, each in its own container](docs/diagrams/architecture.svg)

- **Each component runs in its own container**, all started by one `docker-compose.yml`: `ui` (nginx and React), `api` (Express), `worker` (scaled to N), `redis`, `db` (Postgres) and `testserver` (a local site that fails on demand).
- **Workers are stateless.** They share only the queue (Redis) and the database, so scaling means running more copies. A worker that dies mid-job loses nothing: another worker takes the job back once its lock runs out.
- **One rate limit per site, shared by every worker:** a token bucket in Redis, so a site never sees more than one request per gap, however many workers run.
- **Nothing is overwritten.** Raw pages are kept. A document gets a new version only when its cleaned content changes, and a page that disappears gets a version marked removed.

How a URL travels through the system, crash recovery and the data model: report §2 to §4.

## Sites

The theme is how AI and computer science are taught, across two classes of sites: a Lebanese university and two world universities.

| Slot (the brief's requirement) | Site | How it meets it |
|---|---|---|
| A: mostly static HTML | [AUB catalogue 2026-27](https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/default.aspx) | Server-rendered catalog pages |
| B: rendered by JavaScript | [Stanford ExploreCourses](https://explorecourses.stanford.edu/) | The course search is a JavaScript app |
| C: 500+ pages | [Yale catalog](https://catalog.yale.edu/) | Thousands of CourseLeaf pages |
| Next | LAU catalog | Not in Phase 1: the first site to add next (report §6.7) |

Compliance was checked before any code was written: robots.txt and the terms of service of each site, a descriptive User-Agent with a contact address, and the shared rate limits (report §7). Instructors' names are left out of the Stanford export because Stanford's terms restrict republishing.

## Quick start

**Needs:** Docker with Compose v2. Node 22 or later only for the command-line tools (crawls, export, tests).

```bash
git clone https://github.com/jihadftouny/distributed-web-scraper.git
cd distributed-web-scraper
docker compose up --build
```

That one command starts everything from a clean checkout. Configuration comes from environment variables; [`.env.example`](.env.example) lists them all, and every value has a working default (copy it to `.env` only to override one).

| What | Where |
|---|---|
| Web UI | http://localhost:8080 |
| API, with Swagger | http://localhost:3000/docs (spec at `/openapi.json`) |
| Health | http://localhost:3000/health |

**Signing in.** No secret is in the repository (ADR-019). With no `.env`, the API generates its token secret and the two passwords (`admin` and `viewer`) at start-up, prints the passwords once in its log, and makes new ones at every start. Read them from the log, or set your own in `.env` (git-ignored):

```bash
docker compose logs api | grep password
```

## Scale the workers

```bash
docker compose up --build --scale worker=4
```

No code or configuration changes: every worker runs the same image and shares only Redis and Postgres. The per-site rate limit holds across all of them, so more workers never means more load on a site. Where adding workers stops helping, and why, is in report §6.6.

## Run a crawl

From the UI (signed in as `admin`: the start-crawl form on the dashboard), or from the command line:

```bash
docker compose up -d --build --scale worker=4
npm install
npm run crawl -- --site aub --max-pages 20 --max-depth 2 --wait   # sites: aub, stanford, yale, testsite
npm run export                                                     # writes export/ (one JSON Lines file per site)
```

Crawl modes, the data model, the dead-letter queue, every API endpoint, the proofs and the benchmark: **[`docs/usage.md`](docs/usage.md)**.

## Tests

```bash
npm run verify   # lint, typecheck, build, then unit, UI, integration, smoke and end-to-end tests; stops at the first failure
```

- **Five layers**, each with its own command (`npm run test:unit`, `test:ui`, `test:integration`, `test:smoke`, `test:e2e`); `verify` is the merge gate. CI runs the same commands: lint, typecheck, build, unit, integration and the UI on every push, and smoke and end-to-end on `main` and pull requests.
- **No test touches real data or a real site.** Integration tests use their own database and Redis db; smoke and end-to-end tests run on a throwaway compose stack beside the real one; parsing is tested on saved pages.
- What each layer covers, how long it takes and how to add a test: [`docs/testing.md`](docs/testing.md).

## Repository layout

```text
src/
  api/         the HTTP API: routes, logins and roles, Zod schemas, the OpenAPI document
  worker/      the crawl worker: takes jobs from the queue and runs crawlOne() on each
  queue/       the BullMQ queue, the shared seen-set, the dead-letter queue, startCrawl()
  crawler/     site settings, URL normalization, robots.txt, fetching, rate limit, retries, cleaning, versioning
  export/      the sample data export (and the Stanford redaction)
  bench/       the scaling benchmark's arithmetic and chart
  cli/         crawl, dlq, export, bench and the prove:* commands
  testserver/  the local test site, with delays and failures on demand
  shared/      config, logger, database pool, migrations
ui/            the web UI (React, Vite): its own package and container
test/          the harness: integration support, the throwaway stack, smoke and end-to-end tests
export/        the committed sample data export
docs/          the report, decisions, testing, usage, diagrams and the benchmark
```

## Documentation

| File | What it holds |
|---|---|
| [`docs/report/`](docs/report/) | The report, Phases 1 and 2: PDF, HTML and Markdown |
| [`docs/usage.md`](docs/usage.md) | The full reference: development, crawl options, failures and the dead-letter queue, the web UI, the API, the proofs, the benchmark; Phase 2: indexing, the Ask and Graph pages, `npm run eval` and `npm run graph` |
| [`docs/decisions.md`](docs/decisions.md) | Architecture decision records, ADR-001 to ADR-036 |
| [`docs/testing.md`](docs/testing.md) | The test harness and the requirement map |
| [`docs/report-notes.md`](docs/report-notes.md) | The working notes the report was written from: Phase 1, then Phase 2 (from "Phase 2 notes: Part A" on) |
| [`export/README.md`](export/README.md) | What the export holds, with counts |
