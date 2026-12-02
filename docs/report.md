# Distributed Web Scraper, Phase 1: Report

**Jihad Ftouny** · OnRamp, Phase 1 · December 2026

- Repository: https://github.com/jihadftouny/distributed-web-scraper
- Video: [TO FILL: video link]
- Decisions in full: `docs/decisions.md` (ADR-001 to ADR-017)

The diagrams are written in Mermaid. Rendered copies are in `docs/diagrams/`.

**Contents:** 1. Theme and the three sites · 2. Architecture and the life of a URL · 3. A worker crashes mid-job · 4. Data model and versioning · 5. Technology choices · 6. Fault tolerance and the scaling benchmark · 7. Compliance

---

## 1. Theme and the three sites

My theme is **how AI and computer science are taught**. The sites fall into two classes:

- **A Lebanese university:** AUB.
- **World universities:** Stanford and Yale.

**Why this theme.** I teach AI and write AI curricula. A dataset of how AI and CS are taught doubles as competitive intelligence for my own curriculum work. Two classes of sites allow cross-site questions in Phase 2 that one class can't ask, such as "what AI diplomas exist in Lebanon versus abroad" or "how do syllabi differ between a Lebanese and a world university". I teach at AUB [TO FILL: confirm this line], so I can check the extracted data against ground truth.

| Slot | Site | The brief's requirement | How the site meets it |
|---|---|---|---|
| A | AUB catalogue 2026-27 (`www.aub.edu`) | Mostly static HTML | Server-rendered pages with the real catalog content. Config: `render: "static"`. |
| B | Stanford ExploreCourses (`explorecourses.stanford.edu`) | Content rendered by JavaScript | A search page first returns a reload script (796 bytes, zero results in the raw HTML). The courses exist only after that script runs. Config: `render: "browser"`. |
| C | Yale catalog (`catalog.yale.edu`, CourseLeaf) | Pagination or infinite scroll, with 500+ pages | Thousands of server-rendered course pages. Yale has no pagination: the 500+ pages are reached through sections and sub-pages. The instructor confirmed on Nov 29 that this counts: site C is about load on the queue and the workers. |

**How I chose them (Nov 24).** I narrowed five candidates. I dropped USJ because its catalog is in French: data I can't check is data I shouldn't ship. I moved LAU to a stretch extension, added only after the core is done, to show that "add a site = config + selectors" is true. courses.harvard.edu and OpenLearn failed verification (§7). Stanford and Yale replaced them. They keep the two classes and sharpen them: Lebanese universities versus world universities.

[TO FILL: whether LAU was added as the extension site; if it was, its robots.txt and terms go into the table in §7]

**Diplomas and certificates are a slice, not the spine.** Bootcamp-only sites are tens of pages, so they can't fill slot C's 500+. [TO FILL: the `credential_type` field (degree course, professional diploma, certificate, short course) and the continuing-education pages: where they are stored, or drop them from this paragraph]

**English only.** Everything crawled is in English, and so are this report and the video. Parsing stays deterministic, with no language detection. Documents stay comparable across sites. English is also the course's working language.

**The full crawl.**

| Site | Pages fetched | Documents (latest versions) | Rejections | Crawl time |
|---|---|---|---|---|
| AUB | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] |
| Stanford | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] |
| Yale | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] |

[TO FILL: the date of the full crawl, the number of workers, and the page and depth limits used for each site]

---

## 2. Architecture and the life of a URL

### 2.1 The containers

One `docker-compose.yml` starts every component, each in its own container.

| Container | What it runs | Keeps state |
|---|---|---|
| `api` | The API: Express, documented with OpenAPI, with logins and two roles (ADR-011, ADR-013) | No |
| `ui` | The web UI: React built with Vite, served by a small web server that forwards the API calls (ADR-017) | No |
| `worker` | The crawl worker. Scaled with `docker compose up --scale worker=N`, with no code change. | No |
| `redis` | Redis 7: the job queue and the shared crawl state | Yes, on a volume |
| `db` | Postgres 17: the raw pages and the cleaned documents (§4) | Yes, on a volume |
| `testserver` | The local test site, which fails on demand | No |

[TO FILL: check the `api` and `ui` rows against `docker-compose.yml` once the API and the UI are merged]

