/**
 * A document's id in the API. ADR-008: a document is identified by its site
 * and its document key (the page's URL; a Stanford course's code), with no
 * number of its own. A key is often a URL, full of "/" and "?", so the pair
 * is joined by a newline (which neither can contain) and base64url-encoded
 * into one token that is safe in a path: /documents/<id>.
 *
 * The documents list continues after the last id seen (keyset paging,
 * ADR-014), so the same id also marks where a page ended.
 */

export interface DocumentRef {
  site: string;
  documentKey: string;
}

export function encodeDocumentId(site: string, documentKey: string): string {
  return Buffer.from(`${site}\n${documentKey}`, "utf8").toString("base64url");
}

/** The site and key inside an id; null for anything that isn't an id this API made. */
export function decodeDocumentId(id: string): DocumentRef | null {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const text = Buffer.from(id, "base64url").toString("utf8");
  const cut = text.indexOf("\n");
  if (cut <= 0 || cut === text.length - 1) return null;
  const ref = { site: text.slice(0, cut), documentKey: text.slice(cut + 1) };
  // Encoding it again must give the same id: rules out bytes that aren't
  // UTF-8 and other spellings of the same bytes.
  return encodeDocumentId(ref.site, ref.documentKey) === id ? ref : null;
}
