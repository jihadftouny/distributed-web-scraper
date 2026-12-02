import { useState } from "react";

import { api, messageOf } from "../../api";
import { ErrorAlert, Loading } from "../../components/Feedback";
import { ago, dateTime } from "../../format";
import { usePolling } from "../../hooks";
import { createLogger } from "../../logger";

const log = createLogger("dead-letters");

/** The list stops here; the API returns every failed job, and the count says how many there are. */
const SHOWN = 50;

/**
 * Admin only: the failed jobs (the dead-letter queue, ADR-006), every 5
 * seconds, each with a Retry button: POST /dlq/:id/retry sends it back to
 * the queue with fresh attempts.
 */
export function DeadLetters() {
  const { data, error, refresh } = usePolling(api.deadLetters);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  async function retry(jobId: string) {
    setRetrying(jobId);
    setOutcome(null);
    try {
      const { retried } = await api.retryDeadLetter(jobId);
      log.info("sent back to the queue", { jobId, url: retried.url });
      setOutcome({ ok: true, text: `${retried.url} is back in the queue with fresh attempts.` });
      refresh(); // ask for the list now: the job has left it
    } catch (failure) {
      setOutcome({ ok: false, text: messageOf(failure) });
    } finally {
      setRetrying(null);
    }
  }

  const items = data?.items ?? [];
  return (
    <div className="card mt-2">
      <div className="card-header">
        Failed jobs (dead-letter queue){data && <span className={`badge ms-2 ${items.length > 0 ? "text-bg-danger" : "text-bg-secondary"}`}>{items.length}</span>}
      </div>
      <div className="card-body">
        <ErrorAlert error={error} />
        {outcome && <div className={`alert ${outcome.ok ? "alert-success" : "alert-danger"} small py-2`}>{outcome.text}</div>}
        {!data && !error && <Loading />}
        {data && items.length === 0 && <p className="text-body-secondary mb-0">No failed jobs.</p>}
        {items.length > 0 && (
          <div className="table-responsive">
            <table className="table table-sm small align-middle mb-0">
              <thead>
                <tr>
                  <th>Site</th>
                  <th>URL</th>
                  <th>Last error</th>
                  <th>Attempts</th>
                  <th>Failed</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.slice(0, SHOWN).map((letter) => (
                  <tr key={letter.jobId}>
                    <td>{letter.siteId}</td>
                    <td className="text-break text-danger">{letter.url}</td>
                    <td className="text-danger">{letter.lastError}</td>
                    <td>{letter.attempts}</td>
                    <td title={letter.failedAt ? dateTime(letter.failedAt) : undefined}>{letter.failedAt ? ago(letter.failedAt) : ""}</td>
                    <td className="text-end">
                      <button type="button" className="btn btn-outline-primary btn-sm" disabled={retrying !== null} onClick={() => void retry(letter.jobId)}>
                        {retrying === letter.jobId && <span className="spinner-border spinner-border-sm me-1" aria-hidden="true" />}
                        Retry
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {items.length > SHOWN && <p className="small text-body-secondary mt-2 mb-0">The first {SHOWN} of {items.length}.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
