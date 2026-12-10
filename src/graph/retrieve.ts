import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { courseKey, displayCode } from "./ontology.js";
import { type CourseCatalog, resolveCourse } from "./resolve.js";

const log = createLogger("graph-retrieve");

/**
 * Graph retrieval (the brief, Part C.6): find the entities a question
 * mentions, traverse at least 2 hops along the edges, and return the facts
 * with the evidence behind each one.
 *
 * Seeds, in order:
 *   1. course codes written in the question ("CPSC 3700", "CPSC 2000 or
 *      2010"), resolved by the identity rules (Yale's old numbers too);
 *   2. names of instructors, programs, departments and topics found in the
 *      question (each node's name and aliases, whole words);
 * at most MAX_SEEDS, codes first, longer names before shorter.
 *
 * Traversal, one WITH RECURSIVE query:
 *   - a walk of up to 2 hops along every edge type, both directions, that
 *     never walks THROUGH a department or a topic (they join hundreds of
 *     courses: reached, but not crossed);
 *   - the prerequisite chain: REQUIRES followed forward up to 4 hops, so
 *     "what must I complete before X" reaches the courses behind the
 *     courses (the brief's CS 450 → CS 310 → CS 210).
 * The edges between the reached nodes are kept, nearest first, at most
 * MAX_EDGES.
 *
 * Scope (ADR-026, point 3: a question naming one university searches only
 * that university): given the question's sites, the walk and the chain only
 * step onto nodes of those sites, or onto topics (a topic belongs to no
 * site). A topic is still never walked THROUGH, except as a seed; before the
 * scope fix (Dec 9, 2026) a topic seed such as "computer science" led from an
 * AUB question to Yale and Stanford courses (q05, q22).
 */

export const MAX_SEEDS = 8;
export const WALK_HOPS = 2;
export const CHAIN_HOPS = 4;
export const MAX_EDGES = 60;

export interface GraphNode {
  id: string;
  type: string;
  key: string;
  name: string;
  props: Record<string, unknown>;
  depth: number;
}

export interface GraphEdge {
  id: string;
  type: string;
  src: string;
  dst: string;
  props: Record<string, unknown>;
  /** The evidence chosen for the answer: one chunk, its URL and the supporting text. */
  evidence: { chunkId: string; url: string; span: string; version: number } | null;
  /** Every source that supports the edge (the graph view lists them when an edge is clicked). */
  sources?: { url: string; span: string }[];
}

