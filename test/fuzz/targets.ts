/**
 * The fuzz targets and the invariants checked on every input:
 *
 *  - the only exception that may escape a parser, macro expansion, validation
 *    or `new Engine` is `DogwoodError`;
 *  - `Engine.process` never throws, and never reports an internal JavaScript
 *    error (stack overflow, TypeError, ...) as its deny reason;
 *  - parser results are well formed (see the `sanity*` checks);
 *  - an error message is not absurdly larger than the input that caused it.
 *
 * Time and memory bounds are checked by the callers (worker.ts).
 */
import { DEFAULT_MACROS } from '../../src/default-macros.ts';
import { Engine, type Options, type Outcome } from '../../src/engine.ts';
import { unvalidated } from '../../src/internal/unvalidated.ts';
import { DogwoodError } from '../../src/lexer.ts';
import { expandPolicies } from '../../src/macros.ts';
import { parse } from '../../src/parser.ts';
import { parseEventSchema, parseSchema, resolve, type EventSchema, type Schema, type Type } from '../../src/schema.ts';
import { MAX_EVENT_STRING_LENGTH } from '../../src/snapshot.ts';
import { parseTrace, parseTraceLine, type Event } from '../../src/trace.ts';
import type { Value } from '../../src/values.ts';
import type { ExecTarget } from './families.ts';
import { FIXED_SCHEMA, FIXED_TRACE, UNPINNED_EVENT_SCHEMA } from './seeds.ts';

/** A parser returned something that is not a valid result. */
export class SanityError extends Error { override name = 'SanityError'; }
/** `Engine.process` caught an internal JavaScript error and reported it as a deny reason. */
export class SwallowedError extends Error { override name = 'SwallowedError'; }

export type Kind = 'crash' | 'swallowed' | 'sanity';
export interface Result {
  outcome: 'accept' | 'reject' | 'finding';
  ms: number;
  kind?: Kind;
  /** Exception class name. */
  cls?: string;
  message?: string;
  /** Where it came from: the recursion cycle for a stack overflow, otherwise the innermost `src/` frame. */
  sig?: string;
}

/** Small enough that a hostile policy cannot make one request expensive; overrun is a DogwoodError deny. */
const STEP_BUDGET = 20_000;
const EVAL_EVENT_BYTES = 256 * 1024 * 1024;
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

const INTERNAL = /Maximum call stack size exceeded|Cannot read propert|is not a function|is not iterable|is not a constructor|Cannot convert|Cannot mix BigInt|Invalid (?:array|string) length|is not defined|could not be cloned|out of memory|(?:undefined|null) is not (?:an? |iterable)|Reduce of empty array/;

function checkOutcome(o: Outcome): void {
  for (const text of [o.reason, ...(o.decision?.errors ?? [])]) {
    if (text !== undefined && INTERNAL.test(text)) throw new SwallowedError(text.slice(0, 300));
  }
}
/** Run a step whose DogwoodError is an ordinary rejection; anything else propagates as a finding. */
function sub<T>(f: () => T): T | undefined {
  try { return f(); } catch (e) {
    if (e instanceof DogwoodError) { checkMessage(e); return undefined; }
    throw e;
  }
}
let currentLength = 0;
/**
 * A diagnostic must stay in proportion to its input. The type checker reports a finding for every request
 * environment a policy is wrong in, so a short policy can earn a line per action of the schema (7 times the
 * policy's length was measured against a schema of 40 actions, and 4.2 times by the fuzzer against the fixed
 * schema here); what this is here to catch is a message that grows faster than the input, such as a type
 * printed in full.
 */
const MESSAGE_PER_CHARACTER = 64;
function checkMessage(e: Error): void {
  if (e.message.length > 2000 + MESSAGE_PER_CHARACTER * currentLength) throw new SanityError(`error message of ${e.message.length} characters for an input of ${currentLength}`);
}

const FIXED_EVENTS: Event[] = FIXED_TRACE.map(parseTraceLine);
/**
 * Parsing the built-in macro library is most of the cost of building an
 * Engine, so it is replaced by an empty library when the policy text cannot
 * be calling it. Semantically the same, several times faster.
 */
