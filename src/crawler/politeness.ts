import { createLogger } from "../shared/logger.js";

const log = createLogger("politeness");

/**
 * TODO(M2): placeholder, replaced by the shared token bucket in Redis.
 *
 * Keeps at least `minIntervalMs` between two requests to the same host, but
 * it only knows about THIS process. With 4 worker containers, each would keep
 * its own gap and the site would get 4 times the rate. The brief says exactly
 * that a delay inside each worker fails; M2's Redis token bucket, shared by
 * every worker, is the real rate limit.
 */
export class PoliteDelay {
  private readonly nextSlotAt = new Map<string, number>();

  constructor(
    private readonly clock: { now(): number; sleep(ms: number): Promise<void> } = {
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  ) {}

  /** Waits until this host's next free slot. Returns how long it waited, in ms. */
  async waitTurn(host: string, minIntervalMs: number): Promise<number> {
    const now = this.clock.now();
    const slot = Math.max(now, this.nextSlotAt.get(host) ?? now);
    // Reserve the slot BEFORE sleeping, with no await in between: a second
    // caller arriving while we sleep gets the slot after ours, never the same one.
    this.nextSlotAt.set(host, slot + minIntervalMs);
    const waitMs = slot - now;
    if (waitMs > 0) {
      log.debug("waiting for the host's next slot", { host, waitMs });
      await this.clock.sleep(waitMs);
    }
    return waitMs;
  }
}
