/** The authorizer: load policies once, then `process` events in the order observed. */
import type { Cond, Expr, Macro, NamedArg, Policy, Term } from './ast.ts';
import { evaluate, isIn, type Ctx } from './cedar.ts';
import { DEFAULT_MACROS } from './default-macros.ts';
import { DogwoodError } from './lexer.ts';
import { expandPolicies } from './macros.ts';
import { parse } from './parser.ts';
import { assertWellTypedWithProviders } from './provider-typecheck.ts';
import { validateProviders } from './provider-validate.ts';
import { DEFAULT_TIMEOUT_MS, ProviderRun, ProviderSuspend, exportEnums, loadImplementations, parseDeclarations, renameEnumLiterals, requireImplementations, resolveProviders, type Declarations, type ProviderOptions, type ProviderSet } from './providers.ts';
import { failsClosed, nonconformingDecisionEvent } from './request-conformance.ts';
import { checkTemporalValidity } from './temporal-validity.ts';
import { DEFAULT_EVENT_SCHEMA, conforms, parseEventSchema, parseSchema, resolve, type ActionDecl, type EventDecl, type EventSchema, type FieldSpec, type Pin, type Schema, type Type } from './schema.ts';
import { UNVALIDATED } from './internal/unvalidated.ts';
import { Monitor, field, requestEnv } from './temporal.ts';
import type { EntityData, Event } from './trace.ts';
import { validate, type ValidateOptions } from './validate.ts';
import { entity, equals, uid, type Value } from './values.ts';

export interface Options extends ValidateOptions {
  policies: string;
  schema: string;
  eventSchema?: string;
  /** A macro library replacing the built-in one. */
  macros?: string;
  /**
   * `deny` (default): any evaluation error denies the request.
   * `skip`: Cedar's behaviour, where an erroring policy is ignored. That can
   * drop a `forbid`; the type checker rules out type errors, not every run-time error.
   */
  onPolicyError?: 'deny' | 'skip';
  /** Reject events whose timestamp goes backwards. Default true. */
  monotonicTime?: boolean;
  /**
   * Most events kept. When full, new events are refused (and requests denied)
   * rather than silently forgetting history. Default 100000. Declare
   * `max_horizon` in the event schema so old events can be dropped safely.
   */
  historyLimit?: number;
  /** Upper bound on temporal evaluation steps per request. */
  stepBudget?: number;
  /** Information providers: their declarations and implementations. See docs/providers.md. */
  providers?: ProviderOptions;
}

export interface Decision {
  allowed: boolean;
  /** Indexes of the policies that determined the outcome. */
  rules: number[];
  errors: string[];
}

export interface Outcome {
  /** Whether the event entered history. */
  recorded: boolean;
  /** Why it did not. */
  reason?: string;
  /** Present for decision kinds (and unknown kinds, as a deny). Act only on `decision.allowed === true`. */
  decision?: Decision;
}

/** A pin whose request-side value is the principal, the resource, or a context attribute. */
const symmetric = (p: Pin) => p.ref.root === 'context' || p.ref.path.length === 0;

export class Engine {
  private policies: Policy[];
  private schema: Schema;
  private events: EventSchema;
  /** Pins shared by every event kind; history is partitioned by them. */
  private partition: Pin[];
  private history: Event[] = [];
  private options: Options;
  private providers: ProviderSet;
  /** `processAsync` calls run one at a time, in call order: each starts when this settles. */
  private queue: Promise<unknown> = Promise.resolve();
  /** How many `processAsync` calls have not finished. */
  private inFlight = 0;
  /** What loading accepted but the reference deprecates (an unknown `paramType` in a provider declaration). */
  readonly warnings: string[] = [];

