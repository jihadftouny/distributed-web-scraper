# Distributed Web Scraper, Phases 1 and 2: Report

**Jihad Ftouny** · OnRamp, Phases 1 and 2 · December 2026

**Summary.** I built a distributed crawler for three university course catalogs (AUB, Stanford and Yale: how AI and computer science are taught), then turned what it collected into a system that answers questions with a citation to the page behind every claim.

**Phase 1** (sections 1 to 7): stateless workers share a Redis queue, a per-site rate limit and Postgres; 845 pages and 905 documents were crawled with none left failed, a killed worker's job comes back in under a minute, and 4 workers crawl 3.85 times faster than 1 when the site's limit allows.

**Phase 2** (sections 8 to 17, Track 1 GraphRAG): every current document is chunked and embedded in pgvector, and a knowledge graph of 14,834 nodes and 32,448 edges is built from the chunks, each edge tied to a sentence on its page. On 30 hand-checked questions, RAG with re-ranking scored 82.5% on average and GraphRAG 76.5%: GraphRAG wins prerequisite chains, RAG wins single facts, and both refused every unanswerable question. Phase 2 cost **$11.55** in model calls, under the $20 cap.

| Phase 2 brief item | Section |
|---|---|
| Updated architecture diagram, and one sequence diagram from URL to cited answer | §9 (Figures 6 and 7) |
| Chunking choice, and the comparison of two settings | §10 |
| Models, one alternative each, and the total cost | §11 |
| Ontology, and the merge check | §12 |
| Evaluation per category, RAG against GraphRAG | §13 |
| Three failures examined | §14 |
| The Phase 1 gaps fixed | §8.2 |
| Both bonuses, with their measured effect | §15 |
| The live changed-page demo | §9, and the video (§17) |

- Repository: https://github.com/jihadftouny/distributed-web-scraper (setup in `README.md`, usage in `docs/usage.md`)
- Decisions in full, each with its context and rejected alternatives: `docs/decisions.md` (ADR-001 to ADR-019 for Phase 1, ADR-020 to ADR-038 for Phase 2) · Tests: `docs/testing.md`
- The video: `docs/video/phase2-video.mp4` · The database dump: `docs/dump/scraper.dump` (both stored with Git LFS, §17)

---

## 1. Theme and the three sites

My theme is **how AI and computer science are taught**, across two classes of sites: a Lebanese university (AUB) and two world universities (Stanford and Yale). I want to build one place where students find the courses that fit them, across universities, and I teach AI, so the data is useful to my own course work. Two classes allow cross-site questions one class can't ask ("what AI programs exist in Lebanon versus abroad").

| Slot | Site | The brief's requirement | How the site meets it |
|---|---|---|---|
| A | AUB catalogue 2026-27 (`www.aub.edu`) | Mostly static HTML | Server-rendered pages. Config: `render: "static"`. |
| B | Stanford ExploreCourses (`explorecourses.stanford.edu`) | Content rendered by JavaScript | A search page first returns a reload script with zero results in the raw HTML; the courses exist only after it runs. Config: `render: "browser"`. |
| C | Yale catalog (`catalog.yale.edu`) | 500+ pages | Thousands of course pages reached through sections and sub-pages (no pagination); the instructor confirmed on Nov 29 that this counts. |

