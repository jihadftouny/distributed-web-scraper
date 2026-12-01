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
  run and learn, and the deadline is close.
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
