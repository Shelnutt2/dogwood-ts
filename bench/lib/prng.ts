/**
 * Seeded pseudo-random numbers for the benchmark workloads. Nothing here uses
 * `Math.random` or the clock, so a workload is a pure function of its seed.
 */

/** Mix three 32-bit integers into one (murmur3-style finalizer). */
export function mix32(a: number, b: number, c: number): number {
  let h = (a | 0) ^ 0x9e3779b9;
  for (const x of [b | 0, c | 0]) {
    h ^= Math.imul(x, 0x85ebca6b);
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** mulberry32: small, fast, and good enough for workload shaping. */
export class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed | 0; }
  /** A uniform unsigned 32-bit integer. */
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
  /** Uniform in [0, 1). */
  float(): number { return this.next() / 4294967296; }
  /** Uniform integer in [0, n). */
  int(n: number): number { return Math.floor(this.float() * n); }
  /** Uniform integer in [lo, hi]. */
  range(lo: number, hi: number): number { return lo + this.int(hi - lo + 1); }
  chance(p: number): boolean { return this.float() < p; }
  pick<T>(items: readonly T[]): T { return items[this.int(items.length)]!; }
}

/** FNV-1a over a string, for verdict digests. */
export function fnv1a(s: string, h = 0x811c9dc5): number {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
