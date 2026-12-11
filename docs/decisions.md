# Architecture Decision Records

One ADR per main technology/design choice. Each ADR names the decision, the context, the alternatives considered (and why they lost), and the consequences. Report section 5 is assembled from these.

Template:

```
# ADR-NNN: <title>
Date: <date>
Status: accepted | superseded by ADR-NNN
## Context
## Decision
## Alternatives considered (and why rejected)
## Consequences
```

---

# ADR-001: Language — TypeScript on Node.js

Date: 2026-11-24
Status: accepted

## Context

The crawler spends almost all of its time waiting on the network: sending
requests and waiting for pages to come back. Node is built for this. Instead
of keeping one thread asleep for every page, it gives the kernel a list of
sockets to watch and only does work when a socket's buffer has data. So one
thread can keep many fetches in flight without the memory cost of a sleeping
thread per page.

Python's asyncio uses the same kernel mechanism, so this alone doesn't decide
it. What Node adds is that its whole ecosystem is non-blocking by default. In
Python, async is opt-in, and one blocking library (like `requests`) used by
mistake freezes the loop.

The course is also built on Node: the assignment's tools (BullMQ, Cheerio,
Zod) and the final project's starter kit (Prisma, BullMQ) are Node libraries.

## Decision

TypeScript on Node.js 22.

## Alternatives considered (and why rejected)

**Python (asyncio + BeautifulSoup + Celery).** Honestly, Python doesn't lose
on ability. It could do this job, and it's the language I work with most, so
I'm already familiar with it. It loses on fit:
- The course and its tools are Node, so Python would mean translating
  everything that's taught.
- One language across the whole system: the worker, the API and the dashboard
  are all TypeScript and can share the same Zod schemas.
- The final project is a team of three building on a Node starter kit.
- My learning goal is backend work in Node. Python would let me lean on what
  I already know.

## Consequences

- **Easier:** many concurrent fetches per worker at low cost; one language and
  one set of data schemas across the system.
- **Watch out:** my JavaScript runs on one thread and nothing preempts it. Any
  long synchronous work, like parsing a huge page, freezes the whole worker,
  including the job heartbeat. `await` doesn't help with that, because parsing
  isn't waiting. Keep parsing light, and push heavy CPU work out to more
  worker processes.
- **Scaling** means more worker processes, one per container, not more
  threads. More workers still can't beat the shared per-domain rate limit.
- **Phase 2 (RAG):** stay in Node and call the embeddings and LLM APIs
  directly. Only if a library exists only in Python, add a small separate
  Python service that the Node app calls.

---

# ADR-002: Database — PostgreSQL

Date: 2026-11-29
Status: accepted

## Context

The crawler saves every page it fetches. Later it keeps cleaned versions of
each page and the links between pages, and the API needs real full-text
search. Several workers write at the same time. Phase 2 builds on this data.

## Decision

PostgreSQL.

1. **The data is connected.** Each page has versions and links to other
   pages. In a relational database those are tables pointing at each other
   through keys, and the database keeps them consistent.
2. **The course's rule:** PostgreSQL is the default, and any extra database
   has to earn its place, because each one adds syncing, backups and
   monitoring.
3. **Built-in full-text search,** used through a normal SQL query. The rubric
   asks for a real index, not `LIKE '%term%'`.

## Alternatives considered (and why rejected)

- **MongoDB.** My first instinct, because a page's content is semi-structured.
  Rejected because versions and links connect pages, and I'd have to rebuild
  those connections myself.

## Consequences

- Table shapes are decided up front and changed through migrations.

# ADR-003: Job queue — BullMQ on Redis

Date: 2026-11-30
Status: accepted

## Context

Step 1 crawls one URL at a time in one process. Its waiting URLs and its
seen-set live in that process's memory: if it crashes, both are gone, and a
second copy has its own memory, so it would crawl everything again. Step 2
puts a queue in the middle and runs the workers as separate containers. What
I need from the queue: hand out jobs in order (FIFO), give each job to one
free worker, and get a job back when the worker holding it dies (Step 3).

## Decision

BullMQ, on Redis.

1. **Redis is already in the system.** The shared seen-set lives in Redis
   (and later the shared rate limit), so BullMQ adds no new server.
2. **It works inside Node,** as a library the workers use directly.
3. **The simplest option** that does what we need.

## Alternatives considered (and why rejected)

- **RabbitMQ.** It does basically the same thing here, but it needs a
  separate server built only for passing messages. That's something new to
  run and learn, and the deadline is close. Its extra feature, copying one
  message to several queues, is something our crawl doesn't need: each job
  goes to one worker.
- **Kafka.** Not meant for this task: it's built for "this happened" events
  that many readers read, while our jobs are work to be done once. It's also
  another system to run.

## Consequences

- Redis now holds the jobs as well as the shared seen-set. It keeps them in
  memory and can also write them to disk; how much we can afford to lose is a
  setting.
- The workers stay stateless: everything shared lives in Redis or Postgres,
  so adding a container needs no code change.

# ADR-004: When a job counts as done, and saves that are safe to repeat

Date: 2026-11-30
Status: accepted

## Context

Step 3: a worker is killed in the middle of a job. Depending on when the
queue counts the job as done, the job is either lost or run a second time.
The brief says jobs may run more than once, and nothing may be lost or
duplicated.

## Decision

1. **A job counts as done after the save,** so a job whose worker dies is
   never lost. The price is that a job can run twice: the worker can die
   after the save but before it says "done".
2. **So every save is safe to repeat.** The URL is UNIQUE, and a second save
   of the same URL updates the row (`ON CONFLICT (url) DO UPDATE`). A crash
   duplicate rewrites the same content, and a later crawl refreshes it:
   one row either way.

## Alternatives considered (and why rejected)

- **Done when a worker takes the job.** A job never runs twice, but a worker
  that dies mid-job takes the job with it: it's lost, with no error anywhere.
- **`ON CONFLICT DO NOTHING`.** Also one row, but the first download is kept
  forever: a later crawl could never refresh the page. The database can't
  tell a crash duplicate from next week's fresh copy.

## Consequences

- A killed job may fetch its page twice: duplicate work, not duplicate data.
- The page row holds the latest download; older versions are kept by the
  versioning step (M5).

# ADR-005: Shared per-site rate limit: a token bucket in Redis

Date: 2026-12-01
Status: accepted

## Context

Step 1's polite wait (the gap between two requests to one site) lives in the
memory of the program that crawls. With one program that's correct. With four
workers, each keeps its own gap, nobody sees the others', and the site gets
four times the limit. The brief: with 8 workers and a limit of 1 request a
second, the site must still get at most 1 a second in total, not 8. Measured
(8 fetchers, a limit of 4 a second): each keeping its own gap, 44.06 requests
a second; one shared bucket, 3.80. The limit is a promise to the site, so it
has to be counted in one place that every worker sees. It's the same reason
the seen-set moved to Redis in Step 2.

## Decision

One token bucket per site in Redis. Every worker asks the same bucket before
every request, and the check and the take run as one script, so two workers
can't spend the same token: Redis runs one script at a time, like the
seen-set's check-and-add.

## Alternatives considered (and why rejected)

- **Split the limit between the workers** (each waits 4 seconds when there
  are 4 of them). Every worker would have to know how many workers there are:
  `--scale worker=8` would double the limit until every setting changed. It
  breaks the rule from Step 2 that scaling needs no code change.
- **One dispatcher process that hands out turns.** One more thing to build,
  run and keep alive. If it stops, every worker stops, and every request waits
  for a trip to it first. Redis is already in the system.

## Consequences

- Redis must be up for anything to be fetched (it already holds the queue and
  the seen-set).
- More workers can't beat one site's limit (ADR-001): they help across sites
  and with the work that isn't a request, so the benchmark's speedup stops
  growing at the limit.

# ADR-006: Failures: timeouts, retries, Retry-After and failed jobs

Date: 2026-12-01
Status: accepted

## Context

Sites time out, answer 429 with Retry-After, or fail for good. Without a
timeout a hanging site never even fails, so no retry rule runs. The brief: on
429, 503 or connection errors, retry with exponential backoff and jitter and
honour Retry-After; a URL that keeps failing goes to a dead-letter queue with
its URL, last error and attempt count, and admins can retry it.

## Decision

