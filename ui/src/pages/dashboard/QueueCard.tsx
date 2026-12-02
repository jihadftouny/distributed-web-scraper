import { api } from "../../api";
import { ErrorAlert, Loading } from "../../components/Feedback";
import { usePolling } from "../../hooks";

/** Queue length and active workers, once for every site (they share the queue): GET /health, every 5 seconds. */
export function QueueCard() {
  const { data: health, error } = usePolling(api.health);

  return (
    <div className="card mb-4">
      <div className="card-header d-flex justify-content-between align-items-center">
        <span>Queue and workers</span>
        {health && <span className={`badge ${health.status === "ok" ? "text-bg-success" : "text-bg-danger"}`}>{health.status}</span>}
      </div>
      <div className="card-body">
        <ErrorAlert error={error} />
        {!health && !error && <Loading />}
        {health && !health.queue && <p className="text-danger mb-0">Redis is down: no queue to read.</p>}
        {health?.queue && (
          <>
            <div className="row text-center mb-3">
              <div className="col">
                <div className="fs-2 fw-semibold">{health.queue.length}</div>
                <div className="small text-body-secondary">queue length</div>
              </div>
              <div className="col">
                <div className="fs-2 fw-semibold">{health.queue.workers.count}</div>
                <div className="small text-body-secondary">active workers</div>
              </div>
            </div>
            <dl className="row small mb-0">
              <dt className="col-7 fw-normal text-body-secondary">waiting</dt>
              <dd className="col-5 mb-1">{health.queue.waiting}</dd>
              <dt className="col-7 fw-normal text-body-secondary">waiting out a retry delay</dt>
              <dd className="col-5 mb-1">{health.queue.delayed}</dd>
              <dt className="col-7 fw-normal text-body-secondary">running now</dt>
              <dd className="col-5 mb-1">{health.queue.active}</dd>
              <dt className="col-7 fw-normal text-body-secondary">failed (dead-letter queue)</dt>
              <dd className={`col-5 mb-1 ${health.queue.failed > 0 ? "text-danger" : ""}`}>{health.queue.failed}</dd>
              <dt className="col-7 fw-normal text-body-secondary">workers</dt>
              <dd className="col-5 mb-1 text-break">{health.queue.workers.names.join(", ") || "none"}</dd>
              <dt className="col-7 fw-normal text-body-secondary">Postgres / Redis</dt>
              <dd className="col-5 mb-0">
                {health.checks.postgres} / {health.checks.redis}
              </dd>
            </dl>
          </>
        )}
      </div>
    </div>
  );
}
