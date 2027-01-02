/** The authorizer: load policies once, then `process` events in the order observed. */
import type { Cond, Expr, NamedArg, Policy, Term } from './ast.ts';
import { BUDGET_MESSAGE, Budget, ERROR_STEPS } from './budget.ts';
import { Hierarchy, evaluate, hierarchyOf, type Ctx } from './cedar.ts';
import { DEFAULT_MACROS } from './default-macros.ts';
import { CedarEvaluationError, EngineLimitError, messageOf, type LimitCode } from './errors.ts';
import { HeldGaps } from './held-gaps.ts';
import { DogwoodError } from './lexer.ts';
import { expandPolicies } from './macros.ts';
import { parse } from './parser.ts';
import { assertWellTypedWithProviders } from './provider-typecheck.ts';
import { validateProviders } from './provider-validate.ts';
import { DEFAULT_TIMEOUT_MS, ProviderRun, ProviderSuspend, exportEnums, loadImplementations, parseDeclarations, renameEnumLiterals, requireImplementations, resolveProviders, type Declarations, type ProviderOptions, type ProviderSet } from './providers.ts';
import { KeyIndex, type HistoryIndexer } from './history-index.ts';
import { Incremental, IndexedMonitor, type PlanReport } from './incremental.ts';
import { KeyedQueue } from './keyed-queue.ts';
import { PolicyIndex } from './policy-index.ts';
import { checkLeafBudgets } from './relativize-budget.ts';
import { failsClosed, nonconformingDecisionEvent } from './request-conformance.ts';
import { checkTemporalValidity } from './temporal-validity.ts';
import { checkDerivation } from './event-schema.ts';
import { DEFAULT_EVENT_SCHEMA, conforms, parseEventSchema, namedFieldType, parseSchema, resolve, type ActionDecl, type EventDecl, type EventSchema, type FieldSpec, type Pin, type Schema, type Type } from './schema.ts';
import { hasOwn, member, own, ownCopy } from './own.ts';
import { quotable, readTop, snapshot, valueAt, type PartialEvent, type RawEvent } from './snapshot.ts';
import { DEFAULT_HISTORY_LIMIT, DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_PENDING_BYTES, DEFAULT_MAX_WINDOW_BYTES, MemoryStore, STORE_WIDE, MAX_KEY_LENGTH, estimateBytes, gapQuery, partitionKey, sameGap, seenGap, type GapFilter, type HistoryGap, type HistoryStore, type HistoryWindow, type PruneResult, type RecordResult, type Retention } from './store.ts';
import { assertsIncremental } from './internal/assert-incremental.ts';
import { validationIsOff } from './internal/unvalidated.ts';
import { Monitor, field, requestEnv } from './temporal.ts';
import type { EntityData, EntityUid, Event } from './trace.ts';
import { validate, type ValidateOptions } from './validate.ts';
import { entity, equals, sameText, uid, type Value } from './values.ts';

export interface Options extends ValidateOptions {
  policies: string;
  schema: string;
  eventSchema?: string;
  /** A macro library replacing the built-in one. */
  macros?: string;
  /**
   * `deny` (default, the reference's behaviour): any evaluation error denies the request.
   * `skip`: Cedar's behaviour, where a policy whose evaluation ends in a
   * Cedar evaluation error (a type error, a missing attribute or entity, an
   * overflow, a bad extension value) is ignored. That can drop a `forbid`;
   * the type checker rules out type errors, not every run-time error.
   * Nothing else is ever skipped: the step budget and the engine's other
   * limits, an error in a temporal condition, a failed information provider,
   * an open history gap and any internal error deny under both settings.
   */
  onPolicyError?: 'deny' | 'skip';
  /** Reject an event whose timestamp is earlier than the last one recorded on the same partition key. Default true. */
  monotonicTime?: boolean;
  /**
   * Most events kept for one partition key. When a key is full, its new
   * events are refused (and its requests denied) rather than silently
   * forgetting history; other keys are not affected. Default 100000. Declare
   * `max_horizon` in the event schema so old events can be dropped safely.
   * The in-memory store also caps the events it holds over all keys
   * (`new MemoryStore({ maxEvents, maxBytes })`, see docs/stores.md).
   */
  historyLimit?: number;
  /**
   * Largest event accepted, by its size. Default 4194304 (4 MiB). The size
   * is an upper estimate of the heap the stored event holds
   * (`estimateBytes`: text at two bytes a character, a number at 64 bytes,
   * and what V8 allocates for each object, map and array), computed once at
   * the boundary; both stores compare that number. An event over the limit
   * is refused, and a request denied. Independently of this, one event
   * holds at most 100,000 values, 16 Mi string characters and 128 levels of
   * nesting (the reference's bounds).
   */
  maxEventBytes?: number;
  /**
   * Most bytes of events kept for one partition key, by the same measure as
   * `maxEventBytes`, which is also the most one decision reads. Default
   * 67108864 (64 MiB). A key that would go over it is full: its events are
   * refused and its requests denied.
   */
  maxWindowBytes?: number;
  /** Where history lives. Default: a new in-memory `MemoryStore`, private to this engine. */
  store?: HistoryStore;
  /**
   * Upper bound on the work of one decision, in steps: a request that needs
   * more is denied (`code: 'step-budget'`). Everything evaluation does is
   * counted: a condition node evaluated at an event, an event a loop over
   * history looks at, a node of a Cedar expression, a policy considered, an
   * edge of the entity hierarchy walked, and each set member, record field
   * or 256 characters of a long string compared. Default 500000, which a
   * decision exhausts in a fraction of a second. See docs/incremental.md.
   */
  stepBudget?: number;
  /**
   * Evaluate temporal conditions from per-key indexes instead of rescanning
   * the window, and look only at the policies whose scope can match
   * (docs/incremental.md). The verdicts are the same either way. Default
   * true; `false` keeps no indexes, rescans and considers every policy. A
   * `store` that does not keep the index it is handed is rescanned too.
   */
  incremental?: boolean;
  /** Information providers: their declarations and implementations. See docs/providers.md. */
  providers?: ProviderOptions;
  /**
   * Most `processAsync` decisions that may be waiting (for an information
   * provider, or behind one that is) on one partition key. Default 1000.
   * A request that would exceed it is recorded and denied at once.
   */
  maxPendingPerKey?: number;
  /** As `maxPendingPerKey`, over all partition keys. Default 10000. */
  maxPending?: number;
  /**
   * Most bytes of history that waiting `processAsync` decisions hold, over
   * all partition keys, by the measure of `maxEventBytes`. Default 268435456
   * (256 MiB). A decision that waits keeps the events of its window, also
   * once the store has let them expire, so this is beside the store's own
   * limit. Decisions waiting on one key share one copy. A request that would
   * exceed it is recorded and denied at once (`code: 'queue-full'`), unless
   * nothing else is held: one window, however large `maxWindowBytes` lets it
   * be, may always wait. The Postgres engine does not use this.
   */
  maxPendingBytes?: number;
  /**
   * What a refused history-only event does to its partition key.
   *
   * `deny` (default): the key has a gap in its history, and every decision
   * on it is denied until the gap can no longer matter (the key's clock has
   * passed the gap by more than `max_horizon`) or is acknowledged
   * (`acknowledgeGap`). An event that cannot be attributed to a key opens no
   * gap. `report`: the reference's behaviour, where the refusal is only
   * reported (`recorded: false`, `reason`, `onRefused`) and later decisions
   * go ahead without the fact.
   */
  onHistoryGap?: 'deny' | 'report';
  /**
   * Called for every event that is refused (`recorded: false`), with the
   * event as the caller passed it, the reason, and the outcome `process`
   * returns for it. For a history-only event this is the signal that a fact
   * did not enter history. What it throws is ignored.
   */
  onRefused?: (event: Event, reason: string, outcome: Outcome) => void;
}

export interface Decision {
  allowed: boolean;
  /** Indexes of the policies that determined the outcome. */
  rules: number[];
  errors: string[];
  /**
   * Present when the engine itself denied, not the policies: which of its
   * limits was reached (`step-budget`, `hierarchy-budget`, `queue-full`),
   * `history-gap` when the key has an open gap, or `stale-replay` when the
   * Postgres engine would not return a stored allow to an idempotency-key
   * replay. Stable; branch on this, not on the text in `errors`.
   */
  code?: LimitCode;
}

