import type pg from "pg";

import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import type { ChunkContext, Fact, NodeRef } from "./facts.js";
import { courseKey, instructorName } from "./ontology.js";
import { type CourseCatalog, type Merge, resolveCourse } from "./resolve.js";

const log = createLogger("graph-store");

/**
 * Writes one chunk's facts into the graph tables, in one transaction
 * (the brief, Part C.4 and C.5):
 *
 *   1. the chunk's own evidence from an earlier run is deleted (safe to run
 *      twice), and so is every piece of evidence from OLDER versions of the
 *      same document (the brief's updates: "remove the evidence from its old
 *      version");
 *   2. each node is resolved to its key (graph/resolve.ts) and upserted, its
 *      original name kept as an alias, with evidence pointing at this chunk;
 *   3. each edge is upserted (the same edge from many chunks is one row) with
 *      its own evidence;
 *   4. edges and nodes that lost their last evidence in step 1 are deleted
 *      ("delete edges no page supports any more");
 *   5. the merges the identity rules made are recorded (kg_merges).
 */

export interface WriteResult {
  nodes: number;
  edges: number;
  evidence: number;
  oldEvidenceRemoved: number;
  edgesDeleted: number;
  nodesDeleted: number;
  merges: number;
}

type Client = pg.PoolClient;

/** A node's final key: Yale's old course numbers resolved, an instructor's title removed. */
function resolveRef(ref: NodeRef, site: string, catalog: CourseCatalog, merges: Merge[]): NodeRef {
  if (ref.type === "Course") {
    const { code, merge } = resolveCourse(site, ref.name, catalog);
    if (!merge) return ref;
    merges.push(merge);
    return { ...ref, key: courseKey(site, code), name: code, alias: ref.alias ?? ref.name };
  }
  if (ref.type === "Instructor" && ref.alias && instructorName(ref.alias) !== ref.alias) {
    merges.push({ type: "Instructor", fromKey: `${site}:${ref.alias}`, toKey: ref.key, rule: "title-removed", certain: true, detail: `"${ref.alias}" → "${ref.name}"` });
  }
  return ref;
}

async function upsertNode(client: Client, ref: NodeRef): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO kg_node (type, key, name, props) VALUES ($1, $2, $3, $4)
     ON CONFLICT (type, key) DO UPDATE
       SET props = kg_node.props || EXCLUDED.props,
           -- a department first seen by its code alone takes its full name when one is found
           name = CASE WHEN kg_node.name = kg_node.props->>'code' AND EXCLUDED.name <> kg_node.name THEN EXCLUDED.name ELSE kg_node.name END
     RETURNING id`,
    [ref.type, ref.key, ref.name, JSON.stringify(ref.props ?? {})],
  );
  const id = rows[0]!.id;
  const aliases = [...new Set([ref.name, ref.alias].filter((a): a is string => !!a && a.trim() !== ""))];
  for (const alias of aliases) await client.query("INSERT INTO kg_alias (node_id, alias) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, alias]);
  return id;
}

async function addEvidence(client: Client, target: { nodeId?: string; edgeId?: string }, ctx: ChunkContext, span: string, method: string): Promise<void> {
  await client.query(
    `INSERT INTO kg_evidence (node_id, edge_id, site, document_key, document_version, version_id, chunk_id, source_url, span, method)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [target.nodeId ?? null, target.edgeId ?? null, ctx.site, ctx.documentKey, ctx.version, ctx.versionId, ctx.chunkId, ctx.url, span.slice(0, 1000), method],
  );
}

/** Deletes the edges, then the nodes, among these ids that no evidence supports any more. */
async function removeUnsupported(client: Client, nodeIds: string[], edgeIds: string[]): Promise<{ edges: number; nodes: number }> {
  const edges = await client.query(
    `DELETE FROM kg_edge e WHERE (e.id = ANY($1::bigint[]) OR e.src_id = ANY($2::bigint[]) OR e.dst_id = ANY($2::bigint[]))
       AND NOT EXISTS (SELECT 1 FROM kg_evidence v WHERE v.edge_id = e.id)`,
    [edgeIds, nodeIds],
  );
  const nodes = await client.query(
    `DELETE FROM kg_node n WHERE n.id = ANY($1::bigint[])
       AND NOT EXISTS (SELECT 1 FROM kg_evidence v WHERE v.node_id = n.id)
       AND NOT EXISTS (SELECT 1 FROM kg_edge e WHERE e.src_id = n.id OR e.dst_id = n.id)`,
    [nodeIds],
  );
  return { edges: edges.rowCount ?? 0, nodes: nodes.rowCount ?? 0 };
}