const NO_LIBRARY = { macros: '' };
const library_ = (policies: string): { macros?: string } => (/count_within|sum_within|count_distinct_within|bind/.test(policies) ? {} : NO_LIBRARY);

/**
 * Every window in a tree, found without recursion. A window the parser returns is a number of seconds, whatever
 * its sign and size (one a macro nothing calls may hold is never used); one in a policy set that loaded with
 * validation on is a positive whole number of seconds that a JS number counts exactly.
 */
function checkWindows(root: unknown, loaded: boolean): void {
  const todo: unknown[] = [root];
  let budget = 200_000;
  while (todo.length && budget-- > 0) {
    const x = todo.pop();
    if (typeof x !== 'object' || x === null) continue;
    if (x instanceof Map) { for (const v of x.values()) todo.push(v); continue; }
    if (Array.isArray(x)) { for (const v of x) todo.push(v); continue; }
    const seconds = (x as { seconds?: unknown }).seconds;
    if (Object.hasOwn(x, 'seconds') && Object.keys(x).length === 1) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds)) throw new SanityError(`the parser returned a window of ${String(seconds)} seconds`);
      if (loaded && !(Number.isSafeInteger(seconds) && seconds > 0)) throw new SanityError(`a policy set loaded with a window of ${seconds} seconds in a condition`);
    }
    for (const v of Object.values(x)) todo.push(v);
  }
}

function policyTarget(input: string): void {
  const file = parse(input);
  checkWindows(file, false);
  const expanded = sub(() => expandPolicies(file, library_(input).macros ?? DEFAULT_MACROS));
  const base: Options = { policies: input, schema: FIXED_SCHEMA, stepBudget: STEP_BUDGET, ...library_(input) };
  // Validated: alternately under the pinned default event schema and the unpinned one.
  const validated = sub(() => new Engine({ ...base, experimentalArithmetic: true, ...(input.length % 2 ? { eventSchema: UNPINNED_EVENT_SCHEMA } : {}) }));
  if (validated && expanded) checkWindows(expanded, true);
  // Unvalidated, so the pin walk and the evaluators see every tree the parser can build.
  const engine = sub(() => unvalidated(() => new Engine(base)));
  if (engine) for (const ev of FIXED_EVENTS) checkOutcome(engine.process(ev));
}

/**
 * Parse, then decide one request whose `context.input.s` ('a's) and `.t` ('*'s) are four times as long as the
 * policy text, up to what the engine takes in one event: the two strings are in the context and in the logged
 * fields, and an event whose strings total more than `MAX_EVENT_STRING_LENGTH` is refused whatever the options.
 * (A family timed a third time, at sixteen times its first size, reached that limit and was reported as a
 * request that was not recorded.)
 */
const EVAL_STRING_LENGTH = Math.floor(MAX_EVENT_STRING_LENGTH / 4) - 4096;
function policyEvalTarget(input: string): void {
  parse(input);
  // The request grows with the policy text (that is the point), so the event bounds are raised out of the way.
  const engine = unvalidated(() => new Engine({ policies: input, schema: FIXED_SCHEMA, stepBudget: STEP_BUDGET, maxEventBytes: EVAL_EVENT_BYTES, maxWindowBytes: 4 * EVAL_EVENT_BYTES, ...library_(input) }));
  const doc = new Map<string, Value>([['doc', 'd'], ['n', { k: 'long', v: 5n }], ['s', 'a'.repeat(Math.min(4 * input.length, EVAL_STRING_LENGTH))], ['t', '*'.repeat(Math.min(4 * input.length, EVAL_STRING_LENGTH))]]);
  const who: Value = { k: 'entity', type: 'Fz::User', id: 'u1' }, what: Value = { k: 'entity', type: 'Fz::Box', id: 'b1' };
  const ev: Event = {
    ts: 1, ns: 'Fz::Action', action: 'Read', kind: 'request', principal: { type: 'Fz::User', id: 'u1' }, resource: { type: 'Fz::Box', id: 'b1' },
    context: new Map<string, Value>([['input', { k: 'record', fields: doc }]]),
    logged: new Map<string, Value>([['input', { k: 'record', fields: doc }], ['callerPrincipal', who], ['callerResource', what], ['requestId', 'r']]),
    entities: new Map(),
  };
  const o = engine.process(ev);
  checkOutcome(o);
  if (!o.recorded) throw new SanityError(`the evaluation request was not recorded: ${o.reason}`);
}