export interface Outcome {
  /** Whether the event entered history. */
  recorded: boolean;
  /** Why it did not. */
  reason?: string;
  /** Present for decision kinds (and unknown kinds, as a deny). Act only on `decision.allowed === true`. */
  decision?: Decision;
  /**
   * The refused event was a history-only event of this partition key, and
   * the key now has this gap: with `onHistoryGap: 'deny'`, decisions on it
   * are denied until the gap clears.
   */
  gap?: HistoryGap;
  /**
   * A gap should have been opened for the refused event and could not be
   * recorded by the store: treat this as an incident. The engine that
   * returned it keeps the gap in memory and denies decisions on `key` itself
   * (on every key, if `key` is `'*'`: it had no room to keep another key);
   * no other engine on the store knows of it. With `pending` (the Postgres
   * engine) it writes the gap as soon as the database lets it. With `held`
   * (a store that has no `openGap`, or whose `openGap` threw) it stays in
   * this engine: `gaps()` lists it, `acknowledgeGap` clears it, and it is
   * gone when the process ends. Without either (an engine that has been
   * closed), nothing is denying decisions on `key` on account of it.
   */
  gapError?: { key: string; cause: string; error: string; pending?: true; held?: true };
  /**
   * The store-wide gap is why: this refused event opened it or added to it
   * (`gap.storeWide`, or `gapError.key` is `'*'`), or this decision was
   * denied because of it. It denies keys that lost nothing, until it is
   * acknowledged (`acknowledgeGap('*')`, `acknowledgeGaps()`) or ages out:
   * alert on the first outcome that carries this.
   */
  storeWideGap?: true;
  /**
   * The partition key that lost this refused event, when the loss went into
   * the store-wide gap (`storeWideGap`), which cannot say it. This is the
   * only place that does: whoever acknowledges the store-wide gap gives up
   * these losses, so keep the keys (log the outcome, or act in `onRefused`).
   */
  lostKey?: string;
  /**
   * The event was refused because the store as a whole is full (the
   * in-memory store's `maxEvents` or `maxBytes`), not because of its key:
   * every key is being refused until something expires, is pruned, or (when
   * what fills the store is keys that hold only a gap) is acknowledged.
   * Alert on the first outcome that carries this.
   */
  storeFull?: true;
}

const OPTION_KEYS = ['policies', 'schema', 'eventSchema', 'macros', 'onPolicyError', 'monotonicTime', 'historyLimit', 'maxEventBytes', 'maxWindowBytes', 'store', 'stepBudget', 'providers',
  'maxPendingPerKey', 'maxPending', 'maxPendingBytes', 'onHistoryGap', 'onRefused', 'experimentalArithmetic', 'incremental'] as const satisfies readonly (keyof Options)[];
const PROVIDER_KEYS = ['declarations', 'implementations', 'timeoutMs', 'evaluation', 'version'] as const satisfies readonly (keyof ProviderOptions)[];

/** A count or byte limit from the options: a non-negative integer or Infinity. */
function limitOf(v: unknown, fallback: number, name: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || Number.isNaN(v) || v < 0 || (v !== Infinity && !Number.isSafeInteger(v))) throw new DogwoodError(`${name} must be a non-negative integer or Infinity`);
  return v;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T, name: string): T {
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !allowed.includes(v as T)) throw new DogwoodError(`${name} must be one of ${allowed.map((x) => `'${x}'`).join(', ')}`);
  return v as T;
}

/** A pin whose request-side value is the principal, the resource, or a context attribute. */
const symmetric = (p: Pin) => p.ref.root === 'context' || p.ref.path.length === 0;
/** One declared leaf field of an event signature; a null type admits every value. */
interface Leaf { path: string[]; type: Type | null; required: boolean }

/** A refused history-only event that can be attributed to a key: what opening its gap needs. */
export interface GapRequest { key: string; cause: string; at: number | undefined }
/** The partition key of everything, under an event schema with no partition pins. */
const ONE_KEY = partitionKey([]);

/** The window of a decision that has to wait: a stretch of an array shared by every waiting decision of the key. */
interface Shared { events: Event[]; waiters: number; bytes: number }
/** `index`, when the store kept one, with the position in it of the event at `at`. */
interface View { shared: Shared; start: number; at: number; index: KeyIndex | undefined; indexAt: number | undefined }
/** The window of a decision that waited, with the position of its event in the store's index. */
interface Kept extends HistoryWindow { indexAt?: number }

export class Engine {
  private policies: Policy[];
  private schema: Schema;
  private events: EventSchema;
  /** Pins shared by every event kind; history is partitioned by them. */
  private partition: Pin[];
  /** Can a key's timestamps go backwards? Then `previous` and `since` are refused where they do: the reference's own two modes disagree on them. */
  private mayRunBackwards: boolean;
  private store: HistoryStore;
  private retention: Retention;
  // Every option is read once, here in the constructor, as an own property. Nothing below reads the caller's object again.
  private skipErrors: boolean;
  private gapMode: 'deny' | 'report';
  /** Gaps this engine keeps itself, under `onHistoryGap: 'deny'`, for a store that could not keep them. */
  private held = new HeldGaps();
  private stepBudget: number | undefined;
  private onRefused: Options['onRefused'];
  private providers: ProviderSet;
  /** `processAsync` decisions that have to wait: one at a time per partition key, in call order. */
  private queue: KeyedQueue;
  /** Per key with decisions waiting: the one copy of its history they all read. */
  private shared = new Map<string, Shared>();
  /** The size of every such copy that a decision still reads, together: what `maxPendingBytes` bounds. */
  private sharedBytes = 0;
  private maxPendingBytes: number;
  /** The compiled temporal conditions and the indexes they read; null when `incremental` is off. */
  private incremental: Incremental | null;
  /** Finds the policies whose scope can match a request. */
  private policyIndex: PolicyIndex;
  /** What loading accepted but the reference deprecates (an unknown `paramType` in a provider declaration). */
  readonly warnings: string[] = [];

  /** Throws if anything fails to parse or validate. Do not serve requests without an Engine. */
  constructor(options: Options) {
    const o = ownCopy(options, OPTION_KEYS);
    const providerOptions = o.providers === undefined ? undefined : ownCopy(o.providers, PROVIDER_KEYS);
    this.skipErrors = oneOf(o.onPolicyError, ['deny', 'skip'], 'deny', 'onPolicyError') === 'skip';
    this.gapMode = oneOf(o.onHistoryGap, ['deny', 'report'], 'deny', 'onHistoryGap');
    if (o.stepBudget !== undefined && (typeof o.stepBudget !== 'number' || Number.isNaN(o.stepBudget))) throw new DogwoodError('stepBudget must be a number');
    this.stepBudget = o.stepBudget;
    if (o.incremental !== undefined && typeof o.incremental !== 'boolean') throw new DogwoodError('incremental must be true or false');
    if (o.onRefused !== undefined && typeof o.onRefused !== 'function') throw new DogwoodError('onRefused must be a function');
    this.onRefused = o.onRefused;
    this.queue = new KeyedQueue({ maxPerKey: limitOf(o.maxPendingPerKey, 1000, 'maxPendingPerKey'), maxTotal: limitOf(o.maxPending, 10_000, 'maxPending') });
    this.maxPendingBytes = limitOf(o.maxPendingBytes, DEFAULT_MAX_PENDING_BYTES, 'maxPendingBytes');
    this.schema = parseSchema(o.schema);
    this.events = parseEventSchema(o.eventSchema ?? DEFAULT_EVENT_SCHEMA);
    checkDerivation(this.schema, this.events);
    this.store = o.store ?? new MemoryStore();
    // No prototype: an absent `maxHorizon` is absent, whatever `Object.prototype` holds.
    this.retention = Object.freeze({
      __proto__: null,
      maxHorizon: this.events.maxHorizon,
      historyLimit: limitOf(o.historyLimit, DEFAULT_HISTORY_LIMIT, 'historyLimit'),
      monotonicTime: o.monotonicTime !== false,
      maxEventBytes: limitOf(o.maxEventBytes, DEFAULT_MAX_EVENT_BYTES, 'maxEventBytes'),
      maxWindowBytes: limitOf(o.maxWindowBytes, DEFAULT_MAX_WINDOW_BYTES, 'maxWindowBytes'),
    });
    const declared: Declarations = providerOptions ? parseDeclarations(providerOptions.declarations) : { providers: new Map(), enums: new Map(), enumAnnotations: undefined };
    const file = parse(o.policies);
    const resolved = resolveProviders(expandPolicies(file, o.macros ?? DEFAULT_MACROS));
    const names = exportEnums(this.schema, declared, resolved.sites);
    this.policies = renameEnumLiterals(resolved.policies, names);
    const timeoutMs = providerOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!(timeoutMs > 0)) throw new DogwoodError('providers.timeoutMs must be a positive number');
    const mode = oneOf(providerOptions?.evaluation, ['all', 'reached'], 'all', 'providers.evaluation');
    const providersVersion = providerOptions?.version;
    if (providersVersion !== undefined && typeof providersVersion !== 'string') throw new DogwoodError('providers.version must be a string');
    this.providers = { decls: declared, names, sites: resolved.sites, implementations: loadImplementations(providerOptions, declared), timeoutMs, mode };
    // Validation is skipped only inside this repository's own conformance tests (`internal/unvalidated.ts`).
    // In the published build that module is an inert stub and this is always true.
    if (!validationIsOff()) {
      checkLeafBudgets(this.policies, this.schema, this.events);
      this.warnings = validateProviders(this.policies, this.providers, this.schema);
      assertWellTypedWithProviders(this.policies, this.schema.cedar, this.providers);
      validate(this.policies, this.schema, this.events, o);
      checkTemporalValidity(this.policies, this.schema, this.events);
    }
    // Checked last, so a policy set is refused for what is wrong with it before for what is not wired up.
    requireImplementations(this.providers);

