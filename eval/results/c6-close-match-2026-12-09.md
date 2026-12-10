# C6: exact quote vs close match for the supporting sentence (Dec 9, 2026)

Zero model cost: read only from `kg_rejections` (reason `span is not in the chunk`) joined to `chunks`. No model was called, nothing was written to the database.

## The rule tested

Today (`src/graph/extract.ts`, `validateExtraction`): the span must be in the chunk word for word, after lowercasing and collapsing spaces.

Close match, as measured here: lowercase both texts, turn "..." and every character that isn't a letter or digit into a space, split into words. Split the chunk into sentences (at line breaks and after `. ! ? ; :`). **The span passes when at least 80% of its words (repeats counted) appear in one sentence of the chunk.** That best sentence is the "closest real sentence" below.

## The count

| | Count |
|---|---|
| Logged sentence-mismatch rejections (all from the Dec 8 full run, model gemini-3.5-flash-lite) | 1,955 (1,162 nodes, 793 edges) |
| **Would pass the close-match rule** | **1,617 (83%)**: 1,123 nodes, 494 edges |
| Of which every word of the span is in one sentence | 1,424 |
| 90 to 99% of the words | 51 |
| 80 to 89% of the words | 142 |
| Still rejected: 50 to 79% | 323 |
| Still rejected: under 50% | 15 |
| Spans with "..." in them (the model joined pieces) | 475 |

By span length (passes / total): 1 to 2 words 862 / 878, 3 to 5 words 270 / 300, 6 or more words 485 / 777.

What this shows: most rejections are not reworded sentences. Over half the passes are short course codes the model expanded from a shorthand list ("ENGL 205, 207, and 209" gave "ENGL 207"), or table rows where the pipes broke the exact match. The reworded-sentence case is mostly in the 6+ words group, where 485 of 777 would pass.

Note: the brief mentioned about 245 reworded-sentence rejections on Dec 8; the table holds 1,955 for the full run. The 245 figure isn't reproduced here: it was the eval subset's count from the Dec 8 subset extraction (336 chunks; `docs/report-notes.md`, "Rejected and logged: 412 items"), not the full graph's.

A looser rule (80% of the span's words anywhere in the chunk, not in one sentence) would pass 1,950 of 1,955: too loose to mean anything, so it wasn't used.

## 10 random would-pass examples

A seeded random draw from the 1,617 passes (seed `c6-`, stable on rerun).

| # | Item | Model's sentence | Closest real sentence in the chunk | Words matched | Fact still true? |
|---|---|---|---|---|---|
| 1 | Topic node "modernist art" (Yale ENGL courses) | modernist art | "...shaped modernist literature and art, even as modernist designers tried to change people's experience of daily surroundings." | 100% | Yes (a topic of the course, weakly worded) |
| 2 | English Literature PROGRAM_REQUIRES ENGL 207, elective (AUB FAS) | ENGL 207 | "English Literature: A minimum grade of C+ in ENGL 203, 204, and one of ENGL 205, 207, and 209 (formerly 201)." | 100% | Yes (one of three to choose) |
| 3 | Course node MATH 306 (AUB Mathematics) | MATH 306 | "MATH 211, 220, 223, ... 281, 306, 351 ..." | 100% | Yes |
| 4 | Course node ARCH 243, Building Construction II (AUB Architecture) | ARCH 243 Building Construction II 3 | "\| ARCH 243 \| Building Construction II \| 3 \|" | 100% | Yes (a table row) |
| 5 | Course node BIOL 1020 (Yale Geology) | BIOL 1020 | "biology (BIOL 1010 and 1020) or physics (PHYS 1700, 1710;" | 100% | Yes |
| 6 | English Literature PROGRAM_REQUIRES ENGL 209, elective (AUB FAS) | ENGL 209 | same sentence as #2 | 100% | Yes |
| 7 | Course node MATH 274 (AUB Mathematics) | MATH 274 | same list as #3 | 100% | Yes |
| 8 | Course node STAT 235 (AUB Mathematics) | STAT 235 | "STAT 231, 233, 234, 235, 239 and at least one of 237 or 238 Required computer sciences courses (6):" | 100% | Yes |
| 9 | Course node PHYS 1710 (Yale Geology) | PHYS 1710 | "PHYS 1700, 1710, or PHYS 1800, 1810, or PHYS 2000, 2010" | 100% | Yes |
| 10 | AMTH 3610 REQUIRES S&DS 2380, kind required (Yale AMTH) | probability and statistics (e.g. S&DS 1060, S&DS 2200, S&DS 2380, S&DS 2410, or concurrently with S&DS 2420)... is required. | "S&DS 1060, S&DS 2200, S&DS 2380, S&DS 2410, or concurrently with S&DS 2420), linear algebra (e.g." | 80% | No, as stated: S&DS 2380 is one example of the statistics background, not a required course |

**9 of 10 looked true; 1 overstated** (a "required" edge to one of several example courses). The draw follows the mix of passes, so 9 of the 10 are short code spans; the one long reworded sentence in the draw is the one that went wrong.

How it was run: a read-only script (`c6-close-match.ts`, kept outside the repo) with the repo's logger; run log lines: `rejections read rows=1955`, `scored pass=1617`.
