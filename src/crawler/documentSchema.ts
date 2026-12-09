import { z } from "zod";

import type { CleanDocument } from "./documents.js";
import type { SiteConfig } from "./types.js";

/**
 * The schema every cleaned document must pass before it is saved (ADR-010).
 * An invalid document is not saved; the reason names the field that was
 * wrong ("title: is empty"), which a database constraint's name wouldn't.
 * The database's own constraints stay behind it, as a second line.
 *
 * The brief's minimum document: ID, URL, site, title, content blocks, content
 * hash, crawl time and version. The ID and the version number are given by
 * the database when the version is saved, so they aren't checked here.
 */

/** Postgres text can't hold the NUL character; a document containing one would fail to save. */
const NUL = String.fromCharCode(0);

const noNul = z.string().refine((value) => !value.includes(NUL), "contains a NUL character");
const nonEmptyText = noNul.refine((value) => value.trim() !== "", "is empty");

const blockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6), text: nonEmptyText }),
  z.object({ type: z.literal("paragraph"), text: nonEmptyText }),
  z.object({ type: z.literal("list"), text: nonEmptyText }),
  z.object({ type: z.literal("table"), text: nonEmptyText, header: z.array(noNul), rows: z.array(z.array(noNul)) }),
]);

const documentSchema = z.object({
  site: z.string().min(1, "is empty"),
  documentKey: z.string().min(1, "is empty"),
  url: z.string().regex(/^https?:\/\/\S+$/, "is not an http(s) URL"),
  title: nonEmptyText.refine((value) => value.length <= 500, "is longer than 500 characters (the title selector probably matched the wrong element)"),
  blocks: z.array(blockSchema).min(1, "has no content blocks"),
  links: z.array(z.object({ targetUrl: z.string().min(1, "is empty"), text: noNul })),
  courseCode: z.string().nullable(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/, "is not a SHA-256 hex digest"),
  crawledAt: z.date(),
});

/** The site's own rules on top of the shared schema. */
function schemaFor(site: SiteConfig) {
  return documentSchema.superRefine((doc, ctx) => {
    doc.blocks.forEach((block, index) => {
      // A table stores as rows and columns: every row as wide as the others.
      if (block.type !== "table") return;
      const widths = new Set([...(block.header.length > 0 ? [block.header.length] : []), ...block.rows.map((row) => row.length)]);
      if (widths.size > 1) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["blocks", index, "rows"], message: "rows of different widths" });
    });
    if (site.courses?.pageWhenNone && doc.courseCode === null && doc.documentKey === doc.url) {
      // Yale (ADR-021): a page without courses is one page document, with no course code.
    } else if (site.courses) {
      if (doc.courseCode === null || !site.courses.courseCodePattern.test(doc.courseCode)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["courseCode"], message: `"${doc.courseCode ?? ""}" is not a course code` });
      }
    } else if (doc.courseCode !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["courseCode"], message: "is set on a page document" });
    }
  });
}

export type Validation = { ok: true } | { ok: false; reason: string };

/** Checks one cleaned document; on failure the reason lists every problem, field by field. */
export function validateDocument(doc: CleanDocument, site: SiteConfig): Validation {
  const result = schemaFor(site).safeParse(doc);
  if (result.success) return { ok: true };
  const reason = result.error.issues.map((issue) => `${issue.path.join(".") || "document"}: ${issue.message}`).join("; ");
  return { ok: false, reason };
}