- **Redis holds the shared state:** the job queue (BullMQ); each crawl's limits, seen-set, and done and failed sets; and one token bucket per site. It writes to a volume with the append-only file, so the queue and the failed jobs survive a Redis restart. Up to about a second of writes can be lost, because it syncs to disk once a second.
- **Postgres holds the pages** and their versions (§4).
- **The workers are stateless.** Nothing the other workers need lives in a worker's memory. Every worker container runs the same image with the same settings, so scaling is only "run more copies".
- **Each worker runs up to 4 jobs at once.** Most of a job is waiting, on the site or on the rate limit, so one thread takes turns between them.
- **Images.** The api and the worker share one Debian base (`node:22-bookworm-slim`). I rejected Alpine because Playwright's Chromium needs glibc. The worker image is 1.28 GB because it carries Chromium. The api image has no browser. The Dockerfile follows the Session 11 checklist: manifests copied first, `npm ci`, multi-stage, `.dockerignore`, a slim base, `USER node`.
- **Browser memory.** Each worker has one browser, and each job opens its own session (a private tab) in it. So the open tabs are capped by the jobs a worker runs at once (`WORKER_CONCURRENCY`, 4). More tabs would need more memory: the cap is the balance between speed and memory. Each worker container gets 1 GB of shared memory for the browser, because Docker's 64 MB default makes it crash on big pages.
- **Two gaps** [TO FILL: closed before submission, or kept here as known limits]: the base images aren't pinned by digest, and compose sets no memory or CPU limits. The memory limit is what keeps one worker's browser from taking the whole machine.

**Architecture diagram.** Solid arrows are the crawl's own traffic. Dashed arrows are the host's command-line tools and the local test site.

```mermaid
flowchart LR
    person(["Admin or viewer,<br/>in a web browser"])
    cli["Host command line:<br/>npm run crawl, npm run dlq"]
    sites(["AUB, Stanford, Yale"])
    subgraph compose["docker compose"]
        ui["ui<br/>React and Bootstrap, built with Vite,<br/>forwards the API calls"]
        api["api<br/>Express, OpenAPI,<br/>logins, two roles"]
        subgraph workers["worker x N, stateless (--scale worker=N)"]
            w1["worker 1<br/>up to 4 jobs at once,<br/>one headless Chromium"]
            w2["worker 2"]
            wn["worker N"]
        end
        redis[("redis (Redis 7)<br/>job queue and dead letters (BullMQ)<br/>crawl state: limits, seen-set,<br/>done and failed sets<br/>one token bucket per site<br/>append-only file on a volume")]
        db[("db (Postgres 17)<br/>pages_raw, versions,<br/>blocks, links, rejections")]
        test["testserver<br/>the local test site,<br/>errors on demand"]
    end
    person --> ui
    ui --> api
    api -->|"crawls, dead letters,<br/>queue length"| redis
    api -->|"documents, search"| db
    cli -.-> redis
    workers <-->|"jobs, seen-set, tokens"| redis
    workers -->|"pages, versions"| db
    workers -->|"plain HTTP or browser"| sites
    workers -.->|"proofs, benchmark"| test
```

### 2.2 The life of a URL, including retries

