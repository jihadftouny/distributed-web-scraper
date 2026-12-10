# Distributed Web Scraper, Phases 1 and 2: Report

**Jihad Ftouny** · OnRamp, Phases 1 and 2 · December 2026

Part 1 (sections 1 to 7) is the Phase 1 report as submitted. Part 2 (sections 8 to 12) adds Phase 2: RAG and GraphRAG.

- Repository: https://github.com/jihadftouny/distributed-web-scraper (setup and scaling in `README.md`)
- Decisions in full: `docs/decisions.md` (ADR-001 to ADR-019 for Phase 1, ADR-020 to ADR-036 for Phase 2)
- Tests: `docs/testing.md` · Sample data export: `export/`
- This report, in three formats in `docs/report/`: `report.pdf`, `report.html` (open it in a browser) and `report.md` (readable on GitHub)

The diagrams are SVG files in `docs/diagrams/`; Phase 2 adds `architecture-phase2.svg` and `ask-sequence.svg`. §6's chart is `docs/benchmark/scaling.svg`, drawn by `npm run bench`.

**Contents, Part 1 (Phase 1):** 1. Theme and the three sites · 2. Architecture and the life of a URL · 3. A worker crashes mid-job · 4. Data model and versioning · 5. Technology choices · 6. Fault tolerance and the scaling benchmark · 7. Compliance

**Contents, Part 2 (Phase 2):** 8. What Phase 2 adds, its architecture, and one question from URL to cited answer · 9. Chunking, and the two settings compared · 10. Models, one alternative each, and the total cost · 11. The ontology (Track 1) and the merge check · 12. Evaluation, RAG against GraphRAG, three failures, and what's next

---

## 1. Theme and the three sites

My theme is **how AI and computer science are taught**. The sites fall into two classes:

- **A Lebanese university:** AUB.
- **World universities:** Stanford and Yale.

**Why this theme.** I've long wanted to build one place where students can find the courses that fit them, across universities, and this project was the chance to start it. I also teach AI and write AI courses, so a dataset of how AI and computer science are taught is useful for my own course work. Two classes of sites allow cross-site questions in Phase 2 that one class can't ask, such as "what AI diplomas exist in Lebanon versus abroad" or "how do syllabi differ between a Lebanese and a world university".


| Slot | Site | The brief's requirement | How the site meets it |
|---|---|---|---|
| A | AUB catalogue 2026-27 (`www.aub.edu`) | Mostly static HTML | Server-rendered pages with the real catalogue content. Config: `render: "static"`. |
| B | Stanford ExploreCourses (`explorecourses.stanford.edu`) | Content rendered by JavaScript | A search page first returns a reload script (796 bytes, zero results in the raw HTML). The courses exist only after that script runs. Config: `render: "browser"`. |
| C | Yale catalog (`catalog.yale.edu`, CourseLeaf) | Pagination or infinite scroll, with 500+ pages | Thousands of server-rendered course pages. Yale has no pagination: the 500+ pages are reached through sections and sub-pages. The instructor confirmed on Nov 29 that this counts: site C is about load on the queue and the workers. |

**How I chose them (Nov 24).** I narrowed five candidates. I dropped USJ because its catalog is in French: data I can't check is data I shouldn't ship. I moved LAU to a stretch extension, to be added only after the core was done, to show that "add a site = config + selectors" is true. courses.harvard.edu and OpenLearn failed verification (§7). Stanford and Yale replaced them. They keep the two classes and sharpen them: Lebanese universities versus world universities.

**LAU was not added.** The core came first, and Phase 1 has the three sites above. It stays the first site to add next (§6.7).

**Diplomas and certificates are not in Phase 1.** Bootcamp-only sites are tens of pages, so they couldn't fill slot C's 500+. I had planned a field for the kind of credential (degree course, professional diploma, certificate, short course) and continuing-education pages. Neither was built.

**English only.** Everything crawled is in English, and so is this report. Parsing stays deterministic, with no language detection. Documents stay comparable across sites. English is also the course's working language.

### The full crawl

All three sites were crawled at once on Dec 2, starting at 17:28 UTC: 4 worker containers, each running up to 4 jobs at once (16 job slots), incremental mode (ADR-018).

| Site | Limits: pages, depth, gap | Admitted / done / failed | What the pages answered | Documents | Rejections | Time on Dec 2 |
|---|---|---|---|---|---|---|
| AUB | 200, 6, 1 s | 200 / 200 / 0 | 200 × 200 | 200 | 0 | 195 pages in 10 min 24 s (18.8 a minute); the last 5 on Dec 3 |
| Stanford | 45, 1, 2 s | 45 / 45 / 0 | 16 × 200; 29 × 302 to its login page, kept empty (§6.7) | 107 courses, from 13 results pages | 0 | 45 pages in 3 min 49 s (11.8 a minute) |
| Yale | 600, 6, 1 s | 600 / 600 / 0 | 593 × 200; 5 × 304 (unchanged since Nov 27); 2 × 404 | 598 | 0 | 292 pages in 10 min 50 s (26.9 a minute); the other 308 on Dec 3 |
| **All** | | **845 / 845 / 0** | | **905** | **0** | |

- Every document from the real sites is at version 1. The document with several versions is a labelled copy of an AUB page on the local test site (§4).
- These rates aren't the system's top speed (that is §6.6). The three crawls shared 16 slots, and each site's own gap caps it at 60 pages a minute (AUB, Yale) or 30 (Stanford). Yale finished 1 page in its first 3 minutes, while AUB's and Stanford's jobs held all 16 slots, then ran at about 60 a minute (a known limit, §6.7).
- A network outage on the evening of Dec 2 sent 308 of Yale's pages to the dead-letter queue on network errors. The dead-letter retry finished the crawl on Dec 3 (§6.4).

---

## 2. Architecture and the life of a URL

### 2.1 The containers

One `docker-compose.yml` starts every component, each in its own container.

| Container | What it runs | Keeps state |
|---|---|---|
| `api` | The API: Express, documented with OpenAPI (Swagger at `/docs`), logins and two roles (ADR-011, ADR-013), on port 3000 | No |
| `ui` | The web UI: nginx serves the built React app (Vite, Bootstrap) on port 8080 and forwards `/api/*` to the api (ADR-017) | No |
| `worker` | The crawl worker. Scaled with `docker compose up --scale worker=N`, with no code change. | No |
| `redis` | Redis 7: the job queue and the shared crawl state | Yes, on a volume |
| `db` | Postgres 17: the raw pages and the cleaned documents (§4) | Yes, on a volume |
| `testserver` | The local test site, which fails on demand | No |

- **Redis holds the shared state:** the job queue (BullMQ); each crawl's limits, mode, seen-set, and done and failed sets; two indexes of the crawls, newest first (all of them, and one per site), so the dashboard finds each site's latest crawl in one read; and one token bucket per site. It writes to a volume with the append-only file, so the queue and the failed jobs survive a Redis restart. Up to about a second of writes can be lost, because it syncs to disk once a second.
- **Postgres holds the pages** and their versions (§4).
- **The workers are stateless.** Nothing the other workers need lives in a worker's memory. Every worker container runs the same image with the same settings, so scaling is only "run more copies". **Each worker runs up to 4 jobs at once:** most of a job is waiting, on the site or on the rate limit, so one thread takes turns between them.
- **The API is stateless too.** A login is a signed token, not a session. It reads Postgres (documents, versions, search) and Redis (crawls, the queue, the workers connected). It writes only by starting a crawl or retrying a dead letter, through the same two functions as the command line (`startCrawl()`, `retryDeadLetter()`). It never fetches a page itself, apart from the robots.txt check of a new crawl's start URLs.
- **The UI** reaches the API through its own container: nginx forwards `/api/*` with `/api` stripped, so the browser sees one address. The login cookie (HttpOnly, SameSite=Strict) goes with every call, and no cross-origin settings are needed. The dashboard asks the API again every 5 seconds.
- **Images.** The api and the worker share one Debian base (`node:22-bookworm-slim`). I rejected Alpine because Playwright's Chromium needs glibc. The worker image is 1.28 GB because it carries Chromium; the api image has no browser. The ui image holds only the built files on `nginx:1.28-alpine` (93 MB). The Dockerfile follows the Session 11 checklist: manifests copied first, `npm ci`, multi-stage, `.dockerignore`, a slim base, `USER node`.
- **Browser memory.** Each worker has one browser, and each job opens its own session (a private tab) in it. So the open tabs are capped by the jobs a worker runs at once (`WORKER_CONCURRENCY`, 4). More tabs would need more memory: the cap is the balance between speed and memory. Each worker container gets 1 GB of shared memory for the browser, because Docker's 64 MB default makes it crash on big pages.

**Architecture diagram.** Solid arrows are the system's own traffic. Dashed arrows are the host's command-line tools and the local test site.