const TYPE_KINDS = new Set(['prim', 'set', 'record', 'ref']);
function sanitySchema(s: Schema): void {
  const todo: unknown[] = [...s.types.values()];
  for (const a of s.actions.values()) if (a.context !== undefined) todo.push(a.context);
  let budget = 50_000;
  while (todo.length && budget-- > 0) {
    const t = todo.pop() as Type;
    if (!t || typeof t !== 'object' || !TYPE_KINDS.has(t.k)) throw new SanityError(`parseSchema produced a type that is not a Type (${typeof t})`);
    // `resolve` gives up after a fixed number of aliases and hands back the reference, which is then read as an entity type.
    const r = resolve(s, t);
    if (t.k === 'ref' && r && r.k === 'ref' && (s.types.has(r.name) || s.types.has(`${r.ns}::${r.name}`))) {
      throw new SanityError('parseSchema accepted a common type that never resolves (an alias cycle, or a chain longer than resolve follows); it is treated as an entity type');
    }
    if (t.k === 'set') todo.push(t.of);
    else if (t.k === 'record') for (const a of t.attrs.values()) todo.push(a.type);
  }
}

/** A value of type `t`, bounded by `fuel` so recursive or huge types cannot run the harness itself out of stack. */
function synth(s: Schema, t: Type, depth: number, fuel: { n: number }): Value {
  if (depth > 8 || fuel.n-- <= 0) return '';
  const r = resolve(s, t);
  if (!r || typeof r !== 'object') return '';
  switch (r.k) {
    case 'prim':
      if (r.name === 'String') return 's';
      if (r.name === 'Bool') return true;
      if (r.name === 'Long') return { k: 'long', v: 1n };
      if (r.name === 'decimal') return { k: 'decimal', v: 15000n };
      if (r.name === 'datetime') return { k: 'datetime', v: 0n };
      if (r.name === 'duration') return { k: 'duration', v: 1000n };
      return { k: 'ip', v: 1n, prefix: 32, bits: 32 };
    case 'set': return { k: 'set', items: [synth(s, r.of, depth + 1, fuel)] };
    case 'record': {
      const fields = new Map<string, Value>();
      for (const [k, a] of r.attrs) { if (fuel.n <= 0) break; fields.set(k, synth(s, a.type, depth + 1, fuel)); }
      return { k: 'record', fields };
    }
    case 'ref': {
      const type = r.ns && s.entities.has(`${r.ns}::${r.name}`) ? `${r.ns}::${r.name}` : r.name;
      return { k: 'entity', type, id: s.enums.get(type)?.[0] ?? 'e' };
    }
    default: return '';
  }
}
/** One plausible request per declared action (the first few and the last), so schema-driven walks in the engine run. */
function synthEvents(s: Schema): Event[] {
  const out: Event[] = [];
  let last: [string, Schema['actions'] extends Map<string, infer D> ? D : never] | undefined;
  for (const entry of s.actions) last = entry;
  const some = [...[...s.actions].slice(0, 3), ...(last && s.actions.size > 3 ? [last] : [])];
  for (const [id, decl] of some) {
    const cut = id.lastIndexOf('::"');
    if (cut < 0) continue;
    let action: string;
    try { action = JSON.parse(id.slice(cut + 2)) as string; } catch { continue; }
    const ent = (type: string | undefined) => ({ type: type ?? 'Unknown', id: s.enums.get(type ?? '')?.[0] ?? 'e' });
    const principal = ent(decl.principals[0]), resource = ent(decl.resources[0]);
    const context = decl.context ? synth(s, decl.context, 0, { n: 300 }) : undefined;
    const fields = typeof context === 'object' && context.k === 'record' ? context.fields : new Map<string, Value>();
    const logged = new Map<string, Value>([['callerPrincipal', { k: 'entity', ...principal }], ['callerResource', { k: 'entity', ...resource }], ['requestId', 'r'], ['sessionId', 's']]);
    for (const k of ['input', 'output']) { const v = fields.get(k); if (v !== undefined) logged.set(k, v); }
    out.push({ ts: out.length, ns: id.slice(0, cut), action, kind: 'request', principal, resource, context: fields, logged, entities: new Map() });
  }
  return out;
}