```mermaid
flowchart LR
    subgraph admission["Steps 1 to 4: admission"]
        direction TB
        found["1. Link found on a page,<br/>or a start URL.<br/>Normalized into one<br/>standard form."]
        gate{{"2-3. In scope?<br/>robots.txt allows?<br/>Within max depth?"}}
        admit{{"Redis admit script:<br/>not seen yet, and room<br/>under the page limit?"}}
        drop["Dropped and counted"]
        queued["4. Queued: one job per URL,<br/>job id = crawl id + URL"]
        found --> gate
        gate -- no --> drop
        gate -- yes --> admit
        admit -- no --> drop
        admit -- yes --> queued
    end
    subgraph job["Steps 5 to 12: the job, on one worker"]
        direction TB
        taken["5. Taken by a free worker,<br/>lock 30 s, renewed every 15 s"]
        robots2{{"6. robots.txt still allows?"}}
        skipped["Skipped"]
        fetch["7. A token from the site's bucket.<br/>8. Fetch: plain HTTP or headless browser,<br/>every redirect hop checked first."]
        answer{{"What came back?"}}
        left{{"9. Attempts left?<br/>Retry-After at most 2 min?"}}
        delayed["Delayed in the queue: backoff with jitter,<br/>or Retry-After if longer. A 429 with<br/>Retry-After pauses the site for every worker."]
        dlq["10. Dead-letter queue:<br/>URL, last error, attempt count"]
        clean["11. Raw page saved (on a 304, the saved<br/>copy is read instead). Cleaned into<br/>documents, each checked by Zod."]
        gone["11. Raw page saved,<br/>document marked removed"]
        rawonly["11. Raw page saved,<br/>not retried"]
        reject["Rejection row"]
        hash{{"Hash differs from<br/>the latest version?"}}
        version["New version, with<br/>its blocks and links"]
        same["Nothing written"]
        links["Its links go back to step 1"]
        done["12. Ack: the job is done,<br/>the URL joins the done set"]
        taken -.->|"worker died, lock ran out:<br/>back in the queue (section 3)"| taken
        taken --> robots2
        robots2 -- no --> skipped
        robots2 -- yes --> fetch
        fetch --> answer
        answer -- "timeout, connection error,<br/>408, 429, 5xx" --> left
        left -- yes --> delayed
        delayed --> taken
        left -- no --> dlq
        answer -- "a bug in my code" --> dlq
        dlq -.->|"admin retry,<br/>fresh attempts"| taken
        answer -- "2xx HTML, or 304" --> clean
        answer -- "404 or 410" --> gone
        answer -- "any other answer" --> rawonly
        clean -- invalid --> reject
        clean -- valid --> hash
        hash -- yes --> version
        hash -- no --> same
        reject --> links
        version --> links
        same --> links
        links --> done
        gone --> done
        rawonly --> done
        skipped --> done
    end
    admission --> job
```

What the flowchart doesn't show:

- **Step 1, normalizing.** One standard form per page, so the seen-set never counts two spellings of one page as two pages. Relative links are resolved. Scheme and host are lowercased. The `#fragment` is dropped. Tracking parameters are removed and the rest are sorted. http is upgraded to https where the site's config says so. AUB's paths are lowercased too: its SharePoint server serves `/Pages/` and `/pages/` as the same page (checked Nov 27). It is a pure function, unit-tested on plain strings.
- **Steps 2 to 4.** Scope comes before robots.txt, so I never download the robots.txt of a site I'm not crawling. The admit script checks and adds in one step, so two workers that find the same link at once can't both add it. The job's id is made from the crawl id and the URL, so the queue refuses a second job for the same URL in the same crawl.
- **Steps 7 and 8, the token and the fetch.** With no token, the worker is told "come back in n ms", waits and asks again. In the browser, the page is read once one element the real page has appears (on Stanford, its footer). Every request has a timeout: 30 s for AUB and Yale, 180 s for Stanford, 5 s for the test site. A 304 means nothing is downloaded (§4).
- **Step 9, retries.** The wait doubles each attempt, with a random part: about 0.5 to 1 s, then 1 to 2 s, then 2 to 4 s. A Retry-After over 2 minutes isn't waited out: the attempt gives up instead. Any other 4xx (404, 403) is the page's real answer: saved, not retried.
- **Step 10, dead letters.** An admin sends a job back with `npm run dlq -- retry <jobId>`. It keeps its job id and gets fresh attempts.
- **Step 12, the end.** A crawl is finished when done plus failed reaches admitted.

---

## 3. A worker crashes mid-job, and the job is recovered

```mermaid
sequenceDiagram
    autonumber
    participant K as docker kill
    participant W1 as worker 1
    participant R as Redis (BullMQ)
    participant W2 as worker 2
    participant S as Site
    participant P as Postgres
    W1->>R: take the job, lock it for 30 s
    loop every 15 s while it works
        W1->>R: renew the lock
    end
    W1->>S: fetch the page (in flight)
    K-xW1: kill at once, no clean-up
    Note over R: The job stays active in Redis.<br/>Nobody renews its lock.
    Note over R: At most 30 s later, the lock runs out.
    W2->>R: stalled check, every 15 s
    R-->>W2: an active job with no lock
    W2->>R: put it back in the queue
    W2->>R: take it, lock it for 30 s
    W2->>W2: robots.txt checked again
    W2->>R: take a token from the site's bucket
    W2->>S: fetch the page again (duplicate work)
    S-->>W2: the page
    W2->>P: save: ON CONFLICT (url) DO UPDATE,<br/>a new version only if the hash changed
    W2->>R: re-add its links, the queue ignores jobs it holds
    W2->>R: ack: job done, the URL joins the done set
    Note over R,W2: A job that stalls a third time fails for good (maxStalledCount = 2).
```

