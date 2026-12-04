# Sample data export

Made on 2026-12-04 with `npm run export`, from the database the crawls filled. 905 cleaned documents in all.

| Site | File | Documents | Blocks | Tables | Links | Size |
|---|---|---|---|---|---|---|
| aub | `aub.jsonl` | 200 | 4863 | 437 | 32187 | 4.9 MB |
| stanford | `stanford.jsonl` | 107 | 653 | 0 | 208 | 0.3 MB |
| yale | `yale.jsonl` | 598 | 20152 | 112 | 44836 | 11.3 MB |

Instructors' names are removed from `stanford.jsonl` at export (the "Instructors:" paragraphs, the names in each schedule line, the links to instructor pages, and names and email addresses in descriptions and notes), because Stanford's terms restrict republishing. `contentHash` is still the hash of the stored document, so it won't match the redacted text.

## One line, one document

Each line of a `.jsonl` file is one cleaned document at its latest version:

- `id`: the API's document id (`GET /documents/:id`): base64url of the site and the document key. `site` and `documentKey` give the same two in clear.
- `documentKey`: the page's URL (AUB, Yale), or the course code (Stanford: one course is one document, ADR-010).
- `version`, `url` (the page it was read from), `title`, `courseCode` (Stanford only), `contentHash` (SHA-256 of the cleaned title and blocks), `removed`, `crawledAt`.
- `blocks`: the content in page order: `heading` (with its `level`), `paragraph`, `list` (one item per line), `table` (`header` and `rows` of cells; `text` is the same table as lines).
- `links`: every link in it, in scope or not: `targetUrl` and `text`.

## A document with several versions

`several-versions.json`: `http://testserver:4100/copies/aub-admissions/mx79da7q` on site `testsite`, with all 3 versions, oldest first (each with its blocks and links).

**What it is:** a copy of a real AUB page, the undergraduate admissions page of the AUB catalogue 2026-27 (https://www.aub.edu/registrar/catalogue2026-27/ug/pages/admissions.aspx), as downloaded on December 2, 2026. It was served by the local test site (`testsite`, at the test server's address), not by aub.edu, and is labelled as a copy in its title and its first paragraph. Its text is AUB's (the copy keeps only the page's content, and its links still point to aub.edu); the edits below were made on the test server.

**How it got its versions:** the real catalogs didn't change between our crawls, and the brief allows serving a copy of a page locally and editing it between crawls. `npm run prove:aub-copy` crawled it three times through the queue and the workers, like any other page, and edited it on the test server (`/__replace`) between crawls: before crawl 2, one deadline in its table changed (the regular admission deadline for the fall term of 2027-28, December 20, 2026, became January 10, 2027); before crawl 3, a paragraph was added under that table. Each crawl found new content (a new hash), so each made a new version, with its blocks (the table included) and its links.

| Version | Crawled at | Hash | Blocks | What changed (from the version before) |
|---|---|---|---|---|
| 1 | 2026-12-03T07:53:46.985Z | `c388caffa778` | 212 | first version: 212 blocks (2 tables), 31 links |
| 2 | 2026-12-03T07:53:47.441Z | `e248486c4427` | 212 | table changed: row "Fall term of academic year 2027-28 \| December 20, 2026" now "Fall term of academic year 2027-28 \| January 10, 2027" |
| 3 | 2026-12-03T07:53:47.759Z | `0e9293d2ae8d` | 213 | paragraph added: "Applications for the fall term of academic year 2027-28 received after the deadline are considered only if places remain in the program." |
