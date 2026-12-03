import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { DATABASE_URL, postgresAvailable } from "../../test/support/services.js";
import type { Block } from "../crawler/clean.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { createPool, runMigrations } from "../shared/db.js";
import { exportAll, findMultiVersionDocument, type ExportDocument } from "./export.js";

/**
 * The export on a tiny case, against a real Postgres: rows written by the
 * crawler's own store under a site of the test's own, deleted afterwards.
 */
const available = await postgresAvailable();
const pool = available ? createPool(DATABASE_URL) : undefined;
if (pool) await runMigrations(pool);
const site = `test-${randomUUID().slice(0, 8)}`;
let outDir: string | undefined;

afterAll(async () => {
  if (pool) {
    await pool.query("DELETE FROM links WHERE version_id IN (SELECT id FROM versions WHERE site = $1)", [site]);
    await pool.query("DELETE FROM blocks WHERE version_id IN (SELECT id FROM versions WHERE site = $1)", [site]);
    await pool.query("DELETE FROM versions WHERE site = $1", [site]);
    await pool.end();
  }
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

function doc(key: string, blocks: Block[], extra: Partial<CleanDocument> = {}): CleanDocument {
  const title = extra.title ?? `Title of ${key}`;
  return { site, documentKey: key, url: key, title, blocks, links: [], courseCode: null, contentHash: contentHash(title, blocks), crawledAt: new Date(), ...extra };
}

describe.skipIf(!available)("exportAll (tiny case)", () => {
  it("writes each current document once at its latest version, leaves removed ones out, and the named document with every version", async () => {
    const store = new PgDocumentStore(pool!);
    const table: Block = { type: "table", header: ["Code", "Title"], rows: [["T 1", "One"]], text: "Code | Title\nT 1 | One" };
    await store.saveVersion(doc("https://t.test/a", [{ type: "heading", level: 1, text: "A" }, table], { links: [{ targetUrl: "https://t.test/b", text: "to b" }] }));
    await store.saveVersion(doc("https://t.test/b", [{ type: "paragraph", text: "First." }]));
    await store.saveVersion(doc("https://t.test/b", [{ type: "paragraph", text: "Second." }]));
    await store.saveVersion(doc("https://t.test/c", [{ type: "paragraph", text: "Gone soon." }]));
    await store.markRemoved(site, "https://t.test/c", new Date());

    outDir = await mkdtemp(join(tmpdir(), "export-test-"));
    const result = await exportAll(pool!, { outDir, sites: [site], versionsOf: { site, documentKey: "https://t.test/b" }, command: "npm run export" });

    const lines = (await readFile(join(outDir, `${site}.jsonl`), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as ExportDocument);
    expect(lines.map((d) => [d.documentKey, d.version])).toEqual([["https://t.test/a", 1], ["https://t.test/b", 2]]);
    expect(lines[0]!.blocks[1]).toEqual({ type: "table", level: null, text: "Code | Title\nT 1 | One", header: ["Code", "Title"], rows: [["T 1", "One"]] });
    expect(lines[0]!.links).toEqual([{ targetUrl: "https://t.test/b", text: "to b" }]);
    expect(result.sites[0]).toMatchObject({ documents: 2, removed: 1, withSeveralVersions: 1, blocks: 3, tables: 1, links: 1 });

    const several = JSON.parse(await readFile(join(outDir, "several-versions.json"), "utf8")) as { versions: ExportDocument[] };
    expect(several.versions.map((v) => [v.version, v.blocks[0]?.text])).toEqual([[1, "First."], [2, "Second."]]);

    const readme = await readFile(join(outDir, "README.md"), "utf8");
    expect(readme).toContain(`| ${site} | \`${site}.jsonl\` | 2 |`);
    expect(readme).toContain("with all 2 versions");
  });

  it("picks the document with content changes over a newer one whose last version is a removal, among the given sites only", async () => {
    const store = new PgDocumentStore(pool!);
    // c (above) went from one version to "removed", after b's two content versions: b still wins.
    expect(await findMultiVersionDocument(pool!, [site])).toEqual({ site, documentKey: "https://t.test/b" });
    await store.saveVersion(doc("https://t.test/d", [{ type: "paragraph", text: "One." }]));
    await store.saveVersion(doc("https://t.test/d", [{ type: "paragraph", text: "Two." }]));
    await store.saveVersion(doc("https://t.test/d", [{ type: "paragraph", text: "Three." }]));
    expect(await findMultiVersionDocument(pool!, [site])).toEqual({ site, documentKey: "https://t.test/d" });
    expect(await findMultiVersionDocument(pool!, [`${site}-none`])).toBeNull();
  });

  it("limit keeps the first documents in key order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "export-test-"));
    try {
      const result = await exportAll(pool!, { outDir: dir, sites: [site], limit: 1, versionsOf: { site, documentKey: "https://t.test/b" }, command: "npm run export -- --limit 1" });
      expect(result.sites[0]!.documents).toBe(1);
      expect(result.readme).toContain("cut to its first 1 documents");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
