/**
 * Not run: read by `test/own-reads.test.ts`, which must refuse every line
 * that ends in the comment BAD and accept every other one.
 */
interface Options { limit?: number; name: string }
type Shape = { kind: 'a'; only: number } | { kind: 'b' };
interface Complete { limit: number | undefined; name: string }
class Box { optional?: number; constructor() { this.optional = undefined; } }
declare const options: Options, shape: Shape, complete: Complete, box: Box;
declare const table: Record<string, number>, name: string, list: number[], which: 'limit' | 'name', row: Record<string, unknown>;
declare function own<T extends object, K extends keyof T>(o: T, key: K): T[K] | undefined;

export const bad = [
  options.limit, // BAD
  (shape as { only?: number }).only, // BAD
  table[name], // BAD
  table['x'], // BAD
  row['column'], // BAD
  options[which], // BAD
  'limit' in options, // BAD
  ((): number | undefined => { const { limit } = options; return limit; })(), // BAD
];
for (const k in options) bad.push(k); // BAD

export const good = [
  options.name,
  complete.limit,
  complete[which],
  box.optional,
  list[0],
  list.length,
  name[1],
  own(options, 'limit'),
  shape.kind,
  ((): string => { const { name: n } = options; return n; })(),
  // prototype-read: a fixture
  options.limit,
];