function schemaTarget(input: string): void {
  const s = parseSchema(input);
  sanitySchema(s);
  const engine = sub(() => new Engine({ policies: 'permit (principal, action, resource);', schema: input, stepBudget: STEP_BUDGET, ...NO_LIBRARY }));
  if (engine) for (const ev of synthEvents(s)) checkOutcome(engine.process(ev));
  // And a policy scoped to an action group, so the walks over the action hierarchy run.
  const first = s.actions.keys().next().value;
  if (first === undefined) return;
  const scoped = sub(() => new Engine({ policies: `permit (principal, action in [${first}], resource);`, schema: input, stepBudget: STEP_BUDGET, ...NO_LIBRARY }));
  if (scoped) for (const ev of synthEvents(s)) checkOutcome(scoped.process(ev));
}

const ES_POLICIES = `
permit (principal, action == Fz::Action::"Read", resource)
when temporal { formerly within 1h Fz::Action::"Login"::request{ input.doc: context.input.doc } };
forbid (principal, action == Fz::Action::"Write", resource)
when temporal { previous within 1m Fz::Action::"Login"::response{ callerPrincipal: principal } };
permit (principal, action, resource);`;

function sanityEventSchema(es: EventSchema): void {
  const ok = (n: number | undefined) => n !== undefined && Number.isSafeInteger(n) && n > 0;
  if (!ok(es.maxWindow)) throw new SanityError(`parseEventSchema accepted max_window = ${es.maxWindow}`);
  if (es.maxHorizon !== undefined && !ok(es.maxHorizon)) throw new SanityError(`parseEventSchema accepted max_horizon = ${es.maxHorizon}`);
  if (es.maxHorizon !== undefined && es.maxWindow > es.maxHorizon) throw new SanityError('parseEventSchema accepted max_window > max_horizon');
}
function eventSchemaTarget(input: string): void {
  sanityEventSchema(parseEventSchema(input));
  const base: Options = { policies: ES_POLICIES, schema: FIXED_SCHEMA, eventSchema: input, stepBudget: STEP_BUDGET, ...NO_LIBRARY };
  sub(() => new Engine(base));
  const engine = sub(() => unvalidated(() => new Engine(base)));
  if (engine) for (const ev of FIXED_EVENTS) checkOutcome(engine.process(ev));
}

function sanityEvents(events: Event[]): void {
  let budget = 200_000;
  const todo: Value[] = [];
  for (const ev of events) {
    if (typeof ev.ts !== 'number' || Number.isNaN(ev.ts)) throw new SanityError(`parseTrace produced timestamp ${ev.ts}`);
    todo.push(...ev.logged.values(), ...ev.context.values());
    for (const e of ev.entities.values()) todo.push(...e.attrs.values());
  }
  while (todo.length && budget-- > 0) {
    const v = todo.pop()!;
    if (typeof v !== 'object') { if (typeof v !== 'string' && typeof v !== 'boolean') throw new SanityError(`parseTrace produced a ${typeof v} value`); continue; }
    if (v.k === 'set') for (const x of v.items) todo.push(x);
    else if (v.k === 'record') for (const x of v.fields.values()) todo.push(x);
    else if (v.k === 'long' && (v.v < I64_MIN || v.v > I64_MAX)) throw new SanityError('parseTrace produced a Long outside the 64-bit range');
    else if ((v.k === 'decimal' || v.k === 'duration' || v.k === 'datetime') && (v.v < I64_MIN || v.v > I64_MAX)) throw new SanityError(`parseTrace produced a ${v.k} outside the 64-bit range`);
  }
}
const TRACE_OPTIONS: Options = { policies: ES_POLICIES, schema: FIXED_SCHEMA, stepBudget: STEP_BUDGET, ...NO_LIBRARY };
function traceTarget(input: string): void {
  const events = parseTrace(input);
  sanityEvents(events);
  if (!events.length) return;
  const engine = new Engine(TRACE_OPTIONS);
  for (const ev of events) checkOutcome(engine.process(ev));
}

