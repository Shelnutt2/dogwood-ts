/** The generators' model of schemas and values, and how each is written down. */
import type { Rng } from './prng.ts';

export type Ty =
  | { k: 'Long' | 'String' | 'Bool' | 'decimal' | 'datetime' | 'duration' | 'ipaddr' }
  /** `name` is the entity type's unqualified name in the schema's namespace. */
  | { k: 'entity'; name: string }
  | { k: 'set'; of: Ty }
  | { k: 'record'; fields: Field[] };
export interface Field { name: string; type: Ty; optional: boolean }

export interface EntityDecl {
  name: string;
  attrs: Field[];
  /** Entity types this one may be a member of (`entity User in [Group]`). */
  memberOf: string[];
  /** `entity Tier enum ["gold", "silver"]`. */
  enumIds?: string[];
  tags?: Ty;
  /** The ids the trace generator draws from. */
  ids: string[];
}

export interface ActionDecl {
  name: string;
  /** Names of parent actions (action groups). */
  parents: string[];
  /** A group is never the action of an event; it exists to be a parent. */
  group: boolean;
  appliesTo: boolean;
  principals: string[];
  resources: string[];
  /** The `input` group of the context; undefined when the action declares none. */
  input?: Field[];
  inputOptional: boolean;
  output?: Field[];
  /** Other context attributes (`system: { now: datetime }`, `tenant_id: String`, ...). */
  extra: Field[];
}

export interface SchemaModel { ns: string; entities: EntityDecl[]; actions: ActionDecl[]; text: string }

export interface EventKind {
  name: string;
  decision: boolean;
  inputs: boolean;
  outputs: boolean;
  /** Name of the `principalType(A)` field, if the kind declares one. */
  principalField?: string;
  resourceField?: string;
  /** Plain typed fields (`requestId: String`). */
  plain: { name: string; type: 'String' | 'Long' | 'Bool' }[];
  /** A nested record holding a context pin, as `__drupe: { pin session_id: String = context.__drupe.session_id }`. */
  nested?: { group: string; name: string };
  pinPrincipal: boolean;
  pinResource: boolean;
  /** A top-level field pinned to a context path: `pin tenant_id: String = context.tenant_id`. */
  contextPin?: { name: string; path: string[] };
}
export interface EventSchemaModel {
  /** undefined: the built-in default (pinned on callerPrincipal). */
  text?: string;
  kinds: EventKind[];
  /** Effective look-back cap for one window, in seconds. */
  maxWindow: number;
  maxHorizon?: number;
}

export const q = (ns: string, name: string): string => (ns ? `${ns}::${name}` : name);

// ---------------------------------------------------------------- values

export type Val =
  | { t: 'long'; v: bigint }
  | { t: 'string'; v: string }
  | { t: 'bool'; v: boolean }
  /** Decimal text exactly as written (`1.50`). */
  | { t: 'decimal'; v: string }
  | { t: 'entity'; type: string; id: string }
  | { t: 'set'; items: Val[] }
  | { t: 'record'; fields: [string, Val][] }
  | { t: 'ext'; fn: 'datetime' | 'duration' | 'ip'; arg: string };

/** A string literal in the escape syntax shared by Cedar policies and `.log` traces. */
/** One character of a Cedar string literal, as it is written between the quotes. */
function escaped(ch: string): string {
  const cp = ch.codePointAt(0)!;
  if (ch === '"') return '\\"';
  if (ch === '\\') return '\\\\';
  if (ch === '\n') return '\\n';
  if (ch === '\t') return '\\t';
  if (ch === '\r') return '\\r';
  if (ch === '\0') return '\\0';
  if (cp < 0x20 || cp === 0x7f) return `\\u{${cp.toString(16)}}`;
  return ch;
}

export function quote(s: string): string {
  let out = '"';
  for (const ch of s) out += escaped(ch);
  return out + '"';
}

/**
 * `s` as the text of a `like` pattern that matches exactly `s`, without the quotes: every character
 * written as in a string literal, and `*` written `\*` so that it is a star and not a wildcard.
 * One pass over the characters: a backslash of `s` is escaped once, and no escape is escaped again.
 */
export function likeLiteral(s: string): string {
  let out = '';
  for (const ch of s) out += ch === '*' ? '\\*' : escaped(ch);
  return out;
}

/** A value as a `.log` trace writes it. */
export function traceValue(v: Val): string {
  switch (v.t) {
    case 'long': return v.v.toString();
    case 'string': return quote(v.v);
    case 'bool': return String(v.v);
    case 'decimal': return v.v;
    case 'entity': return `${v.type}::${quote(v.id)}`;
    case 'set': return `[${v.items.map(traceValue).join(', ')}]`;
    case 'record': return `{ ${v.fields.map(([k, x]) => `${k}: ${traceValue(x)}`).join(', ')} }`;
    case 'ext': return `${v.fn}(${quote(v.arg)})`;
  }
}

/** A value as a Cedar expression writes it. */
export function cedarValue(v: Val): string {
  switch (v.t) {
    case 'long': return v.v < 0n ? `(${v.v.toString()})` : v.v.toString();
    case 'string': return quote(v.v);
    case 'bool': return String(v.v);
    case 'decimal': return `decimal(${quote(v.v)})`;
    case 'entity': return `${v.type}::${quote(v.id)}`;
    case 'set': return `[${v.items.map(cedarValue).join(', ')}]`;
    case 'record': return `{ ${v.fields.map(([k, x]) => `${k}: ${cedarValue(x)}`).join(', ')} }`;
    case 'ext': return `${v.fn}(${quote(v.arg)})`;
  }
}

