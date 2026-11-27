# Report notes — Phase 1 Distributed Web Scraper

Working notes for the report (15 pts). Sections follow the brief's required structure. Entries are written as decisions happen, in Jihad's words where possible; M9 assembles the PDF from this file. This file moves into the project repo as `docs/report-notes.md` at M0.

Status markers: ✅ decided · 🟡 pending verification in M0 · ⬜ not started.

## 1. Theme and the three sites

✅ **Theme: "How AI/CS is taught"** — two classes of sites:

- **The Lebanese class:** AUB (core), LAU (stretch extension).
- **The world-university class:** Stanford, Yale. (Originally OpenLearn and courses.harvard.edu; both failed verification, see "Why these replacements" below and §7.)

**Why:** Jihad teaches AI and writes AI curricula (AUB, Microsoft, G42, ZAKA, IOAI Team Lebanon). A dataset of how AI/CS is taught — from Lebanese universities to open online platforms — doubles as competitive intelligence for his own curriculum work, and the two-class structure enables cross-site questions in Phase 2 that a single-class theme cannot ask ("what AI diplomas exist in Lebanon vs online", "how do syllabi differ between a Lebanese university and an open platform"). He teaches at AUB, so he can sanity-check the extracted data against ground truth.

**The sites (final, Nov 24): three core + one planned extension.** Scope was debated openly: five sites (incl. USJ) → USJ dropped (French-language catalog; Jihad doesn't speak French, so he cannot sanity-check the extracted data) → LAU deferred to a stretch extension after the core is done. Result: the three required technical slots are covered by the core sites, and LAU is added at the end as a live demonstration that "add a site = config + selectors" is true.

| Slot | Site | Requirement it fills | Status |
|---|---|---|---|
| A | AUB catalog | Mostly static HTML | ✅ locked + verified: reachable, server-rendered (86KB raw HTML with real catalog content), robots allows page paths. Note: `Disallow: /*?*/` → crawler must never fetch query-string URLs on AUB |
| B | Stanford ExploreCourses (`explorecourses.stanford.edu`) | JS-rendered content | ✅ locked + verified: search returns a 796-byte JS shell with zero results in raw HTML; reachable. No robots.txt (404) → all paths allowed by convention |
| C | Yale catalog (`catalog.yale.edu`, CourseLeaf) | Pagination, 500+ pages | ✅ locked + verified: reachable, robots clean (only admin/internal paths disallowed), thousands of server-rendered course pages; CourseLeaf pagination (`content.php?catoid=…&pageno=…`) mapped at crawl time |
| ext | LAU catalog | Extension site, Lebanese class — added only after the core is complete | 🟡 robots/ToS checked when the extension starts |

**Why these replacements:** courses.harvard.edu failed verification (TLS serves a `my.harvard.edu` cert → auth-gated app, banned by the brief) and OpenLearn is unreachable from Jihad's machine (network-level block) — see §7. Stanford and Yale keep the two-class theme intact and arguably sharpen it: Lebanese universities vs world universities.

**Why AUB anchors the Lebanese class:** English-language catalog (see the English-only decision below), Jihad teaches there and can verify the data, public server-rendered pages.

✅ **Diplomas/certificates are a slice, not the spine.** A `credential_type` field (degree course / professional diploma / certificate / short course) plus continuing-education pages (e.g., AUB continuing education, Saylor certificates). Bootcamp-only sites (ZAKA, SE Factory) are tens of pages — they cannot fill slot C's 500+ pages, so diplomas enter as a data dimension, not as standalone sites.

✅ **English only.** All crawled content, the report, and the video are English. Why: keeps Phase 1 parsing deterministic (no language-detection step), keeps documents comparable across sites, matches the course's working language. Consequence: USJ is out entirely (French-language catalog, and Jihad doesn't speak French — data he can't sanity-check is data he shouldn't ship).

## 2. Architecture diagram and URL-life flowchart

⬜ Draw after M3 (queue + workers exist). Containers: api, worker (scalable), Postgres, Redis, test-server. Flowchart: seed URL → dedupe/seen-set → robots check → rate-limit token → fetch (static or Playwright per site config) → raw store → clean → validate → version → links.

## 3. Sequence diagram: worker crash and recovery

⬜ Draw after M4. Scenario: worker killed mid-job (docker kill) → queue visibility timeout → job redelivered → idempotent write → no loss, no duplicate.

## 4. Data model, including versioning

⬜ After M5. Tables: pages_raw, documents, document_versions, links, crawls, dlq_jobs, users. Versioning: content-hash + ETag/Last-Modified change detection; new version on change; removed flag, never delete.

