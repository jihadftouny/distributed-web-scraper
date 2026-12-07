import { isNetworkError, parseRetryAfterMs } from "../crawler/backoff.js";
import { createLogger } from "../shared/logger.js";
import { ModelCallError, type FetchFn } from "./types.js";

const log = createLogger("models");

/**
 * One JSON POST to a model provider, logged: the URL (keys travel in headers,
 * never in the URL, so the log never holds one), the status, the size and the
 * time. A failure becomes a ModelCallError the queue can decide on.
 */
export async function postJson(fetchFn: FetchFn, url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<unknown> {
  const startedAt = Date.now();
  const payload = JSON.stringify(body);
  let response: Awaited<ReturnType<FetchFn>>;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const ms = Date.now() - startedAt;
    log.warn("model call failed before an answer", { url, ms, error });
    if (isNetworkError(error)) throw new ModelCallError(`network error calling ${url}: ${error instanceof Error ? error.message : String(error)}`, { network: true });
    throw error;
  }
  const text = await response.text();
  const ms = Date.now() - startedAt;
  log.info("model call", { url, status: response.status, sentBytes: payload.length, receivedBytes: text.length, ms });
  if (!response.ok) {
    // The body explains the error (quota, bad model name); it never contains the key.
    const detail = text.slice(0, 300).replace(/\s+/g, " ");
    log.warn("model call refused", { url, status: response.status, detail });
    throw new ModelCallError(`HTTP ${response.status} from ${url}: ${detail}`, {
      status: response.status,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), Date.now()),
    });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ModelCallError(`answer from ${url} is not JSON`, { status: 502 });
  }
}