![Architecture: ui, api, N stateless workers, redis, db and the test site, each in its own container, and the traffic between them](../diagrams/architecture.svg)

### 2.2 The life of a URL, including retries

What the flowchart (below) doesn't show:

- **Step 1, normalizing.** One standard form per page, so the seen-set never counts two spellings of one page as two pages. Relative links are resolved. Scheme and host are lowercased. The `#fragment` is dropped. Tracking parameters are removed and the rest are sorted. http is upgraded to https where the site's config says so. AUB's paths are lowercased too: its SharePoint server serves `/Pages/` and `/pages/` as the same page (checked Nov 27). It is a pure function, unit-tested on plain strings.
- **Steps 2 to 4.** Scope comes before robots.txt, so I never download the robots.txt of a site I'm not crawling. The admit script checks and adds in one step, so two workers that find the same link at once can't both add it. The job's id is made from the crawl id and the URL, so the queue refuses a second job for the same URL in the same crawl.
- **Steps 7 and 8, the token and the fetch.** With no token, the worker is told "come back in n ms", waits and asks again. In the browser, the page is read once one element the real page has appears (on Stanford, its footer). Every request has a timeout: 30 s for AUB and Yale, 180 s for Stanford, 5 s for the test site. On an incremental crawl the plain fetch sends back the saved ETag and Last-Modified, and a 304 means nothing is downloaded (§4). A full crawl sends neither, so the page comes back whole and the hash decides (ADR-018).
- **Step 9, retries.** Timeouts, connection errors, 408, 429 and any 5xx are retried. The wait doubles each attempt, with a random part: about 0.5 to 1 s, then 1 to 2 s, then 2 to 4 s. A Retry-After over 2 minutes isn't waited out: the attempt gives up instead. Any other 4xx (404, 403) is the page's real answer: saved, not retried. The job waits in the queue's "delayed" state, not on a worker.
- **Step 10, dead letters.** An admin sends a job back with `npm run dlq -- retry <jobId>` (or `--all`), `POST /dlq/:id/retry`, or the dashboard's Retry button. It keeps its job id and gets fresh attempts.
- **Steps 11 and 12, the order.** The raw page is saved first, then its documents, then its links are queued, then the job function returns: that return is the ack. A crawl is finished when done plus failed reaches admitted.

![The life of a URL: admission (steps 1 to 4), then the job on one worker (steps 5 to 12), with the retries and the dead-letter queue](../diagrams/url-life.svg)


---

## 3. A worker crashes mid-job, and the job is recovered