- `docker kill` stops the worker at once, with no clean-up, like a real crash. Its jobs stay "active" in Redis.
- The queue can't see a dead worker: **it sees a lock that wasn't renewed.** Within 15 s of the lock running out, another worker's stalled check puts the job back in the queue.
- A job that stalls a third time fails for good (`maxStalledCount` = 2): a URL that keeps crashing workers must not crash the others.
- The rerun is the whole job: robots.txt (it may have changed), its turn in the rate limit, the fetch. The save updates the same row, and a document gets a new version only if its hash changed (§4).
- The rerun re-adds the page's links even if they're already in the seen-set. The dead worker may have marked a link seen and died before queuing its job. The queue ignores the jobs it already holds, because the job id is the same.

The measured runs are in §6.3.

**Why a 30-second lock.** A slow page isn't the danger, because the worker keeps renewing its lock while it waits on the network (an `await` leaves the thread free). The danger of a short lock (5 s) is a **busy** thread, such as a big page to parse, missing a renewal: the lock runs out on a live job and a second worker takes it. A long lock (5 min) would leave a dead worker's jobs waiting 5 minutes. 30 s, renewed every 15 s, leaves room for a busy moment and brings a dead worker's jobs back in under a minute.

**Names.** A queue's "visibility timeout" is BullMQ's lock (`lockDuration`). The "ack" is the job function returning after the save.

---

## 4. Data model, including versioning

```mermaid
erDiagram
    versions ||--o{ blocks : "has, in page order"
    versions ||--o{ links : "has, all of them"
    pages_raw {
        bigint id PK
        text url UK "normalized URL"
        text site
        text final_url "where redirects ended"
        int status_code
        text content_type
        text etag
        text last_modified
        text html
        int bytes
        text render_mode "static or browser"
        timestamptz fetched_at
        int duration_ms
    }
    versions {
        bigint id PK
        text site "UNIQUE with document_key and version"
        text document_key "the URL, or a Stanford course code"
        int version "1, 2, 3 and on"
        text url "the page it was read from"
        text title
        text content_hash "SHA-256 of the cleaned title and blocks"
        boolean removed
        text course_code "Stanford only"
        timestamptz crawled_at
    }
    blocks {
        bigint id PK
        bigint version_id FK
        int position
        text type "heading, paragraph, list or table"
        smallint heading_level
        text text
        text_array table_header
        text_array_2d table_rows
    }
    links {
        bigint id PK
        bigint version_id FK
        int position
        text target_url "indexed"
        text link_text
    }
    rejections {
        bigint id PK
        text site
        text url
        text document_key
        text reason
        text content_hash
        timestamptz rejected_at
    }
```

- **`pages_raw`:** one row per normalized URL. The `url` is UNIQUE, so a second save updates the row instead of duplicating it.
- **`versions`:** each row is the whole document at one moment. The document key is the page's URL, or for a Stanford course, its course code. Rows are only ever added. The latest version is the highest number.
- **`blocks`:** one row per block, in page order. A table block also holds its header row (`TEXT[]`, drawn as `text_array`) and its rows of cells (`TEXT[][]`, drawn as `text_array_2d`). Tables are my extra content type.
- **`links`:** every link of every version, in scope or not. It is indexed on `target_url`, so "which pages link to this one" is one query.
- **`rejections`:** one row per rejected document, with the reason.
- Every foreign key has an index that starts with it. An integration test reads the database catalog to check.
- The tables are created by migrations under a Postgres advisory lock, so several containers starting at once run each migration exactly once.
- **Crawl state is in Redis, not in tables:** each crawl's id, limits, seen-set, and done and failed sets (§2). The dead-letter queue is the queue's own failed set, not a table (ADR-006).

**The brief's document fields:**

