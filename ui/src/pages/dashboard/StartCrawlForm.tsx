import { useState, type FormEvent } from "react";

import { api, messageOf } from "../../api";
import { SiteSelect } from "../../components/SiteSelect";
import { createLogger } from "../../logger";
import type { CrawlMode, Site } from "../../types";

const log = createLogger("start-crawl");

/** The two crawl modes (ADR-018), in the select's order: the default first. */
export const CRAWL_MODE_OPTIONS: Array<{ value: CrawlMode; label: string; hint: string }> = [
  { value: "incremental", label: "Incremental", hint: "Unchanged pages can answer 304 and aren't downloaded again." },
  { value: "full", label: "Full", hint: "Every page is downloaded again. Only changed content makes a new version." },
];

/**
 * Admin only: POST /crawls. It can take seconds (the API checks robots.txt
 * for each start URL before queuing it), so the button shows a spinner. The
 * site's row picks the new crawl up on its next poll.
 */
export function StartCrawlForm({ sites }: { sites: Site[] }) {
  const [siteId, setSiteId] = useState(sites[0]?.id ?? "");
  const [maxPages, setMaxPages] = useState(20);
  const [maxDepth, setMaxDepth] = useState(2);
  const [mode, setMode] = useState<CrawlMode>("incremental");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setOutcome(null);
    try {
      log.info("starting a crawl", { site: siteId, maxPages, maxDepth, mode });
      const started = await api.startCrawl({ site: siteId, maxPages, maxDepth, mode });
      log.info("crawl started", { crawlId: started.crawl.id, site: siteId, mode: started.crawl.mode, queued: started.queued, refused: started.refused.length });
      const refused = started.refused.length > 0 ? `, ${started.refused.length} refused by scope or robots.txt` : "";
      setOutcome({ ok: true, text: `Crawl ${started.crawl.id} (${started.crawl.mode}) started: ${started.queued} start URL(s) queued${refused}. Its row updates within 5 seconds.` });
    } catch (error) {
      setOutcome({ ok: false, text: messageOf(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card mb-4">
      <div className="card-header">Start a crawl</div>
      <form className="card-body" onSubmit={submit}>
        <div className="mb-2">
          <label htmlFor="crawl-site" className="form-label small">
            Site
          </label>
          <SiteSelect id="crawl-site" sites={sites} value={siteId} onChange={setSiteId} />
        </div>
        <div className="row g-2 mb-2">
          <div className="col">
            <label htmlFor="crawl-pages" className="form-label small">
              Page limit
            </label>
            <input id="crawl-pages" type="number" min={1} max={10000} className="form-control" value={maxPages} onChange={(e) => setMaxPages(Number(e.target.value))} />
          </div>
          <div className="col">
            <label htmlFor="crawl-depth" className="form-label small">
              Depth
            </label>
            <input id="crawl-depth" type="number" min={0} max={20} className="form-control" value={maxDepth} onChange={(e) => setMaxDepth(Number(e.target.value))} />
          </div>
        </div>
        <div className="mb-3">
          <label htmlFor="crawl-mode" className="form-label small">
            Mode
          </label>
          <select id="crawl-mode" className="form-select" value={mode} onChange={(e) => setMode(e.target.value as CrawlMode)} aria-describedby="crawl-mode-hint">
            {CRAWL_MODE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <div id="crawl-mode-hint" className="form-text">
            {CRAWL_MODE_OPTIONS.find((option) => option.value === mode)?.hint}
          </div>
        </div>
        <button type="submit" className="btn btn-primary w-100" disabled={busy || siteId === ""}>
          {busy && <span className="spinner-border spinner-border-sm me-2" aria-hidden="true" />}
          {busy ? "Starting…" : "Start crawl"}
        </button>
        {outcome && <div className={`alert ${outcome.ok ? "alert-success" : "alert-danger"} small py-2 mt-3 mb-0`}>{outcome.text}</div>}
      </form>
    </div>
  );
}