## 5. Technology choices, with rejected alternatives

Decisions land here as they are made (each also gets a `docs/decisions.md` entry in the repo):

- **Language:** ⬜ M0 decision conversation — Node/TypeScript (recommended) vs Python.
- **Queue:** ⬜ M3 — BullMQ vs RabbitMQ.
- **Database:** ⬜ M5 — Postgres (relational + JSONB + tsvector FTS) vs SQLite+separate search.
- **Rate limiter:** ⬜ M2 — Redis Lua token bucket vs per-worker delay (the wrong answer; document why it fails the 8-workers-1-req/s test).

## 6. Fault tolerance and scaling benchmark

⬜ After M4 (failure scenarios) and M8 (1/2/4-worker benchmark, chart, plateau explanation).

## 7. Compliance: robots.txt, ToS, rate limits per site

✅ **Coursera — evaluated and rejected (Nov 24).** Coursera's robots.txt *allows* course pages (`/courses` pagination pages 1–5 explicitly allowed, only `-perf`/`-noperf` variants disallowed). But its Terms of Use (effective Jan 1, 2026) state users are not allowed to "visit or use our Services for any form of content, data, or text scraping (including but not limited to screen scraping, web harvesting, or web data extracting) through manual, mechanical, or automated means including by the use of bots". The brief: "if the terms forbid crawling, pick another site." **Lesson for the report: robots.txt permitting ≠ permission — ToS is the other half of compliance, and both must be checked.** Sources: coursera.org/robots.txt, coursera.org/about/terms.

✅ **Class Central — rejected (Nov 24).** robots.txt fetch returned HTTP 403 (bot protection). The brief bans bypassing bot detection.

🟡 **Verification pass 1 (Nov 24, run from Jihad's machine — the environment the crawler will actually run in):**
- **AUB: PASS.** Reachable, server-rendered, robots allows page paths. `Disallow: /*?*/` → no query-string URLs (URL normalization must drop/refuse them for AUB). Local quirk: Windows curl needs `--ssl-no-revoke` (CRL server unreachable) — check Node fetch behavior in M1.
- **courses.harvard.edu: FAIL.** TLS handshake serves a cert for `my.harvard.edu` (Amazon-issued) → the hostname fronts an auth-gated app; the brief bans crawling behind logins. Out.
- **OpenLearn: FAIL.** TCP connect to 443 fails repeatedly from Jihad's machine while external fetch services reach it fine → network-level block (ISP or OU firewall). A crawler that can't reach its site isn't a crawler. Out.
- **MIT OCW:** reachable, robots `Allow: /` + sitemap. Course *pages* static, but `/search/` listing is a verified JS shell → candidate for slot B, not C.
- **Stanford ExploreCourses:** reachable; homepage server-rendered but `/search?q=…` returns a 796-byte JS shell → candidate for slot B. robots.txt check pending.
- **Yale catalog:** reachable, robots clean (admin paths only disallowed), CourseLeaf with thousands of course pages → candidate for slot C.
- **OER Commons: FAIL.** robots.txt returns 403 (bot protection) → out per the brief.
- **Lesson for the report:** verify reachability, robots and rendering *from the machine that will run the crawler*, before writing any code. Two of three original picks failed for reasons no amount of code would fix. The environment is part of the system.

**Verification pass 2 (Nov 24) — final three sites locked:**
- **Stanford ExploreCourses:** no robots.txt (404) → all paths allowed by convention. ToS (stanford.edu/site/terms.html) read in full: no anti-scraping clause; the relevant clause restricts *republishing* ("may not copy, reproduce, retransmit, distribute, publish") — we store extracted facts (titles, codes, schedules) for a private educational tool, we don't republish content. Personal, non-commercial use fits the assignment.
- **Yale catalog:** robots clean. No site-wide ToS page found (`yale.edu/terms` returns empty) → robots.txt is the governing document, and it only disallows admin/internal paths.
- **AUB:** no ToS page found at `aub.edu.lb/terms` → robots.txt governs; path-based catalog pages allowed.
- Environment ready: Docker 29.4.2 + Compose v5.1.3 present; gh personal profile (`jihadftouny`) authenticated with repo+workflow scopes.

**Rate limits + User-Agent (to finalize in M1 config):** descriptive UA with contact (`FtounyCourseCrawler/0.1 (+repo URL; contact: ftouny@outlook.com)`); default 1 req/s per domain, per-site overrides in config. LAU's checks run when the extension starts.
