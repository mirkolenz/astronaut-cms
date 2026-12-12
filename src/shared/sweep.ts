/** How many tracked keys it takes before expiry is worth scanning for. */
const SWEEP_THRESHOLD = 64;

/** And how rarely, so a burst of requests does not each pay for the O(keys) scan. */
const SWEEP_INTERVAL_MS = 10_000;

/**
 * Drops the expired entries of an in-memory map now and then, so it stays
 * bounded by what is currently in use rather than by everything the instance
 * has served. Only once the map has grown and only every few seconds.
 */
export class Sweeper {
  private last = 0;

  run<V>(map: Map<string, V>, now: number, expired: (value: V) => boolean): void {
    if (map.size <= SWEEP_THRESHOLD || now - this.last < SWEEP_INTERVAL_MS) return;

    this.last = now;

    for (const [key, value] of map) {
      if (expired(value)) map.delete(key);
    }
  }
}