export interface Subgraph {
  seeds: string[];
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Course codes written in a question (pure): "CPSC 2000 or 2010" gives both, the subject carried over. */
export function codesIn(question: string): string[] {
  const out: string[] = [];
  for (const m of question.matchAll(/\b([A-Z][A-Z&]{1,7})\s?(\d{3,4}[A-Z]{0,3})\b((?:\s*(?:,|or|and|\/)\s*\d{3,4}[A-Z]{0,3}\b)*)/g)) {
    const first = displayCode(`${m[1]} ${m[2]}`);
    if (first) out.push(first);
    for (const more of m[3]!.matchAll(/(\d{3,4}[A-Z]{0,3})/g)) {
      const code = displayCode(`${m[1]} ${more[1]}`);
      if (code) out.push(code);
    }
  }
  return [...new Set(out)];
}

/** The nodes a question mentions (seeds), codes first. */
export async function findSeeds(pool: Pool, question: string, sites: readonly string[], catalog: CourseCatalog): Promise<string[]> {
  const keys = codesIn(question).flatMap((code) => sites.map((site) => courseKey(site, resolveCourse(site, code, catalog).code)));
  const byCode = keys.length
    ? (await pool.query<{ id: string }>("SELECT id FROM kg_node WHERE type = 'Course' AND key = ANY($1::text[]) ORDER BY array_position($1::text[], key)", [keys])).rows.map((r) => r.id)
    : [];
  // Names: any alias at least 5 characters long found in the question, then checked as whole words.
  const { rows } = await pool.query<{ id: string; alias: string; key: string; type: string }>(
    `SELECT n.id, a.alias, n.key, n.type FROM kg_alias a JOIN kg_node n ON n.id = a.node_id
      WHERE n.type IN ('Instructor', 'Program', 'Department', 'Topic') AND length(a.alias) >= 5 AND $1 ILIKE '%' || a.alias || '%'`,
    [question],
  );
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const byName = rows
    .filter((r) => r.type === "Topic" || sites.some((s) => r.key.startsWith(`${s}:`)))
    .filter((r) => new RegExp(`(^|[^\\p{L}\\p{N}])${escape(r.alias)}($|[^\\p{L}\\p{N}])`, "iu").test(question))
    .sort((a, b) => b.alias.length - a.alias.length)
    .map((r) => r.id);
  const seeds = [...new Set([...byCode, ...byName])].slice(0, MAX_SEEDS);
  log.info("seeds", { question, codes: keys.length, byCode: byCode.length, byName: byName.length, seeds: seeds.length });
  return seeds;
}

/** Nodes with evidence in these chunks: seeds when the question names no entity (the top retrieved chunks stand in). */
export async function seedsFromChunks(pool: Pool, chunkIds: string[]): Promise<string[]> {
  if (chunkIds.length === 0) return [];
  const { rows } = await pool.query<{ id: string }>(
    `SELECT DISTINCT n.id, array_position($1::bigint[], v.chunk_id) AS place FROM kg_evidence v JOIN kg_node n ON n.id = v.node_id
      WHERE v.chunk_id = ANY($1::bigint[]) AND n.type IN ('Course', 'Program') ORDER BY place, n.id LIMIT ${MAX_SEEDS}`,
    [chunkIds],
  );
  return rows.map((r) => r.id);
}

/** A node is in scope when no sites are given, when it is a topic (no site), or when its key starts with one of the sites. */
const IN_SCOPE = (alias: string) => `($2::text[] IS NULL OR ${alias}.type = 'Topic' OR split_part(${alias}.key, ':', 1) = ANY($2::text[]))`;

const TRAVERSE_SQL = `
WITH RECURSIVE
  walk(node_id, depth) AS (
      SELECT id, 0 FROM kg_node WHERE id = ANY($1::bigint[])
    UNION
      SELECT nxt.id, w.depth + 1
        FROM walk w
        JOIN kg_node here ON here.id = w.node_id
        JOIN kg_edge e ON e.src_id = w.node_id OR e.dst_id = w.node_id
        JOIN kg_node nxt ON nxt.id = CASE WHEN e.src_id = w.node_id THEN e.dst_id ELSE e.src_id END
       WHERE w.depth < ${WALK_HOPS}
         AND (w.depth = 0 OR here.type NOT IN ('Department', 'Topic'))
         AND ${IN_SCOPE("nxt")}
  ),
  chain(node_id, depth) AS (
      SELECT id, 0 FROM kg_node WHERE id = ANY($1::bigint[]) AND type = 'Course'
    UNION
      SELECT e.dst_id, c.depth + 1
        FROM chain c JOIN kg_edge e ON e.src_id = c.node_id AND e.type = 'REQUIRES'
        JOIN kg_node nxt ON nxt.id = e.dst_id
       WHERE c.depth < ${CHAIN_HOPS} AND ${IN_SCOPE("nxt")}
  ),
  reached AS (
    SELECT node_id, min(depth) AS depth FROM (SELECT * FROM walk UNION ALL SELECT * FROM chain) r GROUP BY node_id
  ),
  chained AS (SELECT DISTINCT node_id FROM chain)
SELECT e.id, e.type, e.src_id, e.dst_id, e.props, least(rs.depth, rd.depth) AS depth
  FROM kg_edge e
  JOIN reached rs ON rs.node_id = e.src_id
  JOIN reached rd ON rd.node_id = e.dst_id
 -- The prerequisite chain first, then who teaches its courses, so the edge cap never cuts
 -- the multi-hop answer for the many courses that merely require a seed (found Dec 8: q18, q21).
 ORDER BY (e.type = 'REQUIRES' AND e.src_id IN (SELECT node_id FROM chained)) DESC,
          (e.type IN ('TEACHES', 'CROSS_LISTED_AS') AND e.dst_id IN (SELECT node_id FROM chained) AND e.src_id IN (SELECT node_id FROM reached)) DESC,
          least(rs.depth, rd.depth),
          array_position(ARRAY['REQUIRES', 'TEACHES', 'PROGRAM_REQUIRES', 'CROSS_LISTED_AS', 'COVERS', 'OFFERED_BY', 'BELONGS_TO', 'MEMBER_OF'], e.type),
          e.id
 LIMIT ${MAX_EDGES}`;

/**
 * The subgraph around the seeds (one WITH RECURSIVE query), each edge with
 * one piece of evidence. sites: the question's scope (above); not given, the
 * walk goes everywhere (the graph view's behaviour).
 */
export async function traverse(pool: Pool, seeds: string[], sites?: readonly string[]): Promise<Subgraph> {
  if (seeds.length === 0) return { seeds, nodes: [], edges: [] };
  const startedAt = Date.now();
  const edges = await pool.query<{ id: string; type: string; src_id: string; dst_id: string; props: Record<string, unknown>; depth: number }>(TRAVERSE_SQL, [seeds, sites ? [...sites] : null]);
  const edgeIds = edges.rows.map((e) => e.id);
  const nodeIds = [...new Set([...seeds, ...edges.rows.flatMap((e) => [e.src_id, e.dst_id])])];
  const [nodes, evidence] = await Promise.all([
    pool.query<{ id: string; type: string; key: string; name: string; props: Record<string, unknown> }>("SELECT id, type, key, name, props FROM kg_node WHERE id = ANY($1::bigint[])", [nodeIds]),
    // One piece of evidence per edge: the model's own reading first (it holds the sentence), newest first.
    pool.query<{ edge_id: string; chunk_id: string; source_url: string; span: string; document_version: number }>(
      `SELECT DISTINCT ON (edge_id) edge_id, chunk_id, source_url, span, document_version FROM kg_evidence
        WHERE edge_id = ANY($1::bigint[]) ORDER BY edge_id, (method = 'llm') DESC, id DESC`,
      [edgeIds],
    ),
  ]);
  const depthOf = new Map<string, number>(seeds.map((s) => [s, 0]));
  for (const e of edges.rows) for (const id of [e.src_id, e.dst_id]) depthOf.set(id, Math.min(depthOf.get(id) ?? 99, e.depth + (seeds.includes(id) ? 0 : 1)));
  const evidenceOf = new Map(evidence.rows.map((v) => [v.edge_id, { chunkId: v.chunk_id, url: v.source_url, span: v.span, version: v.document_version }]));
  const result: Subgraph = {
    seeds,
    nodes: nodes.rows.map((n) => ({ ...n, depth: depthOf.get(n.id) ?? 0 })).sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name)),
    edges: edges.rows.map((e) => ({ id: e.id, type: e.type, src: e.src_id, dst: e.dst_id, props: e.props, evidence: evidenceOf.get(e.id) ?? null })),
  };
  log.info("traversed", { seeds: seeds.length, sites: sites ? sites.join(",") : "all", edges: result.edges.length, nodes: result.nodes.length, maxDepth: Math.max(0, ...edges.rows.map((e) => e.depth)), ms: Date.now() - startedAt });
  return result;
}

