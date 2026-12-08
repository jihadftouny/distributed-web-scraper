# Report notes: Phase 1 Distributed Web Scraper

Working notes for the report (15 points). The sections follow the brief's "Report and video" list, in its order. The report PDF is assembled from this file.

**How this file is kept**
- **One place per fact.** A point lives in the section it belongs to and nowhere else; other sections point to it.
- **Final decisions only.** When a decision changes, the entry is rewritten in its final form. An earlier pick appears only as a rejected alternative, with its reason.
- **Decisions live in `docs/decisions.md`.** §5 lists each ADR in one line and never copies its text.
- **This file is public** (the repo is public): nothing private goes in it.

Status: ✅ decided or measured · 🟡 to verify · ⬜ open (the step that settles it is named).

## 1. Theme and the three sites

✅ **Theme: "How AI/CS is taught"**, in two classes of sites:
- **The Lebanese class:** AUB. LAU is not in Phase 1: it is the first site to add next, then more Lebanese universities (report §6.7).
- **The world-university class:** Stanford, Yale.

**Why (his call, Dec 4, as the report says it):** he has long wanted one place where students can find the courses that fit them, across universities, and this project was the chance to start it. He also teaches AI and writes AI courses, so a dataset of how AI/CS is taught is useful for his own course work. The two classes allow cross-site questions in Phase 2 that a single class can't ask ("what AI diplomas exist in Lebanon vs abroad", "how do syllabi differ between a Lebanese and a world university").

| Slot | Site | Brief's requirement | Status |
|---|---|---|---|
| A | AUB catalog (`www.aub.edu`, catalogue 2026-27) | Mostly static HTML | ✅ server-rendered pages with real catalog content; config `render: "static"` |
| B | Stanford ExploreCourses (`explorecourses.stanford.edu`) | Content rendered by JavaScript | ✅ a search page first returns a reload script (796 bytes, zero results in the raw HTML); the courses exist only after it runs; config `render: "browser"` |
| C | Yale catalog (`catalog.yale.edu`, CourseLeaf) | Pagination or infinite scroll, with 500+ pages | ✅ thousands of server-rendered course pages. Yale has **no pagination**: the 500+ pages are reached through sections and sub-pages. The instructor confirmed this counts (Nov 29): site C is about load on the queue and the workers. |
| next | LAU catalog | Not in Phase 1: the first site to add next (report §6.7) | robots.txt and terms checked when it is added |

**How the sites were chosen (Nov 24):** five candidates were narrowed openly. USJ was dropped (French-language catalog: data Jihad can't check is data he shouldn't ship). LAU moved to a stretch extension, to be added at the end to show that "add a site = config + selectors" is true (Dec 4: not added in Phase 1; the first site to add next). courses.harvard.edu and OpenLearn failed verification and were replaced by Stanford and Yale (§7), which keep the two classes and sharpen them: Lebanese universities vs world universities.

✅ **Diplomas and certificates are not in Phase 1.** Bootcamp-only sites are tens of pages, so they can't fill slot C's 500+. A `credential_type` field (degree course, professional diploma, certificate, short course) and continuing-education pages were planned (Nov 24) and not built: no such column or crawl exists.

✅ **English only.** All crawled content, the report and the video are English: parsing stays deterministic (no language detection), documents stay comparable across sites, and it matches the course's working language.

## 2. Architecture diagram and the life of a URL

✅ **Drawn** (Dec 4): `docs/diagrams/architecture.svg` and `docs/diagrams/url-life.svg`, in the report's §2. The content below is decided and built.

