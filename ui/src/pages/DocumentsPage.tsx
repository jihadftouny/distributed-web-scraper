import { useCallback } from "react";
import { Link, useSearchParams } from "react-router";

import { api } from "../api";
import { ErrorAlert, Loading } from "../components/Feedback";
import { SiteSelect } from "../components/SiteSelect";
import { ago, dateTime } from "../format";
import { useApi } from "../hooks";

/**
 * Every cleaned document at its latest version, 20 at a time. Keyset paging
 * (ADR-014): "Next" asks for the documents after the last one on this page
 * (?after= the answer's nextAfter), so there is no page 7 to jump to, and
 * the browser's back button is "previous".
 */
export function DocumentsPage() {
  const [params, setParams] = useSearchParams();
  const site = params.get("site") ?? "";
  const after = params.get("after") ?? "";

  const sites = useApi(api.sites);
  const load = useCallback((signal: AbortSignal) => api.documents({ site: site || undefined, after: after || undefined }, signal), [site, after]);
  const { data, error, loading } = useApi(load);

  return (
    <>
      <h1 className="h3 mb-3">Documents</h1>
      <div className="row g-2 mb-3">
        <div className="col-md-4">
          <SiteSelect sites={sites.data?.items ?? []} value={site} onChange={(siteId) => setParams(siteId ? { site: siteId } : {})} anyLabel="Every site" />
        </div>
      </div>
      <ErrorAlert error={error} />
      {loading && !data && <Loading />}
      {data && data.items.length === 0 && <p className="text-body-secondary">No documents{after ? " after this point" : ""}.</p>}
      {data && data.items.length > 0 && (
        <div className="table-responsive">
          <table className={`table table-sm align-middle ${loading ? "opacity-50" : ""}`}>
            <thead>
              <tr>
                <th>Title</th>
                <th>Site</th>
                <th>Versions</th>
                <th>Crawled</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((doc) => (
                <tr key={doc.id}>
                  <td>
                    <Link to={`/documents/${doc.id}`}>{doc.title}</Link>
                    {doc.courseCode && <span className="text-body-secondary small"> · {doc.courseCode}</span>}
                    {doc.removed && <span className="badge text-bg-danger ms-2">removed</span>}
                    <div className="small text-body-secondary text-break">{doc.url}</div>
                  </td>
                  <td>{doc.site}</td>
                  <td>{doc.version}</td>
                  <td className="small" title={dateTime(doc.crawledAt)}>
                    {ago(doc.crawledAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="d-flex gap-2">
        {after && (
          <button type="button" className="btn btn-outline-secondary" onClick={() => setParams(site ? { site } : {})}>
            First page
          </button>
        )}
        {data?.nextAfter && (
          <button type="button" className="btn btn-outline-primary" onClick={() => setParams({ ...(site && { site }), after: data.nextAfter! })}>
            Next page
          </button>
        )}
      </div>
    </>
  );
}
