import { z } from "zod";

import { courseRef, departmentRef, type Fact, type NodeRef } from "./facts.js";
import { displayCode, EDGE_RULES, EDGE_TYPES, type EdgeType, NODE_TYPES, type NodeType, programKey, topicKey } from "./ontology.js";

/**
 * Validates the LLM's extraction (pure; the brief, Part C.2: "validate every
 * response; invalid output is rejected and logged"). Item by item, so one
 * bad edge doesn't throw away the good ones; each refusal says why.
 *
 * Refused:
 *   - a reply that isn't JSON, or not {"nodes": [...], "edges": [...]};
 *   - a node or edge type that isn't in the ontology (no free-form relations);
 *   - a type the model isn't asked for (instructors, cross-listings,
 *     departments of courses: Phase 1's fields give them, graph/facts.ts);
 *   - an end of the wrong type, or one that can't be read (a "course" with no
 *     code, a program not listed among the nodes);
 *   - a property value outside the ontology (kind);
 *   - a span that isn't in the chunk, word for word (provenance must be real).
 */

export interface Rejection {
  item: unknown;
  reason: string;
}

export interface Validated {
  facts: Fact[];
  rejected: Rejection[];
}

/** Types only Phase 1's fields fill (graph/facts.ts), never the model. */
const SELECTOR_ONLY_NODES: ReadonlySet<string> = new Set(["Instructor"]);
const SELECTOR_ONLY_EDGES: ReadonlySet<string> = new Set(["TEACHES", "MEMBER_OF", "BELONGS_TO", "CROSS_LISTED_AS"]);

const Reply = z.object({ nodes: z.array(z.unknown()).default([]), edges: z.array(z.unknown()).default([]) });
const Span = z.string().trim().min(1).max(400);
const NodeItem = z.object({
  type: z.string(),
  code: z.string().optional(),
  title: z.string().optional(),
  name: z.string().optional(),
  kind: z.string().optional(),
  span: Span,
});
const EdgeItem = z.object({ type: z.string(), from: z.string().trim().min(1), to: z.string().trim().min(1), kind: z.string().optional(), span: Span });

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** The reply's JSON, read leniently (a fenced block is fine), or null. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return null;
  }
}

export function validateExtraction(raw: string, ctx: { site: string; text: string }): Validated {
  const facts: Fact[] = [];
  const rejected: Rejection[] = [];
  const reply = Reply.safeParse(parseJson(raw));
  if (!reply.success) return { facts, rejected: [{ item: raw.slice(0, 500), reason: "the reply is not a JSON object with nodes and edges" }] };
  const text = squash(ctx.text);
  const inChunk = (span: string) => text.includes(squash(span));

  // Programs and departments the reply declares, by name (and code), for its edges.
  const programs = new Map<string, NodeRef>();
  const departments = new Map<string, NodeRef>();

  for (const item of reply.data.nodes) {
    const node = NodeItem.safeParse(item);
    if (!node.success) {
      rejected.push({ item, reason: `node: ${node.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` });
      continue;
    }
    const n = node.data;
    if (!(NODE_TYPES as readonly string[]).includes(n.type)) {
      rejected.push({ item, reason: `node type "${n.type}" is not in the ontology` });
      continue;
    }
    if (SELECTOR_ONLY_NODES.has(n.type)) {
      rejected.push({ item, reason: `${n.type} comes from Phase 1's fields, not the model (ADR-025)` });
      continue;
    }
    if (!inChunk(n.span)) {
      rejected.push({ item, reason: "span is not in the chunk" });
      continue;
    }
    const ref = nodeRef(n.type as NodeType, n, ctx.site);
    if (typeof ref === "string") {
      rejected.push({ item, reason: ref });
      continue;
    }
    if (ref.type === "Program") programs.set(squash(n.name ?? ""), ref);
    if (ref.type === "Department") {
      if (n.name) departments.set(squash(n.name), ref);
      if (n.code) departments.set(squash(n.code), ref);
    }
    facts.push({ kind: "node", node: ref, span: n.span, method: "llm" });
  }

  for (const item of reply.data.edges) {
    const edge = EdgeItem.safeParse(item);
    if (!edge.success) {
      rejected.push({ item, reason: `edge: ${edge.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` });
      continue;
    }
    const e = edge.data;
    if (!(EDGE_TYPES as readonly string[]).includes(e.type)) {
      rejected.push({ item, reason: `relation "${e.type}" is not in the ontology` });
      continue;
    }
    if (SELECTOR_ONLY_EDGES.has(e.type)) {
      rejected.push({ item, reason: `${e.type} comes from Phase 1's fields, not the model` });
      continue;
    }
    const type = e.type as EdgeType;
    const rule = EDGE_RULES[type];
    let props: Record<string, string> = {};
    if (rule.kinds) {
      const kind = (e.kind ?? rule.kinds[0]!).toLowerCase();
      if (!rule.kinds.includes(kind)) {
        rejected.push({ item, reason: `${type} kind "${e.kind}" is not one of ${rule.kinds.join(", ")}` });
        continue;
      }
      props = { kind };
    }
    if (!inChunk(e.span)) {
      rejected.push({ item, reason: "span is not in the chunk" });
      continue;
    }
    const from = endRef(rule.from, e.from, ctx.site, programs, departments);
    const to = endRef(rule.to, e.to, ctx.site, programs, departments);
    if (typeof from === "string" || typeof to === "string") {
      rejected.push({ item, reason: `${type}: ${typeof from === "string" ? `from ${from}` : `to ${to as string}`}` });
      continue;
    }
    if (from.type === to.type && from.key === to.key) {
      rejected.push({ item, reason: `${type} from a node to itself` });
      continue;
    }
    facts.push({ kind: "edge", type, from, to, props, span: e.span, method: "llm" });
  }
  return { facts, rejected };
}