    const decls = [...this.events.kinds.values()];
    // A pin is the key's when every kind declares the same one: compared by their text, each written once (not pin by pin, which is quadratic).
    const written = decls.map((d) => new Set(d.pins.map((q) => JSON.stringify(q))));
    this.partition = (decls[0]?.pins ?? []).filter((p) => { if (!symmetric(p)) return false; const text = JSON.stringify(p); return written.every((w) => w.has(text)); });
    this.mayRunBackwards = this.partition.length > 0 && !this.retention.monotonicTime;
    // Conjoin each kind's pins onto every predicate over that kind.
    this.policies = this.policies.map((p) => ({ ...p, conditions: p.conditions.map((c) => ({ ...c, expr: this.pin(c.expr) })) }));
    this.incremental = o.incremental === false ? null : new Incremental(this.policies);
    this.policyIndex = new PolicyIndex(this.policies, this.schema);
    const indexer = this.indexer();
    CORES.set(this, {
      events: this.events,
      partition: this.partition,
      retention: this.retention,
      indexer,
      gapMode: this.gapMode,
      onRefused: this.onRefused,
      maxPendingPerKey: limitOf(o.maxPendingPerKey, 1000, 'maxPendingPerKey'),
      maxPending: limitOf(o.maxPending, 10_000, 'maxPending'),
      verdictOptions: JSON.stringify([o.policies, o.schema, o.eventSchema ?? DEFAULT_EVENT_SCHEMA, o.macros ?? DEFAULT_MACROS, this.skipErrors, this.gapMode, o.stepBudget ?? null,
        providerOptions ? (typeof providerOptions.declarations === 'string' ? providerOptions.declarations : JSON.stringify(providerOptions.declarations)) : null, mode, timeoutMs, o.experimentalArithmetic === true,
        // Which providers have an implementation, and the caller's name for the implementations and their data:
        // the engine cannot see a function's code change, so that much of a verdict's identity is the caller's to version.
        [...this.providers.implementations.keys()].sort(), providersVersion ?? null]),
      admit: (ev, stamp) => this.admit(ev, stamp),
      decide: (window, ev, gap) => this.decideAsync(window, ev, gap),
    });
  }

  /** What a store should index for this engine, when anything is evaluated from an index. */
  private indexer(): HistoryIndexer | undefined {
    return this.incremental?.size ? this.incremental.indexer : undefined;
  }
  /** The part of a record request that asks the store to keep this engine's index. */
  private indexing(): { indexer?: HistoryIndexer } {
    const indexer = this.indexer();
    return indexer ? { indexer } : {};
  }

  /**
   * How each temporal condition is evaluated: from an index, partly, or by
   * rescanning, and why; the indexes kept per partition key; and how
   * policies are found for a request. Fixed at load.
   */
  plan(): PlanReport {
    const inc = this.incremental;
    const conditions = inc ? inc.conditions : new Incremental(this.policies).conditions.map((c) => ({ ...c, mode: 'rescan' as const, reason: '`incremental` is off', operators: [] }));
    const n = (m: string) => conditions.filter((c) => c.mode === m).length;
    // A copy, all the way down: the report is plain data, and what the evaluator reads (its index specs among it) is not to be had through it.
    return structuredClone({
      incremental: inc !== null,
      conditions,
      indexes: inc ? [...inc.indexer.specs] : [],
      summary: { conditions: conditions.length, indexed: n('indexed'), enumerating: n('enumerating'), partial: n('partial'), rescan: n('rescan') },
      policies: this.policyIndex.shape,
    });
  }

  private pin<T>(node: T): T {
    if (Array.isArray(node)) return node.map((x) => this.pin(x)) as T;
    if (!node || typeof node !== 'object' || Object.getPrototypeOf(node) !== Object.prototype) return node;
    const out = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, this.pin(v)])) as Record<string, unknown>;
    if (own(out, 'c') === 'pred') {
      const p = out as unknown as Extract<Cond, { c: 'pred' }>;
      const extra: NamedArg[] = (this.events.kinds.get(p.kind)?.pins ?? []).map((pin) => ({
        path: pin.path,
        value: (pin.ref.root === 'context' ? { t: 'context', path: pin.ref.path } : { t: 'scope', root: pin.ref.root, path: pin.ref.path }) as Term,
      }));
      p.args = [...p.args, ...extra];
    }
    return out as T;
  }

  /**
   * The declared leaf fields of one event signature, for an action of the type `ns` (`App::Action`).
   * A null type is one nothing is known of (`namedFieldType`): every value is an instance of it.
   */
  private leaves(ns: string, action: ActionDecl, specs: FieldSpec[], prefix: string[] = []): Leaf[] {
    const out: Leaf[] = [];
    const walk = (t: Type, path: string[], required: boolean) => {
      const r = resolve(this.schema, t);
      if (r.k !== 'record') { out.push({ path, type: r, required }); return; }
      for (const [k, a] of r.attrs) walk(a.type, [...path, k], required && !a.optional);
    };
    const context = action.context && resolve(this.schema, action.context);
    /** The type the context declares at `path`, when the path starts at `input` / `output` and runs through records (`path_type`). */
    const contextAt = (path: string[]): { type: Type; required: boolean } | undefined => {
      if (path[0] !== 'input' && path[0] !== 'output') return undefined;
      let at = context, required = true;
      for (const [i, segment] of path.entries()) {
        const a = at?.k === 'record' ? at.attrs.get(segment) : undefined;
        if (!a) return undefined;
        required &&= !a.optional;
        if (i === path.length - 1) return { type: resolve(this.schema, a.type), required };
        at = resolve(this.schema, a.type);
      }
      return undefined;
    };
    for (const f of specs) {
      if (f.f === 'spread') {
        const name = f.of === 'inputs' ? 'input' : 'output';
        const a = context?.k === 'record' ? context.attrs.get(name) : undefined;
        // Only a record is spread (the reference's `context_subrecord`): an `input` of another type gives the
        // event no field, so what an event logs under that name is not checked, and its absence is no fault.
        if (a && resolve(this.schema, a.type).k === 'record') walk(a.type, [name], !a.optional);
      } else if (f.type === 'principal' || f.type === 'resource') {
        out.push({ path: [...prefix, f.name], type: { k: 'ref', name: '*' + f.type, ns: '', resolved: undefined }, required: false });
      } else if (hasOwn(f.type, 'fields')) for (const leaf of this.leaves(ns, action, f.type.fields, [...prefix, f.name])) out.push(leaf);
      else {
        const path = [...prefix, f.name];
        // A field the event schema writes out under `input` / `output` that the action's context also declares
        // has the context's type and requiredness, whatever the event schema says (the reference's `event_fields`).
        const spliced = contextAt(path);
        if (spliced) { out.push({ path, ...spliced }); continue; }
        // Otherwise the type the reference reads the field's text as, in the action's namespace; the validator reads it the same way.
        const t = namedFieldType(this.schema.cedar, ns, f as { type: Type; written: string | undefined });
        out.push({ path, type: t.k === 'any' ? null : t.k === 'prim' ? t : { k: 'ref', name: t.name, ns: '', resolved: true }, required: false });
      }
    }
    return out;
  }

  /** Does `v` have the declared type of a leaf field? */
  private leafConforms(action: ActionDecl, t: Type | null, v: Value): boolean {
    if (t === null) return true;
    return t.k === 'ref' && t.name.startsWith('*')
      ? typeof v === 'object' && v.k === 'entity' && (t.name === '*principal' ? action.principals : action.resources).includes(v.type) && (this.schema.enums.get(v.type)?.includes(v.id) ?? true)
      : conforms(this.schema, t, v);
  }

  /**
   * Why an event may not enter history, or null. Follows the reference's
   * `Event.Conforms`. Order in time is the store's to check, under whatever
   * makes its append atomic.
   */
  private nonconformance(ev: Event, decl: EventDecl): string | null {
    const action = this.schema.actions.get(uid({ type: ev.ns, id: ev.action }));
    if (!action) return `unknown action ${quotable(ev.ns)}::"${quotable(ev.action)}"`;
    if (!Number.isSafeInteger(ev.ts)) return 'timestamp is not an integer';

    for (const leaf of this.leaves(ev.ns, action, decl.fields)) {
      const v = field(ev, leaf.path);
      const name = leaf.path.join('.');
      if (v === undefined) {
        if (leaf.required) return `required field ${name} is not logged`;
        continue;
      }
      if (!this.leafConforms(action, leaf.type, v)) return `field ${name} has the wrong type`;
    }

    // Pinned fields must be logged, and fields that mirror the request must hold its value,
    // or an event could be filed under someone else's history.
    const mirrors: { path: string[]; want: Value | undefined }[] = [];
    const side = (ref: Pin['ref']): Value | undefined => {
      if (ref.root === 'context') return field({ ...ev, logged: ev.context }, ref.path);
      const e = own(ev, ref.root);
      return e && entity(e.type, e.id);
    };
    for (const pin of decl.pins) {
      if (field(ev, pin.path) === undefined) return `pinned field ${pin.path.join('.')} is not logged`;
      if (symmetric(pin)) mirrors.push({ path: pin.path, want: side(pin.ref) });
    }
    for (const [name, root] of [['callerPrincipal', 'principal'], ['callerResource', 'resource']] as const) {
      const declared = decl.fields.some((f) => f.f === 'field' && f.name === name);
      if (declared && !decl.pins.some((p) => p.path.join('.') === name)) mirrors.push({ path: [name], want: side({ root, path: [] }) });
    }
    for (const m of mirrors) {
      const got = field(ev, m.path);
      const name = m.path.join('.');
      if (m.want === undefined ? got !== undefined : got === undefined || !equals(got, m.want)) return `field ${name} does not match the request`;
    }

    // Whether the request conforms to the action schema is checked when it is decided (`failsClosed`):
    // an event that conforms to its signature enters history whatever its request looks like.
    return null;
  }

  /**
   * The partition key a refused event that may have been a fact belongs to,
   * or undefined when it cannot be attributed to one.
   *
   * With no partition pins all history is one key, and every event belongs
   * to it, whatever is wrong with the event. With pins, an event belongs to
   * the key its pinned fields name: every one of them must be there, be a
   * well-formed value, and equal the side of the request it mirrors. Nothing
   * else about the event matters (its action, its other fields, its size):
   * whatever made the event unfit for history, this is whose history lacks
   * it. When a pinned field is absent or cannot be read, or contradicts the
   * request, the event does not say whose history that is, and believing
   * half of it could lock someone else's key: no gap, only the report.
   *
   * Nor when the key would be longer than a key can be: every request on
   * such a key is refused by the same bound (`partitionKey`), so no decision
   * can miss what was lost there.
   *
   * Reads as the boundary reads (snapshot.ts): own data properties only,
   * each once here, at most `MAX_KEY_LENGTH` characters of a pinned value.
   * Never throws.
   */
  private attribute(raw: RawEvent | PartialEvent, ev: Event | undefined): string | undefined {
    if (this.partition.length === 0) return ONE_KEY;
    try {
      const values: Value[] = [];
      for (const pin of this.partition) {
        const got = ev ? field(ev, pin.path) : valueAt(raw.logged, pin.path, MAX_KEY_LENGTH);
        if (got === undefined) return undefined;
        const scope = pin.ref.root === 'context' ? undefined : raw[pin.ref.root];
        const want = pin.ref.root === 'context'
          ? (ev ? field({ ...ev, logged: ev.context }, pin.ref.path) : valueAt(raw.context, pin.ref.path, MAX_KEY_LENGTH))
          : scope && entity(scope.type, scope.id);
        if (want === undefined || !equals(got, want)) return undefined;
        values.push(got);
      }
      return partitionKey(values);
    } catch {
      return undefined;
    }
  }

  /**
   * The gate every front end shares. It takes the one snapshot of the
   * caller's event that everything afterwards uses, and refuses an event
   * that is malformed, of an unknown kind, or does not conform, before any
   * store sees it. `stamp` replaces the caller's timestamp (a store that
   * assigns its own passes one).
   *
   * One rule for the gap a refusal leaves, whatever the reason: an event
   * whose kind is known to be a decision kind leaves none (it is denied, and
   * that is all it was for); any other may have been a fact, and leaves one
   * on the key it can be attributed to (`attribute`). That includes an event
   * whose kind is unknown or cannot be read: it is denied as a request and
   * counted as a loss, because it may have been either.
   */
  private admit(given: unknown, stamp?: number): Admission {
    const deny = (reason: string): Outcome => ({ recorded: false, reason, decision: { allowed: false, rules: [], errors: [reason] } });
    let raw: RawEvent | PartialEvent | undefined, decl: EventDecl | undefined, ev: Event | undefined;
    const refuse = (refused: Outcome, cause: string): Admission => {
      const key = decl?.decision ? undefined : raw ? this.attribute(raw, ev) : this.partition.length === 0 ? ONE_KEY : undefined;
      return key === undefined ? { refused } : { refused, gap: { key, cause, at: raw && Number.isSafeInteger(raw.ts) ? raw.ts : undefined } };
    };
    try {
      const top = raw = readTop(given);
      const declared = decl = top.kind === undefined ? undefined : this.events.kinds.get(top.kind);
      if (!top.complete) {
        const reason = messageOf(top.fault);
        return refuse(deny(reason), reason);
      }
      if (!declared) {
        const reason = `unknown event kind '${quotable(top.kind)}'`;
        return refuse(deny(reason), reason);
      }
      const decision = declared.decision;
      const reject = (reason: string): Outcome => (decision ? deny(reason) : { recorded: false, reason });
      // A decision event that does not conform is not recorded, and its decision fails closed.
      const nonconforming = (reason: string): Outcome =>
        decision ? { recorded: false, reason, decision: { allowed: false, rules: [], errors: nonconformingDecisionEvent(top, reason) } } : reject(reason);
      let bytes = 0;
      let why: string | null = null;
      try { ({ event: ev, bytes } = snapshot(top, stamp ?? top.ts)); } catch (e) { why = messageOf(e); }
      if (ev && why === null) {
        try { why = this.nonconformance(ev, declared); } catch (e) { why = messageOf(e); }
      }
      if (why !== null || !ev) {
        const reason = why ?? 'the event could not be read';
        return refuse(nonconforming(reason), reason);
      }
      const event = ev;
      let key: string;
      // No gap: the key is longer than a key can be, and so is that of every request that could ask about it.
      try { key = partitionKey(this.partition.map((pin) => field(event, pin.path))); } catch (e) { return { refused: nonconforming(messageOf(e)) }; }
      // What a store refuses is either the event's own fault (its timestamp) or the store's.
      return { key, decision, event, bytes, reject: (reason, eventAtFault = false) => (eventAtFault ? nonconforming(reason) : reject(reason)) };
    } catch (e) {
      const reason = messageOf(e);
      return refuse(deny(reason), reason);
    }
  }

  /** Finish a refusal: open the gap it leaves (under `onHistoryGap: 'deny'`), and tell `onRefused`. */
  private refused(given: unknown, outcome: Outcome, gap?: GapRequest): Outcome {
    if (gap && this.gapMode === 'deny') {
      try {
        const openGap = member(this.store, 'openGap');
        if (typeof openGap !== 'function') throw new DogwoodError('the history store does not track gaps');
        outcome.gap = openGap.call(this.store, gap.key, gap.cause, gap.at, this.retention);
      } catch (e) {
        // The store cannot keep the gap, so this engine does: the loss denies here all the same.
        outcome.gapError = { key: this.held.open(gap.key, gap.cause, gap.at).key, cause: gap.cause, error: messageOf(e), held: true };
      }
      const opened = own(outcome, 'gap');
      if ((opened && own(opened, 'storeWide') === true) || own(outcome, 'gapError')?.key === STORE_WIDE) {
        outcome.storeWideGap = true;
        outcome.lostKey = gap.key;
      }
    }
    notifyRefused(this.onRefused, given, outcome);
    return outcome;
  }

  /** The outcome of an event the store would not record: what `admit` makes of the store's reason, marked when the store said it is full. */
  private unrecorded(a: Extract<Admission, { key: string }>, r: Extract<RecordResult, { recorded: false }>): Outcome {
    const outcome = a.reject(r.reason, own(r, 'nonconforming'));
    if (own(r, 'storeFull') === true) outcome.storeFull = true;
    return outcome;
  }

  /**
   * Observe one event, in the order observed. Decision kinds get a verdict.
   * Never throws: whatever is wrong with the event is a refusal.
   *
   * The event is copied on entry, and only the copy is checked, stored and
   * decided: the caller's object may be reused or changed afterwards.
   *
   * A denied request is still recorded: history records attempts. An event
   * that does not conform is not recorded, and `reason` says why (and
   * `onRefused` is called). For a history-only event that means a fact was
   * lost: unless `onHistoryGap` is `'report'`, its partition key then has a
   * gap and decisions on it are denied until the gap clears (`gap` in the
   * outcome). Always check `recorded`.
   * Synchronous, so decisions and appends cannot interleave in one process.
   *
   * Every information provider the decision asks must answer synchronously:
   * one that returns a promise is a failed provider here (a deny with a
   * reason). Use `processAsync` for those.
   */
  process(ev: Event): Outcome {
    const a = this.admit(ev);
    if (hasOwn(a, 'refused')) return this.refused(ev, a.refused, own(a, 'gap'));
    const gap = (cause: string): GapRequest | undefined => (a.decision ? undefined : { key: a.key, cause, at: a.event.ts });
    try {
      // Set when the gap the decision is under is the store-wide one.
      let wide = false;
      const r = answered(this.store.record({
        key: a.key, event: a.event, bytes: a.bytes, owned: true, retention: this.retention,
        decide: a.decision ? (window, e, given) => {
          const open = given ?? this.heldOver(a.key, e);
          wide = open !== undefined && own(open, 'storeWide') === true;
          return this.decide(window, e, open);
        } : null,
        ...this.indexing(),
      }));
      if (!r.recorded) return this.refused(ev, this.unrecorded(a, r), gap(r.reason));
      if (this.held.size > 0) this.held.recorded(a.key, a.event.ts, this.retention);
      const decision = own(r, 'decision');
      return decision ? (wide && this.gapMode === 'deny' ? { recorded: true, decision, storeWideGap: true } : { recorded: true, decision }) : { recorded: true };
    } catch (e) {
      const reason = messageOf(e);
      return this.refused(ev, a.reject(reason), gap(reason));
    }
  }

  /**
   * `process` for policy sets whose providers are asynchronous. Never
   * rejects and never throws.
   *
   * The event is copied, checked and appended before this returns, so
   * history has the order of the calls, whichever of `process` and
   * `processAsync` made them. What may wait is the verdict. It is evaluated
   * against its own partition key's history as it stood when the event was
   * appended. When evaluation needs a provider result that is not in yet, it
   * stops, waits for that call (up to its time budget) and starts over with
   * every result so far kept, so no provider is asked twice and Cedar's
   * evaluation order is exactly that of `process`.
   *
   * Decisions of one partition key are reached one at a time, in call order:
   * while one is waiting for a provider, later `processAsync` decisions on
   * the same key wait behind it, and their providers are not asked until
   * their turn. Different keys do not wait for each other. At most
   * `maxPendingPerKey` decisions wait on one key and `maxPending` in all; a
   * request beyond that is recorded and denied at once (`code: 'queue-full'`).
   *
   * `process` itself never waits: called on a key with decisions outstanding,
   * its event is appended in call order like any other and decided at once,
   * before theirs.
   */
  processAsync(ev: Event): Promise<Outcome> {
    const a = this.admit(ev);
    if (hasOwn(a, 'refused')) return Promise.resolve(this.refused(ev, a.refused, own(a, 'gap')));
    const gap = (cause: string): GapRequest | undefined => (a.decision ? undefined : { key: a.key, cause, at: a.event.ts });
    // Set by `decide` when the verdict has to wait: what reaching it later needs.
    let waiting: { view: View; run: ProviderRun | undefined; pending: Promise<void> | undefined } | undefined;
    /** Give back the window kept for a decision that will not be waited for: a store may ask for one and then not record the event. */
    const letGo = (): void => {
      if (waiting) this.release(a.key, waiting.view.shared);
      waiting = undefined;
    };
    try {
      const busy = this.queue.busy(a.key);
      let wide = false;
      const decide = (window: HistoryWindow, event: Event, given?: HistoryGap): Decision => {
        const open = given ?? this.heldOver(a.key, event);
        if (open && this.gapMode === 'deny') {
          wide = own(open, 'storeWide') === true;
          return gapDenial(open);
        }
        const wait = (run: ProviderRun | undefined, pending: Promise<void> | undefined): Decision => {
          letGo();
          const kept = this.queue.full(a.key) ?? this.keep(a.key, window);
          if (typeof kept === 'string') return { allowed: false, rules: [], errors: [kept], code: 'queue-full' };
          waiting = { view: kept, run, pending };
          return pendingVerdict();
        };
        if (busy) return wait(undefined, undefined);
        try {
          const run = this.run(event, true);
          try { return this.evaluate(window, window.events.length - 1, event, run); } catch (e) {
            if (!(e instanceof ProviderSuspend)) throw e;
            return wait(run, e.pending);
          }
        } catch (e) {
          return denied(e);
        }
      };
      const r = answered(this.store.record({ key: a.key, event: a.event, bytes: a.bytes, owned: true, retention: this.retention, decide: a.decision ? decide : null, ...this.indexing() }));
      if (!r.recorded) {
        letGo();
        return Promise.resolve(this.refused(ev, this.unrecorded(a, r), gap(r.reason)));
      }
      if (this.held.size > 0) this.held.recorded(a.key, a.event.ts, this.retention);
      const decided = own(r, 'decision');
      if (!waiting) return Promise.resolve(decided ? (wide ? { recorded: true, decision: decided, storeWideGap: true } : { recorded: true, decision: decided }) : { recorded: true });
      const { view, run, pending } = waiting;
      // The store's index lives on after the store's arrays are gone, and says itself (`indexOf`) whether
      // it still covers this window when the decision is reached.
      const window: Kept = { events: view.shared.events, start: view.start, index: view.index, indexAt: view.indexAt };
      const event = view.shared.events[view.at]!;
      // `decide` made sure the queue has room, in this same turn, and the task cannot throw: this promise does not reject.
      return this.queue.run(a.key, async (): Promise<Outcome> => {
        try {
          return { recorded: true, decision: await this.resume(window, view.at, event, pending ? run : this.run(event, true), pending) };
        } catch (e) {
          return { recorded: true, decision: denied(e) };
        } finally {
          this.release(a.key, view.shared);
        }
      });
    } catch (e) {
      letGo();
      const reason = messageOf(e);
      return Promise.resolve(this.refused(ev, a.reject(reason), gap(reason)));
    }
  }

  /**
   * Where a decision that has to wait will read its window: the key's one
   * shared copy of its history, brought up to date. The store's own arrays
   * are only good until it is next written to, so a waiting decision cannot
   * keep them; but every waiting decision of a key reads a stretch of the
   * same sequence of events, ending at its own, so one copy serves them all.
   * When the copies would then hold more than `maxPendingBytes`, nothing is
   * kept and this returns why: the store no longer counts an event it has
   * let expire, so what waiting decisions hold has a bound of its own.
   */
  private keep(key: string, window: HistoryWindow): View | string {
    const view = this.kept(key, window);
    if (typeof view === 'string') return view;
    const index = own(window, 'index');
    if (index instanceof KeyIndex) { view.index = index; view.indexAt = index.next - 1; }
    return view;
  }
  private kept(key: string, window: HistoryWindow): View | string {
    const live = window.events.length - window.start;
    let s = this.shared.get(key);
    // A copy that has grown well past the live window is left to the decisions already reading it.
    if (s && s.events.length > 2 * live + 64) s = undefined;
    /** The size of the window's events from `from` on, if there is room to hold them too. */
    const room = (from: number): number | undefined => {
      const sizes = own(window, 'sizes');
      let bytes = 0;
      for (let j = from; j < window.events.length; j++) {
        const size = sizes?.[j];
        bytes += typeof size === 'number' && size >= 0 ? size : estimateBytes(window.events[j]!);
      }
      return this.sharedBytes === 0 || this.sharedBytes + bytes <= this.maxPendingBytes ? bytes : undefined;
    };
    const full = `waiting calls hold too much history (the limit is ${this.maxPendingBytes} bytes over all keys)`;
    if (!s) {
      const bytes = room(window.start);
      if (bytes === undefined) return full;
      this.sharedBytes += bytes;
      s = { events: window.events.slice(window.start), waiters: 1, bytes };
      this.shared.set(key, s);
      return { shared: s, start: 0, at: s.events.length - 1, index: undefined, indexAt: undefined };
    }
    // Append what the store has recorded since: everything after the last event the copy holds.
    const held = s.events[s.events.length - 1];
    let i = window.events.length - 1;
    while (i >= window.start && window.events[i] !== held) i--;
    const bytes = room(i + 1);
    if (bytes === undefined) return full;
    this.sharedBytes += bytes;
    s.bytes += bytes;
    for (let j = i + 1; j < window.events.length; j++) s.events.push(window.events[j]!);
    s.waiters++;
    const at = s.events.length - 1;
    return { shared: s, start: at - (live - 1), at, index: undefined, indexAt: undefined };
  }
  private release(key: string, s: Shared): void {
    if (--s.waiters > 0) return;
    this.sharedBytes -= s.bytes;
    if (this.shared.get(key) === s) this.shared.delete(key);
  }

  /** The provider results of one decision, when the policy set calls providers at all. */
  private run(ev: Event, mayWait: boolean): ProviderRun | undefined {
    return this.providers.sites.length ? new ProviderRun(this.providers, ev, mayWait) : undefined;
  }

  /**
   * The verdict for `ev`, the last event of `window`, when nothing may be
   * waited for: a provider that returns a promise is a failed provider. An
   * evaluation error is a deny, and so is an open gap on the key.
   */
  private decide(window: HistoryWindow, ev: Event, gap?: HistoryGap): Decision {
    if (gap && this.gapMode === 'deny') return gapDenial(gap);
    try { return this.evaluate(window, window.events.length - 1, ev, this.run(ev, false)); } catch (e) { return denied(e); }
  }

  /**
   * As `decide`, waiting for asynchronous providers (each for at most its
   * time budget). `window` must stay as it is until the promise settles.
   * Never rejects.
   */
  private decideAsync(window: HistoryWindow, ev: Event, gap?: HistoryGap): Promise<Decision> {
    if (gap && this.gapMode === 'deny') return Promise.resolve(gapDenial(gap));
    let run: ProviderRun | undefined;
    try { run = this.run(ev, true); } catch (e) { return Promise.resolve(denied(e)); }
    return this.resume(window, window.events.length - 1, ev, run);
  }

  /** Evaluate, wait for the provider calls evaluation stopped at, and evaluate again, until there is a verdict. */
  private async resume(window: HistoryWindow, at: number, ev: Event, run: ProviderRun | undefined, pending?: Promise<void>): Promise<Decision> {
    try {
      if (pending) await pending;
      for (;;) {
        try { return this.evaluate(window, at, ev, run); } catch (e) {
          if (!(e instanceof ProviderSuspend)) throw e;
          await e.pending;
        }
      }
    } catch (e) {
      return denied(e);
    }
  }

  /**
   * The verdict for `ev`, which is `window.events[at]`: the request's own
   * partition key's history up to it and nothing else (entries after `at`,
   * which a shared window may have, are never read). A pure function of its
   * arguments and the loaded policies: it may be evaluated again once more
   * provider results are in (it throws `ProviderSuspend` while one it needs
   * is pending).
   */
  private evaluate(window: HistoryWindow, at: number, ev: Event, run: ProviderRun | undefined): Decision {
    const closed = failsClosed(this.schema, ev);
    if (closed !== null) return { allowed: false, rules: [], errors: [closed] };
    if (run && this.providers.mode === 'all') {
      const failure = run.all();
      if (failure !== undefined) return { allowed: false, rules: [], errors: [failure] };
    }
    // With `incremental` off nothing is read from an index: not history, and not the policies.
    const decision = this.verdict(window, at, ev, run, this.incremental !== null);
    if (!assertsIncremental() || this.incremental === null) return decision;
    // Debug mode: every decision is reached both ways, and a difference is a deny that says so.
    const rescanned = this.verdict(window, at, ev, run, false);
    const same = (a: Decision, b: Decision) => a.allowed === b.allowed && a.rules.join() === b.rules.join() && a.errors.join('\n') === b.errors.join('\n');
    // The rescan takes at least as many steps, so it may run out of them where the incremental evaluator
    // did not, or in more policies: then there is nothing to compare with. The reverse is a mismatch.
    if (same(decision, rescanned) || rescanned.errors.some((e) => e.endsWith(BUDGET_MESSAGE))) return decision;
    const show = (d: Decision) => JSON.stringify({ allowed: d.allowed, rules: d.rules, errors: d.errors });
    return { allowed: false, rules: [], errors: [`INCREMENTAL EVALUATION MISMATCH (assert mode): incremental ${show(decision)}, rescanning ${show(rescanned)}`] };
  }

  /**
   * The index to evaluate `window` from, with the position in it of the
   * event being decided (`window.events[at]`); null when the window is to be
   * rescanned. Throws when the store's index cannot be the index of the
   * window it came with.
   */
  private indexOf(window: HistoryWindow, at: number): { index: KeyIndex; at: number } | null {
    const inc = this.incremental, index = own(window, 'index');
    if (!inc?.size || !(index instanceof KeyIndex) || index.signature !== inc.indexer.signature) return null;
    // Only a window this engine kept for a waiting decision has an `indexAt`; a store's own window has none.
    const indexAt = own(window as Kept, 'indexAt');
    if (indexAt === undefined) {
      if (index.broken !== undefined) throw new DogwoodError(`history index disagrees with history (${index.broken}); refusing to decide from it`);
      if (index.size !== at + 1 - window.start) throw new DogwoodError('history index disagrees with history (it does not hold as many events); refusing to decide from it');
      return { index, at: index.next - 1 };
    }
    // A decision that waited: the store has moved on. Its index is still good for this window
    // unless events of the window have since been dropped from it, and then the copy is rescanned.
    if (index.broken !== undefined || index.first > indexAt - (at - window.start)) return null;
    return { index, at: indexAt };
  }

  /**
   * The decision rule over the policies, with temporal conditions read from
   * the key's index (`incremental`) or by rescanning. The run's failures are
   * those of this evaluation.
   */
  private verdict(window: HistoryWindow, at: number, ev: Event, run: ProviderRun | undefined, incremental: boolean): Decision {
    if (run) run.failures = new Set();
    const env = requestEnv(ev);
    // Everything this decision does is charged to the one budget: both temporal evaluators and Cedar evaluation.
    const budget = new Budget(this.stepBudget);
    const found = incremental ? this.indexOf(window, at) : null;
    // The index knows whether the window's timestamps are in order; without it the evaluator finds out.
    const monitor = new Monitor(window.events, budget, window.start, found ? found.index.sortedBetween(found.at - (at - window.start), found.at) : undefined, at);
    const indexed = found && new IndexedMonitor(window.events, window.start, at, found.index, found.at, env, monitor);
    const plans = this.incremental;
    const entities: Map<string, EntityData> = ev.entities;
    const parents = (id: string) => this.schema.actions.get(id)?.parents ?? (entities.get(id)?.parents ?? []).map(uid);
    const cx: Ctx = {
      event: ev, entities, parents, budget, hierarchy: new Hierarchy(parents, budget, entities),
      temporal: (e: Extract<Expr, { t: 'temporal' }>) => {
        if (this.mayRunBackwards && readsOrder(e.cond) && !monitor.ordered()) {
          throw new EngineLimitError('unordered-history', 'the timestamps of this partition key go backwards, and `previous` and `since` have no defined meaning over such a history');
        }
        const plan = indexed && plans!.planOf(e);
        return plan ? indexed.holds(plan) : monitor.holds(at, env, e.cond);
      },
      provider: run ? (call) => run.value(call) : undefined,
    };
    const decision = authorize(this.policies, cx, this.skipErrors, incremental ? this.policyIndex.candidates(ev) : null);
    // A failed provider that evaluation reached denies, whatever `onPolicyError` says about other errors.
    // Its failure is reported as it is when every call runs, ahead of what else went wrong.
    if (!run?.failures.size) return decision;
    const failures = run.failures;
    // An error is `policy <i>: <message>`.
    return { allowed: false, rules: [], errors: [...failures, ...decision.errors.filter((e) => !failures.has(e.slice(e.indexOf(': ') + 2)))] };
  }

  /** The canonical partition key `ev` would be filed under. Throws if the event does not conform. */
  keyOf(ev: Event): string {
    const a = this.admit(ev);
    if (hasOwn(a, 'refused')) throw new DogwoodError(own(a.refused, 'reason') ?? 'event refused');
    return a.key;
  }

  /**
   * The gap this engine holds itself (held-gaps.ts, for a store that could
   * not keep it) that a decision on `ev`, an event of `key`, is under.
   * Undefined when it holds none, which is always so over a store that
   * tracks its own.
   */
  private heldOver(key: string, ev: Event): HistoryGap | undefined {
    return this.held.size > 0 ? this.held.over(key, ev.ts, this.retention) : undefined;
  }

  /**
   * Every partition key with an open gap in its history (see
   * `onHistoryGap`): the store's, then the ones this engine holds itself
   * because the store could not.
   */
  gaps(): HistoryGap[] {
    const gaps = member(this.store, 'gaps');
    const stored = typeof gaps === 'function' ? gaps.call(this.store) : [];
    return this.held.size > 0 ? [...stored, ...this.held.list()] : stored;
  }

  /** The open gap of one partition key (`keyOf`), or null. */
  gap(key: string): HistoryGap | null {
    return this.storedGap(key) ?? this.held.get(key);
  }
  /** The gap of `key` the store has, or null. */
  private storedGap(key: string): HistoryGap | null {
    const gap = member(this.store, 'gap'), gaps = member(this.store, 'gaps');
    return typeof gap === 'function' ? gap.call(this.store, key) : typeof gaps === 'function' ? gaps.call(this.store).find((g) => g.key === key) ?? null : null;
  }

  /**
   * Clear the gap of one partition key (`keyOf`): the operator's statement
   * that the missing facts do not matter, or have been dealt with. Clears
   * the store's gap and the one this engine holds, if either is there.
   * Returns the gap that was cleared (the store's, when both were), or null
   * when the key had none.
   *
   * With `seen`, a gap as `gaps()` or `gap(key)` gave it, only that gap is
   * cleared: if another event has been lost on the key since, nothing is,
   * the gap goes on denying and null comes back. Use it whenever somebody
   * looked first: a plain call also clears the losses they have not seen.
   */
  acknowledgeGap(key: string, seen?: HistoryGap): HistoryGap | null {
    const saw = seen === undefined ? undefined : seenGap(seen);
    if (saw && saw.key !== key) throw new DogwoodError(`acknowledgeGap: the gap seen is of ${saw.key === STORE_WIDE ? 'the whole store' : 'another partition key'}`);
    const held = this.held.acknowledge(key, saw);
    const acknowledgeGap = member(this.store, 'acknowledgeGap');
    if (typeof acknowledgeGap !== 'function') return held;
    // The store is synchronous: what it lists now is what it clears next.
    if (saw) {
      const now = this.storedGap(key);
      if (!now || !sameGap(now, saw)) return held;
    }
    return acknowledgeGap.call(this.store, key) ?? held;
  }

  /**
   * Clear every open gap in one call: the operator's word, about all of
   * them at once, that the missing facts do not matter or have been dealt
   * with. With a `filter`, only the gaps it names (`{ cause }`: those whose
   * latest cause begins with that text; `{ seen }`: those of a list `gaps()`
   * gave that no event has been lost on since). The store-wide gap and the gaps
   * this engine holds itself are included. Returns how many were cleared.
   *
   * This is also the way back from a store that refused history events on so
   * many keys that it is full of keys holding only a gap, or that opened its
   * store-wide gap: afterwards it records and decides again, with no
   * restart. Everything `acknowledgeGap` warns of applies to every gap this
   * clears: decisions are then made on history that lacks those events.
   */
  acknowledgeGaps(filter?: GapFilter): number {
    const { names } = gapQuery(filter);
    let cleared = this.held.acknowledgeAll(filter);
    const all = member(this.store, 'acknowledgeGaps');
    if (typeof all === 'function') return cleared + all.call(this.store, filter);
    // A store that clears one key at a time: each of the gaps it lists.
    const gaps = member(this.store, 'gaps'), one = member(this.store, 'acknowledgeGap');
    if (typeof gaps !== 'function' || typeof one !== 'function') return cleared;
    for (const gap of gaps.call(this.store)) {
      if (names(gap.key, gap) && one.call(this.store, gap.key) !== null) cleared++;
    }
    return cleared;
  }

  /**
   * Tell the in-memory store what time it is (seconds, in the epoch of event
   * timestamps), so that partition keys nobody is writing to drop the events
   * `max_horizon` has expired. A key that is written to prunes itself; call
   * this periodically for the ones that are not. The clock of every key that
   * has recorded an event moves up to `now`. Removes nothing without a
   * `max_horizon`, or for a store that has no `prune`.
   *
   * The result also says what is left of the gaps: `gaps` (every open gap,
   * the ones this engine holds itself included) and `gapOnlyKeys` (keys that
   * hold a gap and no event). Watch them: they grow when history events are
   * being refused.
   */
  prune(now: number, options?: { dropEmptyKeys?: boolean }): PruneResult {
    const prune = member(this.store, 'prune');
    const result: PruneResult = typeof prune === 'function' ? prune.call(this.store, now, this.retention, options) : { events: 0, keys: 0 };
    // After the store, which refuses a `now` that is not a time: the gaps this engine holds itself age as a store's do.
    this.held.prune(now, this.retention);
    const gaps = own(result, 'gaps'), gapOnlyKeys = own(result, 'gapOnlyKeys');
    return { events: result.events, keys: result.keys, gaps: (typeof gaps === 'number' ? gaps : 0) + this.held.size, gapOnlyKeys: typeof gapOnlyKeys === 'number' ? gapOnlyKeys : 0 };
  }
}

