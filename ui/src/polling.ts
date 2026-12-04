import { createLogger } from "./logger";

const log = createLogger("polling");

/** ADR-015: the dashboard asks again every 5 seconds (so it can be up to 5 s behind). */
export const POLL_INTERVAL_MS = 5_000;

/**
 * Runs `task` now, then every `intervalMs`, and returns stop(). Plain
 * TypeScript, no React, so the tests can drive it with fake timers;
 * usePolling() is the React side.
 *
 * - Each run gets an AbortSignal for its requests.
 * - A tick is skipped while the previous run is still going, so a slow API
 *   never piles up requests.
 * - stop() clears the timer and aborts the run in flight: nothing keeps
 *   asking, and no late answer lands, once the component has gone.
 */
export function startPolling(task: (signal: AbortSignal) => Promise<void>, intervalMs = POLL_INTERVAL_MS): () => void {
  let controller: AbortController | null = null;
  let running = false;
  let stopped = false;

  const tick = (): void => {
    if (stopped || running) return;
    running = true;
    controller = new AbortController();
    task(controller.signal)
      .catch((error: unknown) => log.error("a polling run threw", { error })) // the task handles its own errors; this is the last net
      .finally(() => {
        running = false;
      });
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
    controller?.abort();
  };
}