  /**
   * Throws if anything fails to parse or validate. Do not serve requests without an Engine.
   * `internal` is for this package's conformance tests; see `internal/unvalidated.ts`.
   */
  constructor(options: Options, internal?: typeof UNVALIDATED) {
    this.options = options;
    this.schema = parseSchema(options.schema);
    this.events = parseEventSchema(options.eventSchema ?? DEFAULT_EVENT_SCHEMA);
    const declared: Declarations = options.providers ? parseDeclarations(options.providers.declarations) : { providers: new Map(), enums: new Map() };
    const file = parse(options.policies);
    const macros = new Map<string, Macro>();
    const library = parse(options.macros ?? DEFAULT_MACROS);
    for (const m of library.macros) macros.set(`${m.dialect}:${m.name}`, m);
    const local = new Set<string>();
    for (const m of file.macros) {
      const key = `${m.dialect}:${m.name}`;
      if (local.has(key)) throw new DogwoodError(`duplicate macro ${m.name}`);
      local.add(key);
      macros.set(key, m);
    }
    const resolved = resolveProviders(expandPolicies(file.policies, macros));
    const names = exportEnums(this.schema, declared, resolved.sites);
    this.policies = renameEnumLiterals(resolved.policies, names);
    const timeoutMs = options.providers?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!(timeoutMs > 0)) throw new DogwoodError('providers.timeoutMs must be a positive number');
    this.providers = { decls: declared, names, sites: resolved.sites, implementations: loadImplementations(options.providers, declared), timeoutMs, mode: options.providers?.evaluation ?? 'all' };
    if (internal !== UNVALIDATED) {
      this.warnings = validateProviders(this.policies, this.providers, this.schema);
      assertWellTypedWithProviders(this.policies, this.schema.cedar, this.providers);
      validate(this.policies, this.schema, this.events, options);
      checkTemporalValidity(this.policies, this.schema, this.events);
    }
    // Checked last, so a policy set is refused for what is wrong with it before for what is not wired up.
    requireImplementations(this.providers);