/** A declared node as a reference, or the reason it can't be one. */
function nodeRef(type: NodeType, n: z.infer<typeof NodeItem>, site: string): NodeRef | string {
  switch (type) {
    case "Course": {
      const code = displayCode(n.code ?? n.name ?? "");
      return code ? courseRef(site, code, n.title?.trim() || undefined) : `"${n.code ?? n.name ?? ""}" is not a course code`;
    }
    case "Program": {
      const name = n.name?.trim();
      if (!name) return "a program needs a name";
      const kind = ["major", "minor", "other"].includes((n.kind ?? "").toLowerCase()) ? n.kind!.toLowerCase() : "other";
      return { type: "Program", key: programKey(site, name), name, alias: name, props: { kind } };
    }
    case "Department": {
      const code = n.code?.trim().toUpperCase();
      const name = n.name?.trim();
      if (code && /^[A-Z][A-Z&]{1,7}$/.test(code)) return departmentRef(site, code, name);
      if (!name) return "a department needs a code or a name";
      return { type: "Department", key: programKey(site, name), name, alias: name };
    }
    case "Topic":
      return topicRef(n.name ?? "");
    default:
      return `node type ${type} is not asked of the model`;
  }
}

function topicRef(name: string): NodeRef | string {
  const clean = name.trim().replace(/\s+/g, " ");
  if (clean === "" || clean.split(" ").length > 6) return `"${name}" is not a topic (1 to 6 words)`;
  return { type: "Topic", key: topicKey(clean), name: clean.toLowerCase(), alias: clean };
}

/** An edge's end, read as the type the ontology allows there, or the reason it can't be. */
function endRef(type: NodeType, value: string, site: string, programs: Map<string, NodeRef>, departments: Map<string, NodeRef>): NodeRef | string {
  switch (type) {
    case "Course": {
      const code = displayCode(value);
      return code ? courseRef(site, code) : `"${value}" is not a course code`;
    }
    case "Program":
      return programs.get(squash(value)) ?? `program "${value}" is not listed among the nodes`;
    case "Department": {
      const found = departments.get(squash(value));
      if (found) return found;
      const code = value.trim().toUpperCase();
      return /^[A-Z][A-Z&]{1,7}$/.test(code) ? departmentRef(site, code) : `department "${value}" is not listed among the nodes`;
    }
    case "Topic":
      return topicRef(value);
    default:
      return `${type} can't be an end the model gives`;
  }
}