/** A node as the facts name it: a course with its title. */
export function label(node: Pick<GraphNode, "type" | "name" | "props">): string {
  const title = typeof node.props.title === "string" ? node.props.title : "";
  return node.type === "Course" && title ? `${node.name} (${title})` : node.name;
}

/** One edge as a sentence for the prompt (pure): "CPSC 3700 (AI) REQUIRES CPSC 2230 (Data Structures) [kind: required]". */
export function factText(edge: GraphEdge, nodes: Map<string, GraphNode>): string {
  const src = nodes.get(edge.src);
  const dst = nodes.get(edge.dst);
  const props = Object.entries(edge.props)
    .filter(([, v]) => v !== "none" && v !== "")
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(", ");
  return `${src ? label(src) : edge.src} ${edge.type} ${dst ? label(dst) : edge.dst}${props ? ` [${props}]` : ""}`;
}

/** The neighbourhood of one node (GET /graph/nodes/:id/neighbors): the same walk, from one seed, to a given depth. */
export async function neighbors(pool: Pool, nodeId: string, depth: number): Promise<Subgraph | null> {
  const exists = await pool.query("SELECT 1 FROM kg_node WHERE id = $1", [nodeId]);
  if (exists.rowCount === 0) return null;
  const { rows } = await pool.query<{ id: string; type: string; src_id: string; dst_id: string; props: Record<string, unknown>; depth: number }>(
    `WITH RECURSIVE walk(node_id, depth) AS (
         SELECT $1::bigint, 0
       UNION
         SELECT CASE WHEN e.src_id = w.node_id THEN e.dst_id ELSE e.src_id END, w.depth + 1
           FROM walk w JOIN kg_node here ON here.id = w.node_id
           JOIN kg_edge e ON e.src_id = w.node_id OR e.dst_id = w.node_id
          WHERE w.depth < $2 AND (w.depth = 0 OR here.type NOT IN ('Department', 'Topic'))
     ),
     reached AS (SELECT node_id, min(depth) AS depth FROM walk GROUP BY node_id)
     SELECT e.id, e.type, e.src_id, e.dst_id, e.props, least(rs.depth, rd.depth) AS depth
       FROM kg_edge e JOIN reached rs ON rs.node_id = e.src_id JOIN reached rd ON rd.node_id = e.dst_id
      ORDER BY least(rs.depth, rd.depth), e.type, e.id LIMIT 150`,
    [nodeId, depth],
  );
  const nodeIds = [...new Set([nodeId, ...rows.flatMap((e) => [e.src_id, e.dst_id])])];
  const [nodes, evidence] = await Promise.all([
    pool.query<{ id: string; type: string; key: string; name: string; props: Record<string, unknown> }>("SELECT id, type, key, name, props FROM kg_node WHERE id = ANY($1::bigint[])", [nodeIds]),
    pool.query<{ edge_id: string; chunk_id: string; source_url: string; span: string; document_version: number }>(
      "SELECT edge_id, chunk_id, source_url, span, document_version FROM kg_evidence WHERE edge_id = ANY($1::bigint[]) ORDER BY edge_id, id",
      [rows.map((e) => e.id)],
    ),
  ]);
  const evidenceOf = new Map<string, GraphEdge["evidence"]>();
  for (const v of evidence.rows) if (!evidenceOf.has(v.edge_id)) evidenceOf.set(v.edge_id, { chunkId: v.chunk_id, url: v.source_url, span: v.span, version: v.document_version });
  const sources = new Map<string, { url: string; span: string }[]>();
  for (const v of evidence.rows) sources.set(v.edge_id, [...(sources.get(v.edge_id) ?? []), { url: v.source_url, span: v.span }]);
  const depthOf = new Map<string, number>([[nodeId, 0]]);
  for (const e of rows) for (const id of [e.src_id, e.dst_id]) if (id !== nodeId) depthOf.set(id, Math.min(depthOf.get(id) ?? 99, e.depth + 1));
  return {
    seeds: [nodeId],
    nodes: nodes.rows.map((n) => ({ ...n, depth: depthOf.get(n.id) ?? 0 })),
    edges: rows.map((e) => ({ id: e.id, type: e.type, src: e.src_id, dst: e.dst_id, props: e.props, evidence: evidenceOf.get(e.id) ?? null, sources: sources.get(e.id) ?? [] })),
  };
}