const RUN: Record<ExecTarget, (input: string) => void> = {
  policy: policyTarget, 'policy-eval': policyEvalTarget, schema: schemaTarget, 'event-schema': eventSchemaTarget, trace: traceTarget,
};

/** Function names of the stack frames that are in `src/`, innermost first. */
function srcFrames(stack: string | undefined): string[] {
  const out: string[] = [];
  for (const line of (stack ?? '').split('\n')) {
    const m = /^\s*at (?:async )?(?:(\S+) \()?(?:file:\/\/)?([^\s()]*\/src\/[^\s():]+):(\d+)/.exec(line);
    if (!m) continue;
    const file = m[2]!.slice(m[2]!.lastIndexOf('/') + 1);
    out.push(m[1] ? `${m[1].replace(/^Object\./, '')}@${file}` : `${file}:${m[3]}`);
  }
  return out;
}
function signature(e: Error): string {
  const frames = srcFrames(e.stack);
  if (e instanceof SwallowedError || e instanceof SanityError) return e.message.replace(/\d+/g, 'N').slice(0, 80);
  if (/Maximum call stack/.test(e.message)) return 'recursion in ' + [...new Set(frames.slice(0, 30).filter((f) => f.includes('@')))].sort().join(',');
  return frames[0] ?? 'outside src';
}

/**
 * Rerun a crashing input with a longer stack trace, so a stack overflow can be
 * described by its whole recursion cycle. Only done for findings: capturing
 * long traces on every DogwoodError would slow the whole campaign down.
 */
function withDeepStack(target: ExecTarget, input: string, first: Error): Error {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try { RUN[target](input); } catch (e) {
    if (e instanceof Error && !(e instanceof DogwoodError) && e.constructor === first.constructor) return e;
  } finally { Error.stackTraceLimit = limit; }
  return first;
}

/**
 * A stopwatch for one input: the wall-clock time, or the processor time the process used if that is less.
 * On a busy machine a worker waits for a processor, and waiting is not work: timing by the wall clock alone
 * reported linear inputs as slow whenever the load was high. (An input that really hangs uses both, and the
 * supervisor's watchdog is wall-clock.)
 */
function stopwatch(): () => number {
  const wall = performance.now(), cpu = process.cpuUsage();
  return () => { const used = process.cpuUsage(cpu); return Math.min(performance.now() - wall, (used.user + used.system) / 1000); };
}

export function execute(target: ExecTarget, input: string): Result {
  currentLength = input.length;
  const elapsed = stopwatch();
  try {
    RUN[target](input);
    return { outcome: 'accept', ms: elapsed() };
  } catch (e) {
    const ms = elapsed();
    if (e instanceof DogwoodError) {
      try { checkMessage(e); } catch (s) { return { outcome: 'finding', ms, kind: 'sanity', cls: 'SanityError', message: (s as Error).message, sig: 'huge error message' }; }
      return { outcome: 'reject', ms };
    }
    let err = e instanceof Error ? e : new Error(String(e));
    if (!(err instanceof SanityError) && !(err instanceof SwallowedError)) err = withDeepStack(target, input, err);
    const kind: Kind = err instanceof SanityError ? 'sanity' : err instanceof SwallowedError ? 'swallowed' : 'crash';
    return { outcome: 'finding', ms, kind, cls: err.constructor?.name ?? err.name, message: err.message.slice(0, 300), sig: signature(err) };
  }
}

/** The key under which repeats of one bug are collapsed. */
export const findingKey = (target: ExecTarget, r: Result): string => `${target}|${r.kind}|${r.cls}|${r.sig}`;

/**
 * The per-input time bound, linear in the input's length. Generous on purpose
 * (one GC pause must not trip it); precise super-linear detection is the
 * n/2n/4n timing of the repeated-construct families.
 */
let timeFactor = 1;
/**
 * Loosen every time bound by a factor, for a machine slower than the one the bounds were set on (`--time-factor`;
 * `npm run fuzz`, which CI runs, uses 3). The growth ratios are not affected: they compare a run with itself.
 */
export function setTimeFactor(factor: number): void { timeFactor = factor; }
export const timeBudgetMs = (length: number): number => timeFactor * (100 + 0.01 * length);