| The brief asks for | Where it is |
|---|---|
| ID | site + `document_key`, also Phase 2's document ID (ADR-008) |
| URL | `versions.url` |
| Site | `versions.site` |
| Title | `versions.title` |
| Content blocks | `blocks`, one row per block |
| Content hash | `versions.content_hash` |
| Crawl time | `versions.crawled_at` |
| Version | `versions.version` |
| A site-specific field | `versions.course_code` (Stanford) |

**A document** is a page on AUB and Yale, and one course on Stanford (a results page lists about 10). Cleaning keeps the content root each site names. It drops scripts, styles, menus, site headers and footers, side boxes, form controls and ads. **Zod** checks every document before it is saved. The reason names the field, for example "title: is empty; blocks: has no content blocks". An invalid document is logged and saved as a rejection row, never as a version.

**How a re-crawl decides.** The plain fetch sends back the saved ETag and Last-Modified. A 304 means nothing is downloaded: the saved copy is read again, so its documents come out unchanged. Otherwise the hash of the cleaned content decides: a new version only when it differs from the latest one. A 404 or 410 adds a version marked removed. The browser path (Stanford) sends neither header: they would describe the wrapper page, not the course list its script builds.

**Safe to repeat (ADR-004).** Each document is saved in one transaction, under a lock named after it: read the latest version, then write the next one, with its blocks and links, only if the hash differs. A rerun finds the same hash and writes nothing. Five saves of one document at the same moment made exactly one version (integration test). A rejection of the same content updates its row.

**What the real sites send** (`pages_raw`, crawls of Nov 27 and 30). Yale sends an ETag and a Last-Modified (5 of 5 pages). AUB sends only a Last-Modified, and it is the time the page was served (20 of 20), so it can never mean "not modified": AUB relies on the hash. Stanford's pages come through the browser, with neither.

**Tables on the real sites** (checked Dec 2 on live pages inside the crawl scope). AUB: 3 of the first 8 pages (admissions deadlines and SAT minimums, entry requirements by faculty and major, the board of trustees). Yale: 1 of 30 (academic regulations › acceleration policies: 4 columns with real header cells). None of the 25 pages saved earlier had one. AUB writes its header rows as bold cells and merges a faculty cell across rows. So a first row of bold cells is read as the header, and a cell spanning rows is repeated into each row it covers.

**The proof** (`npm run prove:versions`, Dec 1, 2 worker containers, the local test site). Five pages were crawled three times through the queue. Between crawls 1 and 2, one page was edited and one was made to answer 404. Between crawls 2 and 3, nothing changed.