/** A store's answer, if it is one. A promise (an asynchronous store passed as `store`) or anything else is a refusal. */
function answered(r: RecordResult): RecordResult {
  const ok = typeof r === 'object' && r !== null && (r.recorded === true || (r.recorded === false && typeof r.reason === 'string'));
  if (!ok) throw new DogwoodError('the history store did not answer synchronously with a result; `Options.store` takes a synchronous store');
  return r;
}
/** The deny for something that went wrong, carrying the engine's code when one of its own limits did it. */
function denied(e: unknown): Decision {
  const d: Decision = { allowed: false, rules: [], errors: [messageOf(e)] };
  if (e instanceof EngineLimitError) d.code = e.code;
  return d;
}
/** Conditions `readsOrder` has answered for: they are the policies' own, and stay as they were loaded. */
const ORDER_READ = new WeakMap<Cond, boolean>();
/** Does a condition ask in what order events came (`previous`, `since`), anywhere in it? */
function readsOrder(cond: Cond): boolean {
  let found = ORDER_READ.get(cond);
  if (found !== undefined) return found;
  found = false;
  const todo: (Cond | Term)[] = [cond];
  for (let x = todo.pop(); x && !found; x = todo.pop()) {
    if (hasOwn(x, 't')) {
      if (x.t === 'arith') todo.push(x.l, x.r);
      else if (x.t === 'count' || x.t === 'sum') todo.push(x.body);
      continue;
    }
    switch (x.c) {
      case 'previous': case 'since': found = true; break;
      case 'and': todo.push(x.l, x.r); break;
      case 'not': todo.push(x.e); break;
      case 'formerly': case 'exists': todo.push(x.body); break;
      case 'refine': todo.push(x.base); break;
      case 'cmp': todo.push(x.l, x.r); break;
      default: break;
    }
  }
  ORDER_READ.set(cond, found);
  return found;
}
/**
 * What a synchronous store is handed for a decision that `processAsync` has
 * still to reach. A deny, so that nothing which mistakes it for the verdict
 * can act on it.
 */