**Containers** (`docker-compose.yml`): `api`, `worker` (scaled with `--scale worker=N`, no code change), `db` (Postgres 17), `redis` (Redis 7), `testserver` (the local test site that fails on demand), `ui` (the web UI).
- **Redis** holds the shared state: the job queue (BullMQ); each crawl's limits, seen-set, and done and failed sets; two indexes of the crawls, newest first (every crawl, and one per site), so the dashboard finds each site's latest crawl in one read; one token bucket per site. It writes to a volume with the append-only file, so the queue and the failed jobs survive a Redis restart (up to about a second of writes can be lost: fsync once a second).
- **Postgres** holds the pages (§4).
- **The API** (Express, ADR-011) is stateless like the workers: a login is a signed token, not a session, so nothing about a user lives in its memory. It reads Postgres (documents, versions, search) and Redis (crawls, the queue, the workers connected) directly, and writes only by starting a crawl or retrying a dead letter, through the same two functions as the CLI (`startCrawl()`, `retryDeadLetter()`). It never fetches a page itself, apart from the robots.txt check of a new crawl's start URLs. A document's id in the API is its site and document key (ADR-008), base64url-encoded so a URL fits in a path. The UI (Step 5d) reaches it through its own container's web server (ADR-017).
- **The UI** (`ui`, Step 5d, ADR-015 to 017): React built with Vite, and Bootstrap, served by nginx on http://localhost:8080. nginx forwards `/api/*` to the api with `/api` stripped, so the browser sees one address: the HttpOnly, SameSite=Strict login cookie goes with every call and no CORS is needed. The image is built in a Node stage (the same Debian base) and holds only the built files on `nginx:1.28-alpine` (93 MB). It starts once the api's healthcheck passes (`/health` answers 200) and restarts when the api is recreated, because nginx looks the api's address up once. Who's signed in is a React Context filled by `GET /auth/me` after a reload; any 401 sends the user back to the login page. The dashboard polls every 5 seconds, each part on its own: one row per site (`GET /sites`, then each site's latest crawl and its URLs by result), the queue and workers once (`GET /health`), and, for an admin, the dead letters. Search snippets are the only HTML the UI renders from the API (escaped by the API, `<mark>` around the matches); a raw page is shown only as text. Every API call is logged in the browser console and every request in the ui container's log, in the project's log style.
- **Workers are stateless:** nothing the other workers need lives in a worker's memory. Every container runs the same image with the same settings, so scaling is only "run more copies". Each worker runs up to 4 jobs at once: most of a job is waiting (the site, the rate limit), so one thread takes turns between them.
- **Images:** one Debian base (`node:22-bookworm-slim`) for api and worker; Alpine was rejected because Playwright's Chromium needs glibc. The worker image is **1.28 GB because it carries Chromium**; the api image has no browser. Each worker container gets 1 GB of shared memory for the browser (Docker's 64 MB default makes it crash on big pages). The Dockerfile follows the Session 11 checklist (manifests copied first, `npm ci`, multi-stage, `.dockerignore`, slim base, `USER node`). **Browser memory, his point (Dec 1):** one browser per worker, and each job opens its own session (a private tab) in it, so the open tabs are capped by the jobs a worker runs at once (`WORKER_CONCURRENCY`, 4); more tabs would need more memory, so the cap is the balance between speed and memory. ⬜ Two gaps to close before submission: no digest pin on the base images, no memory or CPU limits in compose (the limit is what keeps a worker's browser from taking the whole machine).

**The life of a URL, including retries** (the flowchart's steps):
1. **Found** on a page, or given as a start URL (`npm run crawl` or the API's `POST /crawls`, both through `startCrawl()`, which saves the crawl's mode, incremental or full, with it: ADR-018). **Normalized** into one standard form, so the seen-set never counts two spellings of one page as two pages: relative links resolved, scheme and host lowercased, the `#fragment` dropped, tracking parameters removed and the rest sorted, http upgraded to https where the site's config says so. AUB's paths are lowercased too: its SharePoint server serves `/Pages/` and `/pages/` as the same page (checked Nov 27). A pure function, unit-tested on plain strings.
2. **Scope**, then **robots.txt**. Scope comes first, so we never download the robots.txt of a site we aren't crawling. Out of scope or disallowed: dropped and counted.
3. **Admitted** by one Redis script in a single step: already seen? room under the page limit? then add it. Too deep (past the crawl's maximum depth): refused before asking Redis.
4. **Queued** as one job per URL, holding the crawl id, the site, the URL and its depth. The job's id is made from the crawl id and the URL, so the queue refuses a second job for the same URL in the same crawl.
5. **Taken** by a free worker, which locks it (30 s, renewed every 15 s while it works).
6. **robots.txt checked again**, right before the fetch.
7. **A token from the site's bucket** (§6 shows why the limit must be shared). No token: "come back in n ms", wait, ask again.
8. **Fetched** plainly or in the headless browser, as the site's config says (`render`); in the browser the page is read once one element the real page has appears (Stanford: its footer). Every redirect hop, on either path, is checked for scope and robots.txt before it goes out (§7). Every request has a timeout: 30 s for AUB and Yale, 180 s for Stanford, 5 s for the test site. On a re-crawl the plain fetch sends back the saved ETag and Last-Modified, and a 304 means nothing is downloaded (§4); a full crawl (ADR-018) sends neither, so the page comes back whole and the hash decides.
9. **A temporary failure** (a timeout, a connection error, 429, 408 or any 5xx) goes to the retry rules: the wait doubles each attempt with a random part (about 0.5 to 1 s, then 1 to 2 s, then 2 to 4 s), or the site's Retry-After if that's longer. A 429 with Retry-After pauses that site for **every** worker. The job waits in the queue's "delayed" state, not on a worker. Any other 4xx (404, 403) is the page's real answer: saved, not retried. A bug in our code fails at once, never retried.
10. **After the 4th failed attempt**, the job stays in the queue's failed set (the dead-letter queue) with its URL, last error and attempt count. An admin can send it back with fresh attempts (`npm run dlq -- retry <jobId>`, or `POST /dlq/:id/retry`); it keeps the same job id.
11. **Saved:** the raw page (one row per URL), then its documents: cleaned, validated, and saved as a new version only if their content changed (§4). Then its links go back to step 1.
12. **Done:** the job counts as done after the save (the ack), and the URL joins the crawl's done set. The crawl is finished when done + failed reaches admitted.

## 3. Sequence diagram: a worker crashes mid-job, and the job is recovered

✅ **Drawn** (Dec 4): `docs/diagrams/worker-crash-sequence.svg`, in the report's §3. The sequence, as built and measured (§6):
1. `docker kill` stops the worker at once, with no clean-up, like a real crash. Its jobs stay "active" in Redis.
2. Nobody renews their locks. The queue can't see a dead worker; **it sees a lock that wasn't renewed.** After at most 30 s, the lock runs out.
3. Within the next 15 s, another worker's stalled check finds an active job with no lock and puts it back in the queue. A job that stalls a third time fails for good (`maxStalledCount` = 2): a URL that keeps crashing workers must not crash the others.
4. A free worker takes it and runs the whole job again: robots.txt (it may have changed), its turn in the rate limit, the fetch.
5. The save updates the same row (`ON CONFLICT (url) DO UPDATE`); a document gets a new version only if its hash changed.
6. Then the rerun re-adds the page's links, even if they're already on the seen-set: the dead worker may have marked a link seen and died before queuing its job. The queue ignores the jobs it already holds (same job id). Then the job is acked. (The order of any job, `crawlOne()`: save, links, ack.)

**Why a 30-second lock:** a slow page isn't the danger, because the worker keeps renewing its lock while it waits on the network (an `await` leaves the thread free). The danger of a short lock (5 s) is a **busy** thread, such as a big page to parse, missing a renewal: the lock runs out on a live job and a second worker takes it. A long lock (5 min) would leave a dead worker's jobs waiting 5 minutes. 30 s, renewed every 15 s, leaves room for a busy moment and brings a dead worker's jobs back in under a minute. Both are settings (`WORKER_LOCK_MS`, `WORKER_STALLED_CHECK_MS`); only the throwaway test stack shortens them (4 s and 1.5 s), so the kill test recovers in about 6 s.

**Naming:** a queue's "visibility timeout" is BullMQ's lock (`lockDuration`), and the "ack" is the job function returning after the save.

## 4. Data model, including versioning

✅ **Built: `pages_raw`**, one row per normalized URL: `url` (UNIQUE, so a second save updates instead of duplicating), `site`, `final_url` (where redirects ended), `status_code`, `content_type`, `etag`, `last_modified`, `html`, `bytes`, `render_mode` (`static` or `browser`), `fetched_at`, `duration_ms`. Created by a migration under a Postgres advisory lock, so several containers starting at once run it exactly once.

✅ **Crawl state is in Redis, not in tables:** each crawl's id, limits, seen-set, done and failed sets, and the crawl indexes (§2). The dead-letter queue is the queue's own failed set, not a table (ADR-006, §5).

✅ **Built: versions and the cleaned data** (Step 5b, Dec 1; ADR-008, 009, 010). Four tables, added by migrations under the same advisory lock:
- `versions`: each row is the whole document at one moment: `site`, `document_key` (the page's URL; for a Stanford course, its course code), `version` (1, 2, 3...), `url` (the page it was read from), `title`, `content_hash` (SHA-256 of the cleaned title and blocks), `removed`, `course_code` (Stanford's site-specific field), `crawled_at`. UNIQUE (site, document_key, version). Rows are only ever added; the latest version is the highest number.
- `blocks`: one row per block, in page order: `version_id`, `position`, `type` (heading, paragraph, list, table), `heading_level`, `text`. A table block also holds its header row (`table_header`) and its rows of cells (`table_rows`, a two-dimensional text array).
- `links`: every link of every version, in scope or not: `version_id`, `position`, `target_url`, `link_text`, indexed on `target_url`, so "which pages link to this one" is one query.
- `rejections`: `site`, `url`, `document_key`, `reason`, `content_hash`, `rejected_at`.
- Every foreign key has an index that starts with it; an integration test reads the catalog to check.

**A document** is a page on AUB and Yale, and one course on Stanford (a results page lists about 10). Cleaning keeps the content root each site names and drops scripts, styles, menus, site headers and footers, side boxes, form controls and ads. **Zod** checks every document before it is saved; the reason names the field ("title: is empty; blocks: has no content blocks"), and an invalid document is logged and saved as a rejection row, never as a version.

**How a re-crawl decides:** the plain fetch sends back the saved ETag and Last-Modified; a 304 means nothing is downloaded, and the saved copy is read again, so its documents come out unchanged. Otherwise the hash of the cleaned content decides: a new version only when it differs from the latest one. A 404 or 410 adds a version marked removed. The browser path (Stanford) sends neither header: they would describe the wrapper page, not the course list its script builds.

**Safe to repeat (ADR-004):** each document is saved in one transaction under a lock named after it: read the latest version, then write the next one, with its blocks and links, only if the hash differs. A rerun finds the same hash and writes nothing; five saves of one document at the same moment made exactly one version (integration test). A rejection of the same content updates its row.

**What the real sites send** (`pages_raw`, crawls of Nov 27 and 30): Yale sends an ETag and a Last-Modified (5 of 5 pages). AUB sends only a Last-Modified, and it is the time the page was served (20 of 20), so it can never mean "not modified": AUB relies on the hash. Stanford's pages come through the browser, with neither.

**Tables on the real sites** (checked Dec 2 on live pages inside the crawl scope, with the 5b cleaning): AUB, 3 of the first 8 pages (admissions deadlines and SAT minimums, entry requirements by faculty and major, the board of trustees); Yale, 1 of 30 (academic regulations › acceleration policies: 4 columns with real header cells, the page to show in the video). None of the 25 pages saved earlier had one. AUB writes its header rows as bold cells and merges a faculty cell across rows; since Dec 2 a first row of bold cells is the header and a cell spanning rows is repeated into each row it covers (125e971, cfad84f). Still open: on AUB's entry-requirements page the header row sits in a one-row table of its own, so it's kept as text and those tables have no header.

**Proved** (`npm run prove:versions`, Dec 1, 2 worker containers, the local test site): five pages crawled three times through the queue; between crawls 1 and 2 one page was edited and one made to answer 404; between 2 and 3 nothing changed.

| Page | The site answered | Versions after crawl 1 / 2 / 3 | Latest |
|---|---|---|---|
| Edited between crawls | 200, 200, 304 | 1 / 2 / 2 | v2 (new hash; v1 kept) |
| Unchanged, with an ETag | 200, 304, 304 | 1 / 1 / 1 | v1 |
| Answers 404 from crawl 2 | 200, 404, 404 | 1 / 2 / 2 | v2, marked removed; v1 kept |
| Served time in its HTML, no ETag | 200, 200, 200 | 1 / 1 / 1 | v1 (raw HTML differs, cleaned content doesn't) |
| No title, no content | 200, 200, 200 | 0 / 0 / 0 | never saved; 1 rejection row |

Crawl 3 (nothing changed, which is what a job that runs twice sees) added no row anywhere. **Cost:** parsing and cleaning one saved page takes about 9 ms for AUB (85 KB, 16 blocks), 2 ms for Yale, 12 ms for a Stanford results page (10 documents), on the laptop.
- **Say in the report:** the served time inside AUB's raw HTML is why the hash covers the cleaned content; changing the cleaning code changes every hash, so the next re-crawl versions every page; a page the site stops linking to but still serves is never marked removed (crawls have a page limit, so "not reached" can't mean removed), and for the same reason a Stanford course that drops out of the results is never marked removed; links aren't in the hash, so a link whose address changes while the text doesn't makes no new version (hashing them would version every page when a menu link changes; ADR-008); a 304 leaves the `pages_raw` row as it was, `fetched_at` included, so nothing records when a page was last checked.

✅ **A document with several real versions** (`npm run prove:aub-copy`, Dec 3, 4 worker containers): the test site serves a copy of AUB's undergraduate admissions page (saved Dec 2; labelled as a copy in its title and first paragraph, at the test site's address, its links still pointing to aub.edu). Crawled three times through the queue: v1 as saved (212 blocks, 2 tables, 31 links); before crawl 2 one deadline in its table changed (fall 2027-28: December 20, 2026 to January 10, 2027), so v2 differs by that one row; before crawl 3 a paragraph was added under the table, so v3 has 213 blocks. The site answered 200 each time (each edit changed the ETag). This is the export's `several-versions.json`; the export now picks the document with the most content changes, so a page that only went to "removed" can't be chosen over it.

✅ **Built: full-text search** (Step 5c, Dec 2; ADR-012). Migration 006 adds `versions.search_vector` (a `tsvector`): the title's words with weight A, the blocks' text (one block per line, a table's rows included) with weight B, by the English rules (stemmed, stop words dropped). The save path builds it in the same INSERT as the version, inside the save's transaction and per-document lock, so a version never exists without its words; the migration filled the versions saved before it, and a test checks both build the same vector. A removed marker has no content and no vector. A **GIN index** (`versions_search_idx`) maps each word to the versions holding it. A search (`websearch_to_tsquery`) matches on the index, keeps only each document's latest version (a match with a newer version is dropped by one probe of the versions' unique index; a removed latest version has no words), ranks with `ts_rank` and builds the snippet with `ts_headline` for the page's rows only. `EXPLAIN` shows a Bitmap Index Scan on `versions_search_idx` (integration test). Old versions keep their vectors: rows are never changed (ADR-008), and the "latest only" filter is in the query.

✅ **Users and roles: no table** (ADR-013). Two accounts, admin and viewer, made at start-up from the settings; only their bcrypt hashes are kept, in memory. The role travels inside the token.

## 5. Technology choices, each with one rejected alternative

Each line points to its ADR in `docs/decisions.md`, where the reasons are in Jihad's words.
- ✅ **ADR-001, Language:** TypeScript on Node.js; Python rejected.
- ✅ **ADR-002, Database:** PostgreSQL; MongoDB rejected.
- ✅ **ADR-003, Job queue:** BullMQ on Redis; RabbitMQ rejected (Kafka also considered).
- ✅ **ADR-004, Done after the save, saves safe to repeat:** `ON CONFLICT (url) DO UPDATE`; "done when taken" and `DO NOTHING` rejected.
- ✅ **ADR-005, Shared per-site rate limit:** one token bucket per site in Redis, checked and taken in one script; splitting the limit between workers and a dispatcher process rejected.
- ✅ **ADR-006, Failures:** a 30 s default timeout; retry only what can pass; exponential backoff with jitter (ceiling 1 minute); Retry-After honoured for every worker on that site (capped at 2 minutes); 4 attempts, then the queue's own failed set. 2 attempts and a table of our own rejected.
- ✅ **ADR-007, JavaScript pages:** a browser setting per site; wait for one element the real page has; redirects on the browser path checked on every hop with the plain fetch's check. A browser for every page, detecting per page, the page's "loaded" signal and checking the final address afterwards rejected.
- ✅ **ADR-008, Versions and change detection:** one versions table; ETag / Last-Modified, then the cleaned-content hash; removed = 404 or 410; Phase 2's document ID = site + document key. Raw-HTML hash, a history table, a documents table and "not reached" rejected.
- ✅ **ADR-009, Structure, tables and links:** a blocks table; tables as the extra type; links per version, all of them. A JSON column, Markdown, PDFs and in-scope-only links rejected.
- ✅ **ADR-010, Documents and validation:** one Stanford course = one document; Zod plus a rejections table. One results page per document and logs-only rejected.
- ✅ **ADR-011, API framework:** Express, as in the course's handbooks and the final project's kit; Fastify (the stub's) rejected.
- ✅ **ADR-012, Search:** Postgres full-text search with a GIN index, on each document's latest version, snippets built by Postgres. Fuzzy search first, `LIKE '%term%'`, Elasticsearch and searching every version rejected.
- ✅ **ADR-013, Logins and roles:** the role inside a one-hour token, checked by middleware (401, then 403); two accounts from the settings, passwords hashed. A permission list, the role read from the database per request and a users table rejected.
- ✅ **ADR-014, Paging and endpoints:** "after the last one" for documents, page numbers for search; the brief's paths plus login and `GET /crawls`. "After the last one" for search, page numbers everywhere and a `/v1` prefix rejected.
- ✅ **ADR-015, Dashboard:** one row per site (latest crawl's progress, its errors), admin controls, polling every 5 seconds. One crawl picked from a list, numbers only, a WebSocket and server-sent events rejected.
- ✅ **ADR-016, Signed-in state:** React Context for the user, the token in an HttpOnly, SameSite cookie, `GET /auth/me` after a reload. Passing it down by hand, a store library, localStorage and memory only rejected.
- ✅ **ADR-017, UI:** React (Vite) and Bootstrap in their own container, which forwards the API calls. Served by the API, plain HTML and shadcn/ui rejected.
- ✅ **ADR-018, Crawl modes:** incremental (the default: the saved ETag / Last-Modified go back) or full (neither: every page downloaded again), saved with the crawl; the hash decides versions in both. "No switch, explained in the report" and "full = discover from the start" rejected.
- ✅ **ADR-019, Secrets and the one-command start:** `.env.example` lists the secret and the two passwords empty; empty ones are generated at start-up (the passwords printed once in the API's log), and `.env` always wins. Working dev values in `.env.example` and "refuse to start without a private `.env`" rejected.
- 🟡 **Smaller choices made in the code, to confirm or record:** Playwright for the browser (the brief's example); Cheerio as the HTML parser (the brief bans regex); one Debian base image (§2). Step 5c: bcryptjs (bcrypt in plain JavaScript, no native build) and jsonwebtoken; the OpenAPI document generated from the same Zod schemas that check the input (zod-to-openapi), so it can't drift; SameSite=Strict rather than Lax on the cookie; a document's id as base64url of site + key (§2); `/docs` and `/openapi.json` public like `/health`; raw pages sent as JSON, never served as HTML (a crawled page's scripts would run on the API's address with the user's cookie). Step 5d: React Router for the pages; plain `fetch` in `useEffect` with an AbortController, not TanStack Query (the handbook's pick for server data; ADR-015 names `useEffect` + `setInterval`); `GET /sites` for the site list (ADR-014); nginx as the ui container's server; the UI as its own package (`ui/`), so the API's install is untouched; Sign out forgets the page the user was on, a 401 remembers it.

**How the decisions were made (Jihad, Dec 1: show the thought process in the report).** Each decision followed the same order: his own call and reasoning first, then the options, then the decision. Twice the first call changed once its catch was clear, and the ADR keeps the first pick as the rejected alternative with the reason: ADR-004, `DO NOTHING` (picked "to save processing") switched to `DO UPDATE` once it was clear a later crawl could never refresh the row; ADR-007, the page's "loaded" signal (picked because waiting for an element looked like "too much fixing") switched to waiting for one element once it was clear the signal fires for Stanford's empty wrapper and the element is one line in the same per-site settings. ADR-006's attempts went from 2 to 4 the same way.

## 6. Fault tolerance and the scaling benchmark

**Why the rate limit must be shared** (the failure ADR-005 fixes). Step 1's polite wait lives in each worker's memory, so four workers each keep their own gap and the site gets four times the limit. Measured Nov 27 (`npm run prove:rate`: 8 fetchers, a limit of 4 a second, 24 requests, arrival times taken by the server):

| | Shared bucket | Each keeps its own gap |
|---|---|---|
| Requests per second | 3.80 | 44.06 |
| Most in any 1 s | 4 | 24 |
| Smallest gap | 246 ms | 0 ms |

Honest scope: the proof runs 8 fetchers in one process, each with its own Redis connection, as separate workers would have. Step 1's private gap was never run in four containers. A test against real Redis sends 8 requests for one token at the same instant: exactly one gets it. A CLI crawl of 15 test pages at a 200 ms gap: the smallest gap the server saw was 215 ms.

**Jitter, Jihad's point:** the shared bucket already lets only one request per gap reach a site, so retries that come back at the same moment still can't hit it together. Jitter is kept because the brief requires it, and it spreads out the retries' requests to the bucket. It matters most where clients share no limiter.

**The brief's failure scenarios** (`npm run prove:failures`, all at once against the local test site; all PASS in both runs, Nov 27):

| Scenario | Ended | Attempts | Waits between the site's requests: laptop run (3 worker processes) | Container run (4 worker containers) |
|---|---|---|---|---|
| 2a. Timeout twice, then it works | completed | 3 | 7.1 s, 6.7 s (5 s timeout + backoff) | 6.8 s, 6.4 s |
| 2b. Times out every time | dead-letter queue | 4 | 5.9 s, 7.0 s, 7.3 s | 8.1 s, 6.6 s, 8.8 s |
| 3. 429 with Retry-After: 3, twice | completed | 3 | 3.1 s, 3.4 s | 3.4 s, 3.8 s |
| 4. Always 500 | dead-letter queue | 4 | 1.0 s, 1.8 s, 3.9 s (the doubling, with jitter) | 7.3 s, 1.2 s, 2.5 s |
| Dead-letter retry: 503 five times, then an admin retry | dead-letter queue, then completed | 4, then 2 more requests | not listed | 3.8 s, 4.3 s, 3.6 s |

- Scenario 4's first wait in the container run (7.3 s against a backoff of about 1 s) is scenario 3's Retry-After pausing the whole test site for every worker, as designed.
- `npm run dlq -- list` showed both dead letters with URL, 4 attempts, failure time and last error.
- After the admin retry the site got exactly 2 more requests (its 5th failure, then the success), because the retry starts with fresh attempts.

**A worker killed mid-job** (scenario 1; the sequence is in §3):

| Run | Setup | Killed | Admitted / done / failed | Rows | Killed jobs done again | Fetched twice |
|---|---|---|---|---|---|---|
| Nov 27 | 4 worker containers, 60 test pages (each answers after 1.5 s) | 1 worker holding 4 jobs | 60 / 60 / 0 | 60, all distinct URLs | 51 to 52 s after the kill | 2 of 4 |
| Nov 30 | 2 worker containers, 40 test pages (same test site) | 1 worker holding 4 jobs | 40 / 40 / 0 | 40, for 40 distinct URLs | 37 to 38 s after the kill | 3 of 4 |

- **What proves it:** nothing lost = done equals admitted, with failed at 0 (done is a set, so a job that ran twice still counts once). Nothing saved twice = rows equal distinct URLs equal admitted.
- **Duplicate work, not duplicate data.** The brief says "nothing is lost or duplicated", yet killed pages reached the site twice. The second fetch is the rerun; its save updated the same row. Avoiding the second fetch would cost a check on every job to save one fetch after a crash.
- Recovery time = the 30 s lock running out + up to 15 s for the next stalled check + the page itself and its turn in the rate limit.

**Other runs** (✅ measured):
- Nov 30, 2 worker containers, real AUB crawl: 20 admitted, 20 done, 0 failed in 24 s (50 pages a minute); jobs split 13 and 7; 20 rows for 20 distinct URLs.
- Nov 27, 2 worker processes on the laptop, 40 test pages at a 100 ms gap: 6 s; jobs split 23 and 17; the site got 40 requests for 40 different pages, never closer than 100 ms; 40 rows.
- Nov 27, live, 5 pages each: AUB (one real HTTP 500, retried once, then 200); Yale (52 links refused by robots.txt); Stanford 2 pages in 39 s. In containers, two workers each rendered one Stanford page (home page 11.1 s, a search page about 25 s).
- ✅ **The test harness** (Dec 3, `docs/testing.md`): one command per layer, and `npm run verify` runs them all in order and stops at the first failure. Unit 200 (no services: normalization, robots.txt, cleaning and hashes on saved real pages, auth, the committed export, the harness's guards), the UI's 22, integration 79 (real Postgres, Redis, BullMQ and Chromium: the document store and versioning, the queue and dead letters, the rate-limit bucket, every API route, the browser's redirect checks), smoke 26 and end-to-end 35 on a throwaway compose stack (smoke: every endpoint in the OpenAPI document by role, a tiny crawl; e2e: Playwright through the UI, and the `prove:*` commands as steps, each asserting its PASS). `docs/testing.md` maps every line of the brief and the rubric to the tests that prove it, gaps included. M1 to M4 and the redirect check merged into `main` and pushed on Dec 1. ✅ CI (lint, build, tests with Redis and Postgres, the browser test, container builds) passed on both pushes of Dec 1 (8e8bc11, 3de4293); since Dec 3 it also runs the typecheck and, for `main` and pull requests, smoke and e2e on the throwaway stack.
- ✅ **The rule** (Dec 3): every change adds or updates a test at the right layer, and nothing merges unless `npm run verify` passes.
- ✅ **No test touches the real data** (Dec 3): integration tests use a database (`scraper_test`) and a Redis db (15) of their own, each test deletes what it wrote, and a teardown check fails the run on anything left; smoke and e2e run on a separate compose project (`scraper-test`: its own containers, ports, credentials, and data in tmpfs). Guards refuse the real database, Redis db 0 and the real stack's project and ports. Before this, the old integration tests had left `test-*` rows in the real database: 110 sites deleted by hand on Dec 2 (169 versions, 194 blocks, 50 links, 12 rejections), and 40 more sites on Dec 3 (70 versions, 80 blocks, 20 links, 5 rejections), with 88 test crawl keys and 3 test queue keys in Redis.

**Known limits** (say them in the report):
- **Search pages can repeat a result** (ADR-014): search uses page numbers, so if a better match is saved between someone's page 1 and page 2, every result moves down one and page 2 starts with the last result of page 1. Accepted: it is rare, never wrong data and never a missing document. The alternatives (continuing after the last score, or freezing each search's result list) were weighed on Dec 3 and not built: more moving parts for a rare, harmless case.
- **Future work: search inside older versions** (Jihad's idea, Dec 3): search covers only each document's latest version (ADR-012); a match in an older version could be shown as its own section. Not built: the document page already lists every version.
- Stanford is slow on its side: pages took from 13 s to over 3 minutes on Nov 27; in the full crawl of Dec 2 a rendered results page took 5 to 108 s (median 52 s), with up to about 15 in flight (`src/crawler/sites/stanford.ts`). On the same connection, Google and AUB sent their first byte in about 1 s, while Stanford took about 2 s to connect and about 4 s more even for a 1.4 KB static icon. On the browser path the page load and the wait for the footer each get the 180 s timeout, so one Stanford page can take about 360 s.
- **The per-site browser setting misses silently** (ADR-007's price): if one page of a site set to `static` needed JavaScript, it would be fetched plainly and saved without that content, and nothing flags it. A person sets the setting by looking at the site, and fixes it if the site changes.
- **Future work** (Jihad's idea, beyond the brief): stop retrying a URL that failed in two or three crawls at separate times ("it's clearly broken"). Each new crawl already tries every URL again, because the job id includes the crawl id.
- **A job waiting for its site's token holds a worker slot.** All sites share one queue, taken in order, so a site with a long backlog fills the slots while its jobs wait their turn at that site: in the full crawl (below) Yale finished 1 page in its first 3 minutes while AUB's and Stanford's jobs held all 16 slots, then ran at about 60 pages a minute. Future work: give a job back to the queue (delayed) when the token isn't there, instead of waiting in the slot.

✅ **The full crawl** (Dec 2 from 17:28 UTC, all three sites at once, 4 worker containers × 4 jobs = 16 slots, incremental mode; read from the crawls' Redis records and Postgres on Dec 4):

| Site | Max pages, depth, gap | Admitted / done / failed | Answers | Documents | Rejections | Dec 2 |
|---|---|---|---|---|---|---|
| AUB | 200, 6, 1 s | 200 / 200 / 0 | 200 × 200 | 200 | 0 | 195 pages in 10 min 24 s; the last 5 on Dec 3 |
| Stanford | 45, 1, 2 s | 45 / 45 / 0 | 16 × 200; 29 × 302 to `/login` (kept empty) | 107 courses from 13 results pages | 0 | 45 pages in 3 min 49 s |
| Yale | 600, 6, 1 s | 600 / 600 / 0 | 593 × 200; 5 × 304 (unchanged since Nov 27); 2 × 404 | 598 | 0 | 292 pages in 10 min 50 s; the other 308 on Dec 3 |

- **The outage** (Dec 2 evening): the network went down mid-crawl; 308 of Yale's pages went to the dead-letter queue on network errors. **Recovered** Dec 3 with `npm run dlq -- retry --all`: the crawl's last 313 pages (308 Yale, 5 AUB) were done between 06:30 and 06:37 UTC, none failed; Yale 600 of 600, 845 done of 845 admitted.
- Every real document is at version 1; the export's several-versions document is the AUB copy (§4).

✅ **Scaling benchmark** (`npm run bench`, Dec 3, the laptop, the local test site; `docs/benchmark/runs.csv`, chart `docs/benchmark/scaling.svg`). The same 601 test pages crawled with 1, 2 and 4 worker containers (4 jobs at once in each), every page answering after 900 ms, each run twice (the two runs agree within 0.5 s), at the test site's configured rate limit (one request per 200 ms: at most 5 a second) and once more with a looser limit (one per 20 ms), to show what caps the speed.

| Workers | Configured limit (200 ms): time | Pages per minute | Requests a second at the site | Looser limit (20 ms): time | Pages per minute |
|---|---|---|---|---|---|
| 1 | 137.9 s | 261 | 4.4 | 137.4 s | 263 |
| 2 | 124.4 s | 290 | 4.9 | 69.2 s | 521 |
| 4 | 123.4 s | 292 | 4.9 | 35.7 s | 1,010 |

**Where the speedup stops, and why:** at the site's rate limit. One worker already runs 4 jobs at once, each waiting 900 ms for its page: about 4.4 pages a second, close to the limit of 5. A second worker lifts it to 4.9 a second, the limit itself, and a fourth adds nothing (290 to 292 pages a minute): the shared bucket (ADR-005) lets one site get one request per 200 ms however many workers ask. With the looser limit the same workers scale almost in a straight line (263, 521, 1,010), because the bottleneck is then the workers' own slots. So more workers help until one site's limit is reached; past that they help only across several sites, or with work that isn't a request. The jobs split evenly (about 150 each with 4 workers), and the site never got more than 5 requests in any second at the configured limit.

## 7. Compliance: robots.txt, terms of service and rate limits for each site

| Site | robots.txt | Terms of service | Rate limit (gap between requests) |
|---|---|---|---|
| AUB | Allows the catalog paths; `Disallow: /*?*/`. We skip **every** URL with a query string, stricter than robots.txt. | No terms page found at `aub.edu.lb/terms`, the address checked; the catalogue itself is on `www.aub.edu`. robots.txt governs. | 1 s |
| Stanford | None (404): every path allowed by convention. Login and profile pages are never followed; `/browse` (older years only) and `/about` (site information) are skipped. | stanford.edu/site/terms.html, read in full: no anti-scraping clause. Its clause restricts republishing ("may not copy, reproduce, retransmit, distribute, publish"); we store extracted facts (titles, codes, schedules) for a private educational tool. | 2 s, gentler because the site is slow |
| Yale | Clean: only admin and internal paths disallowed. Menu links on http are upgraded to https. | No site-wide terms page found (`yale.edu/terms` is empty): robots.txt governs. | 1 s |

✅ **Stanford sends searches to its login page under load** (full crawl, Dec 2): 29 of 45 pages answered 302 to `/login`. The redirect check refuses that hop (no crawling behind logins), so those pages were kept empty, with no courses.

✅ **How robots.txt is honoured:** checked twice, when a link is found and again right before its own fetch, mainly for compliance (the rules may change during a crawl). A disallowed URL is skipped; the crawl goes on. A robots.txt `Crawl-delay` longer than the site's gap wins. An unreachable robots.txt is retried after 60 s instead of blocking the site for the whole run; good rules refresh after 24 h.

✅ **No secrets in the repository, and still one command** (ADR-019): the token secret and the two passwords are empty in `.env.example`; with no `.env` the API generates them at every start and prints the passwords once in its log (`docker compose logs api`), and a value set in `.env` always wins.

✅ **User-Agent with a contact:** `FtounyCourseCrawler/0.1 (+https://github.com/jihadftouny/distributed-web-scraper; contact: ftouny@outlook.com)`.

✅ **The rate limit is per site and shared by all workers** (ADR-005, §6). It counts one request per page: on the browser path, the files the browser loads with a page (scripts, styles) aren't counted separately.

✅ **Redirects on the browser path are checked on every hop** (ADR-007). Found Nov 29: the plain fetch follows redirects by hand and checks scope and robots.txt before every hop, but the browser followed them itself and only reported where it ended. Playwright's request hook never sees redirect hops, so the browser path now makes the page request itself with redirects off and runs the same `beforeRedirect` check on each one; navigations started by the page's own script are checked too. If the check says no, the request never leaves and the page we were on is kept. Proved by the test "BrowserRenderer: every hop is checked before it leaves (ADR-007)": the test site's own request log shows a refused redirect or script navigation never arrives, while allowed ones still work (Dec 1).

⬜ **Republishing the export** (report draft, Thursday): the repo is public and the sample export (100+ cleaned documents per site) goes in it. Confirm each site's terms allow that; if a site's terms don't, keep its export out and say so in the report.

**Sites rejected for compliance or reachability (Nov 24):**
- **Coursera:** robots.txt allows course pages, but its Terms of Use forbid "any form of content, data, or text scraping ... through manual, mechanical, or automated means". The brief: if the terms forbid crawling, pick another site. **Lesson: robots.txt allowing it is not permission; the terms are the other half.**
- **Class Central, OER Commons:** robots.txt answered 403 (bot protection). The brief bans bypassing bot detection.
- **courses.harvard.edu:** its TLS certificate is for `my.harvard.edu`, an app behind a login. The brief bans crawling behind logins.
- **OpenLearn:** unreachable from the machine that runs the crawler (connections to port 443 fail), while outside services reach it.
- **Lesson:** verify reachability, robots.txt and rendering from the machine that will run the crawler, before writing any code. Two of the three original picks failed for reasons no code would fix.

✅ **Security check after the encryption news (Dec 3).** Late November 2026 brought headlines about AI and encryption (RSA-896 factored, a theoretical quantum attack on the new lattice schemes, an unproven RSA-2048 rumour). We checked every use of cryptography in the code: bcrypt for the two passwords, HS256 (a shared-secret signature) for the login token, random bytes for the secret and the job ids, SHA-256 and SHA-1 as fingerprints and ids. All of it is the shared-secret and hashing kind, which the news doesn't affect, so nothing needs to change now or in the near future. The only public-key use is the ordinary HTTPS connection when the workers fetch pages, and those pages are public, so there is nothing secret to capture and decrypt later. One note: the containers run Node 22, whose HTTPS doesn't yet offer the new post-quantum key exchange; moving to Node 24 later brings it with no code change.

---

# Phase 2 notes: Part A (built Dec 7, night; not yet walked through)

Facts for the Phase 2 report sections, measured on the night's runs. Decisions stay in `docs/decisions.md` (ADR-020 to 025); the build calls made without Jihad are marked 🟡 until his walkthrough (Tue Dec 8).

**The Phase 1 gap fixed (the brief: "fix any Phase 1 gaps that block Phase 2... note the fix in your report").**
- ✅ **One document per Yale course** (ADR-021), cut from the stored pages with no re-crawl (`npm run split-courses -- --site yale`, 21 s): **2,712 course documents from 108 subject pages, 0 rejected**; 1,387 of them name more than one code (cross-listed). ADR-021's "about 966" was an estimate made before the split; the measured count is the one to report. 🟡 ADR-021 and ADR-025 still quote 966 and 401.
- ✅ The Yale subject-page documents stay as Phase 1 stored them, and are left out of chunking and search (a page whose courses are documents of their own, `src/rag/current.ts`).
- ✅ **The database image:** `postgres:17-alpine` → `pgvector/pgvector:pg17`, same Postgres major version, the data volume kept; the indexes were rebuilt once (Alpine and Debian sort text differently).

**Chunking (report section 2).**
- ✅ The current documents: AUB 200, Stanford 107, Yale 3,202 (2,712 courses and 490 other pages): **3,509**. Both settings: **23,663 chunks, 15,989 distinct texts** (the rest are the same text in both settings, a cache hit), about 2.88 million tokens to embed.
- 🟡 Tables stay whole up to 1,500 tokens and are split by rows (the header row repeated, a caption) only above that.
- ✅ Tokens are estimated at 4 characters each (the providers' rule of thumb) to size pieces; the bill uses the provider's own count where it sends one (Gemini's batch embedding sends none, so those rows are marked estimated).

**Models and cost (report section 3).**
- ✅ Prices read on Google's pricing page on Dec 7, 2026: `gemini-embedding-001` $0.15 per million input tokens; `gemini-3.5-flash-lite` $0.30 per million in, $2.50 per million out (thinking counted as output).
- ✅ The estimate before the run (`npm run index -- --estimate-only`, no model call): **$0.43** for both settings. The sample run: 10 versions, 24,398 tokens, $0.0037.
- ✅ **The full index (Dec 7 evening, 8.3 minutes, 4 worker jobs at a time on the laptop):** setting 1 **8,053 chunks** (1.87 M tokens), setting 2 **15,610 chunks** (2.18 M tokens); 2.86 M tokens actually embedded, the rest cache hits; **0 failed jobs**. Total embedding spend in `model_calls`: **$0.43** (4,917 calls), matching the estimate. A question costs about $0.001 to $0.002 (one query embedding and one Flash-Lite call).
- ✅ Gemini answered 429 ("quota") at the start of the full run; the model queue retried with Phase 1's rule (decideRetry: backoff, Retry-After honoured): the engineering line's "retries" shown on real traffic.
- 🟡 The OpenAI and DeepSeek adapters (ADR-024 point 3) are not built: the repository's GitHub guard stopped the file because it holds the authorization header those APIs need.

**Retrieval (report section 2, the sequence diagram).**
- ✅ Vector search (pgvector, cosine distance, an HNSW index with iterative scans so the filters can't starve it) and Phase 1's keyword rules over chunks, 40 candidates each, merged by reciprocal rank fusion (k = 60); the site filter and the latest version rule inside both queries.
- 🟡 The keyword side joins the question's words with OR (Phase 1's search uses AND).
- 🟡 **Multi-source:** with no site filter, each site with no chunk in the top k is searched on its own with the same question vector, and its best 2 chunks are added. Found in the real runs: Yale's ~3,000 current documents filled both 40-candidate lists, so Stanford never appeared and a Yale-and-Stanford question was refused; after the fix it cites both.
- ✅ Copies of the same text (a cross-listed course on two subject pages) are dropped from the fused list, so they don't fill the context.

**Cited answers.**
- ✅ The prompt template is `src/rag/prompts.ts` (static rules first, the question last). 🟡 It allows a partial answer (the part the sources hold, saying what they don't cover) and refuses only when the sources hold no part. After the model: citations to sources not given are removed, a snippet not found in its source is replaced and flagged, and an answer with no valid citation becomes a refusal.

- **Future work: backup model providers** (Jihad, Dec 8): OpenAI and DeepSeek behind the same interface, switched by one setting; standard practice in production, not built in this project (ADR-024).

**Evaluation: failure cases (the brief asks for 3).**
- ✅ **Failure case 1: "Which AUB programs require a course in data structures?" is refused, and the cause is retrieval, not the model.** Measured Dec 8 (probe of the live index, setting 1, k = 8; 1 query embedding and 5 Flash-Lite calls, $0.0052 in `model_calls` as `failure-probe`; run log `logs/failure-probe-aub-ds-2026-12-08.log`, local only):
  - *The answer is in the index.* Three AUB chunks say "data structures": the CS department's BS paragraph (chunk 779, "trained in ... data structures", a skill, not a course) and the two ECE curriculum tables (chunks 1226 and 1243: "EECE 330 | Data Structures and Algorithms", in the BE in Computer and Communications Engineering and the BE in Electrical and Computer Engineering). The right answer is those two BE programs.
  - *None of the three reached the model.* The 10 sources given were 2 Yale certificate and mathematics chunks, 2 Architecture and Design program chunks, the UPP chunk, the CS department's degree overview and mission statement (its chunks 777 and 778, which never say "data structures"), Yale's CPSC 2230 and 2 Stanford chunks. Full ranks over all three sites: vector #40, #90, #248; keyword #1,216, #3,045, #3,047 (the OR query `aub | program | requir | cours | data | structur` rewards any chunk full of "program", "course" and "require", and Yale has thousands). Even searched on AUB alone they rank vector #37, #82, #216 and keyword #272, #670, #672: nowhere near the top 8.
  - *The model answers when they are there.* Same prompt, temperature 0: the pipeline's 10 sources refuse twice (deterministic); the same 10 plus the 3 chunks answer "the BE in Computer and Communications Engineering and the BE in Electrical and Computer Engineering both require EECE 330 Data Structures and Algorithms [12][13]", snippets verified; the 3 alone and the 2 ECE chunks alone answer the same. So the refusal is the prompt's rule 4 working correctly on sources that hold no part of the answer.
  - *Fix idea (not built):* when a question names one university, filter retrieval to it, and match the question's multi-word term as a phrase before the OR fallback: with site = aub and `data <-> structur`, the three chunks rank #1, #2 and #3 in the keyword list (measured in SQL, no model call).
  - ✅ **Fixed Dec 8 (ADR-026.3), measured on the same index (k = 8, setting 1).** A question that names one university now searches only it (`src/rag/answer.ts`, questionScope), and the question's neighbouring content words are matched as phrases first (`data <-> structur`), with the OR query as the fallback order (`src/rag/scope.ts`, `src/rag/retrieve.ts`). The three chunks now rank: chunk 779 **#2** (vector #37, keyword #1), chunk 1226 **#8** (keyword #2), chunk 1243 **#10** (keyword #3). The answer: no longer refused; it cites the BS in Computer Science [2] (chunk 779, the "trained in data structures" skill line, not a course requirement) and **the BE in Computer and Communications Engineering, EECE 330 [8]**. It misses the BE in Electrical and Computer Engineering, whose chunk is #10, just outside k = 8 (with k = 12 the answer names both BE programs, and also the BA/BS in Applied Mathematics). So: **refused before, partly right after**. Cost of the run: $0.0019. Logs: `logs/aub-fix-after-2026-12-08.log`, `logs/aub-fix-after-k12-2026-12-08.json` (local only).
  - Part A's other real runs after the fix, unchanged: CPSC 3700 prerequisites (answered, the exact sentence cited), CPSC 3700 tuition and ENERGY 131 instructors (refused), Yale + Stanford data science (both cited). Log: `logs/part-a-rerun-after-aub-fix-2026-12-08.log`.

# Phase 2 notes: Part C, Track 1 GraphRAG (built Dec 8)

Facts for the report's Part C sections. The calls made to keep the build moving are 🟡 and are listed as open decisions on Jihad's Part C page; none is an ADR yet.

**The graph (report: "your ontology, and why").**
- ✅ Plain Postgres tables, the brief's layout: `kg_node` (type, key, name, props), `kg_alias`, `kg_edge` (type, src, dst, props), `kg_evidence` (each node and edge links to the chunk, the document version and the source URL it came from, with the supporting sentence), plus `kg_extractions` (the cache), `kg_rejections` and `kg_merges` (migration 009). The node and edge types are checked by the database itself (a CHECK constraint holds the ontology's 5 node types and 8 relations).
- ✅ **Extraction as queued jobs** (job kind `extract` on the model queue, priority below questions). Two sources of facts per chunk: Phase 1's fields (the course node, its department, cross-listings, and on Yale the instructors and terms: no model call) and the LLM (`gemini-3.5-flash-lite`, temperature 0, JSON) for prerequisites, program requirements, topics and offering departments. Every LLM item is checked against the ontology before it is stored: an unknown type, a relation the model may not produce (instructors come from Phase 1's fields only, ADR-025), a prerequisite that isn't a course code, or a supporting sentence not found in the chunk is **rejected and logged** with its reason.
- ✅ The cache: one extraction per distinct text, model and prompt version; the same text on two pages costs one call.
- ✅ **Entity resolution** by the ontology's identity rules: the exact course code first; then Yale's "Formerly" line (certain); then the add-a-0 rule for Yale's old three-digit numbers (CPSC 223 → CPSC 2230), recorded in `kg_merges` as loose, for the hand check.
- ✅ **Updates:** when a document gets a new version, its chunks are re-extracted (the index job queues the extraction) and the old version's evidence is replaced; an edge or node left with no evidence is deleted. Proved by the integration test (a prerequisite removed in version 2 disappears from the graph). 🟡 This runs on every new version automatically.
- ✅ **Graph retrieval:** the question's course codes and entity names find the seed nodes (falling back to the nodes of the top hybrid chunks); one `WITH RECURSIVE` query walks 2 hops both ways and follows the REQUIRES chain forward up to 4 hops (the multi-hop prerequisite question). 🟡 The walk reaches departments and topics but does not pass through them (one department links to hundreds of courses). 🟡 The model is given the graph's facts (each with its source number) and the hybrid chunks.

**Extraction cost (the brief's rule: estimate first).**
- ✅ The estimate on a real sample (30 chunks spread over the three sites, `npm run graph -- estimate`): $0.0453, about $0.0015 a chunk (905 tokens in, 495 out on average), so **$10.20 for all 6,789 distinct texts of setting 1**: over the $6 ceiling set for the night.
- ✅ So only **the eval subset** was extracted (`npm run graph -- extract --subset eval`): the chunks on the 30 questions' source pages, the course documents those chunks and questions name (their neighbours, Yale's old numbers with a 0 added), and any chunk naming a course a question names: **336 chunks, 292 distinct texts, $1.05, 7 minutes** on 2 model jobs at a time (course pages hold long requirement lists, so they cost more output than the sample's average). Total extraction spend: **$1.09**.
- ✅ The graph after it: 879 courses, 135 programs, 97 instructors, 66 departments, 591 topics; 3,126 edges (1,565 PROGRAM_REQUIRES, 725 COVERS, 252 REQUIRES, 225 BELONGS_TO, 142 TEACHES, 104 MEMBER_OF, 63 CROSS_LISTED_AS, 50 OFFERED_BY); 16,475 evidence rows.
- ✅ **Rejected and logged: 412 items**: 245 supporting sentences not found in the chunk (the model paraphrased), 128 requirement ends that weren't course codes (free text such as "linear algebra"), 28 nodes with no title, 8 replies that weren't valid JSON, 2 unknown requirement kinds, 1 self-loop. Each is in `kg_rejections` with the chunk and the reason.
- ✅ **Merges: 28, all by the add-a-0 rule** (e.g. "Prerequisite: CPSC 183" → CPSC 1830). 20 are on Jihad's hand-check list. None came from the "Formerly" rule: the catalog has 22 old codes with a "Formerly" line in the course's own description, and the subset's chunks don't name them. CPSC 365, which a program page writes as "CPSC 3650 (formerly CPSC 365)", was joined by the add-a-0 rule, with the same result.

**Does turning thinking off make extraction cheaper? (a measurement for Jihad's call, Dec 8; no default changed).**
- ✅ What Google's pages say (read Dec 8, 2026). Thinking page (https://ai.google.dev/gemini-api/docs/thinking, now served at aistudio.google.com/docs/thinking): Gemini 3 models are set with a thinking *level*, not a budget; `gemini-3.5-flash-lite` allows minimal, low, medium and high, and its **default is already minimal** ("On (minimal)"; minimal "matches a near-off setting for most queries"). It can't be switched fully off. In `generateContent` the field is `generationConfig.thinkingConfig.thinkingLevel: "MINIMAL"` (API reference: "Little to no thinking"). Thinking tokens are billed as output ("the sum of output tokens and thinking tokens"); the reply reports them in `usageMetadata.thoughtsTokenCount`. Pricing page (https://ai.google.dev/gemini-api/docs/pricing): 3.5 Flash-Lite $0.30 in and $2.50 out per million, "Output price (including thinking tokens)"; **Batch API: "50% cost reduction"**, i.e. $0.15 in and $1.25 out.
- ✅ The setting: `GEMINI_EXTRACT_THINKING=lowest` (off by default: `default` sends nothing, today's behaviour). With it on, extraction calls send the lowest level the model allows (MINIMAL; LOW on models without it) and every "extraction call" log line carries `thinking` and `thoughtTokens`. Unit tests: the request carries it only when the setting is on. The measurement command: `npm run graph -- thinking-test --sample 30 [--thinking lowest|default] --out <file>` re-extracts the estimate's sample in its own process and writes nothing to the graph or the cache (each call is still in `model_calls`, purpose `extract-thinking-test`).
- ✅ The same 30 chunks as the estimate (all 30 chunk ids match the morning's log), three runs: the morning's estimate (default thinking), the run with thinking at its lowest, and a control run at the default again right after it. Logs: `logs/thinking-test-2026-12-08.json` and `logs/thinking-test-default-2026-12-08.json`.

  | Run | Cost (30 chunks) | Per chunk | Tokens in / out per chunk | Thinking tokens | LLM facts | Rejected items | Bad JSON |
  |---|---|---|---|---|---|---|---|
  | Morning estimate, default | $0.0453 | $0.00151 | 905 / 495 | not recorded apart | 260 | 3 (2 "ARAB xxx" not a course code, 1 self-loop) | 0 |
  | Thinking lowest | $0.0423 | $0.00141 | 905 / 455 | **0** | 224 (224 without chunk 7070) | 1 (the bad JSON reply itself) | 1 (chunk 7070) |
  | Control, default, same hour | $0.0421 | $0.00140 | 905 / 453 | **0** | 237 (222 without chunk 7070) | 4 (span not in the chunk, all on chunk 4356) | 0 |

- ✅ **Reading: turning thinking off changes nothing here, because it is already off.** Both runs this afternoon report 0 thinking tokens; at the default the model already thinks at "minimal". The lowest-thinking run and the control match within a few tokens (455 vs 453 out, $0.0423 vs $0.0421) and in facts (224 vs 222 once chunk 7070 is left out). The gap to the morning (495 tokens out, 260 facts) is run-to-run variation at temperature 0, seen on both afternoon runs alike. The one bad JSON reply (chunk 7070, 17 facts lost) came from the lowest-thinking run, but the same chunk was valid at the default in both other runs: one failure in 30 is too few to blame the setting, and too few to call it safe either.
- ✅ **Projected cost of the full graph (6,789 distinct texts of setting 1), at the sample's average:** default thinking **$9.53** ($0.00140 a chunk, the control); thinking lowest **$9.57** ($0.00141 a chunk; the same, within noise); either one with the Batch API's 50% off **about $4.78**. 🟡 The sample's average understates course-heavy pages: the eval subset cost $0.0036 a text (long requirement lists), so the real full run lands somewhere above these numbers.
- ✅ **So the saving is in batch mode, not in thinking.** 🟡 Not built: the Batch API is asynchronous (the results come back later, not in the call) and would sit beside the queued-job design, so it needs Jihad's call before any code.
- ✅ Spend for this measurement: $0.0844 (two runs of 30 calls), under the $0.15 cap.
- 🟡 Jihad's follow-up (re-extract the eval subset with thinking off into a separate graph and re-run the GraphRAG eval, cap $1.00) was **not run**: its own gate failed (one more bad JSON reply than the default), and with thinking already at minimal by default it would only measure run-to-run variation, for about the subset's original $1.05, over its $1.00 cap.

**Evaluation, Part B (both modes, setting 1, k = 8; `npm run eval`, results in `eval/results/`).**
- ✅ The script signs in to the API and sends each of the 30 questions to `POST /ask`; Recall@5 is an expected source URL among the first 5 sources given; correctness is graded by the LLM judge, **`gemini-3.8-flash`** (ADR-026; a different model from the one that answers), against each question's expected answer: right = 1, partly right = 0.5, wrong = 0. The judge sees the question, the expected answer and the system's answer, never the sources. 10 of its grades go to Jihad's hand check.
- ✅ Results (Dec 8, final runs `rag-s1-202612081127.json` and `graph-s1-202612081133.json`):

  | Category | RAG Recall@5 | RAG correctness | GraphRAG Recall@5 | GraphRAG correctness |
  |---|---|---|---|---|
  | single_fact (10) | 100% | 95% | 100% | 75% |
  | multi_source (6) | 100% | 67% | 100% | 67% |
  | multi_hop (8) | 88% | 63% | 100% | 75% |
  | listing (2) | 100% | 100% | 100% | 100% |
  | unanswerable (4, refused) | n/a | 100% | n/a | 100% |
  | all 30 | 96% | 82% | 100% | 78% |

  Refusals on answerable questions: RAG 0 of 26, GraphRAG 2 of 26 (q05 and q22, both AUB). Cost of the three runs (60 + 30 answers, 90 judge calls): $0.24.
- ✅ **Failure case 2 (found and fixed Dec 8): the graph walk cut the prerequisite chain.** The first GraphRAG run scored 69% on multi-hop; on "which chain of courses leads to CPSC 4370?" it gave only the first step. The chain was in the graph (CPSC 4370 → CPSC 2230 → CPSC 2000 or 2010), but CPSC 2230 is required by about 40 other courses, and those "required by" links filled the 60-edge cap before the second hop (the log showed `maxDepth=1` on every question). Fix: the forward prerequisite chain and its courses' instructors come first, then the rest by distance. Multi-hop rose to 75% (q18 and q21 now right). An integration test pins it (65 courses requiring the seed, the chain still returned).
- 🟡 **Failure case 3 candidate: GraphRAG refuses two AUB questions RAG answers** (q05, the department chair; q22, the courses a program requires). AUB's graph is thin (programs and requirement lists, no course descriptions), so the facts given are few, and with fewer chunks than RAG (5 next to the facts, against 8) the sentence that holds the answer is missed.
- ✅ The judge's cost goes into `model_calls` (purpose `judge`) from the last fix on; the earlier runs' judge costs are in the result files.

**Full graph: hosted batch vs a local model (analysis Dec 8, before any download or run).** The project runs on a mobile data line (no Wi-Fi), so a download is a real cost, measured against the hosted bill.
- Full extraction: 6,789 distinct texts of setting 1, about 905 tokens in and 455 out each on the 30-chunk sample; the eval subset ran about 2.4 times heavier (long requirement lists).
- **Gemini Batch API** (aistudio.google.com/docs/batch-api, pricing and rate-limits pages, read Dec 8): 50% of the normal price, 24 h target, JSON schemas supported, `gemini-3.5-flash-lite` supported; Tier 1 allows 10,000,000 enqueued batch tokens for Flash-Lite models, and the full job is about 6.1 million input tokens, so it fits in one or two batches. Cost: **about $4.80 (sample rate) to $11.50 (subset rate)**; older Flash-Lite models in batch would cost about $3.10 to $7.40 (3.1) or $0.90 to $2.20 (2.5), with quality untested (update, same day: 2.5 is refused to this key; 3.1 was tested, see the next section). Data used: about 50 MB.
- **Local (Ollama on the RTX 5060 Laptop, 8 GB):** the installer is 2.03 GB (v0.40.21, NVIDIA libraries included); `qwen3:8b` is 5.2 GB, `qwen3:4b-instruct-2507` 2.5 GB (14b models don't fit 8 GB). Data: **7.2 GB or 4.5 GB**, about $2.70 or $1.70 at the line's $0.37 per GB (up to $0.58 per GB if it tips the month into an extra bundle). $0 in API credit, but the run time on the laptop is unmeasured (estimated 8 to 20 h), the quality against the ontology is unproven (ADR-024's reason for rejecting local models), and a failed quality test leaves the download as a sunk cost.
- Decision: see ADR (pending Jihad's call).

**A cheaper extractor: Gemini 3.1 Flash-Lite on the same 30-chunk sample (Dec 8, Jihad's call; no default changed).** Only the extractor was to change; answers stay on `gemini-3.5-flash-lite`, the judge on `gemini-3.8-flash`. Cap for the whole test: $0.50.
- ✅ **Which model.** The key's models list (Dec 8) offers `gemini-2.5-flash-lite`, `gemini-3.1-flash-lite` (and its `-preview` name, which answers as the same model) and `gemini-3.5-flash-lite` (`gemini-flash-lite-latest` answers as 3.5). **2.5 Flash-Lite is listed but refused**: HTTP 404, "no longer available to new users", on the first call. So the cheapest Flash-Lite that works on this key is **`gemini-3.1-flash-lite`**. Prices (aistudio.google.com/docs/pricing, read Dec 8, 2026, paid tier, per million tokens): 2.5 Flash-Lite $0.10 in and $0.40 out (batch $0.05 and $0.20); **3.1 Flash-Lite $0.25 in and $1.50 out** (batch $0.125 and $0.75); 3.5 Flash-Lite $0.30 and $2.50 (batch $0.15 and $1.25). Thinking page, same day: 3.1 Flash-Lite's default is "On (minimal)", like 3.5. Both added to `src/models/pricing.ts` with the date.
- ✅ **The setting:** `GEMINI_EXTRACT_MODEL` (not set by default: extraction keeps using `GEMINI_CHAT_MODEL`, today's behaviour). Set, it changes graph extraction only, on the workers (`extractChat`) and in `npm run graph` (thinking-test, estimate, extract; the cache is per model, so the two models' extractions never mix). Unit test: unset gives 3.5; set gives the cheap model for extraction while answers stay on 3.5 and the judge on 3.8 Flash.
- ✅ **Stage 1: the same 30 chunks as the thinking test** (`GEMINI_EXTRACT_MODEL=gemini-3.1-flash-lite npm run graph -- thinking-test --sample 30 --thinking default`), nothing written to the graph or the cache. Run twice, to tell a habit from noise. Logs: `logs/cheap-extract-test-2026-12-08.json` and `logs/cheap-extract-test-rerun-2026-12-08.json`.

  | Run | Model | Cost (30 chunks) | Per chunk | Tokens in / out per chunk | LLM facts (AUB / Yale / Stanford) | Rejected items | Bad JSON |
  |---|---|---|---|---|---|---|---|
  | Morning estimate | 3.5 Flash-Lite | $0.0453 | $0.00151 | 905 / 495 | 260 (56 / 195 / 9) | 3 | 0 |
  | Thinking lowest | 3.5 Flash-Lite | $0.0423 | $0.00141 | 905 / 455 | 224 (56 / 161 / 7) | 1 | 1 |
  | Control, default | 3.5 Flash-Lite | $0.0421 | $0.00140 | 905 / 453 | 237 (56 / 176 / 5) | 4 | 0 |
  | Cheap, run 1 | **3.1 Flash-Lite** | $0.0252 | **$0.00084** | 905 / 410 | 228 (45 / 176 / 7) | **25** | 0 |
  | Cheap, run 2 | **3.1 Flash-Lite** | $0.0251 | **$0.00084** | 905 / 407 | 226 (45 / 174 / 7) | **25** | 0 |

- ✅ **Why the 25 were rejected:** 24 are edges sent **with no supporting sentence** (`span` missing, which the validator refuses: provenance must be real), all on two AUB chunks, the same two in both runs; 1 is a span not found in the chunk (Yale, chunk 7300). The worst chunk is 450, AUB's Agriculture "Second BS Degree" requirement table: 3.5 gives 39 facts there (18 PROGRAM_REQUIRES) in all three of its runs; 3.1 gives 20 and loses 19 edges. Chunk 1 (AUB's FAFS page) loses 5. On Yale and Stanford the two models are level (Yale 176 and 174 against the control's 176).
- ✅ **The gate** (facts within about 15% of 3.5's, rejections not clearly worse, at most 1 bad JSON reply):
  - facts: **pass**. 228 and 226 against 222 to 260 for 3.5 (4% under the same-hour control, 12% under the morning run);
  - bad JSON: **pass**. 0 in 60 calls;
  - rejections: **fail**. 25 in each run against 1 to 4, and repeatable, so a habit of the model, not noise. They fall on AUB program-requirement tables, the thinnest part of the graph already (failure case 3 candidate: GraphRAG refused q05 and q22, both AUB, q22 a program's requirements). AUB's LLM facts drop from 56 to 45 (20%).
- ✅ **So stage 2 was not run** (the subset graph in a separate schema, the GraphRAG eval on it, and the three hand questions). Its tables and answers are not in these notes because they don't exist.
- ✅ **Projected cost of the full graph (6,789 distinct texts) with 3.1 Flash-Lite**, at the measured $0.00084 a chunk: **about $5.70 at normal prices and $2.85 with the Batch API** (sample rate). At the eval subset's heavier rate (course pages ran about 2.4 times the sample) it would be about $13.70 normal and $6.85 batch. Against 3.5 Flash-Lite at the same rates ($9.53 and $4.78 at the sample rate): 3.1 saves about 40%, and its output is about 10% shorter, so the measured saving is a little better than the price list alone.
- ✅ **Tried the same day** (Jihad's call): the missing spans could likely be fixed in the prompt (state that every edge needs its own span, even inside a table row). Results in the next section.
- ✅ Spend: **$0.0504** (60 extraction calls, `model_calls` purpose `extract-thinking-test`), plus one refused 2.5 call ($0) and three one-word probe calls (a fraction of a cent, not in `model_calls`), against the $0.50 cap.

**The prompt fix for 3.1 Flash-Lite: prompt version 2 (Dec 8, Jihad's call; no default changed).** Cap for the whole test, both stages: $0.50, tracked in `model_calls`.
- ✅ **Prompt version 2** (`src/graph/prompts.ts`, `EXTRACT_SYSTEM_V2`): version 1 with rule 4 rewritten. Every node and every edge carries its own span, copied character for character from the chunk, never left out, paraphrased or cut with "..."; inside a table the row is the supporting sentence (its text as written, the `|` marks included, or the unbroken part that names the course when the row runs past 30 words); several edges from one row repeat its span. Nothing else changed. Version 1 stays as it was.
- ✅ **The setting:** `GEMINI_EXTRACT_PROMPT` = `1` (default, the prompt today's graph was built with) or `2`. It reaches the workers' extraction jobs and `npm run graph` (thinking-test, estimate, extract); the cache is keyed by model and prompt version, so the two versions' extractions never mix. Every "extraction call" log line and the thinking test's output carry `promptVersion`. Unit tests: version 1 unless 2 is asked for, a bad value refused, version 2 keeps the ontology and rules 5 to 7. `npm run verify` green (302 unit, 91 integration, 30 smoke, 35 e2e).
- ✅ **Stage 1: the same 30 chunks** (`GEMINI_EXTRACT_PROMPT=2 [GEMINI_EXTRACT_MODEL=gemini-3.1-flash-lite] npm run graph -- thinking-test --sample 30 --thinking default`), nothing written to the graph or the cache. 3.1 twice, 3.5 once, to see whether the new prompt also changes 3.5. Logs: `logs/prompt-v2-31-run1-2026-12-08.json`, `logs/prompt-v2-31-run2-2026-12-08.json`, `logs/prompt-v2-35-2026-12-08.json`.

  | Run | Prompt | Model | Per chunk | Tokens in / out per chunk | LLM facts (AUB / Yale / Stanford) | AUB Agriculture table (chunk 450) | Rejected items | Bad JSON |
  |---|---|---|---|---|---|---|---|---|
  | Control (earlier today) | v1 | 3.5 Flash-Lite | $0.00140 | 905 / 453 | 237 (56 / 176 / 5) | 39 | 4 (span not in chunk, all chunk 4356) | 0 |
  | Cheap, runs 1 and 2 (earlier today) | v1 | 3.1 Flash-Lite | $0.00084 | 905 / 410 | 228 and 226 (45 / 176 and 174 / 7) | 20 | 25 each (24 edges with no span, AUB chunks 450 and 1) | 0 |
  | **Prompt fix, run 1** | **v2** | 3.1 Flash-Lite | $0.00104 | 1,029 / 523 | **230 (56 / 167 / 7)** | **39** | **6** (span not in chunk, all chunk 4356) | 0 |
  | **Prompt fix, run 2** | **v2** | 3.1 Flash-Lite | $0.00103 | 1,029 / 518 | **228 (56 / 165 / 7)** | **39** | **6** (same) | 0 |
  | **New prompt on 3.5** | **v2** | 3.5 Flash-Lite | $0.00184 | 1,029 / 611 | **247 (63 / 175 / 9)** | 39 | **0** | 0 |

- ✅ **What the fix did on 3.1:** the 24 edges with no span are gone in both runs. AUB's Agriculture table comes back to 39 facts (from 20), level with 3.5, and AUB's total to 56, level with 3.5's control. The 6 rejections left are all on one Yale chunk (4356), spans not found word for word, the same chunk where 3.5 on version 1 lost 4 the same way. Yale gives about 5% fewer facts than with version 1 (166 against 175); not inspected.
- ✅ **What the new prompt does to 3.5 (one run):** a little better, and a third dearer. 247 facts (inside version 1's range of 222 to 260 across three runs), AUB 63 (56 in all three version-1 runs; the 7 extra are on AUB chunk 1159, 21 facts against 13, not hand-checked), 0 rejections (1 to 4 on version 1), 0 bad JSON; but $0.00184 a chunk against $0.00140 (+31%: 124 more prompt tokens and 158 more output tokens, the spans it now writes out).
- ✅ **The price of the fix on 3.1:** $0.00084 to $0.00104 a chunk (+24%), for the same two reasons. 3.1 on version 2 is still 26% cheaper than 3.5 on version 1, and 44% cheaper than 3.5 on version 2.
- ✅ **The gate** (3.1 on version 2 within about 15% of 3.5 on facts overall and on AUB, rejections at most about 2 times 3.5's, at most 1 bad JSON reply): **pass**.
  - facts overall: 228 to 230, 3 to 4% under 3.5's version-1 control (237) and 7 to 8% under 3.5 on version 2 (247): pass;
  - AUB: 56, level with 3.5 on version 1 (56) and 11% under 3.5 on version 2 (63): pass;
  - rejections: 6 in each run, 1.5 times the worst version-1 run of 3.5 (4) and all on the chunk where 3.5 also stumbles; against 3.5 on version 2 (0) no ratio can be taken. Borderline pass, said plainly;
  - bad JSON: 0 in 60 calls: pass.
- ✅ **Stage 2 was not run: the cap stops it, not the gate.** Stage 1 spent **$0.1174** (90 calls, `model_calls` ids above 5592, purpose `extract-thinking-test`), which leaves $0.38 of the $0.50. Stage 2's first step, extracting the eval subset again (292 distinct texts) with 3.1 on version 2, projects to **about $0.60 to $0.75** on its own: the subset's measured 3.5 run used about 296,000 tokens in and 384,000 out (course pages hold long requirement lists, about 2.4 times the sample's average), and 3.1 on version 2 sends 124 more tokens in per call and writes 0.9 to 1.15 times 3.5's output. The GraphRAG eval on it (30 answers, 30 judge calls) adds about $0.06. So the separate graph, its eval and the three hand questions are not in these notes because they don't exist. The earlier estimate of $0.20 to $0.35 priced the subset at the sample's average.
- 🟡 **For Jihad's call:** stage 2 needs about **$0.75 to $0.85 more** (a cap of about $1.00 for stage 2 alone, to leave room for a heavier run). Everything it needs is built: the setting, the prompt version, and a separate graph can be a schema of its own (`kg_*` tables copied, the worker, the API and `npm run graph` pointed at it by `search_path`, on a Redis database of their own so the running worker never takes its jobs).
- ✅ **Projected cost of the full graph (6,789 distinct texts of setting 1)**, at the sample's average and, in brackets, at the eval subset's heavier rate (2.4 times):

  | Extractor | Normal | Batch API (50% off) |
  |---|---|---|
  | 3.5 Flash-Lite, prompt v1 (today's default) | $9.53 ($22.90) | $4.78 ($11.45) |
  | 3.5 Flash-Lite, prompt v2 | $12.49 ($30.00) | $6.25 ($15.00) |
  | 3.1 Flash-Lite, prompt v1 (rejected: missing spans) | $5.70 ($13.70) | $2.85 ($6.85) |
  | **3.1 Flash-Lite, prompt v2** | **$7.05 ($16.90)** | **$3.53 ($8.45)** |

  Batch mode is not built (its own decision, above).

**Stage 2: 3.1 Flash-Lite with prompt v2 on the eval subset, in a separate graph (Dec 8, Jihad's go; no default changed).** Cap $2.00, plus one optional round of $1.00, tracked in `model_calls`. Answers stay on `gemini-3.5-flash-lite`, the judge on `gemini-3.8-flash`, setting 1, k = 8, the same 30 questions.
- ✅ **The separate graph, as built:** a schema `kg31` holding migration 009's own DDL (run with `search_path = kg31, public`, so the tables, checks, cascades and sequences are identical), plus a view `kg31.schema_migrations` over `public.schema_migrations`. The view matters: `runMigrations` does `CREATE TABLE IF NOT EXISTS schema_migrations`, which without it would make an empty table in `kg31` and replay every migration there, hiding the real `chunks`. The worker, the API and `npm run graph` reach it with `DATABASE_URL=...scraper?options=-c%20search_path%3Dkg31%2Cpublic` and `REDIS_URL=redis://localhost:6379/1` (their own queue, so the default worker never takes its jobs); `chunks`, `versions` and `model_calls` still resolve to `public`. No code changed. Today's graph was checked before and after: 1,768 nodes, 3,126 edges, 16,475 evidence rows, 322 extractions, 412 rejections, 28 merges, unchanged. `kg31` is kept for the report (`DROP SCHEMA kg31 CASCADE` removes it). Port 3001 is taken on this laptop by another program, so the `kg31` API ran on 3011.
- ✅ **Extraction:** `npm run graph -- extract --subset eval --wait` with `GEMINI_EXTRACT_MODEL=gemini-3.1-flash-lite GEMINI_EXTRACT_PROMPT=2`: 336 jobs, 294 distinct texts, 294 calls, **$0.5815**, 334,327 tokens in and 331,920 out, 7.5 minutes, 0 failed jobs. Today's graph: 292 calls, $1.0491, 296,053 in and 384,104 out, 7 minutes. So **45% cheaper per text** ($0.00198 against $0.00359). Note the output: on the 30-chunk sample v2 made 3.1 write more than 3.5 on v1; on the subset it writes 14% less. The graph sizes below say why.

**The eval (GraphRAG, `npm run eval -- --mode graph`).** Today's graph run twice with the same code (11:33 UTC, and 12:53 as the noise run); the new graph twice (12:58, and 13:24 as the optional round, run to tell noise from a real difference because the first run sat just under today's spread).

  | Category | Today 11:33 | Today 12:53 | **3.1 + v2, 12:58** | **3.1 + v2, 13:24** |
  |---|---|---|---|---|
  | single_fact (10) | 75% | 65% | 70% | 70% |
  | multi_source (6) | 67% | 75% | 67% | 58% |
  | multi_hop (8) | 75% | 88% | 75% | 75% |
  | listing (2) | 100% | 100% | 100% | 100% |
  | unanswerable (4, refused) | 100% | 100% | 100% | 100% |
  | **all 30** | **78%** (78.3) | **80%** (80.0) | **77%** (76.7) | **75%** (75.0) |
  | Recall@5 | 100% | 100% | 100% | 100% |
  | Answerable questions refused | 2 (q05, q22) | 2 (q05, q07) | 3 (q05, q10, q22) | 3 (q05, q10, q22) |

- ✅ **Noise:** on the same graph and code, overall moved 1.7 points (78.3 to 80.0) and multi-hop 13 points (75% to 88%, one question). The top-5 sources were identical in both of today's runs (and in the pre-fix 11:29 run) for every question checked: retrieval is deterministic, the flips come from the answering model and the judge. **Means: today 79.2%, the new graph 75.8%, a gap of 3.3 points, about one question in 30, twice the same-graph spread.** Small, but it points one way.
- ✅ **Every question whose grade changed** (today 11:33 / 12:53 / new 12:58 / 13:24):
  - q07, the capstone: right / wrong / right / right. Today's 12:53 refused; noise on today's side.
  - q08, CPSC 2230's topics: partly / partly / **right / right**. Today: "programming in C, data structures, sorting and searching..." without the list of structures; new: "data structures (arrays, stacks, queues, lists, trees, heaps, graphs)...". A real gain, repeated.
  - q10, Yale's director of undergraduate studies: right / right / **wrong / wrong**. Today: "The director of undergraduate studies for Computer Science is Theodore Kim [7]"; new: refused both times. A real loss, explained below.
  - q14, the first course at Yale and AUB's first term: right / right / right / partly (13:24 left out MATH 201). Noise.
  - q15, AUB's AI and Data Science focus area and CPSC 3700: partly / right / partly / partly. Both graphs give CMPS 244, 261, 262; the judge wants the 3-course rule and the special topics option. Noise.
  - q22, data science minor courses in the focus area: wrong (refused) / right ("CMPS 244, CMPS 261 and CMPS 262") / wrong / wrong. A coin flip on today's graph, refused twice on the new one; the same question answered right on the new graph by hand (below), so noise on both sides.
- ✅ **Why q10 breaks (a real graph effect):** asked by hand on both, the new graph returns 18 facts against 12, most of them new `Computer Science PROGRAM_REQUIRES ...` and `BELONGS_TO Department of Computer Science` facts. Their evidence chunks take the first source slots, and the Advising chunk that names Theodore Kim, source 1 on today's graph, drops out. The same mechanism as failure case 3 (facts crowding out the chunk that holds the answer), now on Yale. Richer facts can cost a single-fact answer.
- ✅ Eval cost: $0.087 to $0.089 a run (30 answers, 30 judge calls), the same on both graphs. Results: `eval/results/graph-s1-202612081253.json`, `-1258.json`, `-1324.json`.

**Three questions by hand (`POST /ask`, GraphRAG, setting 1, k = 8, both graphs).**
- **1. "What do I need before Yale's CPSC 4770, Large Language Models, and what do those courses require in turn?"** (a chain not in the eval set)
  - Today (43 facts): "CPSC 4770 requires either Introduction to Machine Learning (CPSC 3810, CPSC 5810, S&DS 2650, S&DS 3650, or S&DS 6650) or Artificial Intelligence (CPSC 3700 or CPSC 5700) [1]. In turn: CPSC 3700 requires CPSC 2020 or MATH 2440, and CPSC 2230 [2]. CPSC 3810 requires CPSC 2230, CPSC 2020, MATH 1120, MATH 1150, MATH 1200, MATH 2250, CPSC 3700, and CPSC 570 [3]. (MATH 2250 itself requires MATH 1150 [6].) S&DS 2650 requires two of S&DS 2300, 2380, 2400, 2410, and 2420 [4]. S&DS 3650 requires S&DS 2650, S&DS 2420, MATH 2220, and CPSC 2000 [5]. (CPSC 2000 requires CPSC 100 or CPSC 112 [7].)" Citations: [1] [2] [3] [7] catalog.yale.edu/ycps/courses/cpsc/, [4] [5] /courses/s_ds/, [6] /courses/math/.
  - New (42 facts): "CPSC 4770 requires either Introduction to Machine Learning (CPSC 3810, CPSC 5810, S&DS 2650, or S&DS 3650/6650) or Artificial Intelligence (CPSC 3700/5700) [1]. In turn: CPSC 3700 requires CPSC 2020 or MATH 2440, and CPSC 2230 [2]. CPSC 3810 requires courses in data structures and object-oriented programming, foundational mathematical tools such as discrete math and linear algebra, calculus, and artificial intelligence [3]. S&DS 2650 requires two of S&DS 230, 2380, 2400, 2410, and 2420, plus previous programming experience [4]. S&DS 3650 requires probability and statistics at the level of S&DS 2420, linear algebra through MATH 2220, and computational skills at the level of S&DS 2650 or CPSC 2000 [5]." Citations: [1] [2] [3] /courses/cpsc/, [4] [5] /courses/s_ds/.
  - Verdict: **mixed.** Today's goes one hop further (MATH 2250, CPSC 2000) but turns CPSC 3810's "e.g." examples into a hard list of eight courses that must all be taken, which is wrong; the new one quotes the requirement faithfully but stops at the second level.
- **2. "What are the prerequisites of Yale's CPSC 3810, Introduction to Machine Learning, and of Stanford's CHEMENG 177, and how do they compare?"**
  - Today (40 facts): "CPSC 3810 requires courses in data structures, mathematical tools, calculus, linear algebra, and artificial intelligence [1]. Specifically, its prerequisites include CPSC 2230, CPSC 2020, MATH 1120, MATH 1150, MATH 1200, MATH 2250, CPSC 3700, and CPSC 570 [1]. The provided sources do not contain prerequisite information for Stanford's CHEMENG 177, so a comparison cannot be made." Citation: [1] /courses/cpsc/.
  - New (38 facts): "CPSC 3810 requires courses in data structures and object-oriented programming (e.g. CPSC 223a or equivalent) [1], foundational mathematical tools such as discrete math and linear algebra (e.g. CPSC 202) [1], calculus (e.g. MATH 112, 115, 120) [1], linear algebra (e.g. MATH 225) [1], and artificial intelligence (e.g. CPSC 370/570) [1]. Stanford's CHEMENG 177 has no undergraduate prerequisites ("UG Reqs: None") [9]. The facts and sources do not provide a further comparison." Citations: [1] /courses/cpsc/, [9] explorecourses.stanford.edu (CHEMENG, Winter).
  - Verdict: **new better.** It answers the Stanford half and keeps the "e.g." wording; today's misses Stanford and repeats the hard list.
- **3. AUB q22, "Which courses of AUB's minor in data science also count toward the BS's Artificial Intelligence and Data Science focus area?"**
  - Today (33 facts): refused, "The sources I found don't contain the answer to this question."
  - New (32 facts): "CMPS 244, CMPS 261, and CMPS 262 [2, 3]", citing aub.edu/registrar/catalogue2026-27/ug/pages/fas-dcs.aspx twice.
  - Verdict: **new better this time**, but the eval shows q22 is a coin flip on both graphs (today 1 right in 2 runs, new 0 in 2), so this one answer proves little.

**Graph size, on the same chunks.** Today's graph also holds the morning estimate's sample (18 chunks outside the subset), so the counts below take only the evidence from the 336 subset chunks, in both graphs.

  | | Today (3.5, prompt v1) | 3.1, prompt v2 | Change |
  |---|---|---|---|
  | Courses / Programs / Topics / Instructors / Departments | 825 / 120 / 542 / 86 / 45 | 613 / 98 / 568 / 86 / 41 | courses -26%, programs -18% |
  | PROGRAM_REQUIRES | 1,529 (AUB 958, Yale 1,409 counted by chunk) | 939 (AUB 489, Yale 1,134) | **-39%** |
  | REQUIRES / COVERS | 242 / 675 | 262 / 729 | +8% / +8% |
  | BELONGS_TO, TEACHES, MEMBER_OF, CROSS_LISTED_AS (Phase 1 fields) | 200, 131, 93, 49 | 200, 131, 93, 49 | same (no model) |
  | OFFERED_BY | 48 | 35 | -27% |
  | LLM evidence rows | 13,987 | 11,394 | -19% |
  | Rejected items | 409 | 147 | -64% |
  | Bad JSON replies | 8 | 0 | |
  | Merges (all add-a-0, loose) | 28 | 25 | |

- ✅ **Rejections:** today's 409 are mostly spans not found word for word (245), requirement ends that weren't course codes (128) and titles left empty (28). The new graph's 147: 65 spans not found, 16 spans over 400 characters (prompt v2's "the row is the span" on long rows), 54 requirements from a program that isn't on the chunk's program list ("Department of Chemistry" 27, "Department of Electrical and Computer Engineering" 20, a few others), 12 not course codes. Prompt v2 did fix the bare-number ends ("3650", "2230") that were 128 of today's.
- ✅ **Where the requirement edges went:** on dense listing chunks, 3.1 keeps the required courses and drops the elective lists. AUB's minors page (fas-main.aspx), chunk 725: today 82 PROGRAM_REQUIRES edges, new 3. Today has "Minor in Biology: CHEM 201, 201L/210, 211, 212, 215, 228" and the four other science minors line by line, and the 18 electives of the civil society minor; the new graph keeps only PSPA 222 and PSPA 272 (the two required) and one cognitive science line. The same pattern on chunks 726 to 733 of that page and on Yale's applied mathematics page (82 to 8). The 30-chunk sample of stage 1 had no chunk like these, which is why it looked level (AUB 56 and 56). REQUIRES (course prerequisites, the multi-hop questions) is not hurt: 262 against 242.

**Spend.** **$0.8633** in all: $0.8490 in `model_calls` (ids 5683 to 6245: extraction $0.5815 in 294 calls; answers $0.1911 in 98 calls, that is 90 eval, 6 hand and 2 for the q10 check; judge $0.0760 in 73 calls; embeddings $0.0003) plus **$0.0143 for 17 judge calls not in `model_calls`**. Those 17 were taken by a worker another session started at 11:30 UTC (`npm run dev:worker:models`, still running, left alone), which also listens on Redis DB 0 and runs code from before the judge's cost was recorded; their cost is in the result file (`graph-s1-202612081253.json`, judge $0.0308 for 30). Its answers match the 11:33 run's code (the same facts and the same top-5 sources on every question). Main round about $0.77 of the $2.00 cap; the optional round (the second eval of the new graph, $0.089, and the q10 check, $0.004) about $0.094 of its $1.00. A first eval attempt on port 3001 failed at login (another program holds that port) and asked nothing.

**Projected cost of the full graph (6,789 distinct texts of setting 1), from the subset's real cost** (the subset is course-heavy, like the full catalog, so this rate is the better guide; the sample-rate figures in the table above are the floor):

  | Extractor | Per text (subset, measured) | Normal | Batch API (50% off) |
  |---|---|---|---|
  | 3.5 Flash-Lite, prompt v1 (today's graph) | $0.00359 | **$24.40** | **$12.20** |
  | 3.1 Flash-Lite, prompt v2 | $0.00198 | **$13.40** | **$6.70** |

  Part of the 3.1 saving is output it didn't write (the dropped elective lists), so it is not all a like-for-like saving.

- ✅ **Verdict: 3.1 + prompt v2 is close, but not as good as today's graph for this project, and not for the reason the eval alone would show.** On the 30 questions it is within about one question (75.8% against 79.2% mean, Recall@5 100% on both, multi-hop 75% on both), with one repeatable loss (q10) and one repeatable gain (q08). The bigger cost is in the graph itself: 39% fewer program requirement edges and 26% fewer course nodes on the same chunks, because it drops elective lists from dense requirement listings. Program requirements are the part of the graph AUB depends on (it has no course descriptions) and that the "what does this minor require" questions need; the eval has only q22 and q24 there, so it under-measures the loss. Course prerequisites (REQUIRES) and the hand answers' wording are as good or better. For the full graph that is $6.70 against $12.20 in batch: the saving is real but buys a thinner requirements graph. 🟡 For Jihad's call. An option not tried: a prompt line telling the model to list every elective as its own edge (kind elective), then the same subset test.

**Option F: prompt version 3, every elective its own edge (Dec 8, Jihad's call; no default changed).** Cap $1.50 for both stages, tracked in `model_calls`.
- ✅ **Prompt version 3** (`src/graph/prompts.ts`, `EXTRACT_SYSTEM_V3`): version 2 plus a rule 8: every course a program lists is its own PROGRAM_REQUIRES edge, never only the first few and never only the required ones, every elective option and every course in a "choose N from", "one of" or "select from" list included, each with kind elective and its own span (the row or list item that names it); a long list makes many edges. `GEMINI_EXTRACT_PROMPT` now takes `3` (default still `1`). The thinking test gained `--chunks <ids>` (those chunks, one per distinct text, instead of the sample) and counts PROGRAM_REQUIRES edges, and the elective ones, per row. Unit tests for both. `npm run verify` green (303 unit, 23 ui, 91 integration, 30 smoke, 35 e2e).
- ✅ **Stage 1a: the heavy chunks** (`GEMINI_EXTRACT_MODEL=gemini-3.1-flash-lite GEMINI_EXTRACT_PROMPT=3 npm run graph -- thinking-test --thinking default --chunks ...`): the 13 distinct texts with the biggest PROGRAM_REQUIRES drop between today's graph and `kg31`, AUB's minors page among them. Counts are the validated facts of one extraction of each text: today's from the 3.5 + v1 cache, v2's from `kg31`'s cache, v3's from this run. Logs: `logs/prompt-v3-31-heavy-2026-12-08.json` (and `-heavy-rerun-`, 5 of them again).

  | Chunk | Page | Today (3.5, v1) | 3.1, v2 | **3.1, v3** | v3 rejected |
  |---|---|---|---|---|---|
  | 725 | AUB minors (fas-main) | 82 | 3 | **6** | 0 |
  | 726 | AUB minors | 58 | 3 | **56** | 0 |
  | 727 | AUB minors | 64 | 14 | **32** | 3 |
  | 728 | AUB minors | 46 | 7 | **45** | 1 |
  | 733 | AUB minors | 58 | 4 | **16** | 0 |
  | 759 | AUB chemistry (fas-dc) | 32 | 0 | **0** | 31 |
  | 788 | AUB computer science (fas-dcs) | 34 | 8 | **15** | 0 |
  | 1077 | AUB mathematics (fas-dom) | 49 | 15 | **54** | 0 |
  | 1088 | AUB mathematics | 47 | 15 | **54** | 38 |
  | 1089 | AUB mathematics | 54 | 15 | **54** | 2 |
  | 2154 | Yale applied mathematics | 82 | 8 | **13** | 0 |
  | 2247 | Yale chemical engineering | 63 | 37 | **37** | 0 |
  | 2472 | Yale electrical engineering | 26 | 4 | **26** | 5 |
  | **All 13** | | **695** (490 elective) | **133** (43 elective) | **408** (251 elective) | **80** |

- ✅ **What v3 did:** it brought back three times v2's requirement edges (133 to 408), and on 6 of the 13 chunks it is level with today or above (726, 728, 1077, 1088, 1089, 2472). On the other 7 it still stops short, and on the two densest it hardly moves: AUB's minors chunk 725 gives 6 edges against 82 (it writes 1,411 tokens and stops; that chunk lists courses as "CHEM 201, 201L/210, 211, 212", numbers without the subject letters, which rule 2 asks it to expand), and Yale's applied mathematics chunk 2154 gives 13 against 82. AUB chemistry (759) loses all 31 of its items: 27 name "Department of Chemistry" as the program without listing it as a node, 4 spans are not in the chunk. Over the 13 chunks v3 had 80 rejections (49 spans not in the chunk, 27 programs not listed, 3 spans over 400 characters, 1 not a course code) against v2's 51; 0 bad JSON.
- ✅ **Not noise:** five of the chunks (725, 733, 759, 788, 2154) were sent again; every count and every output token count came back identical. 3.1 Flash-Lite answers this prompt the same way each time, so the shortfall is a habit of the model on these lists.
- ✅ **Stage 1b: the same 30-chunk sample** as every earlier stage 1 (`--sample 30`). Log: `logs/prompt-v3-31-sample-2026-12-08.json`. 229 facts (AUB 56, Yale 164, Stanford 9), the Agriculture table (chunk 450) 39, **0 rejections**, 0 bad JSON, $0.00104 a chunk (1,147 tokens in, 499 out). Against v2's stage 1 (228 and 230 facts, AUB 56, 39, 6 rejections, $0.00103 to $0.00104): level, with the 6 rejections on Yale chunk 4356 gone. PROGRAM_REQUIRES on the sample: 32 against today's 36. The rule costs about 120 more prompt tokens a call and nothing else on ordinary chunks.
- ✅ **The gate** (heavy chunks within about 15% of today's PROGRAM_REQUIRES, the 30-sample level with v2's stage 1): **fail.** The sample passes, but the heavy chunks reach 408 of 695, **41% under today** (v2 was 81% under). Not near the line, and the rerun shows it would not move with another try.
- ✅ **So stage 2 was not run** (no `kg31v3` schema, no subset rebuild, no eval). Its scores, changed questions, graph sizes and the subset's real cost are not in these notes because they don't exist. Today's graph was checked after the runs: 1,768 nodes and 3,126 edges, unchanged; `kg31` unchanged (2,438 edges). The thinking test writes nothing to the graph or the cache.
- ✅ **Cost, as far as it was measured:** on ordinary chunks v3 costs what v2 costs ($0.00104 a chunk on the sample), so the full-graph projection at the sample's rate stays v2's **$7.05 normal and $3.53 batch**. On the heavy listing chunks v3 costs **$0.0070 a chunk** (4,433 output tokens on average: the spans it now writes for every elective), about twice the subset's average under 3.5 + v1 ($0.00359). How many of the 6,789 texts are listings like these was not measured, so the subset-rate projection would be at least v2's **$13.40 normal and $6.70 batch** and probably above it. Against 3.5 + v1's $24.40 and $12.20, the saving would shrink as the lists come back.
- ✅ **Spend: $0.1435**, all in `model_calls` (ids 6246 to 6293, purpose `extract-thinking-test`, 48 calls of 3.1 Flash-Lite): heavy chunks $0.0916 (13 calls), their rerun $0.0208 (5), the sample $0.0311 (30). No answer or judge calls. The other session's model worker on Redis DB 0 was left alone; this test calls the model in its own process and queued no jobs.
- ✅ **Verdict: 3.1 Flash-Lite with prompt v3 is not as good as today's graph for this project.** The prompt line works where a list is a plain run of full course codes (AUB mathematics, Yale electrical engineering: level with today), but on the densest listings, AUB's minors page and Yale's applied mathematics, it still writes a few edges and stops, the same way every time, and it is the requirements graph AUB depends on. Over the 13 worst chunks it holds 59% of today's requirement edges. Today's graph (3.5 Flash-Lite, prompt v1) stays the extractor. 🟡 For Jihad's call, if he wants the saving anyway: 3.1 for course pages and 3.5 for program and listing pages (a routing rule, not built), or accept the thinner requirements graph.