**How I chose them.** I dropped USJ (its catalog is in French, data I can't check), moved LAU to a later extension (still the first site to add, §6), and replaced courses.harvard.edu and OpenLearn, which failed verification (§7).

**The full crawl** (Dec 2, all three sites at once, 4 worker containers with 4 jobs each, incremental mode):

| Site | Limits: pages, depth, gap | Admitted / done / failed | Documents |
|---|---|---|---|
| AUB | 200, 6, 1 s | 200 / 200 / 0 | 200 |
| Stanford | 45, 1, 2 s | 45 / 45 / 0 (29 redirected to its login page, kept empty, §6) | 107 courses |
| Yale | 600, 6, 1 s | 600 / 600 / 0 | 598 |
| **All** | | **845 / 845 / 0** | **905**, 0 rejected |

A network outage on Dec 2 sent 308 of Yale's pages to the dead-letter queue; one retry command finished the crawl on Dec 3 (§6.4).

## 2. Architecture and the life of a URL

One `docker-compose.yml` starts every component in its own container: `api` (Express with OpenAPI, logins and two roles), `ui` (nginx serving the React app and forwarding `/api/*`), `worker` (scaled with `docker compose up --scale worker=N`, no code change), `redis` (the queue and the shared crawl state), `db` (Postgres) and `testserver` (a local site that fails on demand).

- **The workers are stateless.** Everything they share lives in Redis (the queue, each crawl's seen-set and counters, one token bucket per site) or Postgres (the pages). Scaling is "run more copies". Each worker runs up to 4 jobs at once, because most of a job is waiting.
- **The API is stateless too:** a login is a signed token, and it writes only by starting a crawl or retrying a dead letter, through the same code as the command line.
- **Redis persists to a volume** (append-only file), so the queue and the failed jobs survive a restart.

![Architecture: ui, api, N stateless workers, redis, db and the test site, each in its own container, and the traffic between them](../diagrams/architecture.svg)

**The life of a URL** (Figure 2): a link is normalized (one form per page), checked for scope and robots.txt, and admitted once (the job id is the crawl plus the URL, so the queue refuses a duplicate). A worker checks robots.txt again, takes a token from the site's bucket, fetches, saves the raw page, then its documents, then queues its links, and only then acks. Timeouts, connection errors, 408, 429 and 5xx are retried with exponential backoff and jitter (about 0.5 to 1 s, then 1 to 2 s, then 2 to 4 s); after 4 attempts the job goes to the dead-letter queue, from which an admin can retry it.

![The life of a URL: admission (steps 1 to 4), then the job on one worker (steps 5 to 12), with the retries and the dead-letter queue](../diagrams/url-life.svg)

## 3. A worker crashes mid-job, and the job is recovered

![Sequence: worker 1 is killed mid-job; its lock runs out; worker 2's stalled check puts the job back and runs it again](../diagrams/worker-crash-sequence.svg)

- The queue can't see a dead worker: **it sees a lock that wasn't renewed.** Within 15 s of the 30 s lock running out, another worker puts the job back and reruns it whole. The save updates the same row, so a rerun duplicates work, never data.
- A job that stalls a third time fails for good, so a URL that keeps crashing workers can't take down the others.
- **Why 30 s:** a short lock (5 s) can expire on a live but busy worker; a long one (5 min) leaves a dead worker's jobs waiting. 30 s, renewed every 15 s, brings them back in under a minute (measured in §6.3).

## 4. Data model, including versioning

![The database: pages_raw, versions, blocks, links and rejections, with the foreign keys as arrows and the UNIQUE rules and indexes under each table](../diagrams/data-model.svg)

- **`pages_raw`** keeps every fetched page, one row per URL (a second save updates it). **`versions`** holds each document at each moment, only ever added to; **`blocks`** its content in page order (headings, paragraphs, lists and tables, my extra content type, with header row and cells); **`links`** every link it contains; **`rejections`** every document that failed validation, with the reason.
- **The brief's document fields:** ID (site + document key), URL, site, title, content blocks, content hash, crawl time, version, and a site-specific field (Stanford's course code).
- **Validation:** Zod checks every cleaned document before it is saved; an invalid one becomes a rejection row, never a version.
- **Search:** a Postgres full-text index on each version, searched on the latest version only, with highlighted snippets.

**How a re-crawl decides.** An incremental crawl sends back the saved ETag and Last-Modified, and a 304 downloads nothing. Otherwise a hash of the cleaned content decides: a new version only when it differs. A 404 or 410 adds a version marked removed. I hash the cleaned content, not the raw HTML, because AUB's pages carry the time they were served and would make a false version on every crawl. Each save runs in one transaction under a lock, so five saves of one document at once made exactly one version (integration test).

**The proof** (`npm run prove:versions`, Dec 1): five test pages crawled three times. The edited page got version 2 with version 1 kept; the page that started answering 404 got a removed version; the unchanged pages, including one whose raw HTML changes but whose content doesn't, stayed at version 1; the page with no content was never saved and left one rejection row. The third crawl, with nothing changed, wrote nothing.

**The sample export** (`export/`): one JSON Lines file per site, 905 documents (AUB 200, Stanford 107, Yale 598). The document with several versions (`several-versions.json`, 3 versions) is a labelled copy of an AUB admissions page on the local test site, edited between crawls, because the real catalogues didn't change between my crawls.

**Known limits:** changing the cleaning code changes every hash; a page the site stops linking to is never marked removed (crawls have a page limit); links aren't in the hash, because menus would make every page change at once.

## 5. Technology choices, each with one rejected alternative

Each choice followed the course's order: my own call first, then the options, then the decision. Where my first call changed, the ADR keeps it as a rejected alternative.

| Decision | Chosen | Rejected, and why |
|---|---|---|
| Language (ADR-001) | TypeScript on Node 22: the crawler mostly waits on the network, and one language shares the Zod schemas across worker, API and UI | Python, my strongest language: it could do the job, but the course, its tools and the final project's starter are Node |
| Database (ADR-002) | PostgreSQL: pages, versions and links are connected data, with full-text search built in | MongoDB, my first instinct: I'd rebuild the connections myself |
| Job queue (ADR-003) | BullMQ on Redis, already there for the seen-set and the rate limit | RabbitMQ: a new server to run for a feature (fan-out) I don't need |
| When a job is done (ADR-004) | After the save, with every save safe to repeat (`ON CONFLICT DO UPDATE`) | Done when taken: a worker that dies loses the job silently. My first call, `DO NOTHING`, could never refresh a row |
| Shared rate limit (ADR-005) | One token bucket per site in Redis, checked and taken in one script | Splitting the limit per worker: scaling up would multiply the limit |
| Failures (ADR-006) | Retry only what can pass, backoff with jitter, Retry-After honoured, 4 attempts, then the queue's failed list as the dead-letter queue | My own failed-jobs table in Postgres: beyond the brief. My first call was 2 attempts; two more cost seconds and save pages |
| JavaScript pages (ADR-007) | A browser setting per site, waiting for one element the real page has, with redirects checked on every hop | Detecting per page: two requests for every JavaScript page |
| Versions (ADR-008) | ETag and Last-Modified first, then a hash of the cleaned content | Hashing the raw HTML: false versions on AUB |
| Page structure (ADR-009) | One row per block, tables as blocks, every link kept | One JSON column of blocks: harder to use |
| Documents (ADR-010) | One Stanford course is one document, keyed by its course code | One results page as a document: ten unrelated courses, and false versions when the list shifts |
| API (ADR-011) | Express, as in the course and the final project | Fastify: a second way of doing the same things |
| Search (ADR-012) | Postgres full-text search on the latest version | Elasticsearch: another store to keep in sync |
| Logins and roles (ADR-013) | The role inside a signed token, checked by middleware (401, 403); two accounts from the settings | Reading the role from the database on every request |
| Paging (ADR-014) | Continue after the last id for lists; page numbers for search | Page numbers everywhere: deep pages get slow |
| Live dashboard (ADR-015) | Polling every 5 s | A WebSocket, my first call: two-way, for a page that only listens |
| Who's signed in (ADR-016) | An HttpOnly, SameSite cookie, read back from the API after a reload | localStorage: any script can read it |
| The UI (ADR-017) | React and Bootstrap in their own container behind nginx | Served from the API's container |
| Crawl modes (ADR-018) | Incremental (default) or full, chosen per crawl in the CLI, API and dashboard | No switch, only explained in the report |
| Secrets (ADR-019) | Empty in `.env.example`; the API generates them at start-up, so one command still starts everything | Placeholders with the API refusing to start: it breaks the one-command start |

Playwright drives the browser and Cheerio parses the HTML (the brief bans regex): both are the brief's own examples.

## 6. Fault tolerance and the scaling benchmark

**The shared rate limit** (ADR-005), measured with 8 fetchers and a limit of 4 a second: the shared bucket gave 3.80 requests a second (at most 4 in any second); each fetcher keeping its own gap gave 44.06 (24 in one second).

**The brief's failure scenarios** (`npm run prove:failures`, local test site, Nov 27; all passed in both runs):

| Scenario | Ended | Attempts |
|---|---|---|
| Timeout twice, then it works | completed | 3 |
| Times out every time | dead-letter queue | 4 |
| 429 with Retry-After: 3, twice | completed, after waits of about 3 s | 3 |
| Always 500 | dead-letter queue, the waits doubling with jitter | 4 |
| 503 five times, then an admin retry | dead-letter queue, then completed | 4, then 2 more |

**A worker killed mid-job** (scenario 1, §3): 4 worker containers, 60 slow test pages, one worker killed holding 4 jobs. Result: 60 admitted, 60 done, 0 failed, 60 rows for 60 distinct URLs; the killed jobs finished 51 to 52 s after the kill. Nothing lost, nothing saved twice (a second run with 2 workers and 40 pages: the same).

**A real outage** (Dec 2): the network went down mid-crawl and 308 Yale jobs used up their attempts. Each dead letter kept its URL and error; `npm run dlq -- retry --all` sent them back on Dec 3 and the crawl ended at 845 of 845.

**Tests and CI.** `npm run verify` runs five layers in order (unit, ui, integration against real Postgres, Redis and Chromium, smoke on a throwaway stack, e2e through the UI): 387 tests on Dec 4, 554 on Dec 11. No test touches the real data or a real site. CI runs the same on every push. `docs/testing.md` maps every line of the brief to its tests.

**The scaling benchmark** (`npm run bench`, Dec 3): the same 601 test pages (each answering after 900 ms) with 1, 2 and 4 workers, each configuration run twice.

| Workers | At the site's limit (one request per 200 ms): pages a minute | Speedup | Looser limit (20 ms): pages a minute | Speedup |
|---|---|---|---|---|
| 1 | 261 | 1.0× | 263 | 1.0× |
| 2 | 290 | 1.11× | 521 | 1.98× |
| 4 | 292 | 1.12× | 1,010 | 3.85× |

![Pages per minute and wall time for 1, 2 and 4 workers, at the configured and the looser rate limit](../benchmark/scaling.svg)

**Where the speedup stops: at the site's rate limit.** One worker already reaches 4.4 of the 5 requests a second the limit allows, so more workers add almost nothing: the shared bucket gives one site one request per gap however many workers ask. With a looser limit the same workers scale almost linearly. More workers help across several sites, not past one site's limit.

### Known limits and future work

- **Stanford sends searches to its login page under load.** The redirect check refuses that hop (no crawling behind logins), so 29 of its 45 pages were kept empty.
- **A job waiting for its site's token holds a worker slot,** so one site's backlog can slow the others. Future work: hand the job back to the queue while it waits.
- **The per-site browser setting misses silently** if one page of a static site needs JavaScript.
- **Not done:** pinned image digests and container memory limits; the autoscaling bonus; LAU, the next site to add.

## 7. Compliance: robots.txt, terms of service and rate limits

| Site | robots.txt | Terms of service | Gap between requests |
|---|---|---|---|
| AUB | Catalogue paths allowed; I skip every URL with a query string, stricter than its rules | No terms page found: robots.txt governs | 1 s |
| Stanford | None (404): all allowed; login and profile pages never followed | Read in full: no anti-scraping clause, but it restricts republishing (below) | 2 s, the site is slow |
| Yale | Only admin paths disallowed | No site-wide terms page found | 1 s |

- **robots.txt** is checked when a link is found and again right before its fetch; a longer `Crawl-delay` wins.
- **User-Agent with a contact:** `FtounyCourseCrawler/0.1 (+https://github.com/jihadftouny/distributed-web-scraper; contact: ftouny@outlook.com)`.
- **No logins, paywalls, CAPTCHAs or bot-detection bypass.** Redirects in the browser are checked on every hop, which is what kept Stanford's redirects to its login page from being followed (ADR-007, proven by a test).
- **Republishing.** Stanford's terms restrict republishing, so its instructors' names and emails are taken out of the export (my decision, Dec 4) and of the Phase 2 database dump (ADR-038). What is published is the public catalogue listing.
- **Sites rejected:** Coursera (its terms forbid scraping, although robots.txt allows it: robots.txt is not permission), Class Central and OER Commons (bot protection), courses.harvard.edu (behind a login), OpenLearn (unreachable from my machine).

---

## 8. Phase 2: scope, the track and the Phase 1 gaps

Phase 2 answers questions about courses with a citation to the page behind every claim, in two modes: **RAG** (search the chunks, then answer from them) and **GraphRAG** (the same, plus facts from a knowledge graph built from the chunks). **Not in scope:** new sites, model providers other than Gemini (§11), a per-question router (§16), languages other than English.

### 8.1 The track

**Track 1, GraphRAG (ADR-020):** a graph can follow prerequisite chains that plain search cannot. *Rejected: Track 2,* a lower ceiling; I kept it as the fallback.

### 8.2 The Phase 1 gaps: both fixed

- **One document per Yale course (ADR-021).** A Yale subject page was one document holding about 70 courses. I split the stored pages with no re-crawl: **2,712 course documents, 0 rejected**, so a changed course now versions alone. *Rejected:* one chunk per course inside page documents, which still versions the whole page.
- **Stanford re-crawled from Computer Science (Dec 10, ADR-037).** Phase 1's 107 Stanford courses held no CS course. Under load Stanford again redirected most searches to its login page, so 19 of its 38 CS results pages came back: **187 new CS courses** (294 in all), indexed and added to the graph for $0.31. *Rejected:* reporting the gap as not fixed.

## 9. Architecture, and one question from URL to cited answer

Phase 2 adds no container: model work is a second queue on the same stateless workers, and the vectors and the graph are tables in the same Postgres.

![Phase 2 adds no container: model jobs ride a second BullMQ queue on the same stateless workers, and the vectors and the graph live in the Postgres that already holds the pages, so one SQL query can join search, versions and graph](../diagrams/architecture-phase2.svg)

| Part | What it does | Decision |
|---|---|---|
| Model queue | Indexing, asking, extraction and judging as queued jobs; the API never calls a model. Phase 1's retries and dead-letter queue apply (Gemini answered 429 during the full index, and the queue retried). | Brief |
| pgvector in Postgres | Chunks with 1,536-number embeddings and an HNSW index, next to Phase 1's keyword index. *Rejected: Qdrant,* one more container and a second copy of every chunk to keep in step | ADR-023 |
| Graph tables | Nodes, edges and evidence: every node and edge links to its chunk, version, URL and supporting sentence | ADR-025 |
| API | `GET /search/hybrid` (keyword plus vector results with scores, a site filter), `POST /ask` (mode `rag` or `graph`; the answer with citations, and in graph mode the subgraph used), `GET /graph/nodes/:id/neighbors?depth=` | Brief |
| Ask and Graph pages | Ask: a question, RAG or GraphRAG, numbered citations that open the source page, a refusal badge, and in GraphRAG the subgraph used. Graph: find a node; a course shows what it requires and what it unlocks, 1 to 3 hops each way; clicking a line shows its sentence and source page | |

![One page from crawl to cited answer: a new version is re-chunked and re-embedded at once while its graph facts wait for a batch; a question is scoped, searched and answered only from numbered sources, and an answer with no valid citation becomes a refusal](../diagrams/ask-sequence.svg)

- **Re-indexing:** a new version is chunked and embedded at once, and search reads only the latest version, so the old chunks stop being retrieved. A cache by content hash means no unchanged text is embedded or extracted twice. In the graph, the old version's evidence is removed at once, edges no page supports any more are deleted, and its chunks are re-extracted in a half-price batch I send by hand (ADR-030). *Rejected:* re-extracting every new version automatically, which spends money on every re-crawl.
- **Retrieval:** the question is scoped to the universities it names (a site filter, ADR-026), then a hybrid search merges vector and keyword results (reciprocal rank fusion); a university the top results miss gets its 2 best chunks added. RAG re-ranks 20 candidates and keeps 8. GraphRAG finds the courses and names the question mentions, walks 2 hops with one `WITH RECURSIVE` query (prerequisite chains up to 4), and gives the model the facts, the chunks behind them and the 5 best search chunks (ADR-029). The walk reaches departments and topics but does not walk through them, since one department links to hundreds of courses (ADR-031).
- **The answer:** the model answers only from numbered sources; each citation gives the source URL and a short snippet. Citations to sources not retrieved are removed, a snippet not found in its source is replaced, and an answer left with no valid citation becomes the refusal ("The sources I found don't contain the answer to this question."). A question about two universities cites both sites. A partial answer is allowed when the sources hold part of it (ADR-026).

**The changed-page demo** (`npm run demo:changed-page`, in the video): crawl a copy of AUB's admissions page, ask its deadline ("December 20, 2026", cited from version 1), change the date, crawl again, ask again ("January 10, 2027", cited from version 2 only). 8 of 9 runs passed on Dec 10; the one failure was refused by the citation check.

## 10. Chunking: two settings compared

**Setting 1, the default (ADR-022):** one course is one chunk; other pages split on their headings, then into pieces of about 500 tokens with one or two sentences of overlap; tables stay whole as Markdown unless over 1,500 tokens (then split by rows, header repeated). Each chunk keeps its document ID, version, URL and heading path. **Setting 2:** the same with pieces of about 200 tokens. *Rejected: semantic chunking,* which would mostly find the boundaries the structure already gives.

Indexed on Dec 7: 3,509 documents, 8,053 chunks in setting 1 and 15,610 in setting 2, embedding estimated and measured at $0.43.

| The 30 questions, RAG, two runs each | Setting 1 (500 tokens) | Setting 2 (200 tokens) |
|---|---|---|
| Single fact (10) | 95%, 85% | 80%, 80% |
| Several universities (6) | 67%, 67% | 75%, 75% |
| Multi-hop (8) | 69%, 81% | 75%, 69% |
| Listing (2) | 100%, 100% | 100%, 100% |
| Unanswerable, refused (4) | 100%, 100% | 100%, 100% |
| **All (30)** | **83%, 83%** | **82%, 80%** |
| Recall@5 | 100%, 100% | 100%, 100% |
| Cost a question | $0.0026 | $0.0022 |

Overall a tie within run-to-run noise. Setting 1 wins single facts (a 200-token piece can lose the context around the answer); setting 2 wins questions across universities and is cheaper. **I kept setting 1:** single facts are the most common question, and the saving is a fraction of a cent.

## 11. Models, one alternative each, and the total cost

All models sit behind one interface, the provider chosen by a setting (ADR-024). Costs are sums of every logged call.

| Role | Model | Cost | Rejected alternative, and why |
|---|---|---|---|
| Embeddings | `gemini-embedding-001`, 1,536 dimensions | $0.44 | OpenAI embeddings, my fallback had Google had none |
| Answers | `gemini-3.5-flash-lite` | $1.98 | Local models: weaker, and a large download on a mobile data line |
| Building the graph | `gemini-3.5-flash-lite` with a response schema, through the Batch API | $5.74 | `gemini-3.1-flash-lite`: 45% cheaper, but 39% fewer program requirement edges (ADR-027) |
| Extraction tests | both of the above | $1.71 | (the measurements behind the row above) |
| Re-ranking (bonus 1) | `gemini-3.5-flash-lite` | $0.42 | A local re-ranking model: another service to run (ADR-035) |
| Judge | `gemini-3.8-flash` | $0.94 | Gemini 3.5 Flash: too close to the model it grades |
| Stanford re-crawl | the models above | $0.31 | |
| **Total** | | **$11.55** | under the $20 cap ($11.54 logged, plus $0.01 of early judge calls kept only in a result file) |

**The graph's cost decision:** extracting synchronously was projected at $24.40, over the cap, so I used the Batch API (the same request at half price): projected $11.61, measured **$4.44**. A question costs about $0.0026 in RAG and $0.0019 in GraphRAG, with median answers in 2.1 s and 1.5 s.

## 12. The ontology and the merge check

**Five node types and eight edge types** (`graph/ontology.md`, ADR-025), shaped by what each site has: AUB has programs and requirement lists, Yale has prerequisites and instructors, Stanford has courses.

| Node | Same entity when | Edges |
|---|---|---|
| Course | same university + same code | REQUIRES, CROSS_LISTED_AS (Course → Course) |
| Instructor (Yale only) | same university + same name without titles | TEACHES (→ Course), MEMBER_OF (→ Department) |
| Department | same university + same code | BELONGS_TO (Course →) |
| Program | same university + same name | OFFERED_BY (→ Department), PROGRAM_REQUIRES (→ Course) |
| Topic | same name, lower-cased | COVERS (Course →) |

*Rejected:* the brief's example ontology as is (no place for AUB's programs); instructors for Stanford (its terms restrict republishing); a fixed topic list (ADR-034).

**Extraction with provenance,** one queued job per chunk. Phase 1's fields give courses, departments and cross-listings without a model; the LLM adds prerequisites, program requirements and topics as JSON. Every item is checked against the ontology and must quote a sentence found word for word in its chunk; anything else is rejected and logged with its reason. I built a looser match for reworded sentences, measured it (77% against 76.5%, inside the noise) and switched it off, so every edge shows a sentence really on its page (ADR-033). **A failure found and fixed:** 65 of 6,457 batch replies (1%) were invalid JSON; a response schema on every request fixed all of them (ADR-028).

**Merges.** Yale's courses use four-digit codes while prerequisite text uses the old three, so a mention joins a course by its own "Formerly" line (certain) or by adding a 0 when that course exists (looser). Example: "CPSC 201" has no course, CPSC 2010 exists, so the mention joins CPSC 2010, logged in `kg_merges`. Names are normalized (titles dropped) and the original names kept as aliases.

| Merge check | Result |
|---|---|
| Merges | 142 (140 add-a-0, 2 "Formerly") |
| **Hand check of 20 add-a-0 merges** | **20 of 20 correct** |
| Checked against Yale's own text (all 142) | 4 confirmed, 0 contradicted |

**The graph:** 14,834 nodes and 32,448 edges, with 194,114 evidence rows.

## 13. Evaluation: RAG against GraphRAG

**30 questions** (`eval/questions.json`), each checked by hand against its pages: 10 single facts, 6 across two universities, 8 multi-hop, 2 listings, 4 unanswerable. `npm run eval` sends each to `POST /ask`. **Metrics:** Recall@5 (an expected page among the first 5 sources) and correctness graded by a judge model against the expected answer (right 1, partly right 0.5, wrong 0). **I hand-checked 10 of the judge's grades and agreed with all 10.** Every configuration ran at least twice.

| Category (n) | RAG, no re-ranking (2 runs) | RAG with re-ranking (4 runs) | GraphRAG (2 runs) |
|---|---|---|---|
| Single fact (10) | 80%, 80% | 95%, 95%, 75%, 95% | 75%, 65% |
| Several universities (6) | 67%, 67% | 67% in all 4 | 67%, 67% |
| Multi-hop (8) | 63%, 63% | 81%, 81%, 88%, 63% | 75%, 75% |
| Listing (2) | 100%, 100% | 50%, 100%, 100%, 50% | 100%, 100% |
| Unanswerable, refused (4) | 100%, 100% | 100% in all 4 | 100%, 100% |
| **All (30)** | **77%, 77%** | **mean 82.5%** | **mean 76.5%** |
| Recall@5 (26) | 96%, 96% | 100% in all 4 | 100%, 100% |

- **GraphRAG beats plain search on chains** (multi-hop 75% against 63%): the graph walks "CPSC 4370 needs CPSC 2230, which needs CPSC 2000 or 2010"; search finds chunks that look like the question, not the next step.
- **RAG wins single facts** (95% in three of four runs): the graph's facts take source slots from the one chunk that holds a plain fact.
- **Re-ranking closed the chain gap for RAG,** so RAG leads overall, by about two questions in 30: GraphRAG wins multi-hop against plain hybrid RAG, not against RAG with re-ranking (81% or more in three of four runs).
- **Neither mode invented an answer:** every unanswerable question was refused in every run.

## 14. Failure analysis

Every answer below "right" had a correct page in its top 5 sources: **the losses happen after retrieval.** No failed answer was a confident wrong one: they were partial answers or refusals.

**Failure 1: GraphRAG cannot name AUB's computer science chair (q05).** Expected: Shady Elbassuoni. GraphRAG refused in both runs; RAG with re-ranking answered it. *Root cause:* my ontology has no "chair" relation, and the graph's facts crowd out the one chunk that names the chair. *Mitigation:* re-ranking in GraphRAG fixed q05 but cut its multi-hop from 81% and 75% to 63% and 63%, so it stays off there (ADR-035); the next step is a router (§16).

**Failure 2: RAG stops after the first prerequisite (q18).** "Which chain of courses leads to Yale's CPSC 4370?" Expected: CPSC 2230, then CPSC 2000 or 2010, then CPSC 100 or 112. RAG answered only CPSC 2230. *Root cause:* the second step's chunk shares no words with the question, so it never ranks. GraphRAG answered right in both runs from the REQUIRES path. On the way I fixed a walk bug where a popular course's many links filled the cap before the second hop.

**Failure 3: half the list across universities (q13).** "What degrees and minors in computer science do AUB and Yale offer?" RAG missed several AUB minors. *Root cause:* AUB's list spans seven chunks, one per heading, more than 8 sources leave for each of two universities. *Mitigation (not built):* pass all chunks under one heading together; more sources (12) did not help and cost 30% more (ADR-032).

## 15. The bonuses, with their measured effect

My rule: a switch that doesn't improve the results is not kept. Each was measured on two runs against the two runs before it.

| Bonus | Measured | Kept? |
|---|---|---|
| **1. Re-ranking with Gemini** (ADR-035) | RAG 83% and 87% against 77% and 77%; GraphRAG down from 80% and 78% to 78% and 73% | **RAG only** |
| **2. Phase 1's links as edges** (ADR-036): 710 Page nodes, 13,420 LINKS_TO edges | GraphRAG 72% and 77% against 80% and 78% | Built, **off** |

## 16. Limitations and future work

- **Stanford holds half of its CS courses** (187 of 377): the rest of its results pages redirected to its login page. Future work: crawl them one at a time at a quiet hour.
- **The graph cannot hold "or permission of the instructor",** since a REQUIRES edge needs a course at its end.
- **A router per question** (ADR-032): simulated from the real runs, a perfect router scores 84% against 81% for RAG alone. A real router would land lower, within one run's noise, so it is the next step, not built.
- **Backup model providers** (OpenAI, DeepSeek) behind the same interface: not built.

## 17. Reproducibility, the video, and where the rest lives

**Run conditions.** One laptop, Docker Compose. Settings in use: chunking setting 1, 8 sources, re-ranking in RAG only, exact quotes, link edges off. `npm run verify` passed 554 tests on Dec 11. **Commands, in order** (details in `docs/usage.md`): `npm run split-courses -- --site yale`, `npm run index`, `npm run graph -- batch-plan / batch-submit / batch-poll / batch-write`, `npm run eval -- --mode rag` and `--mode graph`, `npm run demo:changed-page`.

**The video** (10:41): [`docs/video/phase2-video.mp4`](../video/phase2-video.mp4) in this repository (Git LFS: run `git lfs install` once before cloning, or download it from its page on GitHub). It shows, in order: the Phase 1 base, the architecture, chunking and models, retrieval, the graph and the Graph page (6:12), a single-fact question (7:00), two universities (7:19), multi-hop in both modes (7:39), an unanswerable question refused (8:13), a changed page updating its answer live (8:27), and the evaluation results (9:11).

**Where the rest lives.** Prompts: `src/rag/prompts.ts`, `src/graph/prompts.ts`, `src/rag/rerank.ts`. Questions and every run's results: `eval/questions.json`, `eval/results/`. The ontology: `graph/ontology.md`. Decisions: `docs/decisions.md`.

**The database dump** with the index and the graph: [`docs/dump/scraper.dump`](../dump/scraper.dump) (160 MB, Postgres custom format, Git LFS; ADR-038). Restore: `docker compose exec -T db createdb -U postgres scraper_restored`, then `docker compose exec -T db pg_restore -U postgres --no-owner -d scraper_restored < docs/dump/scraper.dump`, and point `DATABASE_URL` at it. `npm run dump` makes it, taking Stanford's instructors' names and emails out of a copy of the database first (§7).