const pendingVerdict = (): Decision => ({ allowed: false, rules: [], errors: ['the decision is still waiting for its providers'] });

/**
 * The verdict of every decision on a key with an open gap, under
 * `onHistoryGap: 'deny'`: a deny that names the gap. No policy is evaluated
 * and no provider is asked.
 */
export function gapDenial(gap: HistoryGap): Decision {
  const at = own(gap, 'at'), clearsAt = own(gap, 'clearsAt');
  const when = at === undefined ? '' : ` at ${at}`;
  const until = clearsAt === undefined
    ? 'until the gap is acknowledged (acknowledgeGap)'
    : `until the key's clock reaches ${clearsAt} or the gap is acknowledged (acknowledgeGap)`;
  const lost = gap.count === 1 ? 'a history event was refused' : `${gap.count} history events were refused, the latest`;
  const where = own(gap, 'storeWide') === true
    ? `the history store has a store-wide gap, which covers this partition key: ${lost}${when} and the store had no room to record on which key (${gap.cause}); decisions on every key it covers are denied`
    : `the history of this partition key has a gap: ${lost}${when} (${gap.cause}); decisions on the key are denied`;
  return { allowed: false, rules: [], errors: [`${where} ${until}`], code: 'history-gap' };
}

/** Call `onRefused` for a refused event. What it throws is ignored: a callback cannot change an outcome. */
export function notifyRefused(onRefused: Options['onRefused'], given: unknown, outcome: Outcome): void {
  if (!onRefused) return;
  const lost = own(outcome, 'gapError');
  const where = lost?.key === STORE_WIDE ? 'the history store (as a store-wide gap: there was no room to keep another key pending)' : `partition key ${lost?.key}`;
  const reason = (own(outcome, 'reason') ?? 'refused') + (!lost ? ''
    : own(lost, 'held') === true ? `; the history store could not record the gap this leaves on ${lost.key === STORE_WIDE ? 'the history store (as a store-wide gap: this engine had no room to keep another key)' : `partition key ${lost.key}`} (${lost.error}): this engine is keeping it in memory and denies decisions on its account; no other engine on the store does, and it is gone when the process ends`
    : own(lost, 'pending') === true ? `; the gap this leaves on ${where} could NOT be recorded yet (${lost.error}): it is pending in this engine, which denies decisions on its account and keeps trying to record it; no other engine on the store is denying on its account until it is recorded`
    : `; the gap this leaves on partition key ${lost.key} could NOT be recorded (${lost.error}): decisions on that key are not being denied`);
  try { onRefused(given as Event, reason, outcome); } catch { /* ignored */ }
}