    const decls = [...this.events.kinds.values()];
    const same = (a: Pin, b: Pin) => JSON.stringify(a) === JSON.stringify(b);
    this.partition = (decls[0]?.pins ?? []).filter((p) => symmetric(p) && decls.every((d) => d.pins.some((q) => same(p, q))));
    // Conjoin each kind's pins onto every predicate over that kind.
    this.policies = this.policies.map((p) => ({ ...p, conditions: p.conditions.map((c) => ({ ...c, expr: this.pin(c.expr) })) }));
  }

  private pin<T>(node: T): T {
    if (Array.isArray(node)) return node.map((x) => this.pin(x)) as T;
    if (!node || typeof node !== 'object' || Object.getPrototypeOf(node) !== Object.prototype) return node;
    const out = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, this.pin(v)])) as Record<string, unknown>;
    if (out['c'] === 'pred') {
      const p = out as unknown as Extract<Cond, { c: 'pred' }>;
      const extra: NamedArg[] = (this.events.kinds.get(p.kind)?.pins ?? []).map((pin) => ({
        path: pin.path,
        value: (pin.ref.root === 'context' ? { t: 'context', path: pin.ref.path } : { t: 'scope', root: pin.ref.root, path: pin.ref.path }) as Term,
      }));
      p.args = [...p.args, ...extra];
    }
    return out as T;
  }

  /** The declared leaf fields of one event signature. */
  private leaves(action: ActionDecl, specs: FieldSpec[], prefix: string[] = []): { path: string[]; type: Type; required: boolean }[] {
    const out: { path: string[]; type: Type; required: boolean }[] = [];
    const walk = (t: Type, path: string[], required: boolean) => {
      const r = resolve(this.schema, t);
      if (r.k !== 'record') { out.push({ path, type: r, required }); return; }
      for (const [k, a] of r.attrs) walk(a.type, [...path, k], required && !a.optional);
    };
    const context = action.context && resolve(this.schema, action.context);
    for (const f of specs) {
      if (f.f === 'spread') {
        const name = f.of === 'inputs' ? 'input' : 'output';
        const a = context?.k === 'record' ? context.attrs.get(name) : undefined;
        if (a) walk(a.type, [name], !a.optional);
      } else if (f.type === 'principal' || f.type === 'resource') {
        out.push({ path: [...prefix, f.name], type: { k: 'ref', name: '*' + f.type, ns: '' }, required: false });
      } else if ('fields' in f.type) out.push(...this.leaves(action, f.type.fields, [...prefix, f.name]));
      else out.push({ path: [...prefix, f.name], type: f.type, required: false });
    }
    return out;
  }

  /** Why an event may not enter history, or null. Follows the reference's `Event.Conforms`. */
  private nonconformance(ev: Event, decl: EventDecl): string | null {
    const action = this.schema.actions.get(uid({ type: ev.ns, id: ev.action }));
    if (!action) return `unknown action ${ev.ns}::"${ev.action}"`;
    if (!Number.isSafeInteger(ev.ts)) return 'timestamp is not an integer';
    const last = this.history.at(-1);
    if (this.options.monotonicTime !== false && last && ev.ts < last.ts) return 'timestamp went backwards';

    for (const leaf of this.leaves(action, decl.fields)) {
      const v = field(ev, leaf.path);
      const name = leaf.path.join('.');
      if (v === undefined) {
        if (leaf.required) return `required field ${name} is not logged`;
        continue;
      }
      const t = leaf.type;
      const ok = t.k === 'ref' && t.name.startsWith('*')
        ? typeof v === 'object' && v.k === 'entity' && (t.name === '*principal' ? action.principals : action.resources).includes(v.type) && (this.schema.enums.get(v.type)?.includes(v.id) ?? true)
        : conforms(this.schema, t, v);
      if (!ok) return `field ${name} has the wrong type`;
    }

    // Pinned fields must be logged, and fields that mirror the request must hold its value,
    // or an event could be filed under someone else's history.
    const mirrors: { path: string[]; want: Value | undefined }[] = [];
    const side = (ref: Pin['ref']): Value | undefined => {
      if (ref.root === 'context') return field({ ...ev, logged: ev.context }, ref.path);
      const e = ev[ref.root];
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
   * Check an event and append it to history. Returns the outcome, unless the
   * event is a recorded decision event, whose verdict is still to be reached.
   */
  private admit(ev: Event): Outcome | undefined {
    const decl = this.events.kinds.get(ev.kind);
    const reject = (reason: string): Outcome =>
      !decl || decl.decision ? { recorded: false, reason, decision: { allowed: false, rules: [], errors: [reason] } } : { recorded: false, reason };
    if (!decl) return reject(`unknown event kind '${ev.kind}'`);
    let why: string | null;
    try { why = this.nonconformance(ev, decl); } catch (e) { why = e instanceof Error ? e.message : String(e); }
    // A decision event that does not conform is not recorded, and its decision fails closed.
    if (why) return decl.decision ? { recorded: false, reason: why, decision: { allowed: false, rules: [], errors: nonconformingDecisionEvent(ev, why) } } : reject(why);
    // No policy the schema accepts can look further back than max_horizon.
    const horizon = this.events.maxHorizon;
    if (horizon && this.options.monotonicTime !== false) {
      let drop = 0;
      while (drop < this.history.length && this.history[drop]!.ts < ev.ts - horizon) drop++;
      if (drop) this.history.splice(0, drop);
    }
    if (this.history.length >= (this.options.historyLimit ?? 100_000)) return reject('history is full');
    this.history.push(structuredClone(ev));
    return decl.decision ? undefined : { recorded: true };
  }

  /**
   * Observe one event, in the order observed. Decision kinds get a verdict.
   *
   * A denied request is still recorded: history records attempts. An event
   * that does not conform is not recorded and `reason` says why; for a
   * history-only event that is the caller's signal that a fact was lost.
   * Synchronous, so decisions and appends cannot interleave in one process.
   *
   * Every information provider the decision asks must answer synchronously:
   * one that returns a promise is a failed provider here (a deny with a
   * reason). Use `processAsync` for those.
   */
  process(ev: Event): Outcome {
    const early = this.admit(ev);
    if (early) return early;
    try {
      return { recorded: true, decision: this.decide(ev, this.visible(ev), this.run(ev, false)) };
    } catch (e) {
      return { recorded: true, decision: { allowed: false, rules: [], errors: [e instanceof Error ? e.message : String(e)] } };
    }
  }

  /**
   * `process` for policy sets whose providers are asynchronous. Calls are
   * serialized: each event is appended and decided before the next one is
   * looked at, so history has the order of the calls. Never rejects.
   *
   * The event is appended once, then the decision is evaluated against the
   * history as it stood at that moment. When evaluation needs a provider
   * result that is not in yet, it stops, waits for that call (up to its time
   * budget) and starts over with every result so far kept, so no provider is
   * asked twice and Cedar's evaluation order is exactly that of `process`.
   *
   * `process` itself never waits. Called while `processAsync` calls are
   * outstanding, it is recorded after the one being decided and before those
   * still queued behind it; send every event through `processAsync` when the
   * order of the calls must be the order of history.
   */
  processAsync(ev: Event): Promise<Outcome> {
    return this.serialize(async () => {
      try {
        const early = this.admit(ev);
        if (early) return early;
        let history = this.visible(ev);
        const run = this.run(ev, true);
        for (;;) {
          try {
            return { recorded: true, decision: this.decide(ev, history, run) };
          } catch (e) {
            if (!(e instanceof ProviderSuspend)) throw e;
            // History may grow or be trimmed while waiting; keep deciding against what it was on arrival.
            if (history === this.history) history = history.slice();
            await e.pending;
          }
        }
      } catch (e) {
        return { recorded: true, decision: { allowed: false, rules: [], errors: [e instanceof Error ? e.message : String(e)] } };
      }
    });
  }

  /**
   * Run `task` after every task queued before it. One queue for the engine;
   * this is the seam for ordering per partition key instead.
   */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    // With nothing outstanding the task starts now, so its event is in history when this returns.
    const next = this.inFlight === 0 ? task() : this.queue.then(task);
    this.inFlight++;
    this.queue = next.then(() => undefined, () => undefined).finally(() => { this.inFlight--; });
    return next;
  }

  /** The history a decision on `ev` may see. Under a pin shared by every event kind, only its own key's. */
  private visible(ev: Event): readonly Event[] {
    if (!this.partition.length) return this.history;
    const key = (e: Event) => this.partition.map((pin) => field(e, pin.path));
    const mine = key(ev);
    return this.history.filter((h) => key(h).every((v, i) => v !== undefined && mine[i] !== undefined && equals(v, mine[i]!)));
  }

  /** The provider results of one decision, when the policy set calls providers at all. */
  private run(ev: Event, mayWait: boolean): ProviderRun | undefined {
    return this.providers.sites.length ? new ProviderRun(this.providers, ev, mayWait) : undefined;
  }

  /**
   * The verdict for `ev`, the last event of `visible`. A pure function of its
   * arguments: it may be evaluated again once more provider results are in
   * (it throws `ProviderSuspend` while one it needs is pending).
   */
  private decide(ev: Event, visible: readonly Event[], run: ProviderRun | undefined): Decision {
    const closed = failsClosed(this.schema, ev);
    if (closed !== null) return { allowed: false, rules: [], errors: [closed] };
    if (run) {
      run.failures = [];
      if (this.providers.mode === 'all') {
        const failure = run.all();
        if (failure !== undefined) return { allowed: false, rules: [], errors: [failure] };
      }
    }
    const env = requestEnv(ev);
    const monitor = new Monitor(visible, this.options.stepBudget);
    const entities: Map<string, EntityData> = ev.entities;
    const parents = (id: string) => this.schema.actions.get(id)?.parents ?? (entities.get(id)?.parents ?? []).map(uid);
    const cx: Ctx = {
      event: ev, entities, parents,
      temporal: (e: Extract<Expr, { t: 'temporal' }>) => monitor.holds(visible.length - 1, env, e.cond),
      ...(run ? { provider: (call) => run.value(call) } : {}),
    };
    const decision = authorize(this.policies, cx, this.options.onPolicyError === 'skip');
    // A failed provider that evaluation reached denies, whatever `onPolicyError` says about other errors.
    // Its failure is reported as it is when every call runs, ahead of what else went wrong.
    if (!run?.failures.length) return decision;
    const failures = run.failures;
    return { allowed: false, rules: [], errors: [...failures, ...decision.errors.filter((e) => !failures.some((f) => e.endsWith(f)))] };
  }
}