/** A value as a temporal term writes it (no sets, records or extension types other than decimal). */
export function termValue(v: Val): string {
  switch (v.t) {
    case 'long': return v.v.toString();
    case 'decimal': return `decimal(${quote(v.v)})`;
    default: return cedarValue(v);
  }
}

export const I64_MAX = 2n ** 63n - 1n;
export const I64_MIN = -(2n ** 63n);

const LONGS: bigint[] = [0n, 1n, 2n, 3n, 5n, 10n, 100n, 1000n, -1n, -5n];
const EDGE_LONGS: bigint[] = [I64_MAX, I64_MIN, I64_MAX - 1n, I64_MIN + 1n, 2n ** 53n, 2n ** 53n + 1n, -(2n ** 53n) - 1n, 4294967296n];
const STRINGS = ['a', 'b', 'c', 'alice', 'bob'];
const EDGE_STRINGS = ['', ' ', 'a b', 'A', 'ü', 'é', '😀', 'a"b', 'a\\b', 'line\nbreak', 'tab\there', '*', 'a*b', 'null', 'true', '0', '//x', 'a::b', '{', '}', ',', ':', '[x]', 'x\r', 'naïve\u0301', '\u00a0', 'ab', 'abc', 'aa', 'a.b', '%', "it's", '\u{7f}', '\u{1}'];
const DECIMALS = ['0.0', '0.5', '1.0', '1.50', '1.5', '10.25', '-1.5', '2.0', '0.0001', '100.0'];
const EDGE_DECIMALS = ['922337203685477.5807', '-922337203685477.5808', '0.00', '-0.0', '1.5000', '01.5', '0.1', '0.10'];

/**
 * The values one case draws from. Small on purpose: predicates, constants and
 * events must collide often for verdicts to be mixed.
 */
export class Pools {
  longs: bigint[];
  strings: string[];
  decimals: string[];
  rng: Rng;

  constructor(rng: Rng) {
    this.rng = rng;
    this.longs = [...rng.sample(LONGS, rng.range(2, 4)), ...(rng.chance(0.35) ? rng.sample(EDGE_LONGS, 1) : [])];
    this.strings = [...rng.sample(STRINGS, rng.range(2, 3)), ...(rng.chance(0.45) ? rng.sample(EDGE_STRINGS, rng.range(1, 2)) : [])];
    this.decimals = [...rng.sample(DECIMALS, 3), ...(rng.chance(0.3) ? rng.sample(EDGE_DECIMALS, 1) : [])];
  }
  long(): bigint { return this.rng.pick(this.longs); }
  string(): string { return this.rng.pick(this.strings); }
  decimal(): string { return this.rng.pick(this.decimals); }
}

/** A value of type `t`. `schema` supplies entity ids; optional record fields are sometimes left out. */
export function valueOf(t: Ty, schema: SchemaModel, pools: Pools, depth = 0): Val {
  const rng = pools.rng;
  switch (t.k) {
    case 'Long': return { t: 'long', v: pools.long() };
    case 'String': return { t: 'string', v: pools.string() };
    case 'Bool': return { t: 'bool', v: rng.chance(0.5) };
    case 'decimal': return { t: 'decimal', v: pools.decimal() };
    case 'datetime': return { t: 'ext', fn: 'datetime', arg: rng.pick(['1970-01-01T00:00:00Z', '2026-06-01T12:00:00Z', '2026-06-01', '2026-06-01T12:00:00.500+0100']) };
    case 'duration': return { t: 'ext', fn: 'duration', arg: rng.pick(['1h', '90m', '1d2h3m4s5ms', '-5s', '0ms']) };
    case 'ipaddr': return { t: 'ext', fn: 'ip', arg: rng.pick(['10.0.0.1', '127.0.0.1', '192.168.1.0/24', '::1', 'ff00::/8']) };
    case 'entity': {
      const e = schema.entities.find((x) => x.name === t.name)!;
      return { t: 'entity', type: q(schema.ns, e.name), id: rng.pick(e.ids) };
    }
    case 'set': {
      const n = rng.weighted([[2, 0], [3, 1], [3, 2], [1, 3]] as const);
      return { t: 'set', items: Array.from({ length: n }, () => valueOf(t.of, schema, pools, depth + 1)) };
    }
    case 'record':
      return { t: 'record', fields: t.fields.filter((f) => !f.optional || rng.chance(0.6)).map((f) => [f.name, valueOf(f.type, schema, pools, depth + 1)]) };
  }
}

export const sameType = (a: Ty, b: Ty): boolean => {
  if (a.k !== b.k) return false;
  if (a.k === 'entity') return a.name === (b as typeof a).name;
  if (a.k === 'set') return sameType(a.of, (b as typeof a).of);
  if (a.k === 'record') {
    const bf = (b as typeof a).fields;
    return a.fields.length === bf.length && a.fields.every((f, i) => f.name === bf[i]!.name && f.optional === bf[i]!.optional && sameType(f.type, bf[i]!.type));
  }
  return true;
};

/** Every leaf (non-record) attribute under `fields`, with its dotted path and whether every step is required. */
export function leaves(fields: Field[], prefix: string[] = [], required = true): { path: string[]; type: Ty; required: boolean }[] {
  const out: { path: string[]; type: Ty; required: boolean }[] = [];
  for (const f of fields) {
    const path = [...prefix, f.name];
    const req = required && !f.optional;
    if (f.type.k === 'record') out.push(...leaves(f.type.fields, path, req));
    else out.push({ path, type: f.type, required: req });
  }
  return out;
}
