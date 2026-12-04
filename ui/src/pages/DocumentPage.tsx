import { useCallback, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { api, messageOf } from "../api";
import { Blocks } from "../components/Blocks";
import { ErrorAlert, Loading } from "../components/Feedback";
import { dateTime, shortHash } from "../format";
import { useApi } from "../hooks";
import type { RawPage } from "../types";

/** Links listed under the content; a page can have hundreds. */
const LINKS_SHOWN = 100;

/**
 * One document (ADR-008 to ADR-010): its cleaned content, its source URL,
 * and its version history, which is also the version picker (?version=N).
 */
export function DocumentPage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const version = params.get("version") ? Number(params.get("version")) : undefined;

  const loadDocument = useCallback((signal: AbortSignal) => api.document(id, version, signal), [id, version]);
  const loadVersions = useCallback((signal: AbortSignal) => api.versions(id, signal), [id]);
  const doc = useApi(loadDocument);
  const versions = useApi(loadVersions);
  const shown = doc.data;

  return (
    <div className="row g-4">
      <div className="col-lg-8">
        <ErrorAlert error={doc.error} />
        {doc.loading && !shown && <Loading />}
        {shown && (
          <article className={doc.loading ? "opacity-50" : ""}>
            <h1 className="h3">{shown.title}</h1>
            <div className="mb-3 small">
              <span className="badge text-bg-light border me-2">{shown.site}</span>
              {shown.courseCode && <span className="badge text-bg-info me-2">{shown.courseCode}</span>}
              Version {shown.version} of {shown.latestVersion} · crawled {dateTime(shown.crawledAt)} · hash <code>{shortHash(shown.contentHash)}</code>
              <div className="text-break">
                Source:{" "}
                <a href={shown.url} target="_blank" rel="noopener noreferrer">
                  {shown.url}
                </a>
              </div>
            </div>
            {shown.removed ? (
              <div className="alert alert-warning">This version marks the page as removed: the site answered 404 or 410. The earlier versions keep its content.</div>
            ) : (
              <Blocks blocks={shown.blocks} />
            )}
            {shown.links.length > 0 && (
              <details className="mt-4">
                <summary>Links on the page ({shown.links.length})</summary>
                <ul className="small mt-2">
                  {shown.links.slice(0, LINKS_SHOWN).map((link, index) => (
                    <li key={index} className="text-break">
                      {link.text || "(no text)"} → <span className="text-body-secondary">{link.targetUrl}</span>
                    </li>
                  ))}
                </ul>
                {shown.links.length > LINKS_SHOWN && <p className="small text-body-secondary">The first {LINKS_SHOWN}.</p>}
              </details>
            )}
            {shown.pageId !== null && <RawPageView pageId={shown.pageId} />}
          </article>
        )}
      </div>

      <div className="col-lg-4">
        <div className="card">
          <div className="card-header">Version history</div>
          <ErrorAlert error={versions.error} />
          {versions.loading && !versions.data && <Loading />}
          {versions.data && (
            <div className="list-group list-group-flush">
              {versions.data.versions.map((entry) => (
                <Link
                  key={entry.version}
                  to={`?version=${entry.version}`}
                  className={`list-group-item list-group-item-action ${shown?.version === entry.version ? "active" : ""}`}
                  aria-current={shown?.version === entry.version}
                >
                  <div className="d-flex justify-content-between">
                    <strong>v{entry.version}</strong>
                    <span className="small">{dateTime(entry.crawledAt)}</span>
                  </div>
                  <div className="small">
                    {entry.removed ? "removed (404 or 410)" : `${entry.blockCount} blocks`} · hash <code className="text-reset">{shortHash(entry.contentHash)}</code>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The raw page a document was read from (GET /pages/:id/raw), on request.
 * Its HTML is shown as text inside <pre>: React escapes it. It is never put
 * into the page as HTML, where its scripts would run with the user's session.
 */
function RawPageView({ pageId }: { pageId: number }) {
  const [page, setPage] = useState<RawPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function show() {
    setBusy(true);
    setError(null);
    try {
      setPage(await api.rawPage(pageId));
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4">
      {!page && (
        <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => void show()} disabled={busy}>
          {busy && <span className="spinner-border spinner-border-sm me-2" aria-hidden="true" />}
          Show the raw page (as text)
        </button>
      )}
      <ErrorAlert error={error} />
      {page && (
        <>
          <p className="small text-body-secondary mb-1">
            HTTP {page.statusCode} · {page.bytes.toLocaleString()} bytes · {page.renderMode} · fetched {dateTime(page.fetchedAt)}
          </p>
          <pre className="border rounded p-2 small bg-body-tertiary" style={{ maxHeight: "24rem", whiteSpace: "pre-wrap" }}>
            {page.html}
          </pre>
        </>
      )}
    </div>
  );
}
