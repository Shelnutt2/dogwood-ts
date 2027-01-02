/** A small seeded PRNG for the fuzzer (mulberry32) and a string/number hash (FNV-1a). No dependencies. */

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform integer in [0, n). */
  int(n: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
}

export function hash32(...parts: (number | string)[]): number {
  let h = 0x811c9dc5;
  const byte = (b: number) => { h ^= b & 0xff; h = Math.imul(h, 0x01000193); };
  for (const p of parts) {
    if (typeof p === 'number') { for (let i = 0; i < 4; i++) byte(p >>> (8 * i)); byte(0x6e); }
    else { for (let i = 0; i < p.length; i++) { const c = p.charCodeAt(i); byte(c); byte(c >>> 8); } byte(0x73); }
  }
  // Final avalanche, so nearby iteration numbers give unrelated streams.
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return h >>> 0;
}

export function makeRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => (n <= 1 ? 0 : Math.floor(next() * n));
  return {
    next,
    int,
    pick: <T>(items: readonly T[]): T => items[int(items.length)]!,
    chance: (p: number): boolean => next() < p,
  };
}