/** How far a bracket column can grow before the view caps it (the UI shows "+N more"); the walk itself stops here per hop so a foundation course stays fast. */
export const BRACKET_EDGE_LIMIT = 600;

/**
 * The bracket view of one node (GET /graph/nodes/:id/neighbors?view=bracket,
 * Jihad's call Dec 10): prerequisites walked downwards (the node REQUIRES x,
 * x REQUIRES y...) and the courses it unlocks walked upwards (z REQUIRES the
 * node...), each for `depth` hops along REQUIRES only, plus the node's own
 * other edges (programs, topics, department, instructors) at one hop. Unlike
 * neighbors(), a walk never turns round, so siblings (other courses that
 * need the same prerequisite) don't creep in, and programs can't use up the
 * edge cap before the chain is complete.
 */
export async function bracket(pool: Pool, nodeId: string, depth: number): Promise<Subgraph | null> {
  const startedAt = Date.now();
  const exists = await pool.query("SELECT 1 FROM kg_node WHERE id = $1", [nodeId]);
  if (exists.rowCount === 0) return null;
  const { rows } = await pool.query<{ id: string; type: string; src_id: string; dst_id: string; props: Record<string, unknown> }>(
    `WITH RECURSIVE
       down(node_id, depth) AS (
           SELECT $1::bigint, 0
         UNION
           SELECT e.dst_id, d.depth + 1 FROM down d JOIN kg_edge e ON e.src_id = d.node_id AND e.type = 'REQUIRES' WHERE d.depth < $2),
       up(node_id, depth) AS (
           SELECT $1::bigint, 0
         UNION
           SELECT e.src_id, u.depth + 1 FROM up u JOIN kg_edge e ON e.dst_id = u.node_id AND e.type = 'REQUIRES' WHERE u.depth < $2),
       chain AS (
           SELECT e.id FROM kg_edge e WHERE e.type = 'REQUIRES'
              AND e.src_id IN (SELECT node_id FROM down) AND e.dst_id IN (SELECT node_id FROM down)
         UNION
           SELECT e.id FROM kg_edge e WHERE e.type = 'REQUIRES'
              AND e.src_id IN (SELECT node_id FROM up) AND e.dst_id IN (SELECT node_id FROM up)),
       around AS (
           SELECT e.id FROM kg_edge e WHERE (e.src_id = $1 OR e.dst_id = $1) AND e.type NOT IN ('REQUIRES', 'LINKS_TO'))
     SELECT e.id, e.type, e.src_id, e.dst_id, e.props FROM kg_edge e
      WHERE e.id IN (SELECT id FROM chain) OR e.id IN (SELECT id FROM around)
      ORDER BY e.type, e.id LIMIT ${BRACKET_EDGE_LIMIT}`,
    [nodeId, depth],
  );
  const nodeIds = [...new Set([nodeId, ...rows.flatMap((e) => [e.src_id, e.dst_id])])];
  const [nodes, evidence] = await Promise.all([
    pool.query<{ id: string; type: string; key: string; name: string; props: Record<string, unknown> }>("SELECT id, type, key, name, props FROM kg_node WHERE id = ANY($1::bigint[])", [nodeIds]),
    pool.query<{ edge_id: string; chunk_id: string; source_url: string; span: string; document_version: number }>(
      "SELECT edge_id, chunk_id, source_url, span, document_version FROM kg_evidence WHERE edge_id = ANY($1::bigint[]) ORDER BY edge_id, id",
      [rows.map((e) => e.id)],
    ),
  ]);
  const evidenceOf = new Map<string, GraphEdge["evidence"]>();
  for (const v of evidence.rows) if (!evidenceOf.has(v.edge_id)) evidenceOf.set(v.edge_id, { chunkId: v.chunk_id, url: v.source_url, span: v.span, version: v.document_version });
  const sources = new Map<string, { url: string; span: string }[]>();
  for (const v of evidence.rows) sources.set(v.edge_id, [...(sources.get(v.edge_id) ?? []), { url: v.source_url, span: v.span }]);
  const sub: Subgraph = {
    seeds: [nodeId],
    // The view places nodes itself (left, right or the band below), so depth here is only "the seed or not".
    nodes: nodes.rows.map((n) => ({ ...n, depth: n.id === nodeId ? 0 : 1 })),
    edges: rows.map((e) => ({ id: e.id, type: e.type, src: e.src_id, dst: e.dst_id, props: e.props, evidence: evidenceOf.get(e.id) ?? null, sources: sources.get(e.id) ?? [] })),
  };
  log.info("bracket walked", { nodeId, depth, nodes: sub.nodes.length, edges: sub.edges.length, capped: rows.length === BRACKET_EDGE_LIMIT, ms: Date.now() - startedAt });
  return sub;
}
