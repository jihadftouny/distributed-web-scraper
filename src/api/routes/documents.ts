import { Router } from "express";

import type { ApiDeps } from "../app.js";
import { authenticate } from "../auth.js";
import { decodeDocumentId, type DocumentRef } from "../documentId.js";
import { HttpError, parseInput } from "../http.js";
import { getDocument, getRawPage, listDocuments, listVersions } from "../queries/documents.js";
import { DocumentIdParams, DocumentQuery, DocumentsQuery, PageIdParams } from "../schemas.js";

/**
 * The cleaned documents and their versions (ADR-008 to ADR-010), and the raw
 * pages they were read from. Viewer and up.
 */
export function documentRoutes(deps: Pick<ApiDeps, "pool" | "jwtSecret">): Router {
  const router = Router();
  const signedIn = authenticate(deps.jwtSecret);

  router.get("/documents", signedIn, async (req, res) => {
    const { site, removed, after, limit } = parseInput(DocumentsQuery, req.query, "query");
    let afterRef: DocumentRef | undefined;
    if (after !== undefined) {
      afterRef = decodeDocumentId(after) ?? undefined;
      if (!afterRef) throw new HttpError(400, "invalid query", [{ path: "after", message: "is not a document id (pass the previous page's nextAfter)" }]);
    }
    res.json(await listDocuments(deps.pool, { site, removed, after: afterRef, limit }));
  });

  router.get("/documents/:id", signedIn, async (req, res) => {
    const ref = documentRef(req.params);
    const { version } = parseInput(DocumentQuery, req.query, "query");
    const document = await getDocument(deps.pool, ref, version);
    if (!document) throw new HttpError(404, version === undefined ? "no such document" : `no version ${version} of this document`);
    res.json(document);
  });

  router.get("/documents/:id/versions", signedIn, async (req, res) => {
    const versions = await listVersions(deps.pool, documentRef(req.params));
    if (!versions) throw new HttpError(404, "no such document");
    res.json(versions);
  });

  router.get("/pages/:id/raw", signedIn, async (req, res) => {
    const { id } = parseInput(PageIdParams, req.params, "path");
    const page = await getRawPage(deps.pool, id);
    if (!page) throw new HttpError(404, `no page ${id}`);
    // JSON, never the HTML itself: served as a page from this address, a
    // crawled page's scripts would run with the signed-in user's cookie.
    res.json(page);
  });

  return router;
}

/** The site and key inside the path's id. An id this API didn't make names no document: 404. */
function documentRef(params: unknown): DocumentRef {
  const { id } = parseInput(DocumentIdParams, params, "path");
  const ref = decodeDocumentId(id);
  if (!ref) throw new HttpError(404, "no such document");
  return ref;
}
