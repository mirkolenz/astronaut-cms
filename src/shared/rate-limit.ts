import { z } from "astro/zod";

const WINDOW_MS = 60_000;
const MAX_CALLERS = 4096;
const ipv4 = z.ipv4();
const ipv6 = z.ipv6();

interface Window {
  /** When counting starts over. */
  until: number;
  count: number;
}

/** The network an address belongs to, for IPv6 the /64 one subscriber gets, who could take a new address for every request. */
export function networkOf(address?: string): string | undefined {
  if (!address) return undefined;

  // Give native and mapped IPv4 the same key, without grouping either by IPv6 prefix.
  const native = !address.includes(":");

  if (!(native ? ipv4 : ipv6).safeParse(address).success) return undefined;

  const literal = native ? `::ffff:${address}` : address;
  const canonical = new URL(`http://[${literal}]`).hostname.slice(1, -1);

  if (canonical.startsWith("::ffff:")) return canonical;

  const [head = [], tail = []] = canonical
    .split("::")
    .map((part) => part.split(":").filter(Boolean));

  while (head.length + tail.length < 8) head.push("0");

  return head.concat(tail).slice(0, 4).join(":");
}

/** Best effort per warm instance. Cold starts reset the counters. */
export class RateLimiter {
  private readonly perMinute: number;
  private readonly callers = new Map<string, Window>();

  constructor(perMinute: number) {
    this.perMinute = perMinute;
  }

  /** Counts an allowed request and returns zero, or the seconds to wait if refused. */
  count(caller: string): number {
    const now = Date.now();
    let window = this.callers.get(caller);

    if (!window || window.until <= now) {
      // Fixed windows expire in insertion order. At capacity, evict the oldest active one.
      for (const [key, entry] of this.callers) {
        if (entry.until > now && this.callers.size < MAX_CALLERS) break;

        this.callers.delete(key);
      }

      window = { until: now + WINDOW_MS, count: 0 };
      this.callers.set(caller, window);
    }

    if (window.count >= this.perMinute) return Math.ceil((window.until - now) / 1000);

    window.count++;

    return 0;
  }
}
