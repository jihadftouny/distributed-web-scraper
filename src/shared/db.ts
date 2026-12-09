import pg from "pg";

import { createLogger } from "./logger.js";

const log = createLogger("db");

export type Pool = pg.Pool;

export function createPool(connectionString: string): Pool {
  return new pg.Pool({ connectionString, max: 5 });
}

/**
 * Schema changes, in order. Applied ones are recorded in schema_migrations and
 * never run again. To change the schema, ADD a migration; never edit one that
 * has already run somewhere.
 *
 * Kept in TypeScript (not .sql files) so they compile into dist/ and reach the
 * Docker image with no extra copy step.
 */
export const MIGRATIONS: ReadonlyArray<{ id: string; sql: string }> = [
  {
    id: "001_pages_raw",
    sql: `
      CREATE TABLE pages_raw (
        id            BIGSERIAL   PRIMARY KEY,
        url           TEXT        NOT NULL UNIQUE,  -- normalized URL; UNIQUE makes a second save update, not duplicate
        site          TEXT        NOT NULL,
        final_url     TEXT        NOT NULL,         -- where redirects ended
        status_code   INTEGER     NOT NULL,
        content_type  TEXT,
        etag          TEXT,                         -- kept for M5: skip unchanged pages on a re-crawl
        last_modified TEXT,
        html          TEXT        NOT NULL,
        bytes         INTEGER     NOT NULL,
        render_mode   TEXT        NOT NULL CHECK (render_mode IN ('static', 'browser')),
        fetched_at    TIMESTAMPTZ NOT NULL,
        duration_ms   INTEGER     NOT NULL
      );
    `,
  },
  {
    // ADR-008: one table of versions. Each row is the whole document at one
    // moment; rows are only ever added, never changed or deleted.
    id: "002_versions",
    sql: `
      CREATE TABLE versions (
        id            BIGSERIAL   PRIMARY KEY,
        site          TEXT        NOT NULL,
        document_key  TEXT        NOT NULL,  -- who the document is: its URL; a Stanford course: its course code (ADR-010)
        version       INTEGER     NOT NULL CHECK (version >= 1),
        url           TEXT        NOT NULL,  -- the page it was read from (a Stanford course: the results page it was on)
        title         TEXT        NOT NULL,
        content_hash  TEXT,                  -- SHA-256 of the cleaned content (title + blocks); none on a removed marker
        removed       BOOLEAN     NOT NULL DEFAULT false,  -- the site answered 404 or 410 (ADR-008)
        course_code   TEXT,                  -- site-specific field: Stanford's course code
        crawled_at    TIMESTAMPTZ NOT NULL,
        -- The database's own guard behind the save path's lock: one row per
        -- version number. Its index (site, document_key, version) also serves
        -- "the latest version of this document" (the highest version number).
        UNIQUE (site, document_key, version),
        CHECK (removed OR content_hash IS NOT NULL)
      );
    `,
  },
  {
    // ADR-009: one row per block, in page order. Tables (the extra content
    // type) keep a header row and rows of cells as text arrays.
    id: "003_blocks",
    sql: `
      CREATE TABLE blocks (
        id            BIGSERIAL PRIMARY KEY,
        version_id    BIGINT    NOT NULL REFERENCES versions (id),
        position      INTEGER   NOT NULL CHECK (position >= 0),
        type          TEXT      NOT NULL CHECK (type IN ('heading', 'paragraph', 'list', 'table')),
        heading_level SMALLINT  CHECK (heading_level BETWEEN 1 AND 6),
        text          TEXT      NOT NULL,  -- a list: one item per line; a table: one row per line, cells joined by " | "
        table_header  TEXT[],              -- a table's header row (empty when it has none)
        table_rows    TEXT[][],            -- a table's body: rows of cells, padded to the same width
        -- Postgres doesn't index a foreign key by itself. This index starts
        -- with version_id, so it is the foreign key's index too: "every block
        -- of this version, in order" is one index scan.
        UNIQUE (version_id, position),
        CHECK ((type = 'heading') = (heading_level IS NOT NULL)),
        CHECK ((type = 'table') = (table_header IS NOT NULL AND table_rows IS NOT NULL))
      );
    `,
  },
  {
    // ADR-009: every link of every version, in scope or not.
    id: "004_links",
    sql: `
      CREATE TABLE links (
        id          BIGSERIAL PRIMARY KEY,
        version_id  BIGINT    NOT NULL REFERENCES versions (id),
        position    INTEGER   NOT NULL CHECK (position >= 0),
        target_url  TEXT      NOT NULL,
        link_text   TEXT      NOT NULL,
        UNIQUE (version_id, position)  -- also the foreign key's index (version_id first)
      );
      -- "Which pages link to this one" is one query on this index.
      CREATE INDEX links_target_url_idx ON links (target_url);
    `,
  },
  {
    // ADR-010: a document that fails validation is not saved; the rejection is.
    id: "005_rejections",
    sql: `
      CREATE TABLE rejections (
        id            BIGSERIAL   PRIMARY KEY,
        site          TEXT        NOT NULL,
        url           TEXT        NOT NULL,
        document_key  TEXT        NOT NULL,  -- what the document would have been called ('' when that was the problem)
        reason        TEXT        NOT NULL,
        content_hash  TEXT        NOT NULL,  -- of the rejected content
        rejected_at   TIMESTAMPTZ NOT NULL,
        -- Safe to repeat (ADR-004): the same content rejected again (a job that
        -- runs twice, or a re-crawl) updates its row instead of adding one.
        UNIQUE (site, url, content_hash)
      );
    `,
  },
  {
    // ADR-012: keyword search. Each version's words, by the English rules
    // (stemmed, stop words dropped): the title's with weight A, the blocks'
    // text with weight B, so a match in the title ranks higher. The save path
    // fills the column when it writes the version (the blocks live in their
    // own table, so it can't be a generated column); a removed marker has no
    // content and no vector. The GIN index maps each word to the versions
    // that hold it: a search reads the index, never every row. The UPDATE
    // fills the versions saved before this migration, once.
    id: "006_search",
    sql: `
      ALTER TABLE versions ADD COLUMN search_vector tsvector;
      UPDATE versions v
         SET search_vector =
               setweight(to_tsvector('english', v.title), 'A')
            || setweight(to_tsvector('english', coalesce(
                 (SELECT string_agg(b.text, E'\\n' ORDER BY b.position) FROM blocks b WHERE b.version_id = v.id), '')), 'B')
       WHERE NOT v.removed;
      CREATE INDEX versions_search_idx ON versions USING GIN (search_vector);
    `,
  },
  {
    // Phase 2, Part A (ADR-022, ADR-023, ADR-024).
    // - chunks: the pieces of one version a question is answered from, for
    //   one chunking setting (1: 500-token pieces, 2: 200-token pieces). Each
    //   keeps its version (so its document, version and URL) and its heading
    //   path. Its words are indexed with the same English rules as Phase 1's
    //   keyword search (ADR-012), so hybrid retrieval can rank chunks by words.
    // - embeddings: one vector per (model, text hash). The hash is the cache
    //   (the brief: unchanged content is never embedded twice): a chunk whose
    //   text was embedded before, in any version or setting, reuses it.
    //   1,536 numbers: under pgvector's 2,000 limit for an index (ADR-024).
    // - model_calls: every paid call, its tokens and its cost, so the report
    //   gives the real total of indexing.
    id: "007_rag",
    sql: `
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE chunks (
        id            BIGSERIAL PRIMARY KEY,
        version_id    BIGINT    NOT NULL REFERENCES versions (id),
        setting       SMALLINT  NOT NULL CHECK (setting IN (1, 2)),
        position      INTEGER   NOT NULL CHECK (position >= 0),
        heading_path  TEXT[]    NOT NULL,
        text          TEXT      NOT NULL,
        token_count   INTEGER   NOT NULL,
        content_hash  TEXT      NOT NULL,  -- SHA-256 of text: the embedding cache's key
        search_vector tsvector  GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
        UNIQUE (version_id, setting, position)
      );
      CREATE INDEX chunks_search_idx ON chunks USING GIN (search_vector);
      CREATE INDEX chunks_hash_idx ON chunks (content_hash);
      CREATE TABLE embeddings (
        model         TEXT        NOT NULL,
        content_hash  TEXT        NOT NULL,
        embedding     vector(1536) NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (model, content_hash)
      );
      CREATE INDEX embeddings_hnsw_idx ON embeddings USING hnsw (embedding vector_cosine_ops);
      CREATE TABLE model_calls (
        id            BIGSERIAL   PRIMARY KEY,
        at            TIMESTAMPTZ NOT NULL DEFAULT now(),
        purpose       TEXT        NOT NULL,  -- 'index', 'ask', 'estimate'...
        provider      TEXT        NOT NULL,
        model         TEXT        NOT NULL,
        kind          TEXT        NOT NULL CHECK (kind IN ('embed', 'generate')),
        items         INTEGER     NOT NULL,
        input_tokens  INTEGER     NOT NULL,
        output_tokens INTEGER     NOT NULL,
        tokens_estimated BOOLEAN  NOT NULL,  -- true when the provider sent no count (Gemini's batch embedding)
        cost_usd      NUMERIC(12, 6) NOT NULL,
        duration_ms   INTEGER     NOT NULL
      );
    `,
  },
  {
    // "Is this version the one to index?" (rag/current.ts) asks whether a
    // page's courses are documents of their own (ADR-021): a lookup by site
    // and URL, which this index answers without reading every version.
    id: "008_versions_site_url",
    sql: `CREATE INDEX versions_site_url_idx ON versions (site, url);`,
  },
  {
    // Phase 2, Part C, Track 1 (ADR-020, ADR-025; graph/ontology.md): the
    // knowledge graph in plain Postgres tables, the brief's layout.
    // - kg_node: one entity; (type, key) is its identity (the ontology's
    //   "same entity when" rules give the key, e.g. 'yale:CPSC3700').
    // - kg_alias: every name the entity was found under, the original forms.
    // - kg_edge: one relation; the same edge found on many chunks is one row
    //   with many pieces of evidence.
    // - kg_evidence: the provenance of each node and edge: the chunk, the
    //   document version, the source URL and the supporting text. A page's new
    //   version deletes its old evidence; an edge left with none is deleted.
    // - kg_extractions: the extraction cache (the brief: unchanged content is
    //   never extracted twice), by text hash, model and prompt version.
    // - kg_rejections: every node or edge the validator refused, with why.
    // - kg_merges: the identity rules that joined two keys (Yale's "Formerly"
    //   numbers, the add-a-0 rule, titles removed from a name), certain or
    //   loose; the loose ones are the hand check's sample.
    id: "009_graph",
    sql: `
      CREATE TABLE kg_node (
        id      BIGSERIAL PRIMARY KEY,
        type    TEXT  NOT NULL CHECK (type IN ('Course', 'Instructor', 'Department', 'Program', 'Topic')),
        key     TEXT  NOT NULL,
        name    TEXT  NOT NULL,
        props   JSONB NOT NULL DEFAULT '{}',
        UNIQUE (type, key)
      );
      CREATE TABLE kg_alias (
        node_id BIGINT NOT NULL REFERENCES kg_node (id) ON DELETE CASCADE,
        alias   TEXT   NOT NULL,
        PRIMARY KEY (node_id, alias)
      );
      CREATE INDEX kg_alias_lower_idx ON kg_alias (lower(alias));
      CREATE TABLE kg_edge (
        id      BIGSERIAL PRIMARY KEY,
        type    TEXT   NOT NULL CHECK (type IN ('REQUIRES', 'CROSS_LISTED_AS', 'TEACHES', 'BELONGS_TO', 'MEMBER_OF', 'COVERS', 'PROGRAM_REQUIRES', 'OFFERED_BY')),
        src_id  BIGINT NOT NULL REFERENCES kg_node (id) ON DELETE CASCADE,
        dst_id  BIGINT NOT NULL REFERENCES kg_node (id) ON DELETE CASCADE,
        props   JSONB  NOT NULL DEFAULT '{}',
        UNIQUE (type, src_id, dst_id, props)
      );
      CREATE INDEX kg_edge_src_idx ON kg_edge (src_id, type);
      CREATE INDEX kg_edge_dst_idx ON kg_edge (dst_id, type);
      CREATE TABLE kg_evidence (
        id               BIGSERIAL PRIMARY KEY,
        node_id          BIGINT REFERENCES kg_node (id) ON DELETE CASCADE,
        edge_id          BIGINT REFERENCES kg_edge (id) ON DELETE CASCADE,
        site             TEXT   NOT NULL,
        document_key     TEXT   NOT NULL,
        document_version INTEGER NOT NULL,
        version_id       BIGINT NOT NULL REFERENCES versions (id) ON DELETE CASCADE,
        chunk_id         BIGINT NOT NULL REFERENCES chunks (id) ON DELETE CASCADE,
        source_url       TEXT   NOT NULL,
        span             TEXT   NOT NULL,
        method           TEXT   NOT NULL CHECK (method IN ('selector', 'llm')),
        CHECK ((node_id IS NULL) <> (edge_id IS NULL))
      );
      CREATE INDEX kg_evidence_node_idx ON kg_evidence (node_id);
      CREATE INDEX kg_evidence_edge_idx ON kg_evidence (edge_id);
      CREATE INDEX kg_evidence_chunk_idx ON kg_evidence (chunk_id);
      CREATE INDEX kg_evidence_document_idx ON kg_evidence (site, document_key, document_version);
      CREATE TABLE kg_extractions (
        content_hash   TEXT        NOT NULL,
        model          TEXT        NOT NULL,
        prompt_version INTEGER     NOT NULL,
        result         JSONB       NOT NULL,  -- the validated nodes and edges
        rejected       INTEGER     NOT NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (content_hash, model, prompt_version)
      );
      CREATE TABLE kg_rejections (
        id           BIGSERIAL   PRIMARY KEY,
        chunk_id     BIGINT      NOT NULL REFERENCES chunks (id) ON DELETE CASCADE,
        content_hash TEXT        NOT NULL,
        model        TEXT        NOT NULL,
        item         JSONB       NOT NULL,
        reason       TEXT        NOT NULL,
        at           TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE kg_merges (
        id        BIGSERIAL   PRIMARY KEY,
        type      TEXT        NOT NULL,
        from_key  TEXT        NOT NULL,
        to_key    TEXT        NOT NULL,
        rule      TEXT        NOT NULL,  -- 'formerly', 'add-a-0', 'title-removed'
        certain   BOOLEAN     NOT NULL,
        detail    TEXT        NOT NULL,  -- the text that justified it
        at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (type, from_key, to_key)
      );
    `,
  },
  {
    // Graph extraction through Gemini's Batch API (Dec 8, 2026; graph/batch.ts).
    // The job ids live here, so a crash or a dropped connection loses nothing:
    // a job is looked up again by its display name before it is ever created
    // twice, and each request (one distinct text, keyed by its content hash) is
    // applied once: its state moves from pending in the same transaction that
    // stores its facts. 'compare' items (the pilot) keep their facts here only,
    // for the comparison with the synchronous cache, and never reach the graph.
    id: "010_kg_batch",
    sql: `
      CREATE TABLE kg_batch_jobs (
        id               BIGSERIAL   PRIMARY KEY,
        display_name     TEXT        NOT NULL UNIQUE,
        model            TEXT        NOT NULL,
        prompt_version   INTEGER     NOT NULL,
        state            TEXT        NOT NULL CHECK (state IN ('building', 'uploaded', 'submitted', 'succeeded', 'failed', 'cancelled', 'expired', 'ingested')),
        file_name        TEXT,
        batch_name       TEXT        UNIQUE,
        responses_file   TEXT,
        results_path     TEXT,
        requests         INTEGER     NOT NULL,
        est_input_tokens BIGINT      NOT NULL,
        projected_usd    NUMERIC     NOT NULL,
        provider_state   TEXT,
        stats            JSONB,
        error            TEXT,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE kg_batch_items (
        job_id           BIGINT      NOT NULL REFERENCES kg_batch_jobs (id) ON DELETE CASCADE,
        key              TEXT        NOT NULL,  -- the text's content hash
        content_hash     TEXT        NOT NULL,
        chunk_id         BIGINT      NOT NULL REFERENCES chunks (id) ON DELETE CASCADE,  -- one chunk with this text (its context)
        mode             TEXT        NOT NULL CHECK (mode IN ('ingest', 'compare')),
        est_input_tokens INTEGER     NOT NULL,
        state            TEXT        NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ingested', 'compared', 'failed')),
        result           JSONB,      -- compare items: the validated facts
        rejected         INTEGER,
        reasons          JSONB,      -- compare items: why each item was refused
        json_failure     BOOLEAN,
        input_tokens     INTEGER,
        output_tokens    INTEGER,
        cost_usd         NUMERIC,
        error            TEXT,
        done_at          TIMESTAMPTZ,
        PRIMARY KEY (job_id, key)
      );
      CREATE INDEX kg_batch_items_hash_idx ON kg_batch_items (content_hash);
    `,
  },
  {
    // The one exception to "a stored text is never asked again" (ADR-027,
    // Jihad, Dec 8, 2026): a text whose stored extraction is a JSON failure
    // may be asked once more (graph/reask.ts). Each re-ask is recorded here,
    // the old failure next to the new result; the unique key makes it once.
    id: "011_kg_reasks",
    sql: `
      CREATE TABLE kg_reasks (
        id             BIGSERIAL   PRIMARY KEY,
        content_hash   TEXT        NOT NULL,
        model          TEXT        NOT NULL,
        prompt_version INTEGER     NOT NULL,
        chunk_id       BIGINT      NOT NULL REFERENCES chunks (id) ON DELETE CASCADE,  -- the chunk asked for (its context)
        old_reason     TEXT        NOT NULL,
        old_reply      TEXT,       -- the start of the failed reply, as kg_rejections kept it
        new_json_ok    BOOLEAN     NOT NULL,
        new_facts      INTEGER     NOT NULL,
        new_rejected   INTEGER     NOT NULL,
        new_reasons    JSONB       NOT NULL,
        input_tokens   INTEGER     NOT NULL,
        output_tokens  INTEGER     NOT NULL,
        cost_usd       NUMERIC     NOT NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (content_hash, model, prompt_version)
      );
    `,
  },
  {
    // Valid JSON for extraction (ADR-028, Dec 8, 2026): from now on every
    // extraction request carries a response schema, and a reply that is JSON
    // only after the bare-key repair is kept and counted. The cache says which
    // of its rows came back under the schema and which were repaired; a
    // re-ask is allowed once without the schema and once with it (the 14
    // texts that failed twice without it).
    id: "012_extract_schema",
    sql: `
      ALTER TABLE kg_extractions ADD COLUMN response_schema BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE kg_extractions ADD COLUMN repaired_keys INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE kg_reasks ADD COLUMN response_schema BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE kg_reasks DROP CONSTRAINT kg_reasks_content_hash_model_prompt_version_key;
      ALTER TABLE kg_reasks ADD CONSTRAINT kg_reasks_once UNIQUE (content_hash, model, prompt_version, response_schema);
    `,
  },
  {
    // Decision C3 (Jihad, Dec 9, 2026: "automatic but batched, triggered by
    // hand for now"; graph/pending.ts): a new version's chunks wait here for
    // their re-read instead of being extracted at once. The list goes out as
    // one Batch API job (npm run graph -- reextract-pending); sent_job names
    // the job a row's text went out in.
    id: "013_kg_pending",
    sql: `
      CREATE TABLE kg_pending (
        chunk_id      BIGINT      PRIMARY KEY REFERENCES chunks (id) ON DELETE CASCADE,
        version_id    BIGINT      NOT NULL REFERENCES versions (id) ON DELETE CASCADE,
        site          TEXT        NOT NULL,
        document_key  TEXT        NOT NULL,
        version       INTEGER     NOT NULL,
        content_hash  TEXT        NOT NULL,
        added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        sent_job      TEXT,
        sent_at       TIMESTAMPTZ
      );
      CREATE INDEX kg_pending_hash_idx ON kg_pending (content_hash);
    `,
  },
  {
    // Decision C6 (Jihad, Dec 9, 2026: close match, "kept only if it breaks
    // nothing"): items the exact span rule had refused and the close rule
    // admits (graph/closeRecheck.ts). Kept apart from the cache so the
    // admission is reversible: with GRAPH_SPAN_MATCH=close a text's admitted
    // facts are added to its cached ones when its chunks are written; deleting
    // the rows and writing the chunks again takes them out of the graph.
    id: "014_kg_close_admitted",
    sql: `
      CREATE TABLE kg_close_admitted (
        id             BIGSERIAL   PRIMARY KEY,
        rejection_id   BIGINT      NOT NULL UNIQUE REFERENCES kg_rejections (id) ON DELETE CASCADE,
        content_hash   TEXT        NOT NULL,
        model          TEXT        NOT NULL,
        prompt_version INTEGER     NOT NULL,
        fact           JSONB       NOT NULL,  -- the fact as the normal write path takes it (its span: the chunk's own sentence)
        model_span     TEXT        NOT NULL,  -- what the model wrote
        share          REAL        NOT NULL,  -- the share of the span's words found in that sentence
        admitted_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX kg_close_admitted_text_idx ON kg_close_admitted (content_hash, model, prompt_version);
    `,
  },
  {
    // Bonus 2 (Jihad, Dec 9, 2026; graph/links.ts): Phase 1's links as extra
    // edges, a Page node per page and LINKS_TO between pages. Bonus types,
    // outside the extraction ontology (the model is never asked for them);
    // the checks only gain the two names.
    id: "015_kg_links",
    sql: `
      ALTER TABLE kg_node DROP CONSTRAINT kg_node_type_check;
      ALTER TABLE kg_node ADD CONSTRAINT kg_node_type_check CHECK (type IN ('Course', 'Instructor', 'Department', 'Program', 'Topic', 'Page'));
      ALTER TABLE kg_edge DROP CONSTRAINT kg_edge_type_check;
      ALTER TABLE kg_edge ADD CONSTRAINT kg_edge_type_check CHECK (type IN ('REQUIRES', 'CROSS_LISTED_AS', 'TEACHES', 'BELONGS_TO', 'MEMBER_OF', 'COVERS', 'PROGRAM_REQUIRES', 'OFFERED_BY', 'LINKS_TO'));
    `,
  },
];

/** Any fixed number; it names the lock that only migrations use. */
const MIGRATION_LOCK_ID = 727_001;

/**
 * Applies the migrations that haven't run yet. Safe when several containers
 * start at once (M3): a Postgres advisory lock lets exactly one of them run
 * the migrations while the others wait, then find nothing left to do.
 * Taking the lock is one step inside Postgres, so there is no gap between
 * "is anyone migrating?" and "I am".
 */
export async function runMigrations(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    log.debug("waiting for the migration lock");
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ id: string }>("SELECT id FROM schema_migrations");
    const done = new Set(rows.map((row) => row.id));

    for (const migration of MIGRATIONS) {
      if (done.has(migration.id)) continue;
      log.info("applying migration", { id: migration.id });
      try {
        await client.query("BEGIN");
        await client.query(migration.sql);
        await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
        await client.query("COMMIT");
        applied.push(migration.id);
      } catch (error) {
        await client.query("ROLLBACK");
        log.error("migration failed, rolled back", { id: migration.id, error });
        throw error;
      }
    }
    log.info("schema up to date", { applied: applied.length, total: MIGRATIONS.length });
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch((error: unknown) => {
      log.warn("could not release the migration lock (it is released when the connection closes)", { error });
    });
    client.release();
  }
}