1. **A timeout on every request:** 30 seconds by default. If a site takes
   longer, the worker stops waiting and is free for other jobs. A slow site
   can set its own (Stanford's pages took 13 s to over 3 minutes).
2. **Retry only what can pass:** timeouts, connection errors, 429 and 5xx.
   A 404 is the page's real answer: saved, and the job completes.
3. **Exponential backoff with jitter,** with a ceiling of 1 minute: the wait
   doubles after each failure, and half of it is random so workers that
   failed together don't come back together.
4. **Honour Retry-After, for every worker:** if the site sends it, the job
   waits at least that long, and every worker stops sending to that site for
   that time. The site said "slow down" to our crawler, not to one request.
   One header can't stop a site for long: past 2 minutes, the attempt gives
   up instead.
5. **4 attempts in all,** then the job stays in the queue's own failed list
   (the dead-letter queue) with its URL, last error and attempt count. An
   admin sends it back with fresh attempts.

## Alternatives considered (and why rejected)

- **2 attempts** (my first call). A site that hiccups twice would send a page
  that works on the third try straight to the failed list. Two more tries
  cost a few seconds.
- **Our own table of failed jobs in Postgres,** tracking failures across
  crawls. It goes beyond what the brief asks. The next crawl tries every URL
  again anyway (a new crawl makes new jobs), and the queue already keeps the
  failed job with what the brief asks for.

## Consequences

- With one shared bucket per site (ADR-005), retries that come back together
  still can't hit the site together; the jitter is kept because the brief
  asks for it, and it spreads out the retries' requests to the bucket.
- A failed job lives in Redis, which writes to disk on a volume.

# ADR-007: JavaScript pages: a browser per site, wait for the real page, redirects checked on every hop

Date: 2026-12-01
Status: accepted

## Context

Stanford's search pages first send a wrapper whose script builds the course
list. A plain fetch never runs scripts, so it saves a page with no courses.
Only a browser runs them (Playwright drives a headless Chromium).

## Decision

1. **Which pages get the browser: a setting per site.** A person looks at the
   site once and sets it; if the site changes, we fix the setting.
2. **What the browser waits for: one element the real page has** (for
   Stanford, its footer), named in the same per-site settings, with a time
   limit. A one-line change if the site changes.
3. **Redirects on the browser path are checked on every hop with the same
   check the plain fetch uses** (is the new address part of this crawl, does
   robots.txt allow it), before the request goes out. No new check is
   written: the same function is passed into the browser path.

## Alternatives considered (and why rejected)

- **A browser for every page.** Opening Chromium for every page is expensive,
  and the brief rules it out: "Do not render every page in a browser."
- **Detect it per page** (plain fetch first, the browser if the page looks
  empty). Two requests for every JavaScript page, both counted against the
  site's limit.
- **The page's own "loaded" signal** (my first pick for what to wait for). On
  Stanford it fires when the wrapper has loaded, before its script has built
  the courses, so it would read the empty page. I'd also thought waiting for
  an element meant too much fixing, but it's one line in the same per-site
  settings, the same maintenance as the browser setting itself.
- **Checking the redirect's final address afterwards.** Too late: robots.txt
  says don't fetch, and the request would already have gone out.

## Consequences

- The worker image carries Chromium (1.28 GB); the api image has no browser.
- If the element never appears, the page is kept as it is, after the time
  limit, and the log says so.

# ADR-008: Versions and change detection

Date: 2026-12-01
Status: accepted

## Context

Today a re-crawl overwrites a page's row, so there is no history. The brief:
a re-crawl that changes a page creates a new version, old versions are kept,
pages that disappear are marked removed (never deleted), and only pages whose
content changed produce a new version. Use ETag / Last-Modified where the site
supports them, and the content hash otherwise.

## Decision

1. **Noticing a change (the brief's rule):** send back the saved ETag and
   Last-Modified; a "not modified" answer (304) means nothing to download.
   Otherwise the content hash decides. The browser path (Stanford) sends
   neither header: they would describe the wrapper page, not the course
   list its script builds, so Stanford relies on the hash.
2. **The hash covers the cleaned content** (the title and the blocks), not the
   raw HTML: anything that changes on every visit, like the time the page was
   served, mustn't count as a change.
3. **One versions table.** Each row is the document at one moment: site,
   document key (the URL; a Stanford course's code), the URL it was read
   from, title, hash, version number, crawl time. Its blocks and links are
   rows of their own tables, pointing at it (ADR-009).
4. **Removed = the site says so:** a re-crawl gets 404 or 410. The page and
   every version stay; the removal is recorded as a new version row marked
   removed, so old rows are never changed.

## Alternatives considered (and why rejected)

- **Hashing the raw HTML** (my lean on Nov 29, to skip cleaning when nothing
  changed). The saved AUB page carries the time it was served inside a script,
  so its raw HTML differs on every visit: every crawl would make a false new
  version, which the brief's rule forbids.
- **The current version in place, old ones copied to a history table.** Two
  writes per change, and a worker killed between them (Step 3) leaves the two
  tables disagreeing.
- **A documents table plus a versions table.** Each fact once, but two tables
  and a join to read the latest version; one table is simpler to save and to
  export.
- **Removed = a full re-crawl didn't reach it.** Our crawls always have a page
  limit (Yale has thousands of pages; we take 500+), so a crawl never covers a
  whole site, and every page past the limit would be marked removed.

## Consequences

- The latest version of a page is its row with the highest version number.
- A page the site stops linking to, but still serves, is never marked removed.
- Changing the cleaning code changes every hash: the next re-crawl after such
  a change makes a new version of every page. Say so in the report.
- **Phase 2's document ID is the site plus the document key** (decided Dec 2).
  A documents table with its own number was offered again; I'm fine as long
  as it doesn't add too much complication, and site + key is already stored,
  so no new table.
- **Links aren't part of the hash** (decided Dec 2: a small limitation). A
  link whose address changes while the page's text stays the same makes no
  new version. A page's links include its menus, so hashing them would make a
  new version of every page whenever one menu link changes, which breaks the
  brief's "only pages whose content changed produce a new version". Future
  work: hash only the links inside the page's content.
- **A Stanford course that drops out of the results is never marked removed.**
  A course has no page of its own to answer 404, and "not reached" can't mean
  removed (above).

# ADR-009: Structure, the extra content type, and links

Date: 2026-12-01
Status: accepted

## Context

The brief: keep each page's structure (title, headings, paragraphs, lists,
tables) as separate blocks, not one text blob, because Phase 2 reuses it;
handle tables or linked PDFs; store each page's links (source page, target
URL, link text).

## Decision

1. **A blocks table, one row per block,** linked to its version, with its
   position, type, heading level and text.
2. **Tables as the extra content type,** stored as table blocks (a header row
   and rows of cells). Same HTML, same parser.
3. **Links per version, all of them** (in scope or not: the brief says "the
   links it contains"): one row per link with the source version, the target
   URL and the link text, and an index on the target URL so "which pages link
   to this one" is one query.

## Alternatives considered (and why rejected)

- **One JSON list of blocks in a column.** Adds complexity: I'd have to parse
  JSON to use it.
- **One text column with Markdown.** Not useful: the structure has to be
  parsed again, and the brief warns against one text blob.
- **Linked PDFs.** A new library and a new kind of job, for text the HTML
  pages largely hold already.
- **Only the latest links, or only in-scope links.** Loses the link history,
  and part of what the page contains.
- **Each link also pointing at the target page's own row.** Needs a stable page
  row to point at (we keep one versions table) and a second write later, since
  the target is often crawled after the source. Future work if Graph RAG
  wants it.

## Consequences

- Many rows: a page of 150 blocks is 150 rows per version. Read a page's
  blocks in one query, never one query per page (the N+1 trap).
- The foreign keys get their own indexes (Postgres doesn't add them).

# ADR-010: Documents and validation

Date: 2026-12-01
Status: accepted

## Context

The brief counts documents (at least 100 cleaned documents per site) and wants
every cleaned document validated against a schema, with invalid ones rejected
with a logged reason. One Stanford search page lists about 10 courses.

## Decision

1. **One Stanford course is one document.** Our goal is courses; a search
   results page isn't useful as a document. A course has no link of its own, so
   its identity is its course code.
2. **Zod checks every cleaned document before it's saved,** and every
   rejection is also saved as a row (site, URL, document key, reason, content
   hash, time). The same content rejected again updates its row instead of
   adding one. Database constraints stay behind it.

## Alternatives considered (and why rejected)

- **One search-results page as one document.** Ten unrelated courses in one
  document; 100 documents would mean about 100 rendered pages at about 140 s
  each; one added course shifts every later page and makes false versions.
- **Rejections in the logs only.** Going through logs to count them isn't
  cheap; one more table is fine.
- **Database constraints only.** The reason would be a constraint's name, not
  the field that was wrong.

## Consequences

- If Stanford adds a course, others move to another results page: the course
  code, not the page URL, keeps a course's identity.
- Rejections can be counted for the report and shown on the dashboard as
  errors.

# ADR-011: API framework — Express

Date: 2026-12-02
Status: accepted

## Context

The brief: "an API with a framework of your choice, documented with
OpenAPI/Swagger". The API stub (a health check) was written on Fastify with no
decision behind it.

## Decision

Express. The course's handbooks and the final project's starter kit both use
it, so the same patterns (middleware for auth and roles, Zod checks on the
input) carry straight over to the final project.

## Alternatives considered (and why rejected)

- **Fastify** (what the stub used). Fine on its own, but nothing in the course
  or the final project uses it: a second way of doing the same things.

## Consequences

- The stub moves from Fastify to Express before Step 5c is built.

# ADR-012: Search — Postgres full-text search on the latest version

Date: 2026-12-02
Status: accepted

## Context

The brief: keyword search with a real full-text index, not `LIKE '%term%'`,
with highlighted snippets and a filter by site.

## Decision

1. **Postgres full-text search with a word index (GIN)**, in the database we
   already have: no new server (ADR-002's reason 3).
2. **Only each document's latest version is searched**, because that's what
   matters for an application that's trying to find courses. Documents whose
   latest version is marked removed are left out.
3. **Postgres builds the highlighted snippet** from the matching text.

## Alternatives considered (and why rejected)

- **Fuzzy search first** (my first call). Catching typos is an extra on top of
  full-text search (Postgres's `pg_trgm`), not what the brief asks for. Future
  work.
- **`LIKE '%term%'`.** The brief rules it out: it reads every row and matches
  letters, not words.
- **A separate search engine (Elasticsearch).** A second data store to keep in
  sync and another container, for relevance tuning we don't need.
- **Searching every version.** Old versions would crowd the results with text
  the site no longer shows.

## Consequences

- The word rules are English, like every site we crawl.

# ADR-013: Logins and the two roles

Date: 2026-12-02
Status: accepted

## Context

Every endpoint except the health check needs authentication, with two roles:
admin (manages crawls and failed jobs, and can do everything a viewer can)
and viewer (read-only). The API's users are people (an admin, a grader), not
the workers: the workers talk to Redis and Postgres directly.

## Decision

1. **The role is written inside the token at login**, and middleware (code
   that runs before each route) checks it: no token, or a bad or expired one,
   gets **401**; a viewer on an admin route gets **403 Forbidden**.
2. **Two accounts, an admin and a viewer,** created at start-up from the
   settings, with the passwords stored hashed and nothing in the repo. No
   users table: we need two roles, not a list of users.
3. Tokens are short-lived (an hour), so a role change shows soon.

## Alternatives considered (and why rejected)

- **A permission list per role.** An extra layer for only two roles.
- **The role read from the database on every request.** A query on every
  request, for instant role changes we don't need.
- **A users table.** More than two fixed accounts need.

## Consequences

- A viewer trying an admin action gets 403, never a 5xx: 4xx is the client
  asking for something it can't have, 5xx is the server failing.

# ADR-014: Paging and the endpoint list

Date: 2026-12-02
Status: accepted

## Context

Lists are handed back in pages (say 20 at a time), never all at once: after
the full crawl there are hundreds of documents and thousands of blocks. The
brief suggests the endpoint paths and has no login endpoint.

## Decision

1. **The documents list continues after the last one seen** (`?after=<last
   id>`): the database reads only that page's rows, and nothing repeats or
   goes missing between pages.
2. **Search results use page numbers** (`?page=2`), because they're sorted by
   how well each one matches, and that score isn't a stored, unique column to
   continue from. With a small total, page numbers are fine.
3. **The brief's paths as they are, plus `POST /auth/login`** (the one public
   endpoint besides `/health`) **and `GET /crawls`,** so the dashboard can find
   the running crawl. Every other endpoint needs a token.

## Alternatives considered (and why rejected)

- **"After the last one" for search too** (my first pick). It can't follow a
  match score.
- **Page numbers everywhere.** Deep pages of the documents list get slower:
  every skipped row is still read.
- **Every path under `/v1`.** Every path would differ from the brief's table,
  for a contract we don't expect to break.

## Consequences

- Two paging styles, both in the OpenAPI file and both handled by the UI.
- Step 5d adds `GET /sites` (viewer): the configured sites, which the UI's dashboard rows and start-crawl form need.
- `POST /crawls` takes a `mode`, incremental (the default) or full, and every crawl shows its mode (ADR-018).

# ADR-015: The dashboard and live updates

Date: 2026-12-02
Status: accepted

## Context

The brief: everyone sees crawl progress, queue length, active workers and
errors, updating live ("polling is fine"); admins can also start crawls and
retry failed jobs. The video shows crawls of all three sites.

## Decision

1. **One row per site** (AUB, Stanford, Yale), each with its latest crawl's
   progress (done and failed out of admitted) and its errors in red (the URL
   and the reason), filterable by result. Queue length and active workers
   once, since all sites share them.
2. **Admin controls:** start a crawl, and the failed-jobs list (the
   dead-letter queue) with a Retry button per job.
3. **Polling every 5 seconds.** The dashboard only listens; starting a crawl
   or retrying a job is an ordinary request.

## Alternatives considered (and why rejected)

- **Any one crawl, picked from a list** (my first call). Shows the three
  sites one at a time, while the video shows them together.
- **Numbers only.** An error count doesn't say which URLs failed or why.
- **A WebSocket** (my first call: "anything else is too much"). It's the
  heaviest of the three: a two-way connection, for a page that only listens.
- **Server-sent events.** A new endpoint, and the API would still have to
  find out about changes.

## Consequences

- The screen can be up to 5 seconds behind.
- The start-crawl form has a mode select (incremental or full), and each site's row shows its latest crawl's mode (ADR-018).

# ADR-016: Who's signed in, and where the token lives

Date: 2026-12-02
Status: accepted

## Context

After login, the dashboard, search and the document page all need the user
and the role, and a page reload mustn't sign you out.

## Decision

1. **React Context holds the user and the role** (one home any page reads,
   through a `useAuth()` hook).
2. **The token (ADR-013) lives in an HttpOnly cookie**, which the page's
   scripts can't read; the browser sends it with every call. SameSite stops
   other sites from sending it. Login sets it, logout clears it.
3. After a reload, the app asks the API who's signed in.

## Alternatives considered (and why rejected)

- **Passing the user down by hand through every component.** Components in
  between carry a value they don't use.
- **A store library (Redux, Zustand).** The handbook: not for small apps.
- **localStorage.** Any script on the page can read it; Session 03: never
  store auth tokens there.
- **In memory only.** A reload signs you out.

## Consequences

- ADR-013's check reads the token from the cookie (and from the Authorization
  header, for Swagger and scripts).
- ADR-014's endpoint list gains `GET /auth/me` and `POST /auth/logout`.

# ADR-017: The UI — React in its own container

Date: 2026-12-02
Status: accepted

## Context

The brief: "a basic UI in a framework of your choice; function matters, not
looks", and each component in its own container.

## Decision

React (built with Vite) and Bootstrap, in its own container: a small web
server serves the built pages and forwards the API calls, so the browser sees
one address (no cross-site settings, and the cookie is sent with every call).

## Alternatives considered (and why rejected)

- **Served by the API's container.** One container fewer, but a grader may
  count the UI as a component that should have its own.
- **Plain HTML pages, no framework.** The brief asks for a framework, and the
  final project uses React.
- **shadcn/ui** (the final project's kit). More setup than Bootstrap, for looks
  the brief doesn't grade.

# ADR-018: Crawl modes

Date: 2026-12-03
Status: accepted

## Context

The brief's dashboard list says admins can "start a crawl (full or
incremental)". Until now every crawl was incremental: the crawler sends back
each page's saved ETag and Last-Modified, so an unchanged page can answer 304
and isn't downloaded again (ADR-008). There was no way to ask for a full one.

## Decision

1. **Two modes, chosen when a crawl starts:** incremental (the default, what
   every crawl did until now) and full. A full crawl doesn't send the saved
   ETag or Last-Modified, so every page is downloaded again.
2. **The hash still decides versions** (ADR-008), in both modes. A full crawl
   downloads an unchanged page again, finds the same hash and makes no new
   version, so it can't make false versions.
3. **The mode travels with the crawl:** `startCrawl()` takes it, it's saved
   with the crawl in Redis, and the worker reads it for each job before it
   fetches. It's in all three places a crawl starts: `npm run crawl -- --mode
   full`, `POST /crawls` with `"mode": "full"` (checked by Zod, incremental by
   default, in the OpenAPI document), and a select on the dashboard's
   start-crawl form. A crawl saved before modes existed reads as incremental.

## Alternatives considered (and why rejected)

- **No switch, explained in the report** ("every crawl is incremental, which
  covers both"). True, but a grader may look for the mode on the form or in the
  API and not find it.
- **Incremental = only the pages already stored, full = discover from the
  start.** A different meaning of the two words, and more work: a second way to
  pick which URLs a crawl visits, when the brief only asks for the choice.

## Consequences

- A full crawl costs what a first crawl costs: every page is downloaded and
  every raw row rewritten, even when nothing changed.
- On the browser path (Stanford) the two modes behave the same: it never sends
  the headers (ADR-008).

# ADR-019: Secrets and the one-command start

Date: 2026-12-03
Status: accepted

## Context

The brief has two rules that pull against each other here: no secrets in the
repository, and one command (`docker compose up`) from a clean checkout starts
everything. The API needs a secret to sign its login tokens and a password for
each of its two accounts (ADR-013). Until now `.env.example` held working
development values for all three, so the one command worked, but those values
were committed.

## Decision

1. **`.env.example` lists the names only**, with empty values for
   `JWT_SECRET`, `ADMIN_PASSWORD` and `VIEWER_PASSWORD`, and a comment saying
   what each one is and that your own `.env` (git-ignored) overrides it.
2. **Empty means the API makes its own at start-up.** An empty secret becomes
   a random one (48 random bytes), and the log says a generated secret is in
   use, never the secret itself. An empty password becomes a random one, and
   the API prints it once in its log at start-up ("admin password (generated,
   set ADMIN_PASSWORD in .env to choose your own): ..."), then keeps only its
   hash, as before.
3. **A value set in `.env` always wins**, and must still be long enough (32
   characters for the secret, 8 for a password).
4. **Generated values change at every start:** everyone is signed out and the
   passwords are new. To keep them, set them in `.env`.
5. Compose reads `.env.example`, then `.env` only if it exists
   (`required: false`), so a clean checkout with no `.env` still starts. The
   tests set their own values in their setup and never read a committed file.

## Alternatives considered (and why rejected)

- **Working development values in `.env.example`** (what we had). Handy, but a
  strict reading of "no secrets in the repository" counts them, and anyone
  who starts the stack without changing them has a known admin password.
- **Placeholders only, and the API refuses to start without a private `.env`**
  (my first pick, and the real-world norm). It breaks the graded one-command
  start: from a clean checkout, `docker compose up` would stop at the API.

## Consequences

- To sign in after a plain `docker compose up`, read the passwords from
  `docker compose logs api` (the README and the login page say so).
- A restart of the API signs everyone out when the secret is generated.
- Two copies of the API would each make their own secret, so a token from one
  would fail on the other: with more than one API, set `JWT_SECRET`.
- The old development values are still in the git history. They were never
  used anywhere but this laptop's stack, and they no longer work.

---

# ADR-020: Phase 2 track: Track 1, GraphRAG

Date: 2026-12-07
Status: accepted

## Context

Phase 2's Part C is one of two tracks: Track 1, GraphRAG (up to 100), or
Track 2, structured extraction (up to 85). The track is declared in the README
by the end of week 1, and a project may switch from Track 1 to Track 2 at any
time, never back. The Session 13 handbook adds that attempting GraphRAG raises
the grading floor to 95, a rule it says to confirm with the instructors.

## Decision

**Track 1, GraphRAG.** "We're going to go with GraphRAG."

## Alternatives considered (and why rejected)

- **Track 2.** A lower ceiling, and declaring it closes the way back to
  Track 1.
- **Asking the instructors about the 95 floor first.** "There's no need to ask
  for that": the answer wouldn't change the pick.

## Consequences

- Part C builds the ontology (`graph/ontology.md`, ADR-025), extraction as
  queued jobs, entity resolution, the graph in plain Postgres tables, updates,
  graph retrieval, and the RAG vs GraphRAG comparison.
- If the graph can't be finished in time, Track 2 stays open as the fallback.

---

# ADR-021: One document per Yale course

Date: 2026-12-07
Status: accepted

## Context

Phase 1 cut documents two ways: one Stanford course is one document (ADR-010,
because a course there has no link of its own), but a Yale or AUB page is one
document. Yale's 126 subject pages each list a whole department's courses: the
Computer Science page is one heading over 139 blocks and about 7,900 words,
about 70 courses. Phase 2 answers questions about courses, so the unit that
answers is one course. The brief allows fixing Phase 1 gaps that block Phase 2,
noted in the report.

## Decision

1. **Each course on a Yale subject page becomes its own document**, the way
   Stanford's already are: 2,712 course documents, found on 108 subject
   pages (measured by the split; the 966 counted on the export before it was
   an estimate). In
   his words: "it would be more organized and more structured if we split the
   data in the database... go ahead and do A. In the report or the video, or
   both, we point out the decision and why."
2. **The split runs on the stored pages** (`pages_raw` keeps every page's
   HTML), so nothing is crawled again.
3. **AUB stays one document per page:** its crawled pages hold no course
   descriptions, only program requirement lists that mention course codes.
4. **A cross-listed course** ("CPSC 1230a / PLSC 3508a / S&DS 1230a", 1,387 of
   the 2,712) appears on each of its subject pages: one document per course per
   page, keyed by the page and the first code on its title line. The graph
   merges the copies into one Course node (ADR-025), and identical text is
   embedded only once (cache by content hash).

> **Measured after the split (Dec 7, night):** 2,712 course blocks on 108
> subject pages, 0 rejected (1,387 of them cross-listed). The 966 and 401
> first written here were counted on the export before the split; the
> numbers above are the measured ones (Dec 10). The decision is unchanged.

## Alternatives considered (and why rejected)

- **Keep one document per page and make each chunk one course.** No change to
  Phase 1 ("so we don't change the previous work"), but documents and versions
  would stay a mix of whole departments, and a change to one course would make
  a new version of a page of 70.

## Consequences

- Yale's document count and versions change from Phase 2 on; the Phase 1
  report and export stay as submitted, and the Phase 2 report and the video
  name the change and its reason.
- A changed course makes a new version of that course alone, so re-indexing
  touches one course.

---

# ADR-022: Chunking: by the kind of data, and the two settings compared

Date: 2026-12-07
Status: accepted

## Context

The brief asks for structure-aware chunking or sentence-aware overlapping
windows (never fixed-length character splits), tables never split mid-row,
each chunk storing its document ID, version, source URL and heading path, and a
comparison of two chunking settings on the Part B questions. The Session 14
handbook (Dec 4) chooses the cut by the kind of data (§4.2), splits oversized
sections by tokens "for example 500 tokens per chunk" with the last one or two
sentences repeated (§4.4), and keeps chunks at or below about 1,500 tokens
(§4.5). Measured on the export: a Yale course is a median 122 words (9 in 10
under 513), a Stanford course 212.

## Decision

**Setting 1 (the default):**
1. **One course is one chunk** (the handbook's "one row per chunk").
2. **Other pages split on their headings**, whole blocks grouped together.
3. **Anything still too big is cut into pieces of about 500 tokens, each
   starting with the last one or two sentences of the one before.** In his
   words: "500 is a good number... the first sentence of a chunk should be the
   last sentence of the previous one." A long course repeats its title line in
   each piece.
4. **Tables stay whole, written as Markdown**; a table too big for one chunk is
   split by rows, with the header row repeated and a caption saying what the
   table holds (Moustafa, Slack, Dec 4).
5. Nothing goes over 1,500 tokens.

**Setting 2 (the comparison):** the same rules with pieces of about 200 tokens,
so most courses become two or more pieces. It tests size and overlap.

## Alternatives considered (and why rejected)

- **One chunk per page.** A Yale subject page is up to 22,000 words: over most
  models' limits, and one embedding would blur 70 courses together.
- **Fixed-length character splits.** The brief rules them out; a cut can fall
  between a course's title and its description.
- **Semantic chunking as the second setting** (split where the topic changes,
  Session 14 §4.6). His first pick ("it's not heavy for 5 days with AI, and I
  have a GPU"). Rejected because it would mostly find the boundaries the
  structure already gives (between courses, at headings): the handbook keeps it
  for text without reliable headings. "Then go with smaller pieces."

## The comparison, and the default (Dec 9)

Measured on the 30 questions in RAG mode, two runs each (`eval/results/rag-s1-chunking-*`, `rag-s2-chunking-*`): setting 1 scored 83% and 83%, setting 2 82% and 80%, a tie inside the run-to-run noise. Setting 1 wins single facts (95% and 85% against 80% and 80%: a 200-token piece can hold the answering sentence without the lines around it, so the model refuses); setting 2 wins questions across two universities (75% against 67%) and is about 15% cheaper per question. **Jihad, Dec 9: setting 1 stays the default.** His reason (confirmed Dec 10): "single facts are the most common question, and the cost difference is a fraction of a cent."

## Consequences

- 500 is a ceiling, never a size to fill: an embedding is the same length
  whatever the text, so a short course wastes nothing.
- Both settings are indexed and run on the 30 questions; the report gives both
  results per category.

---

# ADR-023: Vector store: pgvector in the Postgres we already run

Date: 2026-12-07
Status: accepted

## Context

Every chunk gets an embedding, and each question needs the closest chunks,
filtered by site, merged with the Phase 1 keyword search, and never from an old
version. The brief asks for a vector store justified against one alternative.

## Decision

**pgvector**, a vector column and a distance search inside the Postgres the
project already runs. In his words: "Just go with the Postgres vector store. We
don't want to increase scope."

## Alternatives considered (and why rejected)

- **Qdrant, a separate vector database.** One more container, and a second
  copy of every chunk that has to be updated whenever a page gets a new
  version.

## Consequences

- One query can combine the vector search, the keyword search (the Phase 1 word
  index), the site filter and "latest version only", with ordinary joins.
- The Session 14 handbook recommends the same for course projects (§6.1).

---

# ADR-024: Models: Gemini for both, behind one interface

Date: 2026-12-07
Status: accepted

## Context

Part A needs an embedding model (chunks and questions into vectors, the same
model for both) and an LLM (cited answers; in Track 1 also extraction, one call
per chunk). The brief allows any model, hosted or local, asks for the choice to
be justified, the calls kept behind one interface so the model can be swapped,
and the total indexing cost reported. Embedding the whole export is about 1.5
million tokens.

## Decision

1. **Hosted, Google:** `gemini-embedding-001` for embeddings and Gemini 3.5
   Flash-Lite for answers and extraction. His reason: "I already have an
   account there," and local models "are limited even though we have a GPU."
2. **An API key used by this project alone**, on its own Google project (so
   the cost reported is this project's). His plan was the free tier first and
   the paid tier when its daily cap was reached; the project went onto a
   billing account with $22 of prepaid credit, so it runs on the paid tier from
   the start, with no daily cap to wait on. Tested Dec 7: both models answer.
3. **One interface, the provider chosen by a setting; Gemini is the only
   provider built** (Dec 8). OpenAI and DeepSeek adapters were planned, then
   dropped: "Go with B, but mention that we could, as a potential add, the
   backup models... this is something that we usually do... but we're not
   doing it in this project." They go in the report and the video as future
   work: one new adapter and one setting each. No automatic fallback.
4. **No second embedding model:** vectors from two models can't be compared,
   so a switch means re-embedding every chunk.
5. **Embeddings of 1,536 numbers.** `gemini-embedding-001` returns 3,072 by
   default, more than a pgvector index takes (2,000); the model can be asked
   for 1,536 (the size of the handbook's reference model) instead.

## Alternatives considered (and why rejected)

- **Local models through Ollama.** Free, but the models that fit the laptop's
  GPU are weaker, most of all at returning valid JSON for extraction.
- **OpenAI embeddings with Gemini for answers.** His fallback if Google had no
  embedding model; Google has one.
- **Automatic fallback, Gemini then OpenAI then DeepSeek.** His first idea.
  Two more paid accounts, and a fallback firing in the middle of an evaluation
  run would compare two models instead of two methods. Phase 1's retries,
  backoff and dead-letter queue already ride out a short outage.

## Consequences

- Prices change: the report quotes Google's pricing page on the day of the
  final indexing run. Estimated whole-project cost on the paid tier: about $4,
  mostly extraction.
- The prepaid credit ($22) is far above the estimate; the report gives the
  real total from the run's token counts.

---

# ADR-025: The ontology, and instructors' names

Date: 2026-12-07
Status: accepted

## Context

Track 1 needs 4 to 8 node types, 5 to 10 edge types with allowed ends, and an
identity rule per type, defined before coding; the LLM may only use those
types. Measured on the export: Yale has 966 courses with codes (401
cross-listed), titles, instructors and descriptions (451 mention
prerequisites); Stanford 107 courses (17 mention prerequisites) with
instructors' names left out of the export (Stanford's terms, his Dec 4 call);
AUB has program requirement lists but no course descriptions. Yale's titles
use new four-digit numbers ("CPSC 2010") while its prerequisite text uses the
old three-digit ones ("CPSC 201"); 49 courses say "Formerly …".

## Decision

1. **Keep what each site has.** In his words: "can't we just have different
   information for each website without dropping anything?" 5 node types
   (Course, Instructor, Department, Program, Topic) and 8 edge types; the full
   definition is `graph/ontology.md`.
2. **Instructors from Yale only.** The database still holds Stanford's
   instructors' names (only the export removes them, `src/export/redact.ts`),
   so the same removal is applied to Stanford's text before chunking: the names
   reach no chunk, no graph node and no database dump.
3. **Same course = the same university and the same code**, exactly. In his
   words: "if the course ID is not exactly the same, then it is definitely not
   the same course, unless this has been proven wrong by the data... in that
   case, we need to find something that will correlate both." The data proves
   it for Yale's renumbering, so: a course's "Formerly X" line links X to it;
   otherwise an old number with a 0 added links to that course if it exists,
   and those looser merges go into the 20-merge hand check.

## Alternatives considered (and why rejected)

- **The brief's example ontology as is** (Course, Instructor, Department,
  Topic). It has no place for AUB's programs, the one kind of graph data AUB
  holds.
- **Instructors for all three sites.** Would put Stanford's names back into the
  graph and the submitted dump, against the Dec 4 call.
- **No Instructor type.** Two of the 30 questions are listings by instructor,
  and Yale publishes its instructors.
- **Exact codes only.** Every Yale prerequisite edge would point at a course
  that doesn't exist, and the chains would break at the first step.

## Consequences

- Multi-hop questions can follow prerequisite chains across Yale and Stanford
  courses, and AUB's program requirements.
- The judge (how answers are graded in Part B) is decided on Tue Dec 8.

---

# ADR-026: Answers, search and grading (Part A follow-ups)

Date: 2026-12-08
Status: accepted

## Context

Last night's real runs (Dec 7) raised four questions Claude had built
placeholders for: what to do when sources answer only part of a question,
Yale's size crowding the other universities out of the results, the AUB
"data structures" miss (a retrieval miss, measured Dec 8: the right chunks
ranked #40 and lower), and who grades the 30 eval answers.

## Decision

1. **Partial answers:** when the sources cover only part of a question, the
   answer gives that part with citations and says what's missing; it refuses
   only when they hold no part. (His call: A.)
2. **Each university gets a guaranteed place:** when a university the
   question covers is missing from the top results, it is searched on its own
   and its 2 best chunks are added (no extra model call). (His call: A.)
3. **The AUB miss is fixed now:** a question that names one university
   searches that university only, and a multi-word term ("data structures") is
   matched as a phrase. The report keeps it as a failure found, measured and
   fixed, with the before and after ranks. (His call: A.)
4. **An LLM judge grades the answers, Gemini 3.8 Flash, a different model
   from the one that answers** (Gemini 3.5 Flash-Lite): "we don't want a very
   similar model doing it too, two different minds think better than one."
   Jihad hand-checks 10 of its grades (graded by the brief).

## Alternatives considered (and why rejected)

- **Refuse a question unless every part is answered.** Safer, but refuses
  more, and refusals count as misses.
- **Leave the search as it is.** 6 of the 30 questions ask about two
  universities and would mostly fail.
- **Keep the AUB miss unfixed, as a pure failure case.** The fix helps every
  question that names one university.
- **Gemini 3.5 Flash as the judge** (the tier above, same generation): too
  close to the model it grades. **Gemini 3.1 Pro**: a preview model, older
  generation, slower and dearer. **Grading all answers by hand**: about an
  hour per run, twice.

## Consequences

- The judge is still a Google model, so the 10 hand-checks are what show it
  can be trusted; their agreement rate goes in the report.

---

# ADR-027: The full graph (C1), built through the Batch API

Date: 2026-12-08
Status: accepted

## Context

Until Dec 8 the graph covered only the eval subset: 336 chunks, the pages the
30 questions need. The brief's graph is of the whole catalog, and extracting
all 6,789 distinct texts synchronously was projected at $24.40 from the
subset's real cost, more than the Google project's $20 spend cap. Four ways
to make it cheaper were measured the same day before anything big ran.

The cost tests, two lines each:

- **Thinking off:** Gemini 3.5 Flash-Lite already thinks at "minimal" by
  default, so both settings reported 0 thinking tokens. No saving.
- **3.1 Flash-Lite with prompts v2 and v3:** 45% cheaper a text with v2, but
  39% fewer requirement edges on the same chunks; v3 brought the electives
  back on simple lists, yet stayed 41% under on the densest listings. Thinner
  requirement lists, the part AUB's questions depend on.
- **Local Qwen through Ollama:** not tried. The download (4.5 to 7.2 GB) is a
  real cost on a mobile data line, and the models that fit the laptop are
  smaller than 3.1 Flash-Lite, the model that already failed the test.
- **The Gemini Batch API:** the same model and request at half the price,
  answered later. A 40-text pilot landed inside the synchronous path's own
  run-to-run spread.

## Decision

1. **Keep the full graph.** Jihad, Dec 8: "if I keep the small one... we're
   not covering the full information... if I put the full graph, all the
   courses will be covered... and more possible questions." The graph is
   for every course in the catalog, not only the 30 eval questions.
2. **The extractor is unchanged:** Gemini 3.5 Flash-Lite, prompt version 1,
   the model's default thinking, the settings the subset graph was built
   with. Only the way the requests travel changed: **the Gemini Batch API**,
   the same request body as the synchronous call, every answer through the
   same validation, cache and graph write.
3. **The real cost: $4.44** for the 6,457 texts left after the subset
   ($0.00069 a text, 2.6 times under the projection; $5.54 for the whole
   graph's extraction with the subset's synchronous run).
4. **The eval result, said plainly:** the full graph scored 77% and 77%
   against the subset graph's 78% and 80%; multi-hop 69% against 75% and
   88%; Recall@5 100% on both. The gap (2.5 points on the mean) is under one
   question in 30 and close to the subset's own same-graph spread (1.7
   points); q24 is the one loss that repeated. He keeps the full graph for
   its coverage, accepting that the eval does not rise with it.
5. **The re-ask exception** (Jihad, Dec 8: re-ask the 65 texts whose batch
   replies were invalid JSON, "unless we're gonna have the same result").
   The rule stays that a stored text is never asked again, with one
   exception: a text whose stored extraction is a JSON failure may be asked
   once more, synchronously, with the same model and prompt
   (`npm run graph -- reask-json-failures`, `src/graph/reask.ts`). The guard
   is checked before each call, every re-ask is recorded with the old failure
   and the new result (`kg_reasks`, migration 011) and logged, and the answer
   goes through the same validation, cache and graph write as any other. A
   text that fails again stays a failure and is never asked a third time.
   Result: **51 of the 65 now valid**, $0.1355.

## Alternatives considered (and why rejected)

- **Keep the subset graph.** It scored slightly higher on the 30 questions,
  but covers only the courses those questions touch: a question about any
  other course has no graph to walk.
- **Synchronous extraction of the whole catalog.** The same answers at twice
  the price ($24.40 projected at the subset's rate), over the project's cap.
- **3.1 Flash-Lite (prompts v2 or v3).** Cheaper, but loses requirement edges
  on dense listings (above).
- **Thinking off.** Saves nothing on this model (above).
- **A local model (Qwen through Ollama).** Not tried (above); ADR-024 had
  already turned local models down for weak JSON.
- **Leave the 65 JSON failures as they are.** About 1% of the texts, but
  each loses all of its LLM facts; the re-ask cost $0.14.
- **Re-ask them in another batch** (half the price, about $0.07). It needs
  their cache rows deleted, which a general tool would make too easy; a
  narrow synchronous command with its own guard and record was safer for 65
  texts, and the price difference is a few cents.
- **Repair the JSON instead of asking again** (quote a bare key). Not applied:
  the first choice was to ask again, since most of the slips did not repeat.
  It stays proposed for the 14 that failed the same way twice. (Built the
  same evening, with the response schema: ADR-028.)

## Consequences

- The graph covers the whole catalog: after the re-ask 14,171 nodes and
  31,310 edges.
- (Superseded the same evening by ADR-028, which wins: the 14 were asked
  once more with the response schema and all 14 came back valid.)
- 14 texts (13 Yale, 1 AUB) still have no LLM facts. In the 12 whose second
  failure was logged with its spot, the model wrote the same unquoted `span:`
  key both times, on the same Topic node in 11 of them, so a third try would likely repeat
  it. They keep their selector facts.
- `kg_rejections` keeps the old JSON-failure rows as history; `kg_reasks`
  links each one to its re-ask.

---

# ADR-028: Valid JSON for extraction: a response schema, and a bare-key repair

Date: 2026-12-08
Status: accepted

## Context

1% of the full graph's batch replies (65 of 6,457) were not valid JSON, so
those texts lost all their LLM facts. Asked again (ADR-027), 51 came back
valid and 14 failed the same way twice. Jihad, Dec 8: "can you see why this
happened? we don't want this to happen again."

Why: the extraction request asked for JSON only by its type
(`responseMimeType: "application/json"`) and described the shape in the
prompt. Nothing on Google's side forced valid JSON, so the model wrote it
word by word like any text and sometimes dropped a key's quotes (`span:` for
`"span":`), almost always on the first Topic node, then copied its own
mistake. At temperature 0 the same input gives the same reply: in 11 of the
14 the second reply was identical to the first up to the slip. The chunks
themselves were ordinary.

## Decision

1. **Every extraction request carries a response schema** (Gemini's
   `responseSchema`, `EXTRACT_SCHEMA` in `src/graph/extract.ts`), on every
   path: the queued job, the Batch API and the re-ask. Google's structured
   output page: the schema is compiled into "a state machine that constrains
   token generation", giving "syntactically correct JSON". The schema fixes
   the shape only (nodes and edges, their keys); the type names stay free
   strings, so a type outside the ontology is still refused and logged by
   our validator rather than silently mapped onto a real one.
2. **A bare-key repair as a safety net** (Jihad: "definitely we can add the
   key"): a reply that is not JSON only because a known key lost its quotes
   at the start of a line gets them back, then goes through the normal
   validation (spans still checked word for word). The repair is logged,
   and counted in the cache (`kg_extractions.repaired_keys`).
3. **The cache says which replies came back under the schema**
   (`kg_extractions.response_schema`, migration 012). Prompt version 1 and
   the cache key are unchanged: the schema changes how the reply is written,
   not what is asked, and the checks below show the same facts.
4. **The re-ask, once with the schema:** a stored JSON failure may be asked
   once more with the schema even if it was re-asked before without it
   (`kg_reasks` is unique per text, model, prompt and schema). Future JSON
   failures, if any, go through the same command.

The checks before it became the default:
- the 14 that failed twice: **14 of 14 valid** with the schema (twice: a
  diagnostic run, then the real re-ask, 144 facts, 0 rejections, $0.0212);
- the 30-chunk sample: 218 facts against 237 and 224 for the two same-day
  runs without it, 19 of 30 chunks identical, 0 bad JSON; the one large drop
  (AUB chunk 1159, 13 to 3) gave 13 again on a rerun; Yale's Italian
  Studies major summary (chunk 4424) gave 1 fact against 10 on both runs
  and on its rerun (the program, without the subjects listed under it);
- the 13 heaviest requirement-list chunks, in batch: **686 PROGRAM_REQUIRES**
  against 695 in the cache and 682 and 566 in the two batch runs without the
  schema; 1,274 facts against 1,283; 0 bad JSON.

## Alternatives considered (and why rejected)

- **Ask again until it works.** At temperature 0 the same input repeats the
  same slip; a third ask would cost money for the same reply.
- **The repair alone.** It fixes this slip, but not the other shapes seen (a
  reply wrapped in an array, nodes keyed by type); the schema prevents them
  all.
- **The schema alone.** Kept the repair as well: it costs nothing and covers
  any provider or path that sends no schema.
- **Type names as an enum in the schema.** Stricter, but the model would be
  forced to pick a real type for something that isn't one, and the
  validator could no longer see and log the invented ones.
- **A new prompt version for the schema** (a new cache key). It would mark
  all 6,789 stored texts as not extracted, for a change that leaves the
  facts level.
- **A higher temperature.** Varied replies, but less repeatable extraction,
  and it does not make JSON valid.

## Consequences

- All 65 batch failures are now valid.
- The 7 older JSON failures from the morning's synchronous subset run were
  asked once with the schema the same evening (`reask-json-failures --from
  all`): 7 of 7 valid, $0.0139. No JSON failure is left in the cache; the
  graph has 14,203 nodes and 31,416 edges.
- The report names this as a failure found, explained and fixed.

---

# ADR-029: GraphRAG mode gives the model the graph's facts plus a safety net of 5 search chunks (decision C2)

Date: 2026-12-09
Status: accepted

## Context

In GraphRAG mode the model can see only what the graph found, or the graph's
facts plus a few chunks from the normal hybrid search. The first keeps the
RAG vs GraphRAG comparison clean; the second keeps a gap in the graph from
turning into a refusal.

## Decision

The graph's facts, the chunks those facts came from (up to 8), plus the 5
best chunks of the normal hybrid search, scoped like every search (ADR-026).
This was already built on Dec 8, so the Dec 8 numbers stand. Jihad, Dec 9:
"a safety net is good in the case we have to use GraphRAG as a requirement."

## Alternatives considered (and why rejected)

- **The graph's facts and their pages only.** It would show the graph's own
  value most clearly, but every gap in the graph becomes a refusal.

## Consequences

- The report states the caveat: even with the net, GraphRAG scored lower
  than RAG on single facts (75% against 95% on Dec 8; 65% to 75% against
  80% on the Dec 9 baseline).
- The root-cause check of Dec 9 found the other side of this choice: graph
  facts and their chunks can push a useful search chunk out of the 5 (q05,
  report notes).

---

# ADR-030: A changed page loses its old facts at once; its re-read waits on a list sent as one batch by hand (decision C3)

Date: 2026-12-09
Status: accepted

## Context

The brief's Part C item 5: a new version of a page must update the graph.
Re-extracting every new version at once keeps the graph current but spends
money on every re-crawl without asking; extracting only by command costs
nothing unasked but lets the graph fall behind. Jihad, Dec 9: "in my
situation cost is the top priority. We would need to have the app running
for a while to make a decision... I would go manual until proper data is
collected on the update consistency of the pages crawled."

## Decision

Automatic but batched, triggered by hand for now (`src/graph/pending.ts`):

1. When a page gets a new version, the old version's evidence is removed
   and every edge or node no page supports any more is deleted, at once, in
   one transaction (free, no model call).
2. The new version's chunks go on a waiting list (`kg_pending`, migration
   013) instead of being queued for extraction.
3. `npm run graph -- reextract-pending` sends the whole list as one Batch
   API job (half price) through the existing batch code. Texts already in
   the cache are written from it with no call; texts already in a live job
   are not sent twice; the run refuses if the projected cost passes a cap
   (`--max-usd`); `--dry-run` shows the count and cost without sending.
4. `GRAPH_PENDING_THRESHOLD=N` (off by default) sends the list on its own
   once N pages are waiting.
5. Every crawl logs how many pages got a new version
   (`npm run graph -- change-rate`), the data Jihad wants before choosing a
   schedule.

`GRAPH_ON_INDEX` keeps the other modes: `immediate` (Dec 8's behaviour,
queued at once) and `off`. The default is `pending`. This is the one default
of the night switched by Jihad's decision rather than by a measurement; the
Dec 8 behaviour is pinned by a test under `immediate`.

## Alternatives considered (and why rejected)

- **Queue the re-extraction at once (Dec 8's behaviour).** The graph stays
  current, but every re-crawl that changes pages spends money unasked.
- **Only when the extraction command is run.** Nothing unasked, but the old
  facts would stay in the graph until then; the chosen option removes them
  at once for free.

## Consequences

- Brief Part C item 5 is met by the waiting list; the report says the send
  is manual on purpose, until the change-rate log shows how often pages
  change.
- Between a crawl and the send, a changed page has its Phase 1 facts but no
  LLM facts; plain search still answers from its new chunks.
- No batch was sent while building this; the tests stub the batch client.

---

# ADR-031: The graph walk reaches departments and topics but does not walk through them (decision C4)

Date: 2026-12-09
Status: accepted

## Context

A department links to hundreds of courses, and a topic like "machine
learning" to dozens. Walking through them answers "other courses on the same
topic" questions, but floods the model with loosely related courses.

## Decision

Reach them, don't walk through them (already built on Dec 8). Jihad's words,
approved for the video: "A keeps the facts focused and the cost low. Walking
through departments floods the model with loosely related courses, which only
a bigger, pricier model could sort out."

## Alternatives considered (and why rejected)

- **Walk through them too.** Better on "same topic" questions, but the facts
  stop being focused and each question costs more.

## Consequences

- Questions of the form "which other courses cover X" get less from the
  graph; the hybrid safety net (ADR-029) still searches the pages.

---

# ADR-032: 8 sources reach the model, and no per-question router (decision C5)

Date: 2026-12-09
Status: accepted

## Context

An AUB answer missed one program because its page was the 10th result and
only 8 reach the model. Jihad asked for a measurement rather than a guess:
"can't we do some automated testing for things like this, and see how much
more cost it would be?"

## Decision

**Keep 8.** The 30 questions at 8 and at 12 sources, both modes, twice each
(`eval/results/sweep-2026-12-09.md`): 12 scored the same or lower (RAG 82%
and 81% at 8, 77% and 80% at 12; GraphRAG 82% and 78% at 8, 78% and 80% at
12) for about 30% more cost per question. Jihad: keep this finding in the
report.

**No router, report only.** Jihad's idea: decide per question whether RAG or
GraphRAG answers it. Simulated from the real runs: RAG alone 81%, GraphRAG
alone 78%, a perfect router by question type 84%. That is a ceiling: a real
router has to guess the type and would land lower, within about one run's
noise of today. It goes in the report as a next step.

## Alternatives considered (and why rejected)

- **12 sources.** Found both AUB programs in the single test, but on the 30
  questions it did not score higher and cost about 30% more.
- **A router.** At best about 3 points over RAG alone, before the guessing
  error; not worth a second model call per question now.

## Consequences

- The known AUB miss stays; it is named in the report as the cost of k = 8.

---

# ADR-033: The supporting sentence stays an exact quote; the close match was built, measured and switched off (decision C6)

Date: 2026-12-09
Status: accepted

## Context

Every fact the model extracts must come with its supporting sentence, and
the sentence had to be in the chunk word for word. On the full graph 1,955
items were refused only because the model reworded the sentence. Jihad, Dec
9: "go with switching to close match and validate first as it might cause
issues elsewhere... my concern is fixing here and then breaking there."
Measured first: 1,617 of the 1,955 pass a close-match rule, and 9 of 10
picked at random were true (`eval/results/c6-close-match-2026-12-09.md`).

## Decision

**Exact quotes stay the default; the close match is built but off** (`GRAPH_SPAN_MATCH=exact`, `src/graph/closeMatch.ts`). Jihad, Dec 9, after four runs: "Turn it off. It's not worth keeping, to be honest." By his own rule for every switch (explain-back, Dec 9): "if it stayed the same, then we're not going to keep it." Over four runs the close-match graph averaged 77% against 76.5% without it, a gain about ten times smaller than the run-to-run noise; about 1 in 10 admitted facts looked wrong in a sample (roughly 160 false links); and exact quotes keep the brief's promise that every link shows a sentence that is really on the page. The 1,604 admitted facts were removed (`close-match --remove`).

What was built and measured (kept in the code, off):

1. The exact match is tried first. If it fails, both texts are lowercased,
   "..." and every character that is not a letter or digit become spaces (so
   a table's "|" separators are ignored), and the chunk is split into
   sentences. The item passes when at least 80% of its sentence's words
   appear in ONE sentence of the chunk.
2. The page's own sentence, as the page writes it, becomes the evidence, so
   every fact still shows a real sentence from the page.
3. It applies to new extractions, and the stored rejections were re-checked
   with no model call (`npm run graph -- close-match --apply`): 1,604
   items admitted (1,120 nodes, 484 edges), written through the normal
   graph write path, so provenance and resolution are the same as for any
   fact. Each admission is a row in `kg_close_admitted` (migration 014), so
   `close-match --remove` with `GRAPH_SPAN_MATCH=exact` takes them all out
   again. A backup of the database was taken first.

Jihad's rule for keeping it: no category drops by more than about one
question (the run-to-run noise) and the overall is not lower, GraphRAG run
twice against the new baseline.

| Category (GraphRAG) | Baseline, 2 runs | Close match, 2 runs |
|---|---|---|
| Single fact (10) | 75%, 65% | 75%, 75% |
| Several universities (6) | 67%, 67% | 67%, 67% |
| Multi-hop (8) | 75%, 75% | 81%, 75% |
| Listing (2) | 100%, 100% | 100%, 100% |
| Unanswerable (4) | 100%, 100% | 100%, 100% |
| **All 30** | **78%, 75%** | **80%, 78%** |
| Recall@5 | 100%, 100% | 96%, 96% |

No category lower and the overall higher on these two runs, so it was first kept; the final-configuration runs then showed the gain was inside the noise, and Jihad switched it off. q19 ("or permission of the
instructor") went to right once. Recall@5 fell by one question (q09's page
moved from the first 5 to 6th), with q09 still graded right both times.

## Alternatives considered (and why rejected)

- **Close match on.** About 1,600 more facts (mostly course codes taken out
  of lists, and table rows), but no measurable gain on the 30 questions, about
  1 in 10 possibly wrong, and links whose sentence is no longer word for word.

## Consequences

- The admitted facts were removed; the graph is back to its exact-quote facts.
- A reworded sentence could still hide a wrong fact; the 80% threshold and
  storing the page's sentence (not the model's words) limit that.
- RAG mode does not use the graph, so it is unaffected.
- The final-configuration runs (same settings) scored 73% and 78%: over
  four runs the close-match graph averages 77% against the baseline's
  76.5%. Not lower, so the rule still holds, but the gain is inside the
  noise (report notes, "Part C closed").

---

# ADR-034: Topics in the model's own words, not from a fixed list (decision C7)

Date: 2026-12-09
Status: accepted

## Context

The model names up to 5 topics per course. Free wording needs no list but
gives near-duplicates ("ML", "machine learning"); a fixed list of about 30
gives clean topics to compare across universities, but the list is work and
misses anything not on it.

## Decision

Free topics (already built). Jihad, Dec 9: A, keep them free.

## Alternatives considered (and why rejected)

- **A fixed list of about 30 topics.** Cleaner comparisons, but the list has
  to be written and kept, and a course whose topic is not on it loses it.

## Consequences

- Near-duplicate topics are a known limit, stated in the report. Topics are
  reached but not walked through (ADR-031), so a duplicate costs a missed
  link between two courses, not a wrong fact.

---

# ADR-035: Re-ranking with Gemini, kept in RAG mode only (bonus 1)

Date: 2026-12-09
Status: accepted

## Context

Hybrid search fuses the vector and keyword rankings; the chunk that holds
the answer is sometimes just below the cut. A re-ranker reads the question
and the candidates together and orders them. Jihad chose Gemini over a local
GPU model (one extra call per question) and set the rule for both bonuses:
"we only keep them if they helped, if they haven't we turn them off and
report why they are there but not used."

## Decision

`src/rag/rerank.ts`, setting `RERANK`:

1. Hybrid search returns 20 candidates instead of 8. One call to the answer
   model (`gemini-3.5-flash-lite`, inside the same queued ask job) orders
   them against the question; the best k go on (8 in RAG, the 5 safety-net
   chunks in GraphRAG). Each passage is cut to 700 characters for the call
   (a pure implementation pick, to keep the call cheap). A reply that cannot
   be read keeps the search's order.
2. Its cost is recorded (`model_calls`, purpose `rerank`) and added to the
   question's cost (`rerankCostUsd` in the answer).
3. Measured both modes twice. RAG against its baseline, GraphRAG against the
   close-match graph (ADR-033):

| Category | RAG before | RAG re-ranked | GraphRAG before | GraphRAG re-ranked |
|---|---|---|---|---|
| Single fact (10) | 80%, 80% | 95%, 95% | 75%, 75% | 85%, 75% |
| Several universities (6) | 67%, 67% | 67%, 67% | 67%, 67% | 67%, 58% |
| Multi-hop (8) | 63%, 63% | 81%, 81% | 81%, 75% | 63%, 63% |
| Listing (2) | 100%, 100% | 50%, 100% | 100%, 100% | 100%, 100% |
| Unanswerable (4) | 100%, 100% | 100%, 100% | 100%, 100% | 100%, 100% |
| **All 30** | **77%, 77%** | **83%, 87%** | **80%, 78%** | **78%, 73%** |
| Cost per question | $0.0013 | $0.0026 | $0.0019 | $0.0031 |

RAG: higher overall, and the one category lower (listing, one run) is one
question that came back the next run: kept. GraphRAG: lower overall and on
multi-hop by more than one question: not kept. So the default is
`RERANK=rag` (RAG mode only); `RERANK=gemini` runs it in both modes,
`RERANK=off` restores Dec 8's behaviour. Choosing per mode is the
implementation of Jihad's rule on each mode's own measurement.

## Alternatives considered (and why rejected)

- **A local re-ranking model on the GPU.** No per-call cost, but a model
  download on a mobile data line and another service to run; Jihad chose
  Gemini.
- **Re-ranking in both modes.** It hurt GraphRAG (multi-hop 81% and 75% to
  63% and 63%; new refusals on q07, q15, q17 and q23 across the two runs,
  while q05 was fixed in both). Why was not analysed tonight; a likely
  cause to check is that the re-ranker judges each of the 5 search chunks
  on its own, without the graph facts beside them.
- **Off everywhere.** Gives up RAG's clearest gain of the night.

## Consequences

- RAG fixed q09, q19 and q23 in both runs (q23 is the missing second hop
  RAG had always lost), and q02 went from partly right to right.
- RAG costs about twice as much per question ($0.0026 against $0.0013),
  still a quarter of a cent.
- Adds about 0.8 s per question (the extra call).
- The final-configuration runs scored RAG 82% and 78%: over four runs 82.5%
  against the baseline's 77%. Listing lost one question in two of the four
  runs (q25 refused once, q26 wrong once), right at the noise line; watch it.

---

# ADR-036: Phase 1's links as LINKS_TO edges, built and left off (bonus 2)

Date: 2026-12-09
Status: accepted (built, off)

## Context

Phase 1 stored every link of every page (`links`, 81,217 rows). Track 1's
bonus: turn them into graph edges the retrieval can walk, so a question
about a department page can reach the faculty page it links to. Jihad's
rule, as for bonus 1: kept only if it helps, otherwise turned off and
reported.

## Decision

`src/graph/links.ts`, built with no model call
(`npm run graph -- link-edges`):

1. Two bonus types, outside the extraction ontology (`graph/ontology.md`,
   "Bonus types"; migration 015 adds them to the database checks): a
   **Page** node per page (site plus lower-cased URL) and a **LINKS_TO**
   edge from a page to each page of the same site it links to, from the
   latest version of each page. Each edge and node has evidence: the source
   page's chunk holding the link text, the link text as its span. Built: 710
   pages and 13,420 edges for AUB, Stanford and Yale (2,654 links skipped
   because their page has no indexed chunk).
2. With `LINK_EDGES=on` (off by default), GraphRAG follows one LINKS_TO hop
   from its sources' pages and adds the linked pages' chunks closest to the
   question (at most 2, `LINK_CHUNKS`), each with its fact.
3. Measured, GraphRAG twice against the close-match graph (ADR-033):

| Category (GraphRAG) | Without, 2 runs | With link edges, 2 runs |
|---|---|---|
| Single fact (10) | 75%, 75% | 75%, 75% |
| Several universities (6) | 67%, 67% | 50%, 58% |
| Multi-hop (8) | 81%, 75% | 75%, 75% |
| Listing (2) | 100%, 100% | 50%, 100% |
| Unanswerable (4) | 100%, 100% | 100%, 100% |
| **All 30** | **80%, 78%** | **72%, 77%** |

Lower overall and on several universities: **off**. The step added 2 chunks
to 54 of 60 questions; on these 30 questions the linked pages were extra
material, not the missing piece (q13 was refused once, q14 dropped to partly
right in both runs).

## Alternatives considered (and why rejected)

- **Remove the code.** Jihad's rule keeps it, built and documented, so the
  report can say why it is there but not used.
- **Walk LINKS_TO edges further than one hop.** One hop already added
  noise.

## Consequences

- The Page nodes and edges stay in the graph; with the setting off no
  retrieval step reaches them (seeds are never Page nodes and no other edge
  touches one). They show in the graph's node counts as a sixth type.
- A page's new version drops its links' evidence like any other fact, so
  `link-edges` is run again after a crawl if the setting is ever turned on.
- The database held 13,334 LINKS_TO edges on Dec 10, 86 fewer than built:
  most likely lost when close match was removed (ADR-033), since writing a
  chunk again deletes all evidence on it, link evidence included, and an
  edge with no evidence is deleted (`docs/report-notes.md`, the state block).
  Rebuilt on Dec 10 at 08:57 UTC (Jihad's call): `npm run graph -- link-edges`,
  55 s, no model call, 710 Page nodes and 13,420 LINKS_TO edges with 13,420
  evidence rows, 2,654 links skipped (no chunk). The database holds 13,420
  again; the ontology's 14,203 nodes and 31,416 edges are unchanged.

# ADR-037: Stanford re-crawled from its Computer Science department

Date: 2026-12-10
Status: accepted

## Context

The Phase 1 report promised that the Stanford crawl would start from its
computer science and AI departments in Phase 2. Phase 1's crawl started at
the home page only and, within 45 pages, reached no CS course: Stanford's
107 courses were chemical engineering, energy, management and others.

## Decision

Jihad's call on Dec 10 ("3 B"): re-crawl Stanford from CS, adding to the
107 courses, never removing. The site config keeps the home page and adds
the CS department's 38 results pages for this year (377 active courses,
all terms, 10 a page), listed one by one and crawled at depth 0. Stanford's
AI courses sit in CS, so no second department. Limits: 150 pages, $1.00,
the Phase 1 compliance rules and rate limit unchanged. Result: 19 of the 38
pages answered (the rest were sent to the login page under load, three runs
in a row), 187 new courses (294 in all), indexed and added to the graph
by one half-price batch; $0.31 (`docs/report-notes.md`, the state block).

## Alternatives considered (and why rejected)

- **Report the gap as not fixed.** The report's position until Dec 10.
  Rejected: the promise was cheap to keep, and an honest partial fix beats
  an open gap.
- **Start at CS page 0 and follow links at depth 1.** A results page links
  to older years, other views and one-course searches; they would spend the
  page budget on copies.
- **Add DATASCI or SYMSYS.** Not clearly AI, and the cost cap favoured one
  department done well.

## Consequences

- Half of CS is in: CS 221 and CS 231N, but not CS 224N, CS 229 or CS 230.
  Future work: the missing pages one at a time, at a quiet hour.
- The 6 Stanford eval questions ask about Phase 1's departments; their
  verdicts did not change.


# ADR-038: The database dump without people, the dump and the video in Git LFS

Date: 2026-12-11
Status: accepted

## Context

The brief asks for a database dump and the video link. A full dump of the
database is 160 MB compressed, and it holds Stanford's pages as crawled:
the raw HTML, blocks and links name about 490 instructors, with a few
emails. On Dec 4 those names were taken out of every commit of this public
repository (Stanford's terms restrict republishing); chunks and the graph
never held them (ADR-025). The video is 86 MB. GitHub refuses files over
100 MB and warns over 50 MB.

## Decision

Jihad's call on Dec 11 ("C"): a full dump, with the names taken out of a
throwaway copy of the database first. `npm run dump` copies the database,
removes the listed instructors' names, instructor page ids and emails from
Stanford's raw pages, blocks and links with the export's own rules
(`src/export/redact.ts`), rebuilds those versions' search words, then scans
every text column of every table: a name, an id or (on Stanford's rows) an
email left anywhere stops it before a file is written. The live database
is only read. The dump (`docs/dump/scraper.dump`) and the video
(`docs/video/phase2-video.mp4`) are stored with Git LFS, so they sit at
plain paths in the repository.

## Alternatives considered (and why rejected)

- **A: a full dump without Stanford's raw pages.** Clean and quick, but
  Stanford's Phase 1 data would not restore; a grader would re-crawl.
- **B: a full dump, names in.** Reverses the Dec 4 decision.
- **A GitHub release asset or a cloud link.** Outside the repository; the
  report should point at a path in it.

## Consequences

- In the dump, Stanford's raw HTML and blocks read "the instructor" where
  a name stood; their stored content hashes are those of the pages as
  crawled. Everything else restores as it is: same row counts for pages,
  versions, chunks, embeddings and the graph; 205 "Instructors:" blocks and
  920 instructor or email links left out (Dec 11 run).
- A clone needs Git LFS (`git lfs install` once) to get the two files;
  without it they arrive as small pointer files.
- A name the site never lists (not in an "Instructors:" list or an
  instructor link) can't be matched; the same limit as the export.
