/**
 * A map and a set keyed by texts whose length, and number, an event chose.
 *
 * V8 in Node 22 and 24 hashes a string of more than 16,383 characters by its
 * length alone. In a `Map` or a `Set` all such strings of one length then lie
 * in one bucket, and finding one compares it with each of the others, reading
 * both as far as they agree: n long keys that differ only at their ends cost
 * n times their length to look into, at every lookup. Measured, a lookup in a
 * `Set` of 200 strings of one length that share all but their ends:
 *
 * | Characters | Node 22.19 | Node 24.24 | Node 26.15 |
 * |-----------:|-----------:|-----------:|-----------:|
 * |     16,383 |     1.2 us |     1.9 us |  under 0.1 |
 * |     16,384 |     117 us |     163 us |     0.5 us |
 * |    100,000 |   2,412 us |   4,638 us |     0.5 us |
 *
 * So here a key that long is not handed to a `Map` whole. It is cut into
 * pieces the engine does hash by their content, and the pieces lead down a
 * tree of maps: a lookup reads the key once (1.3 to 2 ns a character),
 * whatever else the table holds and however alike its keys are. A shorter key
 * goes to one `Map`, as it would without this.
 *
 * Used where an event, or the events of a history, can put many long keys in
 * one table: the members of a set, the rows of an aggregate, an entity's
 * tags, the entities of a request, the arguments of provider calls. Tables
 * keyed by names a schema or a policy declares are plain maps. Nothing here
 * is charged to a budget: the caller charges for a key by its length
 * (`keySteps` in budget.ts).
 */

/** The longest string V8 hashes by its content (`String::kMaxHashCalcLength`). */
export const HASHED_CHARS = 16_383;
/** Characters in one piece of a long key. */
const PIECE = 8192;

class Branch<V> {
  /** The value of the key that ends here; no value of a `TextMap` is undefined. */
  value: V | undefined = undefined;
  /** By the next piece. */
  next: Map<string, Branch<V>> | undefined = undefined;
}

export class TextMap<V extends NonNullable<unknown>> {
  private readonly short = new Map<string, V>();
  /** Keys longer than `HASHED_CHARS`, by their pieces. Made with the first of them: almost no table has one. */
  private long: Branch<V> | undefined = undefined;
  private longs = 0;

  get size(): number { return this.short.size + this.longs; }

  get(key: string): V | undefined {
    if (key.length <= HASHED_CHARS) return this.short.get(key);
    let at = this.long;
    for (let i = 0; i < key.length && at !== undefined; i += PIECE) at = at.next?.get(key.slice(i, i + PIECE));
    return at?.value;
  }

  has(key: string): boolean { return this.get(key) !== undefined; }

  set(key: string, value: V): void {
    if (key.length <= HASHED_CHARS) { this.short.set(key, value); return; }
    let at = this.long ??= new Branch<V>();
    for (let i = 0; i < key.length; i += PIECE) {
      const piece = key.slice(i, i + PIECE), next = at.next ??= new Map<string, Branch<V>>();
      let down = next.get(piece);
      if (down === undefined) next.set(piece, down = new Branch<V>());
      at = down;
    }
    if (at.value === undefined) this.longs++;
    at.value = value;
  }
}

/** A set of texts, as `TextMap` is a map. */
export class TextSet {
  private readonly map = new TextMap<true>();
  get size(): number { return this.map.size; }
  has(key: string): boolean { return this.map.has(key); }
  /** Whether `key` was not in the set before. */
  add(key: string): boolean {
    const before = this.map.size;
    this.map.set(key, true);
    return this.map.size !== before;
  }
}
