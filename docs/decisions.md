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

**TODO — Jihad writes this section.** Answer briefly:
1. Why this language *for this project* (not in general)?
2. What's the strongest argument for the alternative (Python), and why does it still lose?
3. What does Node's concurrency model give a crawler specifically?
4. If Phase 2's RAG side wants Python, what's the plan?

## Decision

TypeScript on Node.js 22.

## Alternatives considered (and why rejected)

Python (asyncio + BeautifulSoup + Celery): **TODO — Jihad writes this.**

## Consequences

**TODO — Jihad writes this** (e.g., what this makes easier, what it makes harder, what we must watch out for — like CPU-bound parsing blocking the event loop).