/**
 * Cedar's decision rule over already-loaded policies: any satisfied `forbid`
 * denies, otherwise any satisfied `permit` allows, otherwise deny.
 */
export function authorize(policies: Policy[], cx: Ctx, skipErrors: boolean): Decision {
  const ev = cx.event, parents = cx.parents;
    const permits: number[] = [], forbids: number[] = [], errors: string[] = [];
    const actionId = uid({ type: ev.ns, id: ev.action });
    policies.forEach((p, i) => {
      try {
        if (p.action.op !== 'any' && !p.action.targets.some((t) => (p.action.op === '==' ? actionId === uid(t) : isIn(actionId, uid(t), parents)))) return;
        for (const s of ['principal', 'resource'] as const) {
          const c = p[s], v = ev[s]!;
          if (c.is && v.type !== c.is) return;
          if (c.target && !(c.op === '==' ? uid(v) === uid(c.target) : isIn(uid(v), uid(c.target), parents))) return;
        }
        for (const c of p.conditions) {
          const v = evaluate(c.expr, cx);
          if (typeof v !== 'boolean') throw new DogwoodError('a condition is not a boolean');
          if (v === c.unless) return;
        }
        (p.effect === 'permit' ? permits : forbids).push(i);
      } catch (e) {
        if (e instanceof ProviderSuspend) throw e;
        errors.push(`policy ${i}: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
    if (errors.length && !skipErrors) return { allowed: false, rules: [], errors };
    if (forbids.length) return { allowed: false, rules: forbids, errors };
    return { allowed: permits.length > 0, rules: permits, errors };
}