| Page | The site answered | Versions after crawl 1 / 2 / 3 | Latest |
|---|---|---|---|
| Edited between crawls | 200, 200, 304 | 1 / 2 / 2 | v2 (new hash; v1 kept) |
| Unchanged, with an ETag | 200, 304, 304 | 1 / 1 / 1 | v1 |
| Answers 404 from crawl 2 | 200, 404, 404 | 1 / 2 / 2 | v2, marked removed; v1 kept |
| Served time in its HTML, no ETag | 200, 200, 200 | 1 / 1 / 1 | v1 (raw HTML differs, cleaned content doesn't) |
| No title, no content | 200, 200, 200 | 0 / 0 / 0 | never saved; 1 rejection row |

Crawl 3 found nothing changed, which is what a job that runs twice sees. It added no row anywhere.

**Cost.** Parsing and cleaning one saved page takes about 9 ms for AUB (85 KB, 16 blocks), 2 ms for Yale, and 12 ms for a Stanford results page (10 documents), on the laptop.

**Users and roles.** There is no users table. Two accounts, an admin and a viewer, are created at start-up from the settings. The passwords are stored hashed, and nothing is in the repo (ADR-013).

**The sample export.** [TO FILL: file name and format; the document count per site (at least 100 each); the document with several versions, and where it is in the export]

**Known limits of the versioning:**

- The served time inside AUB's raw HTML is why the hash covers the cleaned content. The price: changing the cleaning code changes every hash, so the next re-crawl after such a change makes a new version of every page.
- A page the site stops linking to, but still serves, is never marked removed. Crawls have a page limit, so "not reached" can't mean removed. For the same reason, a Stanford course that drops out of the results is never marked removed.
- Links aren't in the hash. A link whose address changes while the text stays the same makes no new version. A page's links include its menus, so hashing them would make a new version of every page whenever one menu link changes (ADR-008). Future work: hash only the links inside the page's content.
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
| What the dashboard shows (ADR-015) | Any one crawl, picked from a list | It shows the three sites one at a time, while the video shows them together. |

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

**Failures (ADR-006).** A 30 s default timeout. Retry only what can pass. Exponential backoff with jitter, with a ceiling of 1 minute. Retry-After honoured for every worker, up to 2 minutes. 4 attempts, then the queue's own failed list is the dead-letter queue.
*Rejected: my own table of failed jobs in Postgres,* tracking failures across crawls. It goes beyond the brief. The next crawl tries every URL again anyway, and the queue already keeps what the brief asks for.

**JavaScript pages (ADR-007).** A browser setting per site, set by a person who looks at the site once. The browser waits for one element the real page has. Redirects are checked on every hop with the plain fetch's own check.
*Rejected: detecting it per page* (a plain fetch first, the browser if the page looks empty). Two requests for every JavaScript page, both counted against the site's limit.

**Versions and change detection (ADR-008).** One versions table. ETag and Last-Modified first, then a hash of the cleaned content. Removed means the site answered 404 or 410.
*Rejected: hashing the raw HTML* (my lean on Nov 29, to skip cleaning when nothing changed). AUB's page carries the time it was served, so every crawl would make a false new version, which the brief forbids.

**Page structure (ADR-009).** A blocks table, one row per block, linked to its version.
*Rejected: one JSON list of blocks in a column.* It adds complexity: I'd have to parse JSON to use it.

**The extra content type: tables (ADR-009).** Stored as table blocks, with a header row and rows of cells. Same HTML, same parser.
*Rejected: linked PDFs.* A new library and a new kind of job, for text the HTML pages largely hold already.

**Links (ADR-009).** Every link of every version, in scope or not: the brief says "the links it contains".
*Rejected: only in-scope links.* That loses part of what the page contains.

**Documents (ADR-010).** One Stanford course is one document, identified by its course code. My goal is courses, and a search results page isn't useful as a document.
*Rejected: one search-results page as one document.* Ten unrelated courses in one document. 100 documents would mean about 100 rendered pages, at about 140 s each. And one added course shifts every later page and makes false versions.

**Validation (ADR-010).** Zod checks every cleaned document before it is saved, and every rejection is saved as a row.
*Rejected: rejections in the logs only.* Going through logs to count them isn't cheap. One more table is fine.

### API and UI

**API framework: Express (ADR-011).** The course's handbooks and the final project's starter kit both use it, so the same patterns carry over: middleware for auth and roles, Zod checks on the input.
*Rejected: Fastify,* which the first API stub used. Fine on its own, but nothing in the course or the final project uses it: a second way of doing the same things.

**Search: Postgres full-text search on the latest version (ADR-012).** A word index (GIN) in the database I already have. Only each document's latest version is searched, because that's what matters for finding courses; removed documents are left out. Postgres builds the highlighted snippet.
*Rejected: Elasticsearch.* A second data store to keep in sync and another container, for relevance tuning I don't need.

**Logins and the two roles (ADR-013).** The role is written inside the token at login, and middleware checks it before each route: 401 with no valid token, 403 for a viewer on an admin route. Tokens last an hour.
*Rejected: reading the role from the database on every request.* A query on every request, for instant role changes I don't need.

**Paging (ADR-014).** The documents list continues after the last one seen (`?after=<last id>`), so the database reads only that page's rows. Search results use page numbers, because a match score isn't a stored, unique column to continue from.
*Rejected: page numbers everywhere.* Deep pages of the documents list get slower, because every skipped row is still read.

**Live dashboard: polling every 5 seconds (ADR-015).** One row per site with its latest crawl's progress and its errors; queue length and active workers once. The dashboard only listens.
*Rejected: a WebSocket* (my first call: "anything else is too much"). It's the heaviest option: a two-way connection, for a page that only listens. The price: the screen can be up to 5 seconds behind.

**Who's signed in (ADR-016).** React Context holds the user and the role. The token lives in an HttpOnly cookie, which the page's scripts can't read, with SameSite set.
*Rejected: localStorage.* Any script on the page can read it. Session 03: never store auth tokens there.

**The UI: React and Bootstrap in its own container (ADR-017).** A small web server serves the built pages and forwards the API calls, so the browser sees one address.
*Rejected: serving the UI from the API's container.* One container fewer, but a grader may count the UI as a component that should have its own.

### Smaller choices made in the code

- **The headless browser: Playwright,** the brief's example. [TO FILL: confirm, with one rejected alternative and why]
- **The HTML parser: Cheerio.** The brief bans regex. [TO FILL: confirm, with one rejected alternative and why]
- **The base image: Debian slim.** Alpine rejected, because Playwright's Chromium needs glibc (§2.1).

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
- `npm run dlq -- list` showed both dead letters with their URL, 4 attempts, failure time and last error.
- After the admin retry, the site got exactly 2 more requests (its 5th failure, then the success), because the retry starts with fresh attempts.

### 6.3 A worker killed mid-job

This is scenario 1. The sequence is in §3.

| Run | Setup | Killed | Admitted / done / failed | Rows | Killed jobs done again | Fetched twice |
|---|---|---|---|---|---|---|
| Nov 27 | 4 worker containers, 60 test pages (each answers after 1.5 s) | 1 worker holding 4 jobs | 60 / 60 / 0 | 60, all distinct URLs | 51 to 52 s after the kill | 2 of 4 |
| Nov 30 | 2 worker containers, 40 test pages (same test site) | 1 worker holding 4 jobs | 40 / 40 / 0 | 40, for 40 distinct URLs | 37 to 38 s after the kill | 3 of 4 |

- **What proves it.** Nothing lost: done equals admitted, with failed at 0. Done is a set, so a job that ran twice still counts once. Nothing saved twice: rows equal distinct URLs equal admitted.
- **Duplicate work, not duplicate data.** The brief says "nothing is lost or duplicated", yet killed pages reached the site twice. The second fetch is the rerun, and its save updated the same row. Avoiding the second fetch would cost a check on every job, to save one fetch after a crash.
- **Recovery time** = the 30 s lock running out + up to 15 s for the next stalled check + the page itself and its turn in the rate limit.

### 6.4 Other runs, tests and CI

- Nov 30, 2 worker containers, a real AUB crawl: 20 admitted, 20 done, 0 failed in 24 s (50 pages a minute). The jobs split 13 and 7. 20 rows for 20 distinct URLs.
- Nov 27, 2 worker processes on the laptop, 40 test pages at a 100 ms gap: 6 s. The jobs split 23 and 17. The site got 40 requests for 40 different pages, never closer than 100 ms. 40 rows.
- Nov 27, live, 5 pages each. AUB: one real HTTP 500, retried once, then 200. Yale: 52 links refused by robots.txt. Stanford: 2 pages in 39 s. In containers, two workers each rendered one Stanford page (the home page in 11.1 s, a search page in about 25 s).
- Tests: 141 passing on Dec 2. They include integration tests against real Redis, Postgres and BullMQ, the browser test that proves a refused redirect never reaches the site, and versioning end to end (the test site, Redis and Postgres). CI runs lint, the build, the tests with Redis and Postgres, the browser test and the container builds. It passed on both pushes of Dec 1. [TO FILL: the final test count and the CI run on the submitted commit]

### 6.5 The scaling benchmark

**Setup.** The same 500+ pages crawled with 1, 2 and 4 workers, on the local test site, not on Stanford. [TO FILL: the page count, the test site's gap between requests and its delay per page, and the date of the runs]

| Workers | Time | Pages per minute | Speedup over 1 worker |
|---|---|---|---|
| 1 | [TO FILL] | [TO FILL] | 1.0× |
| 2 | [TO FILL] | [TO FILL] | [TO FILL] |
| 4 | [TO FILL] | [TO FILL] | [TO FILL] |

[TO FILL: chart of time and pages per minute for 1, 2 and 4 workers]

**Where the speedup should stop, and why.** Every request to one site waits for that site's shared bucket (ADR-005). So more workers can't beat one site's limit. They help across sites, and with the work that isn't a request, such as parsing and saving. I expect the speedup to stop growing once the workers together reach the site's limit. [TO FILL: where the speedup stopped in the measured runs, and the numbers that show it]

### 6.6 Known limits

- **Stanford is slow on its side.** Its pages took from 13 s to over 3 minutes on Nov 27. On the same connection, Google and AUB sent their first byte in about 1 s, while Stanford took about 2 s to connect and about 4 s more even for a 1.4 KB static icon. On the browser path, the page load and the wait for the footer each get the 180 s timeout, so one Stanford page can take about 360 s.
- **The per-site browser setting misses silently** (ADR-007's price). If one page of a site set to `static` needed JavaScript, it would be fetched plainly and saved without that content, and nothing flags it. A person sets the setting by looking at the site, and fixes it if the site changes.
- **Future work: stop retrying a URL that is clearly broken.** A URL that failed in two or three crawls at separate times could be skipped. Today each new crawl tries every URL again, because the job id includes the crawl id.

---

## 7. Compliance: robots.txt, terms of service and rate limits

| Site | robots.txt | Terms of service | Rate limit (gap between requests) |
|---|---|---|---|
| AUB | Allows the catalog paths; `Disallow: /*?*/`. I skip **every** URL with a query string, stricter than robots.txt. | No terms page found (`aub.edu.lb/terms`): robots.txt governs. | 1 s |
| Stanford | None (404): every path allowed by convention. Login and profile pages are never followed. `/browse` (older years only) and `/about` (site information) are skipped. | stanford.edu/site/terms.html, read in full: no anti-scraping clause. Its clause restricts republishing ("may not copy, reproduce, retransmit, distribute, publish"). I store extracted facts (titles, codes, schedules) for a private educational tool. | 2 s, gentler because the site is slow |
| Yale | Clean: only admin and internal paths disallowed. Menu links on http are upgraded to https. | No site-wide terms page found (`yale.edu/terms` is empty): robots.txt governs. | 1 s |

**How robots.txt is honoured.** It is checked twice: when a link is found, and again right before its own fetch. The second check is mainly for compliance, because the rules may change during a crawl. A disallowed URL is skipped, and the crawl goes on. A robots.txt `Crawl-delay` longer than the site's gap wins. An unreachable robots.txt is retried after 60 s instead of blocking the site for the whole run. Good rules refresh after 24 h.

**User-Agent with a contact:** `FtounyCourseCrawler/0.1 (+https://github.com/jihadftouny/distributed-web-scraper; contact: ftouny@outlook.com)`.

**The rate limit is per site and shared by all workers** (ADR-005, §6.1). It counts one request per page. On the browser path, the files the browser loads with a page (scripts, styles) aren't counted separately.

**Redirects on the browser path are checked on every hop** (ADR-007). I found the gap on Nov 29. The plain fetch follows redirects by hand and checks scope and robots.txt before every hop. The browser followed them itself and only reported where it ended. Playwright's request hook never sees redirect hops. So the browser path now makes the page request itself, with redirects off, and runs the same check on each hop. Navigations started by the page's own script are checked too. If the check says no, the request never leaves, and the page I was on is kept. A test proves it: the test site's own request log shows that a refused redirect or script navigation never arrives, while allowed ones still work (Dec 1).

**No logins, paywalls, CAPTCHAs or bot-detection bypass.** Stanford's login and profile pages are never followed. Sites behind a login or bot protection were rejected (below).

**Republishing the export.** The repo is public, and the sample export (100+ cleaned documents per site) goes in it. [TO FILL: for each site, whether its terms allow the export in a public repo. Stanford's terms restrict republishing: say whether its export stays out of the repo, and how it is shared instead]

**Sites I rejected for compliance or reachability (Nov 24):**

- **Coursera.** robots.txt allows course pages, but its Terms of Use forbid "any form of content, data, or text scraping ... through manual, mechanical, or automated means". The brief says: if the terms forbid crawling, pick another site. **The lesson: robots.txt allowing it is not permission. The terms are the other half.**
- **Class Central and OER Commons.** robots.txt answered 403 (bot protection). The brief bans bypassing bot detection.
- **courses.harvard.edu.** Its TLS certificate is for `my.harvard.edu`, an app behind a login. The brief bans crawling behind logins.
- **OpenLearn.** Unreachable from the machine that runs the crawler (connections to port 443 fail), while outside services reach it.

**The lesson from the selection:** verify reachability, robots.txt and rendering from the machine that will run the crawler, before writing any code. Two of my three original picks failed for reasons no code would fix.
