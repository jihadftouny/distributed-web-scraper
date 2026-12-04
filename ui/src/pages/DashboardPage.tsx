import { api } from "../api";
import { useAuth } from "../auth";
import { ErrorAlert, Loading } from "../components/Feedback";
import { useApi } from "../hooks";
import { DeadLetters } from "./dashboard/DeadLetters";
import { QueueCard } from "./dashboard/QueueCard";
import { SiteRow } from "./dashboard/SiteRow";
import { StartCrawlForm } from "./dashboard/StartCrawlForm";

/**
 * The dashboard (ADR-015). Everyone: one row per site with its latest
 * crawl's progress and errors, and the queue length and workers once. An
 * admin also gets the start-crawl form and the failed-jobs list. Each part
 * asks the API every 5 seconds on its own (usePolling), so the screen is at
 * most 5 seconds behind.
 */
export function DashboardPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const sites = useApi(api.sites);

  return (
    <>
      <div className="d-flex align-items-baseline gap-3 mb-3">
        <h1 className="h3 mb-0">Dashboard</h1>
        <span className="text-body-secondary small">updates every 5 seconds</span>
      </div>
      <div className="row g-4">
        <div className="col-lg-8">
          <ErrorAlert error={sites.error} />
          {sites.loading && !sites.data && <Loading label="Loading the sites…" />}
          {sites.data?.items.map((site) => <SiteRow key={site.id} site={site} />)}
        </div>
        <div className="col-lg-4">
          <QueueCard />
          {isAdmin ? (
            sites.data && <StartCrawlForm sites={sites.data.items} />
          ) : (
            <p className="text-body-secondary small">Signed in as a viewer: read-only. An admin can start crawls and retry failed jobs.</p>
          )}
        </div>
      </div>
      {isAdmin && <DeadLetters />}
    </>
  );
}