/** What `admit` found: a refusal, or what a store needs to record the event. */
export type Admission =
  | {
      refused: Outcome;
      /** Set for a refused history-only event that belongs to a known partition key: the gap it leaves. */
      gap?: GapRequest;
    }
  | {
      key: string;
      /** Is this a decision kind? */
      decision: boolean;
      /** The snapshot of the caller's event: the only form of it anything after `admit` may use. */
      event: Event;
      /** Its estimated size in bytes. */
      bytes: number;
      /**
       * The refusal Outcome for this event's kind. With `eventAtFault`, the
       * refusal of an event that does not conform (a store found its
       * timestamp out of order), worded as the engine's own such refusals.
       */
      reject: (reason: string, eventAtFault?: boolean) => Outcome;
    };

/**
 * The parts of an engine that an asynchronous front end (the Postgres engine)
 * is built from. Internal: not exported from the package entry points.
 */
export interface EngineCore {
  readonly events: EventSchema;
  /** Pins shared by every event kind, in key order. */
  readonly partition: readonly Pin[];
  readonly retention: Retention;
  /** What a store should index for this engine's decisions; absent when nothing is evaluated from an index. */
  readonly indexer: HistoryIndexer | undefined;
  readonly gapMode: 'deny' | 'report';
  readonly onRefused: Options['onRefused'];
  readonly maxPendingPerKey: number;
  readonly maxPending: number;
  /** Canonical text of everything loaded that a verdict depends on: policies, schemas, macros, provider declarations and the options that change verdicts. */
  readonly verdictOptions: string;
  /** The snapshot of `ev`, its kind and conformance checks, and its partition key. Does not look at history. `stamp` replaces the caller's timestamp. */
  admit(ev: unknown, stamp?: number): Admission;
  /**
   * The decision step over one key's window, waiting for asynchronous
   * information providers (each for at most its time budget). The window
   * must not change until the promise settles. Never rejects.
   */
  decide(window: HistoryWindow, ev: Event, gap?: HistoryGap): Promise<Decision>;
}
const CORES = new WeakMap<Engine, EngineCore>();
/** @internal */
export function engineCore(engine: Engine): EngineCore {
  const core = CORES.get(engine);
  if (!core) throw new DogwoodError('not an Engine');
  return core;
}

