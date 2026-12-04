import { useCallback, useEffect, useState } from "react";

import { messageOf } from "./api";
import { POLL_INTERVAL_MS, startPolling } from "./polling";

/**
 * The two ways a component reads the API: once (useApi), or again every
 * 5 seconds (usePolling, the dashboard). Both take a `load` function, which
 * the component wraps in useCallback with what it depends on: when one of
 * those changes (a filter, a page number), `load` changes, the effect's
 * cleanup cancels the old request, and the effect asks again.
 */

export interface Loaded<T> {
  /** The latest answer; kept while a new one loads, so the screen doesn't blink. */
  data: T | null;
  error: string | null;
  loading: boolean;
}

/** One request when the component appears, and again whenever `load` changes. */
export function useApi<T>(load: (signal: AbortSignal) => Promise<T>): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null, loading: true });

  useEffect(() => {
    const controller = new AbortController();
    setState((previous) => ({ ...previous, loading: true }));
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data, error: null, loading: false });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ data: null, error: messageOf(error), loading: false });
      },
    );
    // The cleanup: React runs it when the component goes, and before running the effect again.
    // In development StrictMode runs every effect twice on purpose; the first request is cancelled here.
    return () => controller.abort();
  }, [load]);

  return state;
}

export interface Polled<T> extends Loaded<T> {
  /** Ask now (after a retry, say) instead of waiting for the next tick. */
  refresh(): void;
}

/** ADR-015: `load` now and every 5 seconds, with useEffect + setInterval (inside startPolling) and its cleanup. */
export function usePolling<T>(load: (signal: AbortSignal) => Promise<T>, intervalMs = POLL_INTERVAL_MS): Polled<T> {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null, loading: true });
  // refresh() bumps this: the effect below runs again, so its cleanup stops the old loop and a new one asks at once.
  const [restarts, setRestarts] = useState(0);

  useEffect(() => {
    const stop = startPolling(async (signal) => {
      try {
        const data = await load(signal);
        if (!signal.aborted) setState({ data, error: null, loading: false });
      } catch (error) {
        if (signal.aborted) return; // stopped on purpose: not an error
        // Keep the last answer on screen, with the error above it: the next tick may work again.
        setState((previous) => ({ data: previous.data, error: messageOf(error), loading: false }));
      }
    }, intervalMs);
    // The cleanup: clears the interval and aborts the request in flight (on unmount, or before restarting).
    return stop;
  }, [load, intervalMs, restarts]);

  const refresh = useCallback(() => setRestarts((count) => count + 1), []);
  return { ...state, refresh };
}