/**
 * A document's new version, before its chunks are read again (decision C3,
 * graph/pending.ts): every piece of evidence from the document's OLDER
 * versions is deleted, then the edges and nodes left with none (the same
 * rule as step 1 and 4 of the write above). No model call.
 */
export async function removeOldVersionEvidence(client: Pick<Client, "query">, site: string, documentKey: string, version: number): Promise<{ oldEvidenceRemoved: number; edgesDeleted: number; nodesDeleted: number }> {
  const removed = await client.query<{ node_id: string | null; edge_id: string | null }>(
    "DELETE FROM kg_evidence WHERE site = $1 AND document_key = $2 AND document_version < $3 RETURNING node_id, edge_id",
    [site, documentKey, version],
  );
  const lostNodes = removed.rows.map((r) => r.node_id).filter((id): id is string => id !== null);
  const lostEdges = removed.rows.map((r) => r.edge_id).filter((id): id is string => id !== null);
  const gone = lostNodes.length + lostEdges.length > 0 ? await removeUnsupported(client as Client, lostNodes, lostEdges) : { edges: 0, nodes: 0 };
  log.info("old version's evidence removed", { site, documentKey, version, oldEvidenceRemoved: removed.rows.length, edgesDeleted: gone.edges, nodesDeleted: gone.nodes });
  return { oldEvidenceRemoved: removed.rows.length, edgesDeleted: gone.edges, nodesDeleted: gone.nodes };
}

async function writeOnce(pool: Pool, ctx: ChunkContext, facts: Fact[], catalog: CourseCatalog): Promise<WriteResult> {
  const client = await pool.connect();
  const merges: Merge[] = [];
  let evidence = 0;
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  try {
    await client.query("BEGIN");
    const removed = await client.query<{ node_id: string | null; edge_id: string | null; old: boolean }>(
      `DELETE FROM kg_evidence WHERE chunk_id = $1 OR (site = $2 AND document_key = $3 AND document_version < $4)
       RETURNING node_id, edge_id, document_version < $4 AS old`,
      [ctx.chunkId, ctx.site, ctx.documentKey, ctx.version],
    );
    const node = async (ref: NodeRef, span: string, method: string): Promise<string> => {
      const id = await upsertNode(client, resolveRef(ref, ctx.site, catalog, merges));
      await addEvidence(client, { nodeId: id }, ctx, span, method);
      evidence++;
      nodeIds.add(id);
      return id;
    };
    for (const fact of facts) {
      if (fact.kind === "node") {
        await node(fact.node, fact.span, fact.method);
        continue;
      }
      const src = await node(fact.from, fact.span, fact.method);
      const dst = await node(fact.to, fact.span, fact.method);
      if (src === dst) continue; // two codes resolved to one course
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO kg_edge (type, src_id, dst_id, props) VALUES ($1, $2, $3, $4)
         ON CONFLICT (type, src_id, dst_id, props) DO UPDATE SET props = EXCLUDED.props RETURNING id`,
        [fact.type, src, dst, JSON.stringify(fact.props)],
      );
      await addEvidence(client, { edgeId: rows[0]!.id }, ctx, fact.span, fact.method);
      evidence++;
      edgeIds.add(rows[0]!.id);
    }
    const lostNodes = removed.rows.map((r) => r.node_id).filter((id): id is string => id !== null);
    const lostEdges = removed.rows.map((r) => r.edge_id).filter((id): id is string => id !== null);
    const gone = lostNodes.length + lostEdges.length > 0 ? await removeUnsupported(client, lostNodes, lostEdges) : { edges: 0, nodes: 0 };
    for (const m of merges) {
      await client.query("INSERT INTO kg_merges (type, from_key, to_key, rule, certain, detail) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING", [
        m.type,
        m.fromKey,
        m.toKey,
        m.rule,
        m.certain,
        m.detail,
      ]);
    }
    await client.query("COMMIT");
    return {
      nodes: nodeIds.size,
      edges: edgeIds.size,
      evidence,
      oldEvidenceRemoved: removed.rows.filter((r) => r.old).length,
      edgesDeleted: gone.edges,
      nodesDeleted: gone.nodes,
      merges: new Set(merges.map((m) => `${m.fromKey}>${m.toKey}`)).size,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** writeOnce, run again when two jobs writing the same nodes at once deadlock (Postgres picks one to fail). */
export async function writeChunkFacts(pool: Pool, ctx: ChunkContext, facts: Fact[], catalog: CourseCatalog): Promise<WriteResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await writeOnce(pool, ctx, facts, catalog);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if ((code === "40P01" || code === "40001") && attempt < 4) {
        log.warn("graph write deadlocked: trying again", { chunkId: ctx.chunkId, attempt });
        await new Promise((r) => setTimeout(r, 50 * attempt));
        continue;
      }
      throw error;
    }
  }
}
