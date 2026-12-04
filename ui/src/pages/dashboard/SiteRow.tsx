import { useCallback, useState } from "react";

import { api } from "../../api";
import { ErrorAlert, Loading } from "../../components/Feedback";
import { ago, dateTime, percent, progressText } from "../../format";
import { usePolling } from "../../hooks";
import type { CrawlDetail, Site, UrlResult } from "../../types";

/** The local test site (src/crawler/sites/testsite.ts) gets a row only once it has been crawled; the real sites always have one. */
const LOCAL_TEST_SITE = "testsite";

const RESULTS: Array<{ value: UrlResult; label: string }> = [
  { value: "failed", label: "Errors" },
  { value: "done", label: "Done" },
  { value: "pending", label: "Pending" },
  { value: "all", label: "All" },
];

/**
 * One site's row (ADR-015): its latest crawl's progress (done and failed out
 * of admitted), and its URLs filtered by result, the errors in red with
 * their reason. Every 5 seconds: the site's latest crawl (GET
 * /crawls?site=&limit=1), then that crawl's URLs (GET /crawls/:id?result=).
 */
export function SiteRow({ site }: { site: Site }) {
  const [result, setResult] = useState<UrlResult>("failed");

  // A new function when the site or the filter changes: usePolling's effect
  // then cleans up the old loop and asks again at once, with the new filter.
  const load = useCallback(
    async (signal: AbortSignal): Promise<CrawlDetail | null> => {
      const crawl = await api.latestCrawl(site.id, signal);
      return crawl ? api.crawl(crawl.id, result, signal) : null;
    },
    [site.id, result],
  );
  const { data, error, loading } = usePolling(load);

  if (!data && !error && site.id === LOCAL_TEST_SITE) return null;

  return (
    <div className="card mb-4">
      <div className="card-header d-flex flex-wrap gap-2 align-items-center">
        <strong>{site.name}</strong>
        <span className="badge text-bg-light border">{site.render === "browser" ? "headless browser" : "static HTML"}</span>
        {data && (
          <span className="ms-auto small text-body-secondary" title={dateTime(data.crawl.startedAt)}>
            crawl {data.crawl.id} ({data.crawl.mode}) · started {ago(data.crawl.startedAt)} ·{" "}
            {data.crawl.progress.finished ? <span className="text-success">finished</span> : <span className="text-primary">running</span>}
          </span>
        )}
      </div>
      <div className="card-body">
        <ErrorAlert error={error} />
        {loading && !data && !error && <Loading />}
        {!loading && !data && !error && <p className="text-body-secondary mb-0">No crawl yet.</p>}
        {data && (
          <>
            <Progress detail={data} />
            <div className="d-flex align-items-center gap-2 mt-3 mb-2">
              <label htmlFor={`result-${site.id}`} className="small text-body-secondary">
                Show
              </label>
              <select id={`result-${site.id}`} className="form-select form-select-sm w-auto" value={result} onChange={(e) => setResult(e.target.value as UrlResult)}>
                {RESULTS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <span className="small text-body-secondary">
                {data.urls.length < data.total ? `the first ${data.urls.length} of ${data.total}` : `${data.total} URL${data.total === 1 ? "" : "s"}`}
              </span>
            </div>
            <UrlTable detail={data} />
          </>
        )}
      </div>
    </div>
  );
}

/** A stacked bar: done in green, failed in red, out of every admitted URL. */
function Progress({ detail }: { detail: CrawlDetail }) {
  const { progress } = detail.crawl;
  const done = percent(progress.done, progress.admitted);
  const failed = percent(progress.failed, progress.admitted);
  return (
    <>
      <div className="progress-stacked" style={{ height: "1.25rem" }}>
        <div className="progress" role="progressbar" aria-label="done" aria-valuenow={done} aria-valuemin={0} aria-valuemax={100} style={{ width: `${done}%` }}>
          <div className="progress-bar bg-success">{done > 5 ? `${done}%` : ""}</div>
        </div>
        <div className="progress" role="progressbar" aria-label="failed" aria-valuenow={failed} aria-valuemin={0} aria-valuemax={100} style={{ width: `${failed}%` }}>
          <div className="progress-bar bg-danger" />
        </div>
      </div>
      <div className="small mt-1">
        {progressText(progress)} <span className="text-body-secondary">(page limit {detail.crawl.maxPages}, depth {detail.crawl.maxDepth})</span>
      </div>
    </>
  );
}

/** The crawl's URLs with the chosen result; a failed one in red, with its reason. */
function UrlTable({ detail }: { detail: CrawlDetail }) {
  if (detail.urls.length === 0) {
    return <p className="small text-body-secondary mb-0">{detail.result === "failed" ? "No errors." : "None."}</p>;
  }
  return (
    <div className="table-responsive" style={{ maxHeight: "18rem" }}>
      <table className="table table-sm small mb-0">
        <thead>
          <tr>
            <th>URL</th>
            <th>Result</th>
            <th>Reason</th>
          </tr>
        </thead>
        <tbody>
          {detail.urls.map((entry) => {
            const red = entry.result === "failed" ? "text-danger" : "";
            return (
              <tr key={entry.jobId}>
                <td className={`text-break ${red}`}>{entry.url}</td>
                <td className={red}>{entry.result}</td>
                <td className={red}>
                  {entry.reason ?? ""}
                  {entry.attempts !== null && <span className="text-body-secondary"> ({entry.attempts} attempts)</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