/** The uid text of a scope's target entity, made once for each target of a loaded policy. */
const TARGET_IDS = new WeakMap<object, string>();
function targetId(t: { type: string; id: string }): string {
  let id = TARGET_IDS.get(t);
  if (id === undefined) TARGET_IDS.set(t, id = uid(t));
  return id;
}

/**
 * Cedar's decision rule over already-loaded policies: any satisfied `forbid`
 * denies, otherwise any satisfied `permit` allows, otherwise deny.
 *
 * A policy whose evaluation ends in an error has no verdict. With
 * `skipErrors` a Cedar evaluation error leaves it at that, as Cedar does;
 * any other error (one of the engine's limits, a failed provider, anything
 * unexpected) denies the request whatever `skipErrors` says. One of the
 * engine's limits also ends the decision there: the policies after it are
 * not considered, and `errors` names the policy that met the limit.
 */
export function authorize(policies: Policy[], cx: Ctx, skipErrors: boolean, candidates: readonly number[] | null = null): Decision {
  const ev = cx.event, budget = cx.budget, hierarchy = hierarchyOf(cx);
  const permits: number[] = [], forbids: number[] = [], errors: string[] = [];
  let fatal = false, over = false;
  let code: LimitCode | undefined;
  const action = { type: ev.ns, id: ev.action };
  const subject = { principal: own(ev, 'principal'), resource: own(ev, 'resource') };
  /** `v` in the scope's target: by type and id, which is what a uid is made of, without making one. */
  const meets = (v: EntityUid, op: string | undefined, t: EntityUid): boolean =>
    (op === '==' ? sameText(v.type, t.type, budget) && sameText(v.id, t.id, budget) : hierarchy.withinNamed(v, targetId(t)));
  const consider = (p: Policy, i: number): void => {
    try {
      // One step for each policy considered. An `in` in its scope is a lookup in what the hierarchy
      // already knows of the entity (a step); the walk that finds that out is charged once per decision.
      budget?.charge(1);
      if (p.action.op !== 'any' && !p.action.targets.some((t) => meets(action, p.action.op, t))) return;
      for (const s of ['principal', 'resource'] as const) {
        const c = p[s], v = subject[s]!;
        if (c.is && v.type !== c.is) return;
        if (c.target && !meets(v, c.op, c.target)) return;
      }
      for (const c of p.conditions) {
        const v = evaluate(c.expr, cx);
        if (typeof v !== 'boolean') throw new CedarEvaluationError('a condition is not a boolean');
        if (v === c.unless) return;
      }
      (p.effect === 'permit' ? permits : forbids).push(i);
    } catch (e) {
      if (e instanceof ProviderSuspend) throw e;
      failed(i, e);
      // Raising and reporting an error is work too, and far more than a step's: a request that makes every
      // policy of a large set fail pays for each, and runs out of steps like any other that does too much.
      if (!over && budget) { try { budget.charge(ERROR_STEPS); } catch (out) { failed(i, out); } }
    }
  };
  const failed = (i: number, e: unknown): void => {
    errors.push(`policy ${i}: ${messageOf(e)}`);
    if (e instanceof CedarEvaluationError) return;
    fatal = true;
    // One of the engine's limits ends the decision: it is a deny whatever the policies after this one
    // say, and each of them would only fail the same way (out of steps, every charge fails).
    if (e instanceof EngineLimitError) { code ??= e.code; over = true; }
  };
  // `candidates` (ascending) leaves out only policies whose scope cannot match; each one given is still checked in full.
  if (candidates) for (const i of candidates) { if (over) break; consider(policies[i]!, i); }
  else for (let i = 0; i < policies.length && !over; i++) consider(policies[i]!, i);
  if (errors.length && (fatal || !skipErrors)) return code === undefined ? { allowed: false, rules: [], errors } : { allowed: false, rules: [], errors, code };
  if (forbids.length) return { allowed: false, rules: forbids, errors };
  return { allowed: permits.length > 0, rules: permits, errors };
}