![Sequence: worker 1 is killed mid-job; its lock runs out; worker 2's stalled check puts the job back and runs it again](../diagrams/worker-crash-sequence.svg)

- `docker kill` stops the worker at once, with no clean-up, like a real crash. Its jobs stay "active" in Redis.
- The queue can't see a dead worker: **it sees a lock that wasn't renewed.** Within 15 s of the lock running out, another worker's stalled check puts the job back in the queue.
- A job that stalls a third time fails for good (`maxStalledCount` = 2): a URL that keeps crashing workers must not crash the others.
- The rerun is the whole job, in the same order as any job: robots.txt again (it may have changed), its turn in the rate limit, the fetch, **then the save, then its links re-added, then the ack.** The save updates the same row, and a document gets a new version only if its hash changed (§4).
- The links are re-added even if they're already in the seen-set. The dead worker may have marked a link seen and died before queuing its job. The queue ignores the jobs it already holds, because the job id is the same.

**Why a 30-second lock.** A slow page isn't the danger, because the worker keeps renewing its lock while it waits on the network (an `await` leaves the thread free). The danger of a short lock (5 s) is a **busy** thread, such as a big page to parse, missing a renewal: the lock runs out on a live job and a second worker takes it. A long lock (5 min) would leave a dead worker's jobs waiting 5 minutes. 30 s, renewed every 15 s, leaves room for a busy moment and brings a dead worker's jobs back in under a minute. Both are settings (`WORKER_LOCK_MS`, `WORKER_STALLED_CHECK_MS`); only the throwaway test stack shortens them (4 s and 1.5 s), so its kill test recovers in about 6 s.

**Names.** A queue's "visibility timeout" is BullMQ's lock (`lockDuration`). The "ack" is the job function returning after the save. The measured runs are in §6.3.

---

## 4. Data model, including versioning

![The database: pages_raw, versions, blocks, links and rejections, with the foreign keys as arrows and the UNIQUE rules and indexes under each table](../diagrams/data-model.svg)

- **`pages_raw`:** one row per normalized URL, with the HTML, status code and fetch time. The `url` is UNIQUE, so a second save updates the row instead of duplicating it (ADR-004).
- **`versions`:** each row is the whole document at one moment. The document key is the page's URL, or for a Stanford course, its course code. UNIQUE (site, document key, version). Rows are only ever added; the latest version is the highest number. A version is joined to its raw page by URL; there is no foreign key between them.
- **`blocks`:** one row per block, in page order: heading, paragraph, list or table. A table block also holds its header row (`TEXT[]`) and its rows of cells (`TEXT[][]`). Tables are my extra content type.
- **`links`:** every link of every version, in scope or not, with its text. It is indexed on `target_url`, so "which pages link to this one" is one query.
- **`rejections`:** one row per rejected document, with the reason. The same content rejected again updates its row.
- **Search (migration 006):** `versions.search_vector` holds each version's words by the English rules, the title's weighted above the blocks'. The save writes it in the same INSERT as the version, so a version never exists without its words. A GIN index (`versions_search_idx`) maps each word to the versions holding it, and `EXPLAIN` shows a search uses it (integration test). A search keeps only each document's latest version, ranks with `ts_rank` and builds the highlighted snippet with `ts_headline`.
- Every foreign key has an index that starts with it; an integration test reads the database catalog to check. The tables are made by migrations under a Postgres advisory lock, so several containers starting at once run each migration exactly once.
- **Not in tables:** each crawl's state (§2) and the dead-letter queue, which is the queue's own failed set (ADR-006), live in Redis. **There is no users table:** two accounts, an admin and a viewer, are made at start-up from the settings, and only their bcrypt hashes are kept, in memory (ADR-013).

**The brief's document fields:**

| The brief asks for | Where it is |
|---|---|
| ID | site + `document_key`, also Phase 2's document ID (ADR-008); the API's id is the two, base64url-encoded |
| URL, site, title | `versions.url`, `versions.site`, `versions.title` |
| Content blocks | `blocks`, one row per block |
| Content hash, crawl time, version | `versions.content_hash`, `versions.crawled_at`, `versions.version` |
| A site-specific field | `versions.course_code` (Stanford) |

**A document** is a page on AUB and Yale, and one course on Stanford (a results page lists about 10). Cleaning keeps the content root each site names. It drops scripts, styles, menus, site headers and footers, side boxes, form controls and ads. **Zod** checks every document before it is saved. The reason names the field, for example "title: is empty; blocks: has no content blocks". An invalid document is logged and saved as a rejection row, never as a version.

**How a re-crawl decides.** On an incremental crawl the plain fetch sends back the saved ETag and Last-Modified. A 304 means nothing is downloaded: the saved copy is read again, so its documents come out unchanged. Otherwise the hash of the cleaned content decides: a new version only when it differs from the latest one. A 404 or 410 adds a version marked removed. The browser path (Stanford) sends neither header: they would describe the wrapper page, not the course list its script builds.

**Safe to repeat (ADR-004).** Each document is saved in one transaction, under a lock named after it: read the latest version, then write the next one, with its blocks and links, only if the hash differs. A rerun finds the same hash and writes nothing. Five saves of one document at the same moment made exactly one version (integration test).

**What the real sites send** (crawls of Nov 27 and 30). Yale sends an ETag and a Last-Modified (5 of 5 pages). AUB sends only a Last-Modified, and it is the time the page was served (20 of 20), so it can never mean "not modified": AUB relies on the hash. Stanford's pages come through the browser, with neither.

**Tables on the real sites** (checked Dec 2 on live pages inside the crawl scope). AUB: 3 of the first 8 pages (admissions deadlines and SAT minimums, entry requirements by faculty and major, the board of trustees). Yale: 1 of 30 (academic regulations › acceleration policies). AUB writes its header rows as bold cells and merges a faculty cell across rows. So a first row of bold cells is read as the header, and a cell spanning rows is repeated into each row it covers. In the export, AUB's 200 documents hold 437 tables and Yale's 598 hold 112.

**The proof** (`npm run prove:versions`, Dec 1, 2 worker containers, the local test site). Five pages were crawled three times through the queue. Between crawls 1 and 2, one page was edited and one was made to answer 404. Between crawls 2 and 3, nothing changed.

| Page | The site answered | Versions after crawl 1 / 2 / 3 | Latest |
|---|---|---|---|
| Edited between crawls | 200, 200, 304 | 1 / 2 / 2 | v2 (new hash; v1 kept) |
| Unchanged, with an ETag | 200, 304, 304 | 1 / 1 / 1 | v1 |
| Answers 404 from crawl 2 | 200, 404, 404 | 1 / 2 / 2 | v2, marked removed; v1 kept |
| Served time in its HTML, no ETag | 200, 200, 200 | 1 / 1 / 1 | v1 (raw HTML differs, cleaned content doesn't) |
| No title, no content | 200, 200, 200 | 0 / 0 / 0 | never saved; 1 rejection row |

Crawl 3 found nothing changed, which is what a job that runs twice sees. It added no row anywhere.

**The sample export** (`export/`, made with `npm run export`, last on Dec 4 when the instructors' names were taken out of the Stanford file, §7). One JSON Lines file per site, each line one cleaned document at its latest version (id, URL, site, title, blocks, content hash, crawl time, version, course code, links): `aub.jsonl` 200 documents, `stanford.jsonl` 107, `yale.jsonl` 598, 905 in all. **The document with several versions** is in `several-versions.json`, with all 3 versions oldest first. It is a copy of AUB's undergraduate admissions page (saved Dec 2), served by the local test site and labelled as a copy in its title and first paragraph, because the real catalogues didn't change between my crawls and the brief allows editing a local copy. `npm run prove:aub-copy` crawled it three times through the queue on Dec 3 (4 worker containers): v1 as saved (212 blocks, 2 tables, 31 links); v2 after one deadline in its table changed (fall 2027-28: December 20, 2026 became January 10, 2027); v3 after a paragraph was added under the table (213 blocks). `export/README.md` lists each version's hash.

**Cost.** Parsing and cleaning one saved page takes about 9 ms for AUB (85 KB, 16 blocks), 2 ms for Yale, and 12 ms for a Stanford results page (10 documents), on the laptop.

**Known limits of the versioning:**

- The served time inside AUB's raw HTML is why the hash covers the cleaned content. The price: changing the cleaning code changes every hash, so the next re-crawl after such a change makes a new version of every page.
- A page the site stops linking to, but still serves, is never marked removed. Crawls have a page limit, so "not reached" can't mean removed. For the same reason, **a Stanford course that drops out of the results is never marked removed.**
- **Links aren't in the hash.** A link whose address changes while the text stays the same makes no new version. A page's links include its menus, so hashing them would make a new version of every page whenever one menu link changes (ADR-008).
- A 304 leaves the `pages_raw` row as it was, `fetched_at` included, so nothing records when a page was last checked.
- On AUB's entry-requirements page, the header row sits in a one-row table of its own. It is kept as text, and those tables have no header.

---

## 5. Technology choices, each with one rejected alternative

Each choice has an ADR in `docs/decisions.md` with its context and consequences. Here each one gets the decision, one alternative I rejected, and why.

**How I made the decisions.** Each decision followed the same order: my own call and reasoning first, then the options, then the decision. When my first call changed once its catch was clear, the ADR keeps it as a rejected alternative, with the reason.

| Decision | My first call | What changed it |
|---|---|---|
| Saves safe to repeat (ADR-004) | `ON CONFLICT DO NOTHING`, picked "to save processing" | A later crawl could never refresh the row. I switched to `DO UPDATE`. |
| Attempts before the dead-letter queue (ADR-006) | 2 | A site that hiccups twice would send a page that works on the third try straight to the failed list. Two more tries cost a few seconds. I went to 4. |
| What the browser waits for (ADR-007) | The page's own "loaded" signal, because waiting for an element looked like "too much fixing" | The signal fires for Stanford's empty wrapper. The element is one line in the same per-site settings. |
| Search (ADR-012) | Fuzzy search | Catching typos is an extra on top of full-text search, not what the brief asks for. Future work. |
| Paging search results (ADR-014) | Continue after the last one seen | It can't follow a match score. Search uses page numbers. |
| The dashboard (ADR-015) | Any one crawl, picked from a list; a WebSocket | A list shows the three sites one at a time, while the demo shows them together. A WebSocket is a two-way connection, for a page that only listens. |
| Secrets (ADR-019) | Placeholders, and the API refuses to start without a private `.env` | From a clean checkout, `docker compose up` would stop at the API: it breaks the one-command start. |

### Crawling and storage

**Language: TypeScript on Node.js 22 (ADR-001).** The crawler spends almost all its time waiting on the network, and Node keeps many fetches in flight on one thread. Python's asyncio does the same; what Node adds is an ecosystem that is non-blocking by default.
*Rejected: Python.* Honestly, Python doesn't lose on ability: it could do this job, and it's the language I work with most. It loses on fit. The course and its tools are Node. One language lets the worker, the API and the dashboard share the same Zod schemas. The final project builds on a Node starter kit. And my learning goal is backend work in Node: Python would let me lean on what I already know.

**Database: PostgreSQL (ADR-002).** The data is connected: pages have versions and links to other pages. The course's rule: PostgreSQL is the default, and any extra database has to earn its place. It also has built-in full-text search.
*Rejected: MongoDB,* my first instinct, because a page's content is semi-structured. Versions and links connect pages, and I'd have to rebuild those connections myself.

**Job queue: BullMQ on Redis (ADR-003).** Redis is already in the system for the seen-set and the rate limit, so BullMQ adds no new server. It runs inside Node as a library. It is the simplest option that does what I need.
*Rejected: RabbitMQ.* It does basically the same thing here, but it needs a separate server built only for passing messages: something new to run and learn, with the deadline close. Its extra feature, copying one message to several queues, isn't needed: each job goes to one worker. (Kafka was also considered: it is built for events that many readers read, while my jobs are work to be done once.)

**When a job counts as done (ADR-004).** After the save, so a job whose worker dies is never lost. A job can then run twice, so every save is safe to repeat (`ON CONFLICT (url) DO UPDATE`).
*Rejected: done when a worker takes the job.* A worker that dies mid-job takes the job with it: it's lost, with no error anywhere.

**Shared per-site rate limit: a token bucket in Redis (ADR-005).** Every worker asks the same bucket before every request. The check and the take run as one script, so two workers can't spend the same token.
*Rejected: splitting the limit between the workers.* Every worker would have to know how many workers there are, and `--scale worker=8` would double the limit until every setting changed. It breaks the rule that scaling needs no code change.

**Failures (ADR-006).** A 30 s default timeout. Retry only what can pass: timeouts, connection errors, 408, 429 and 5xx. Exponential backoff with jitter, with a ceiling of 1 minute. Retry-After honoured for every worker, up to 2 minutes. 4 attempts, then the queue's own failed list is the dead-letter queue.
*Rejected: my own table of failed jobs in Postgres,* tracking failures across crawls. It goes beyond the brief. The next crawl tries every URL again anyway, and the queue already keeps what the brief asks for.

**JavaScript pages (ADR-007).** A browser setting per site, set by a person who looks at the site once. The browser waits for one element the real page has. Redirects are checked on every hop with the plain fetch's own check.
*Rejected: detecting it per page* (a plain fetch first, the browser if the page looks empty). Two requests for every JavaScript page, both counted against the site's limit.

**Versions and change detection (ADR-008).** One versions table. ETag and Last-Modified first, then a hash of the cleaned content. Removed means the site answered 404 or 410.
*Rejected: hashing the raw HTML* (my lean on Nov 29, to skip cleaning when nothing changed). AUB's page carries the time it was served, so every crawl would make a false new version, which the brief forbids.

**Page structure, tables and links (ADR-009).** A blocks table, one row per block, linked to its version. Tables are the extra content type, stored as table blocks with a header row and rows of cells: same HTML, same parser. Every link of every version is kept, in scope or not: the brief says "the links it contains".
*Rejected: one JSON list of blocks in a column* (it adds complexity: I'd have to parse JSON to use it); *linked PDFs* (a new library and a new kind of job, for text the HTML pages largely hold already).

**Documents and validation (ADR-010).** One Stanford course is one document, identified by its course code: my goal is courses, and a search results page isn't useful as a document. Zod checks every cleaned document before it is saved, and every rejection is saved as a row.
*Rejected: one search-results page as one document.* Ten unrelated courses in one document. 100 documents would mean about 100 rendered pages, at about 140 s each (Nov 27). And one added course shifts every later page and makes false versions.

### API and UI

**API framework: Express (ADR-011).** The course's handbooks and the final project's starter kit both use it, so the same patterns carry over: middleware for auth and roles, Zod checks on the input.
*Rejected: Fastify,* which the first API stub used. Fine on its own, but nothing in the course or the final project uses it: a second way of doing the same things.

**Search: Postgres full-text search on the latest version (ADR-012).** A word index (GIN) in the database I already have. Only each document's latest version is searched, because that's what matters for finding courses; removed documents are left out. Postgres builds the highlighted snippet.
*Rejected: Elasticsearch.* A second data store to keep in sync and another container, for relevance tuning I don't need.

**Logins and the two roles (ADR-013).** The role is written inside the token at login, and middleware checks it before each route: 401 with no valid token, 403 for a viewer on an admin route. Tokens last an hour. Two accounts, made at start-up from the settings, passwords stored hashed; no users table, because I need two roles, not a list of users.
*Rejected: reading the role from the database on every request.* A query on every request, for instant role changes I don't need.

**Paging (ADR-014).** The documents list continues after the last one seen (`?after=<last id>`), so the database reads only that page's rows. Search results use page numbers, because a match score isn't a stored, unique column to continue from.
*Rejected: page numbers everywhere.* Deep pages of the documents list get slower, because every skipped row is still read.

**Live dashboard: polling every 5 seconds (ADR-015).** One row per site with its latest crawl's progress and its errors; queue length and active workers once. The dashboard only listens.
*Rejected: a WebSocket* (my first call: "anything else is too much"). It's the heaviest option: a two-way connection, for a page that only listens. The price: the screen can be up to 5 seconds behind.

**Who's signed in (ADR-016).** React Context holds the user and the role. The token lives in an HttpOnly cookie, which the page's scripts can't read, with SameSite set. After a reload, the app asks the API who's signed in.
*Rejected: localStorage.* Any script on the page can read it. Session 03: never store auth tokens there.

**The UI: React and Bootstrap in its own container (ADR-017).** A small web server serves the built pages and forwards the API calls, so the browser sees one address.
*Rejected: serving the UI from the API's container.* One container fewer, but a grader may count the UI as a component that should have its own.

### Crawl modes and secrets

**Crawl modes (ADR-018).** Two modes, chosen when a crawl starts: incremental (the default: the saved ETag and Last-Modified go back, so an unchanged page can answer 304) and full (neither is sent, so every page is downloaded again). The hash still decides versions in both, so a full crawl can't make false versions. The mode is saved with the crawl in Redis and read by the worker for each job; it can be chosen in all three places a crawl starts (`npm run crawl -- --mode full`, `POST /crawls`, the dashboard's form).
*Rejected: no switch, explained in the report* ("every crawl is incremental, which covers both"). True, but a grader may look for the mode on the form or in the API and not find it.

**No secrets in the repository, and still one command (ADR-019).** `.env.example` lists the token secret and the two passwords with empty values. Empty means the API makes its own at start-up: a random secret, never logged, and two random passwords, printed once in its log. A value set in `.env` (git-ignored) always wins.
*Rejected: placeholders only, with the API refusing to start without a private `.env`* (my first pick, and the real-world norm). From a clean checkout, `docker compose up` would stop at the API: it breaks the graded one-command start. Working development values in `.env.example`, what I had before, were rejected too: a strict reading of "no secrets in the repository" counts them.

### Smaller choices made in the code

- **Playwright** drives the headless Chromium on the browser path, and **Cheerio** parses the HTML (the brief bans regex). Both are the brief's own examples, and neither has an ADR.
- **The base image: Debian slim.** Alpine rejected, because Playwright's Chromium needs glibc (§2.1).
- **In the API:** bcryptjs (bcrypt in plain JavaScript, no native build) and jsonwebtoken; the OpenAPI document generated from the same Zod schemas that check the input (zod-to-openapi), so it can't drift; SameSite=Strict rather than Lax on the cookie; raw pages sent as JSON, never served as HTML, because a crawled page's scripts would run on the API's address with the user's cookie.
- **In the UI:** React Router for the pages; plain `fetch` in `useEffect` with an AbortController rather than TanStack Query (ADR-015 names `useEffect` and `setInterval`); nginx as the ui container's server.

---

## 6. Fault tolerance and the scaling benchmark

### 6.1 Why the rate limit must be shared

This is the failure ADR-005 fixes. The polite wait in my first single-process crawler lived in its own memory. With four workers, each keeps its own gap, and the site gets four times the limit. Measured Nov 27 (`npm run prove:rate`: 8 fetchers, a limit of 4 a second, 24 requests, arrival times taken by the server):

| | Shared bucket | Each keeps its own gap |
|---|---|---|
| Requests per second | 3.80 | 44.06 |
| Most in any 1 s | 4 | 24 |
| Smallest gap | 246 ms | 0 ms |

**The honest scope of this proof.** It runs 8 fetchers in one process, each with its own Redis connection, as separate workers would have. The private gap was never run in four containers. A test against real Redis sends 8 requests for one token at the same instant: exactly one gets it. A crawl of 15 test pages at a 200 ms gap: the smallest gap the server saw was 215 ms.

**Jitter.** The shared bucket already lets only one request per gap reach a site, so retries that come back at the same moment still can't hit it together. I kept jitter because the brief requires it, and it spreads out the retries' requests to the bucket. It matters most where clients share no limiter.

### 6.2 The brief's failure scenarios

`npm run prove:failures` runs them all at once against the local test site. All passed in both runs (Nov 27).

| Scenario | Ended | Attempts | Waits between the site's requests: laptop run (3 worker processes) | Container run (4 worker containers) |
|---|---|---|---|---|
| 2a. Timeout twice, then it works | completed | 3 | 7.1 s, 6.7 s (5 s timeout + backoff) | 6.8 s, 6.4 s |
| 2b. Times out every time | dead-letter queue | 4 | 5.9 s, 7.0 s, 7.3 s | 8.1 s, 6.6 s, 8.8 s |
| 3. 429 with Retry-After: 3, twice | completed | 3 | 3.1 s, 3.4 s | 3.4 s, 3.8 s |
| 4. Always 500 | dead-letter queue | 4 | 1.0 s, 1.8 s, 3.9 s (the doubling, with jitter) | 7.3 s, 1.2 s, 2.5 s |
| Dead-letter retry: 503 five times, then an admin retry | dead-letter queue, then completed | 4, then 2 more requests | not listed | 3.8 s, 4.3 s, 3.6 s |

- Scenario 4's first wait in the container run (7.3 s, against a backoff of about 1 s) is scenario 3's Retry-After pausing the whole test site for every worker, as designed.
- `npm run dlq -- list` showed both dead letters with their URL, 4 attempts, failure time and last error. After the admin retry, the site got exactly 2 more requests (its 5th failure, then the success), because the retry starts with fresh attempts.

### 6.3 A worker killed mid-job

This is scenario 1. The sequence is in §3.

| Run | Setup | Killed | Admitted / done / failed | Rows | Killed jobs done again | Fetched twice |
|---|---|---|---|---|---|---|
| Nov 27 | 4 worker containers, 60 test pages (each answers after 1.5 s) | 1 worker holding 4 jobs | 60 / 60 / 0 | 60, all distinct URLs | 51 to 52 s after the kill | 2 of 4 |
| Nov 30 | 2 worker containers, 40 test pages (same test site) | 1 worker holding 4 jobs | 40 / 40 / 0 | 40, for 40 distinct URLs | 37 to 38 s after the kill | 3 of 4 |

- **What proves it.** Nothing lost: done equals admitted, with failed at 0. Done is a set, so a job that ran twice still counts once. Nothing saved twice: rows equal distinct URLs equal admitted.
- **Duplicate work, not duplicate data.** The brief says "nothing is lost or duplicated", yet killed pages reached the site twice. The second fetch is the rerun, and its save updated the same row. Avoiding the second fetch would cost a check on every job, to save one fetch after a crash.
- **Recovery time** = the 30 s lock running out + up to 15 s for the next stalled check + the page itself and its turn in the rate limit.

### 6.4 A real outage, recovered from the dead-letter queue

The full crawl (§1) met a real failure. On the evening of Dec 2 the network went down mid-crawl. Yale's remaining jobs used up their 4 attempts on network errors and went to the dead-letter queue: 308 of them. Nothing was lost: each dead letter kept its URL, last error and attempt count. On the morning of Dec 3, one command, `npm run dlq -- retry --all`, sent them back with fresh attempts. The crawl's last 313 pages (308 of Yale's and 5 of AUB's) were done between 06:30 and 06:37 UTC, none failed, and the crawl ended at 845 done out of 845 admitted: Yale 600 of 600.

### 6.5 Tests and CI

A layered harness (`docs/testing.md`), one command per layer. `npm run verify` runs them all in order and stops at the first failure.

| Layer | What it covers | Tests |
|---|---|---|
| unit | Pure functions, no services: normalization, robots.txt, scope, backoff and retry decisions, cleaning and hashes on saved real pages, auth, config, OpenAPI, the committed export, the harness's guards | 225 |
| ui | The UI package: formatting, polling and its clean-up, the API client, content blocks, the start-crawl form | 22 |
| integration | Real Postgres, Redis, BullMQ and Chromium: the document store and versioning, the queue, seen-set and dead letters, the rate-limit bucket, every API route, the browser's redirect checks | 79 |
| smoke | A throwaway compose stack: health, both logins, every endpoint in the OpenAPI document with no token, as viewer and as admin, the UI through nginx, a 5-page crawl | 26 |
| e2e | Playwright through the UI (30 checks), and the `prove:*` commands as steps, each asserting its PASS (5) | 35 |

- **387 tests**, plus lint, typecheck and build: `npm run verify` passed in about 2.5 minutes on Dec 4, the throwaway stack's start included.
- **The rule:** every change adds or updates a test at the right layer, and nothing merges unless `npm run verify` passes. `docs/testing.md` maps every line of the brief and the rubric to the tests that prove it, gaps included.
- **No test touches the real data.** Integration tests use a database (`scraper_test`) and a Redis db (15) of their own, and each test deletes what it wrote. Smoke and e2e run on a separate compose project, with its own containers, ports, credentials and data in memory. Guards refuse the real database, Redis db 0 and the real stack. Before this, the old integration tests had left test rows in the real database; they were deleted by hand on Dec 2 and 3.
- **The tests never crawl a real site** (the brief: saved HTML, not live sites). The real sites' selectors are tested on saved pages.
- **CI** (`.github/workflows/ci.yml`) runs the same commands. On every push and pull request: lint, typecheck, build, unit, integration (with Redis and Postgres service containers), the UI's lint, tests and build, and every container image. On `main` and pull requests it also starts the throwaway stack and runs smoke and e2e. CI passed on the pushes of Dec 1 and on the final merge of Dec 4.

### 6.6 The scaling benchmark

**Setup** (`npm run bench`, Dec 3, the laptop, the local test site; `docs/benchmark/runs.csv`). The same 601 test pages crawled with 1, 2 and 4 worker containers, each running 4 jobs at once. Every page answers after 900 ms. One warm-up crawl saves every page first, so each measured run is the same re-crawl: the site answers 304 and nothing is parsed or saved again. The benchmark therefore measures the queue, the workers and the rate limit, not parsing. Each configuration ran twice, and the two runs agree within 0.5 s. They ran at the test site's configured rate limit (one request per 200 ms: at most 5 a second) and once more with a looser limit (one per 20 ms), to show what caps the speed. The times below are the means of the two runs.

| Workers | Configured limit (200 ms): time | Pages per minute | Speedup | Requests a second at the site | Looser limit (20 ms): time | Pages per minute | Speedup |
|---|---|---|---|---|---|---|---|
| 1 | 137.9 s | 261 | 1.0× | 4.4 | 137.4 s | 263 | 1.0× |
| 2 | 124.4 s | 290 | 1.11× | 4.9 | 69.2 s | 521 | 1.98× |
| 4 | 123.4 s | 292 | 1.12× | 4.9 | 35.7 s | 1,010 | 3.85× |

![Pages per minute and wall time for 1, 2 and 4 workers, at the configured and the looser rate limit](../benchmark/scaling.svg)

**Where the speedup stops, and why: at the site's rate limit.** One worker already runs 4 jobs at once, each waiting 900 ms for its page: about 4.4 pages a second, close to the limit of 5. A second worker lifts it to 4.9 a second, the limit itself, and a fourth adds nothing (290 to 292 pages a minute): the shared bucket (ADR-005) lets one site get one request per 200 ms however many workers ask. With the looser limit, the same workers scale almost in a straight line (263, 521, 1,010), because the bottleneck is then the workers' own slots. So more workers help until one site's limit is reached; past that, they help only across several sites, or with work that isn't a request. The jobs split evenly (about 150 each with 4 workers), and the site never got more than 5 requests in any second at the configured limit.

### 6.7 Known limits and future work

- **Stanford is slow, and under load it sends searches to its login page.** In the full crawl, a rendered results page took 5 to 108 s (median 52 s), with up to about 15 in flight. 29 of its 45 pages answered with a redirect to `/login`. The redirect check refuses that hop, because the brief bans crawling behind logins, so those pages were kept empty, with no courses: the 107 courses came from 13 results pages. On the browser path, the page load and the wait for the footer each get the 180 s timeout, so one Stanford page can take about 360 s.
- **A job waiting for its site's token holds a worker slot.** All sites share one queue, taken in order, so a site with a long backlog fills the slots while its jobs wait their turn at that site. In the full crawl, Yale finished 1 page in its first 3 minutes while AUB's and Stanford's jobs held all 16 slots. Future work: give the job back to the queue (delayed) when the token isn't there, instead of waiting in the slot.
- **Search pages can repeat a result** (ADR-014). Search uses page numbers, so if a better match is saved between someone's page 1 and page 2, every result moves down one and page 2 starts with the last result of page 1. I accepted it: it is rare, never wrong data and never a missing document. Continuing after the last score, or freezing each search's results, would be more moving parts for a rare, harmless case.
- **The per-site browser setting misses silently** (ADR-007's price). If one page of a site set to `static` needed JavaScript, it would be fetched plainly and saved without that content, and nothing flags it. A person sets the setting by looking at the site, and fixes it if the site changes.
- **The versioning's limits** are in §4: links aren't in the hash, and a Stanford course that drops out of the results is never marked removed.
- **Two container gaps I left open:** the base images aren't pinned by digest, and compose sets no memory or CPU limits. The memory limit is what would keep one worker's browser from taking the whole machine.
- **Stanford's sample has no computer science courses.** The crawl starts at Stanford's home page and follows department links in page order, so within the 45-page limit its 13 results pages came from chemical engineering, energy, management and sustainability, among others. The brief's 100+ documents are met, and AUB and Yale cover computer science. For Phase 2, where the data gets used, the Stanford crawl will start from its computer science and AI departments.
- **The bonus, autoscaling on queue length,** isn't built.
- **More Lebanese universities.** LAU first (adding a site is settings plus selectors), then the other Lebanese catalogues, toward one place where a student in Lebanon can compare programmes across universities.
- **Future work:** stop retrying a URL that failed in two or three crawls at separate times (today each new crawl tries every URL again, because the job id includes the crawl id); search inside older versions, shown as their own section (today the document page lists every version); fuzzy search for typos (ADR-012); a hash of only the links inside the page's content.

---

## 7. Compliance: robots.txt, terms of service and rate limits

| Site | robots.txt | Terms of service | Rate limit (gap between requests) |
|---|---|---|---|
| AUB | Allows the catalogue paths; `Disallow: /*?*/`. I skip **every** URL with a query string, stricter than robots.txt. | No terms page found at `aub.edu.lb/terms`, the address I checked (the catalogue itself is served from `www.aub.edu`): robots.txt governs. | 1 s |
| Stanford | None (404): every path allowed by convention. Login and profile pages are never followed. `/browse` (older years only) and `/about` (site information) are skipped. | stanford.edu/site/terms.html, read in full: no anti-scraping clause. It restricts republishing ("may not copy, reproduce, retransmit, distribute, publish"): see "Republishing the export" below. | 2 s, gentler because the site is slow |
| Yale | Clean: only admin and internal paths disallowed. Menu links on http are upgraded to https. | No site-wide terms page found (`yale.edu/terms` is empty): robots.txt governs. | 1 s |

**How robots.txt is honoured.** It is checked twice: when a link is found, and again right before its own fetch. The second check is mainly for compliance, because the rules may change during a crawl. A disallowed URL is skipped, and the crawl goes on. A robots.txt `Crawl-delay` longer than the site's gap wins. An unreachable robots.txt is retried after 60 s instead of blocking the site for the whole run. Good rules refresh after 24 h.

**User-Agent with a contact:** `FtounyCourseCrawler/0.1 (+https://github.com/jihadftouny/distributed-web-scraper; contact: ftouny@outlook.com)`.

**The rate limit is per site and shared by all workers** (ADR-005, §6.1). It counts one request per page. On the browser path, the files the browser loads with a page (scripts, styles) aren't counted separately.

**Redirects on the browser path are checked on every hop** (ADR-007). I found the gap on Nov 29. The plain fetch follows redirects by hand and checks scope and robots.txt before every hop. The browser followed them itself and only reported where it ended. Playwright's request hook never sees redirect hops. So the browser path now makes the page request itself, with redirects off, and runs the same check on each hop. Navigations started by the page's own script are checked too. If the check says no, the request never leaves, and the page I was on is kept. A test proves it: the test site's own request log shows that a refused redirect or script navigation never arrives, while allowed ones still work (Dec 1). In the full crawl, this check is what kept Stanford's redirects to its login page from being followed (§6.7).

**No logins, paywalls, CAPTCHAs or bot-detection bypass.** Stanford's login and profile pages are never followed. Sites behind a login or bot protection were rejected (below).

**No secrets in the repository** (ADR-019, §5). The token secret and the two passwords are empty in `.env.example`; with no `.env`, the API generates them at every start.

**A security check after the encryption news (Dec 3).** Late November brought headlines about AI and encryption. I checked every use of cryptography in the code: bcrypt for the two passwords, HS256 (a shared-secret signature) for the login token, random bytes for the secret and the job ids, SHA-256 and SHA-1 as fingerprints and ids. All of it is the shared-secret and hashing kind, which the news doesn't affect, so nothing needs to change. The only public-key use is the ordinary HTTPS connection when the workers fetch pages, and those pages are public, so there is nothing secret to capture and decrypt later. The containers run Node 22, whose HTTPS doesn't yet offer the new post-quantum key exchange; moving to Node 24 later brings it with no code change.

**Republishing the export.** The repository is public, and the sample export is in it (`export/`). The facts per site:

- **AUB:** no terms page found (above). `aub.jsonl` holds 200 catalogue pages as cleaned documents; `several-versions.json` is a labelled copy of one AUB page.
- **Yale:** no site-wide terms page found (above). `yale.jsonl` holds 598 catalogue pages.
- **Stanford:** its terms restrict republishing (above). `stanford.jsonl` holds 107 courses: the catalogue listing of each (its code, title, description as Stanford wrote it, units and class schedule), never course material such as lectures, slides, syllabi or readings.

**My decision (Dec 4):** the Stanford file stays, because the brief asks for 100+ documents per site, but the instructors' names and any email addresses are taken out when the export is written (`npm run export` does it, with tests). They were the only personal data in it, and the data doesn't need them. What is left is the public catalogue listing any visitor sees. The crawled database keeps the pages as fetched, and it is never published.

**Sites I rejected for compliance or reachability (Nov 24):**

- **Coursera.** robots.txt allows course pages, but its Terms of Use forbid "any form of content, data, or text scraping ... through manual, mechanical, or automated means". The brief says: if the terms forbid crawling, pick another site. **The lesson: robots.txt allowing it is not permission. The terms are the other half.**
- **Class Central and OER Commons.** robots.txt answered 403 (bot protection). The brief bans bypassing bot detection.
- **courses.harvard.edu.** Its TLS certificate is for `my.harvard.edu`, an app behind a login. The brief bans crawling behind logins.
- **OpenLearn.** Unreachable from the machine that runs the crawler (connections to port 443 fail), while outside services reach it.

**The lesson from the selection:** verify reachability, robots.txt and rendering from the machine that will run the crawler, before writing any code. Two of my three original picks failed for reasons no code would fix.

---

## 8. What Phase 2 adds, its architecture, and one question from URL to cited answer

Phase 2 turns the crawled catalogs into a system that answers questions with citations: plain retrieval (RAG) and, for Track 1, a knowledge graph (GraphRAG). Every number below comes from `docs/report-notes.md` (Phase 2 parts), `docs/decisions.md` (ADR-020 to ADR-036) or the result files in `eval/results/`. The questions are in `eval/questions.json`.

### 8.1 The track, and the Phase 1 gap I fixed

**The track: Track 1, GraphRAG (ADR-020).** *Rejected: Track 2, structured extraction.* A lower ceiling, and declaring it closes the way back to Track 1. I kept Track 2 as the fallback if the graph could not be finished.

**The Phase 1 gap fixed: one document per Yale course (ADR-021).** In Phase 1 a Yale subject page was one document: the Computer Science page is one heading over 139 blocks, about 70 courses. Phase 2 answers questions about courses, so I made each course its own document, the way Stanford's already were. The split ran on the stored pages (`npm run split-courses -- --site yale`, 21 s), with no re-crawl: **2,712 course documents from 108 subject pages, 0 rejected**, 1,387 of them cross-listed. A changed course now makes a new version of that course alone. AUB stays one document per page, because its pages hold requirement lists, not course descriptions.
*Rejected: keep one document per page and make each chunk one course.* No change to Phase 1, but a change to one course would still make a new version of a page of 70.

**The database image** moved from `postgres:17-alpine` to `pgvector/pgvector:pg17`: the same Postgres major version, the data volume kept, the indexes rebuilt once.

**A Phase 1 gap not fixed.** The Phase 1 report said the Stanford crawl would start from its computer science and AI departments in Phase 2. It was not re-crawled: Stanford still holds its 107 courses from Phase 1, so Stanford questions are about the departments it has (for example energy and chemical engineering).

### 8.2 What the architecture adds

![Phase 2 architecture: the Phase 1 containers plus the model queue on the same workers, pgvector and the graph tables in Postgres, Gemini, and the Ask and Graph pages](../diagrams/architecture-phase2.svg)

| Part | What it does | Decision |
|---|---|---|
| Model queue (`models`, BullMQ) | A second queue beside the crawl queue, taken by the same worker containers. Job kinds: `index` (chunk and embed one version), `ask`, `search`, `extract` (one chunk into the graph), `judge`. The API never calls a model: it queues a job and waits for its result. Phase 1's retries, backoff and dead-letter queue apply as they are: Gemini answered 429 at the start of the full index, and the queue retried. | Brief |
| pgvector in Postgres | `chunks` with their 1,536-number embeddings, an HNSW index (cosine distance), searched next to Phase 1's keyword index. | ADR-023 |
| Graph tables in Postgres | `kg_node`, `kg_alias`, `kg_edge`, `kg_evidence` (every node and edge links to its chunk, version, URL and supporting sentence), plus `kg_extractions` (the cache), `kg_rejections`, `kg_merges`, `kg_pending` and the batch tables. A CHECK constraint holds the ontology's types. | ADR-025 |
| Gemini (hosted) | Embeddings, answers, extraction, re-ranking and the judge, behind one model interface. The full graph was extracted through the Gemini Batch API, from `npm run graph` on the host. | ADR-024, ADR-027 |
| UI: Ask and Graph pages | Ask: a question, RAG or GraphRAG, the answer with numbered citations and their sources, a "No source for this" badge on a refusal, and in GraphRAG the subgraph the answer used. Graph: find a node, show 1 or 2 hops, click an edge to see its sentence and page. | |

*Rejected for the vector store: Qdrant* (ADR-023). One more container, and a second copy of every chunk to keep in step whenever a page gets a new version. With pgvector one query joins the vector search, the keyword search, the site filter and "latest version only".

**Where the prompts live.** The answer prompt is `src/rag/prompts.ts` (static rules first, the question last); the extraction prompts are `src/graph/prompts.ts` (version 1 builds the graph; versions 2 and 3 were measured, §10); the re-ranking prompt is in `src/rag/rerank.ts`.

### 8.3 Sequence: from a crawled URL to a cited answer

![Sequence: a crawled page gets a new version, which queues an index job (chunk, embed, store) and puts its chunks on the graph's waiting list; later a question goes from the Ask page through the API and the model queue to hybrid search, optional re-ranking, the graph's facts in GraphRAG mode, and the cited answer or a refusal](../diagrams/ask-sequence.svg)

- **Indexing.** When a crawl saves a new version of a page from AUB, Stanford or Yale, the worker queues one `index` job per chunking setting. The job chunks the version (§9), embeds only the texts that have no vector yet (a cache by content hash), and writes the vectors before the chunks, so a chunk never exists without its vector. Only the changed page is re-chunked; search reads only the latest version. `npm run demo:changed-page` shows it end to end: it crawls the test site's copy of AUB's admissions page through the queue and workers, indexes it and asks for the fall 2027-28 regular admission deadline ("December 20, 2026", cited from version 1); then it edits the date on the test server, re-crawls (version 2), re-indexes and asks again ("January 10, 2027", cited from version 2 only). On Dec 10, 8 of 9 full runs passed, at about 5 s and under one cent a run; the one failure was the model leaving out the inline [n], so the citation check refused the answer.
- **The graph.** A new version removes its old facts at once (free, no model call) and puts its chunks on a waiting list; `npm run graph -- reextract-pending` sends the list as one half-price batch. I chose to send it by hand until the change-rate log shows how often pages change, because cost is my top priority (ADR-030). *Rejected: re-extract every new version at once,* which spends money on every re-crawl without asking.
- **A question.** The API queues an `ask` job and waits. The worker scopes the question (a question that names one university searches only that one, ADR-026), embeds it, and runs the hybrid search: vector and keyword lists of 40 candidates each, merged by reciprocal rank fusion. A university the question covers but the top results miss gets its 2 best chunks added. In RAG mode, a Gemini call re-orders 20 candidates and the best 8 go on (ADR-035). In GraphRAG mode, the question's course codes and names find the seed nodes, one recursive query walks 2 hops (and the prerequisite chain forward up to 4), and the model gets the facts, the chunks they came from, and the 5 best search chunks as a safety net (ADR-029).
- **The answer.** The model answers from the numbered sources only, citing [n]. Then the code checks it: a citation to a source not given is removed, a quoted snippet not found in its source is replaced, and an answer left with no valid citation becomes the refusal. A partial answer is allowed when the sources hold part of it (ADR-026).

---

## 9. Chunking, and the two settings compared

**My choice (ADR-022), setting 1, the default:** one course is one chunk; other pages split on their headings; anything still too big is cut into pieces of about 500 tokens, each starting with the last one or two sentences of the one before; tables stay whole as Markdown, and a table too big for one chunk is split by rows with the header row repeated and a caption. Nothing goes over 1,500 tokens. Each chunk stores its document ID, version, source URL and heading path. **Setting 2** is the same rules with pieces of about 200 tokens, to test size and overlap.

*Rejected: semantic chunking as the second setting* (my first pick). It would mostly find the boundaries the structure already gives, between courses and at headings. *Rejected: one chunk per page:* a Yale subject page is up to 22,000 words, and one embedding would blur 70 courses together.

**What was indexed:** 3,509 current documents (AUB 200, Stanford 107, Yale 3,202: 2,712 courses and 490 other pages). Setting 1 made 8,053 chunks (1.87 M tokens), setting 2 made 15,610 (2.18 M tokens); 0 failed jobs.

**The comparison** (Dec 9, RAG mode, the 30 questions, k = 8, each setting run twice; `eval/results/rag-s1-chunking-*.json`, `rag-s2-chunking-*.json`):

| | Setting 1 (500 tokens) | Setting 2 (200 tokens) |
|---|---|---|
| Single fact (10) | 95%, 85% | 80%, 80% |
| Several universities (6) | 67%, 67% | 75%, 75% |
| Multi-hop (8) | 69%, 81% | 75%, 69% |
| Listing (2) | 100%, 100% | 100%, 100% |
| Unanswerable (4) | 100%, 100% | 100%, 100% |
| **All 30** | **83%, 83%** | **82%, 80%** |
| Recall@5 | 100%, 100% | 100%, 100% |
| Tokens sent to the answer model, per question | about 3,140 | about 2,020 |
| Cost per question (answer and re-ranking) | $0.0026 | $0.0022 |
| Time per answer (median) | 1.9 s | 1.9 s and 2.0 s |

- **Overall it is a tie inside the noise** (runs of one setting move by about two questions).
- **Setting 1 wins single facts,** in both runs: setting 2 refused q05 and q17 both times. A 200-token piece can hold the answering sentence without the lines around it that the model needs to be sure.
- **Setting 2 wins questions across universities** (75% against 67%): eight small pieces leave room for both universities' pages.
- **Setting 2 is cheaper,** about 15% per question. **I kept setting 1 as the default** (Dec 9): single facts are the most common question, and the cost difference is a fraction of a cent.

---

## 10. Models, one alternative each, and the total cost

Every model sits behind one interface, with the provider chosen by a setting (ADR-024). Gemini is the only provider built; I chose hosted Gemini because I already had the account, and the local models that fit the laptop's GPU are weaker, most of all at valid JSON.

| Role | Model | Rejected alternative, and why |
|---|---|---|
| Embeddings | `gemini-embedding-001`, asked for 1,536 numbers (a pgvector index takes at most 2,000; the default is 3,072) | OpenAI embeddings with Gemini answers: my fallback if Google had no embedding model, and it has one |
| Answers | `gemini-3.5-flash-lite` | Local models through Ollama: free, but weaker, and the download is a real cost on a mobile data line |
| Graph extraction | `gemini-3.5-flash-lite`, prompt version 1, through the Batch API | `gemini-3.1-flash-lite` with prompt v2: 45% cheaper a text, but 39% fewer program requirement edges on the same chunks (it dropped elective lists); prompt v3 still stayed 41% under on the densest listings (ADR-027) |
| Judge (evaluation) | `gemini-3.8-flash`, a different model from the one that answers (ADR-026) | Gemini 3.5 Flash: too close to the model it grades |
| Re-ranking (bonus) | `gemini-3.5-flash-lite`, one extra call per question (ADR-035) | A local re-ranking model on the GPU: a download, and another service to run |

**Prices** (Google's pricing page, read Dec 7, 2026): `gemini-embedding-001` $0.15 per million input tokens; `gemini-3.5-flash-lite` $0.30 per million in and $2.50 out; the Batch API is 50% off.

**Cost, estimated first, then measured:**

| Item | Estimate | Measured |
|---|---|---|
| Embedding both settings (2.86 M tokens embedded, the rest cache hits; 8.3 min) | $0.43 | **$0.43** |
| Graph extraction, eval subset (292 texts, synchronous) | | $1.09 |
| Graph extraction, the rest of the catalog (6,457 texts, Batch API) | $11.61 | **$4.44** ($0.00069 a text) |
| **Graph extraction in all** | | **$5.54** (synchronous at the subset's rate: $24.40) |
| One question, RAG with re-ranking / GraphRAG (answer model; the judge adds about $0.0009) | | $0.0026 / $0.0019 |
| **Everything the project sent to Gemini** (indexing, extraction, the cost tests, every evaluation run and the judge), to Dec 10 | | **$11.15** |

The total is the sum of `model_calls` on Dec 10 ($11.13) plus $0.0143 of judge calls recorded only in a result file. About half of it is the graph; most of the rest is measurement: the cost tests before the full graph and every evaluation run, each run twice.

**How the extraction got cheaper (ADR-027).** Synchronous extraction of the whole catalog was projected at $24.40, over the project's $20 cap. I measured four options first: thinking off (no saving: the model already thinks at "minimal"), the cheaper 3.1 Flash-Lite (a thinner requirements graph), a local Qwen model (not tried: the download, and a smaller model than the one that had already failed) and the Batch API (the same model and request at half price; a 40-text pilot landed inside the synchronous path's own run-to-run spread). I chose the Batch API.

**Speed.** The median answer takes about 1.4 to 1.5 s in GraphRAG mode and 2.1 to 2.2 s in RAG mode with re-ranking (the extra call), from the `ms` field of the result files.

---

## 11. The ontology (Track 1) and the merge check

**Five node types and eight edge types** (`graph/ontology.md`, ADR-025). I kept what each site has instead of forcing one shape on all three: AUB has programs and requirement lists, Yale has course descriptions, instructors and prerequisites, Stanford has courses.

| Node | Same entity when | Edge | From → To |
|---|---|---|---|
| Course | same university + same code (Yale's old numbers below) | REQUIRES | Course → Course |
| Instructor (Yale only) | same university + same name without titles | CROSS_LISTED_AS | Course → Course |
| Department | same university + same code | TEACHES | Instructor → Course |
| Program (major, minor, other) | same university + same name | BELONGS_TO, OFFERED_BY | Course → Department, Program → Department |
| Topic | same name, lower-cased | MEMBER_OF, COVERS, PROGRAM_REQUIRES | Instructor → Department, Course → Topic, Program → Course |

- *Rejected: the brief's example ontology as is* (Course, Instructor, Department, Topic): it has no place for AUB's programs, the one kind of graph data AUB holds.
- *Rejected: instructors for all three sites:* Stanford's names would come back into the graph, against my Dec 4 call (its terms restrict republishing). Stanford's instructors' names are removed before chunking.
- **Topics in the model's own words** (ADR-034). *Rejected: a fixed list of about 30,* which has to be written and kept, and loses any topic not on it. The price: near-duplicates such as "ML" and "machine learning".
- **The walk reaches departments and topics but does not walk through them** (ADR-031). One department links to hundreds of courses. *Rejected: walking through them,* which floods the model with loosely related courses that only a bigger, pricier model could sort out.

**Extraction.** Each chunk is an `extract` job. Phase 1's fields give the course, its department, cross-listings and, on Yale, instructors and terms, with no model call. The LLM adds prerequisites, program requirements, topics and offering departments, as JSON. Every LLM item is checked against the ontology before it is stored: an unknown type, a relation the model may not produce, a prerequisite that is not a course code, or a supporting sentence not found word for word in the chunk is rejected and logged with its reason. One extraction per distinct text, model and prompt version (the cache).

**A failure found and fixed: invalid JSON (ADR-028).** 65 of the 6,457 batch replies (1.0%) were not valid JSON, so those texts lost all their LLM facts. The cause: the request named the format but never gave Google the shape, so the model wrote JSON word by word and sometimes dropped a key's quotes (`span:` for `"span":`), almost always on its first Topic node; at temperature 0 the same input repeated the same slip. The fix: a response schema on every extraction request, which constrains the output on Google's side, plus a small repair for a bare key as a safety net. All 65 are now valid, and so are the 7 older failures: no JSON failure is left in the cache. On the 13 heaviest requirement lists the schema gave 686 requirement edges against 695 without it: level.

**Exact quotes stay (ADR-033).** 1,955 items were refused only because the model reworded the supporting sentence. I built a close match (80% of the words in one sentence of the chunk), measured it on four GraphRAG runs (77% average against 76.5% without it, inside the noise) and in a sample of 10 admitted facts, 9 were true. I switched it off: the gain is inside the noise, and exact quotes keep the promise that every link shows a sentence really on the page.

**Identity and the merge check.** The same course is the same university and the same code, exactly, unless the data proves otherwise. Yale's titles use four-digit numbers ("CPSC 2010") while its prerequisite text uses the old three ("CPSC 201"), so two rules join them: a course's "Formerly X" line (certain), and otherwise an old code with a 0 added, if that course exists (looser). *Rejected: exact codes only,* which would leave every Yale prerequisite pointing at a course that doesn't exist.

| Merge check | Result |
|---|---|
| Merges by the add-a-0 rule | 138, over 38 Yale subjects |
| Merges by the "Formerly" rule | 2 (ENGL 255 and ENGL 429 into ENGL 3459), certain by the catalog's own line |
| **Hand check: 20 add-a-0 merges drawn evenly across the full graph** | **20 of 20 correct (100%)**; none undone |

**The graph today** (counted in the database, read-only, Dec 10):

| Nodes | Count | Edges | Count |
|---|---|---|---|
| Course | 5,609 | COVERS | 10,155 |
| Topic | 5,587 | PROGRAM_REQUIRES | 8,113 |
| Program | 1,401 | BELONGS_TO | 3,139 |
| Instructor | 1,162 | TEACHES | 2,833 |
| Department | 444 | CROSS_LISTED_AS | 2,798 |
| | | REQUIRES | 1,936 |
| | | MEMBER_OF | 1,876 |
| | | OFFERED_BY | 566 |
| **Ontology total** | **14,203** | **Ontology total** | **31,416** |
| Page (bonus 2, off) | 710 | LINKS_TO (bonus 2, off) | 13,334 |

Evidence rows: 188,303. The ontology totals match the count recorded after the last JSON fix (14,203 nodes, 31,416 edges). The Page nodes and LINKS_TO edges stay in the graph, reached by nothing while the bonus is off.

---

## 12. Evaluation, RAG against GraphRAG, three failures, and what's next

**How it is measured.** 30 questions (`eval/questions.json`), each checked against its pages: 10 single facts, 6 across two universities, 8 multi-hop, 2 listings by instructor and 4 unanswerable. `npm run eval` sends each one to `POST /ask`. Recall@5: an expected source URL among the first 5 sources. Correctness: graded by the judge, `gemini-3.8-flash`, against the expected answer (right 1, partly right 0.5, wrong 0); the judge sees the question, the expected answer and the system's answer, never the sources. **I hand-graded 10 of the judge's grades and agreed with all 10.** Setting 1, k = 8, every configuration run twice, because one run moves by about two questions.

**Results per category** (Dec 9). RAG without re-ranking is the baseline; RAG with re-ranking is today's RAG. Today's GraphRAG is the baseline graph: the close match was on in the runs labelled "final" and was switched off afterwards (ADR-033), so the baseline runs are the ones that match today's setup.

| Category | RAG, no re-ranking | RAG, re-ranked (today) | GraphRAG (today) |
|---|---|---|---|
| Single fact (10) | 80%, 80% | 75%, 95% | 75%, 65% |
| Several universities (6) | 67%, 67% | 67%, 67% | 67%, 67% |
| Multi-hop (8) | 63%, 63% | 88%, 63% | 75%, 75% |
| Listing (2) | 100%, 100% | 100%, 50% | 100%, 100% |
| Unanswerable (4, refused) | 100%, 100% | 100%, 100% | 100%, 100% |
| **All 30** | **77%, 77%** | **82%, 78%** | **78%, 75%** |
| Recall@5 | 96%, 96% | 100%, 100% | 100%, 100% |
| Answerable questions refused (of 26) | 1, 1 | 2, 3 | 2, 3 |

Files: `rag-s1-baseline-*`, `rag-s1-final-*` and `graph-s1-baseline-*` in `eval/results/`. Over its four runs (these two and the two re-ranking runs, 83% and 87%), RAG with re-ranking averages 82.5%.

**RAG against GraphRAG.**
- **GraphRAG wins chains:** multi-hop 75% and 75% against plain RAG's 63% and 63%. The graph walks "CPSC 4370 needs CPSC 2230, which needs CPSC 2000 or 2010, which need CPSC 100 or 112"; search finds passages that look like the question, not the step after.
- **RAG wins single facts:** 80% against 65% to 75%. Graph facts and their chunks take source slots, and the one chunk that holds a plain fact can drop out (failure 1).
- **Re-ranking closed most of the gap for RAG** (multi-hop 63% to 81% in its two runs; q23, RAG's missing second hop, fixed in both), so today the two modes are close overall: RAG 82.5% on average, GraphRAG 75% to 78%.
- **Both refused all 4 unanswerable questions in every run,** and retrieval found a right page for 96% to 100% of the questions.

**The bonuses and the other switches, each measured twice and kept only if it helped** (my rule for every switch: "if it stayed the same, then we're not going to keep it"):

| Change | Measured | Kept? |
|---|---|---|
| Re-ranking with Gemini, bonus 1 (ADR-035) | RAG 83% and 87% against 77% and 77%; GraphRAG 78% and 73% against 80% and 78%, multi-hop 81% and 75% down to 63% and 63% | **RAG only** |
| Link-table edges, bonus 2 (ADR-036): 710 Page nodes, 13,420 LINKS_TO edges when built | GraphRAG 72% and 77% against 80% and 78%; several universities 67% down to 50% and 58% | Built, **off** |
| 12 sources instead of 8 (ADR-032) | RAG 77% and 80% against 82% and 81%; GraphRAG 78% and 80% against 82% and 78%; about 30% more cost | **8** |
| Close match for reworded sentences (ADR-033) | 77% over four runs against 76.5%; about 1 in 10 admitted facts looked wrong | Built, **off** |

### Three failures, and why

Retrieval found the right page in every failing case. The losses happen after retrieval.

**1. GraphRAG cannot name AUB's computer science chair; RAG can (q05).** GraphRAG refused in both runs; RAG answered "Shady Elbassuoni", cited. The chair's name was in RAG's 7th chunk. In GraphRAG the graph's facts and their chunks fill the sources, and the 5 safety-net chunks no longer reach that one; my ontology has no "chair" relation, so the graph cannot carry the fact either. With re-ranking in GraphRAG the chunk came back and q05 was right in both runs, but re-ranking broke the chains, so I kept the safety net and left re-ranking off there. The safety net is still my choice (ADR-029): without it, every gap in the graph becomes a refusal. *Rejected: the graph's facts and their pages only,* which shows the graph's own value most clearly.

**2. RAG stops after the first prerequisite (q18, q23).** "Which chain of courses leads to Yale's CPSC 4370?": RAG finds CPSC 2230 and stops, because nothing in the question looks like the step after it. This is the gap the graph fills: GraphRAG answered q18 right in both runs. An earlier version of the walk had the same problem from the other side: CPSC 2230 is required by about 40 other courses, and those links filled the walk's 60-edge cap before the second hop. I fixed it by walking the forward chain first, and an integration test pins it (65 courses requiring the seed, the chain still returned).

**3. An AUB-only question got Yale facts (q05, q22): a bug, found and fixed.** A question that names one university must search only that university (ADR-026), but in GraphRAG mode q05 and q22 had Yale and Stanford pages among their facts. The cause: a Topic node belongs to no university, and the walk from a topic stepped onto every university's courses (q05's evidence: 44 AUB, 15 Yale and 1 Stanford before; 60 AUB after). Now the walk steps only onto nodes of the question's universities (topics excepted), and the fact chunks are filtered the same way. `src/graph/scope.integration.test.ts` fails before the fix and passes after.

**Two more found and fixed on the way:** the AUB "data structures" question, refused because its chunks ranked #40 and lower (fixed by the one-university scope and phrase matching; refused before, partly right after, ADR-026), and the invalid JSON in extraction (§11, ADR-028).

**Limits I know of.** q22 (the AUB minor's courses in the focus area) is a borderline refusal that flips between runs. The graph cannot hold "or permission of the instructor" (a REQUIRES edge needs a course at its end), so q19 relies on the chunk. One AUB program is missed because its page is the 10th result and 8 reach the model (ADR-032).

### What's next

- **A router that picks RAG or GraphRAG per question** (ADR-032). Simulated from the real runs: RAG alone 81%, GraphRAG alone 78%, a perfect router by question type 84%. That is a ceiling: a real router has to guess the type and would land lower, within about one run's noise. At best about 3 points, for a second model call per question, so I left it as the next step.
- **Backup model providers** (ADR-024): OpenAI and DeepSeek behind the same interface, one adapter and one setting each, so one outage never stops the system.
