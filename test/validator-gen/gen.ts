/**
 * A deterministic generator of small policy sets for the validator
 * differential (`run.ts`): valid and near-valid sets that between them use
 * every construct of the policy grammar, the temporal grammar and the
 * event-schema grammar of the reference.
 *
 * A case is built in three steps, all driven by one seeded generator:
 *
 * 1. a *world*: a Cedar schema and an event schema, from a typed model, so
 *    the later steps know what every name and path means;
 * 2. policies written against that world by typed recipes that aim to be
 *    valid, with the spelling (spacing, comments, trailing commas, optional
 *    parts) varied at every choice;
 * 3. for about half the cases, one deliberate fault: a *semantic* one made
 *    while writing (a wrong type, an unbound variable, a window over the cap,
 *    …) or a *token* one made on the finished text (a token deleted, doubled,
 *    swapped, glued to its neighbour or replaced).
 *
 * Nothing here decides whether a case is valid: the reference does, and this
 * package must agree. `tags` records the constructs a case used, so a run can
 * show that every construct appeared in accepted and in refused cases.
 */

// ---------------------------------------------------------------- randomness

/** mulberry32: small, fast, and the same on every platform. */
export class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  next(): number {
    let t = (this.s += 0x6d2b79f5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number { return Math.floor(this.next() * n); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(items: readonly T[]): T { return items[this.int(items.length)]!; }
  /** One of the alternatives, by weight. */
  weighted<T>(items: readonly (readonly [number, T])[]): T {
    let at = this.next() * items.reduce((n, [w]) => n + w, 0);
    for (const [w, x] of items) { at -= w; if (at < 0) return x; }
    return items[items.length - 1]![1];
  }
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) { const j = this.int(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
    return out;
  }
  sample<T>(items: readonly T[], n: number): T[] { return this.shuffle(items).slice(0, n); }
}
/** The seed of case `index` of run `seed`: every case is reproducible on its own. */
export const caseSeed = (seed: number, index: number): number => (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(index + 1, 0xc2b2ae35)) >>> 0;

// ---------------------------------------------------------------- the model

export type Ty =
  | { k: 'Long' | 'String' | 'Bool' | 'decimal' | 'datetime' | 'duration' | 'ipaddr' }
  | { k: 'entity'; name: string }
  | { k: 'set'; of: Ty }
  | { k: 'record'; attrs: Attr[] };
export interface Attr { name: string; ty: Ty; opt: boolean }
interface EntityDecl { name: string; parents: string[]; attrs: Attr[]; enumIds?: string[] }
interface ActionDecl { id: string; principals: string[]; resources: string[]; context: Attr[] | null; parents: string[] }
interface World { ns: string; entities: EntityDecl[]; actions: ActionDecl[] }

type EvType = 'principalType' | 'resourceType' | Ty | { rec: EvField[] };
type EvField = { spread: 'inputs' | 'outputs' } | { name: string; type: EvType; pin?: string };
interface EvKind { name: string; decision: boolean; fields: EvField[] }
interface EvSchema { binder: string; maxWindow?: string; maxHorizon?: string; kinds: EvKind[] }

const LONG: Ty = { k: 'Long' }, STRING: Ty = { k: 'String' }, BOOL: Ty = { k: 'Bool' }, DECIMAL: Ty = { k: 'decimal' };
const ent = (name: string): Ty => ({ k: 'entity', name });
const sameTy = (a: Ty, b: Ty): boolean => a.k === b.k && (a.k !== 'entity' || a.name === (b as { name: string }).name)
  && (a.k !== 'set' || sameTy(a.of, (b as { of: Ty }).of)) && a.k !== 'record';

export interface GenCase {
  name: string;
  schema: string;
  policies: string;
  eventSchema?: string;
  macros?: string;
  /** The constructs the case uses, by grammar: `policy:…`, `temporal:…`, `event:…`. */
  tags: string[];
  /** The deliberate fault, if any: `semantic:<which>` or `token:<which>@<text>`. */
  fault?: string;
}

// ---------------------------------------------------------------- the generator

const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
/** Every semantic fault a case may be given; at most one per case. */
const FAULTS = [
  'wrong-literal-type', 'unknown-field', 'unknown-kind', 'unknown-action', 'unbound-variable', 'consumer-first', 'window-over-cap', 'zero-window',
  'negative-window', 'aggregate-as-argument', 'array-argument', 'wildcard-operand', 'tp-of-long', 'binder-extension-type', 'sum-of-string',
  'optional-unguarded', 'order-strings', 'restrictor-negated', 'duplicate-for-binder', 'sigil-in-policy', 'static-conjunct', 'compare-other-type',
  'bad-enum-id', 'unknown-binder-type', 'unused-exists', 'nested-aggregate', 'since-left-binds', 'arith-on-string', 'undeclared-context',
  'horizon-over-cap', 'bare-conjunction-body', 'missing-within', 'unknown-macro', 'macro-arity', 'macro-wrong-kind', 'recursive-macro',
  'duplicate-macro', 'reserved-macro-name', 'scope-wrong-type', 'unknown-scope-action', 'cedar-type-error', 'template-slot', 'bad-effect',
  'event-duplicate-kind', 'event-pin-without-rhs', 'event-rhs-without-pin', 'event-unknown-type', 'event-wrong-binder', 'event-duplicate-field',
  'event-window-over-horizon', 'event-no-decision', 'event-pin-record', 'event-duplicate-directive', 'event-zero-cap', 'predicate-on-undeclared-principal',
  // Rules the audit found (docs/validator-audit.md).
  'trailing-comma-temporal', 'nested-past-unparenthesized', 'binder-reserved-name', 'macro-in-macro', 'cross-dialect-duplicate', 'has-true',
  'record-key-true', 'mixed-unary', 'undeclared-action-literal', 'scope-duplicate-variable', 'def-trailing-comma', 'bare-cr-in-string', 'odd-whitespace',
  'macro-plain-identifier', 'macro-undeclared-parameter', 'macro-constant-value', 'event-spaced-dots', 'event-bare-context-pin', 'event-odd-whitespace',
] as const;
type Fault = (typeof FAULTS)[number];

class Gen {
  r: Rng;
  tags = new Set<string>();
  world!: World;
  ev!: EvSchema | null;
  /** The fault still to be made, and whether it has been. */
  fault: Fault | null = null;
  faultMade = false;
  /** Macro definitions the policies need, by name. */
  defs = new Map<string, string>();
  fresh = 0;
  constructor(r: Rng) { this.r = r; }

  tag(t: string): void { this.tags.add(t); }
  /** Take the pending fault if it is `f`; the caller then writes the faulty form. */
  take(f: Fault): boolean {
    if (this.fault !== f || this.faultMade) return false;
    this.faultMade = true;
    return true;
  }

  // ------------------------------------------------------------ spelling

  /** Optional space. */
  o(): string { return this.r.weighted([[12, ''], [6, ' '], [1, '\n'], [1, '  '], [1, '\t'], [1, ' // note\n'], [0.3, ' // note\r'], [0.3, '\r\n']]); }
  /** Required space. */
  s(): string { return this.r.weighted([[14, ' '], [2, '\n'], [1, '  '], [1, '\n  '], [1, ' // note\n'], [0.3, ' // note\r'], [0.3, '\r\n']]); }
  list(items: string[], trailing = true): string {
    return items.join(`,${this.o() || ' '}`) + (trailing && items.length && this.r.chance(0.15) ? ',' : '');
  }
  str(text: string): string { return JSON.stringify(text); }
  q(name: string): string { return this.world.ns ? `${this.world.ns}::${name}` : name; }
  uid(type: string, id: string): string { return `${this.q(type)}::${this.str(id)}`; }
  action(id: string): string { return `${this.world.ns ? `${this.world.ns}::` : ''}Action::${this.str(id)}`; }
  name(prefix: string): string { return `${prefix}${this.fresh++}`; }

  // ------------------------------------------------------------ worlds

  makeWorld(): void {
    const r = this.r;
    const ns = r.chance(0.6) ? r.pick(['App', 'Acme', 'Svc']) : '';
    const userAttrs: Attr[] = [
      { name: 'name', ty: STRING, opt: false }, { name: 'level', ty: LONG, opt: false }, { name: 'dept', ty: STRING, opt: r.chance(0.5) },
      { name: 'limit', ty: DECIMAL, opt: false }, { name: 'tags', ty: { k: 'set', of: STRING }, opt: false }, { name: 'boss', ty: ent('User'), opt: true },
      { name: 'active', ty: BOOL, opt: false }, { name: 'home', ty: { k: 'record', attrs: [{ name: 'city', ty: STRING, opt: false }, { name: 'zip', ty: LONG, opt: true }] }, opt: r.chance(0.5) },
    ];
    const entities: EntityDecl[] = [
      { name: 'Team', parents: [], attrs: [] },
      { name: 'User', parents: ['Team'], attrs: r.sample(userAttrs, 3 + r.int(5)) },
      { name: 'Bot', parents: [], attrs: [{ name: 'name', ty: STRING, opt: false }, { name: 'level', ty: LONG, opt: false }] },
      { name: 'Doc', parents: [], attrs: [{ name: 'owner', ty: ent('User'), opt: r.chance(0.3) }, { name: 'title', ty: STRING, opt: false }, { name: 'size', ty: LONG, opt: false }] },
      { name: 'Color', parents: [], attrs: [], enumIds: ['red', 'green'] },
    ];
    const inputPool: Attr[] = [
      { name: 'doc', ty: STRING, opt: false }, { name: 'n', ty: LONG, opt: false }, { name: 'who', ty: ent('User'), opt: false }, { name: 'flag', ty: BOOL, opt: false },
      { name: 'amt', ty: DECIMAL, opt: false }, { name: 'note', ty: STRING, opt: true }, { name: 'color', ty: ent('Color'), opt: false }, { name: 'labels', ty: { k: 'set', of: STRING }, opt: false },
      { name: 'k', ty: LONG, opt: r.chance(0.3) }, { name: 'meta', ty: { k: 'record', attrs: [{ name: 'region', ty: STRING, opt: false }, { name: 'rank', ty: LONG, opt: r.chance(0.3) }] }, opt: false },
    ];
    const outputPool: Attr[] = [{ name: 'ok', ty: BOOL, opt: false }, { name: 'count', ty: LONG, opt: false }, { name: 'status', ty: STRING, opt: false }, { name: 'score', ty: DECIMAL, opt: false }];
    const extraPool: Attr[] = [
      { name: 'level', ty: LONG, opt: false }, { name: 'tenant', ty: STRING, opt: false }, { name: 'ip', ty: { k: 'ipaddr' }, opt: false }, { name: 'at', ty: { k: 'datetime' }, opt: false },
      { name: 'ttl', ty: { k: 'duration' }, opt: false }, { name: 'hint', ty: STRING, opt: true }, { name: 'actor', ty: ent('User'), opt: false },
    ];
    const context = (): Attr[] => {
      const attrs: Attr[] = [];
      if (r.chance(0.92)) attrs.push({ name: 'input', ty: { k: 'record', attrs: r.sample(inputPool, 2 + r.int(6)) }, opt: false });
      if (r.chance(0.7)) attrs.push({ name: 'output', ty: { k: 'record', attrs: r.sample(outputPool, 1 + r.int(3)) }, opt: false });
      attrs.push(...r.sample(extraPool, r.int(4)));
      return attrs;
    };
    const actions: ActionDecl[] = [];
    for (const id of r.sample(['Read', 'Write', 'Send', 'Pay', 'Login'], 2 + r.int(3))) {
      actions.push({ id, principals: r.chance(0.85) ? ['User'] : ['User', 'Bot'], resources: ['Doc'], context: r.chance(0.95) ? context() : null, parents: [] });
    }
    if (r.chance(0.3)) {
      actions.push({ id: 'All', principals: [], resources: [], context: null, parents: [] });
      for (const a of actions.slice(0, -1)) if (r.chance(0.6)) a.parents.push('All');
    }
    // A wide world: many more actions. Most are alike in everything a type check reads of a request
    // environment, and the rest differ from them in one such thing: the context (an attribute more or fewer,
    // optional or of another type), what the action applies to, or the groups it is in. The type checker
    // checks a policy once for the actions it cannot tell apart, so these are the worlds that say whether
    // it tells apart what it must.
    if (r.chance(0.3)) {
      this.wide = true;
      this.tag('world:wide');
      const shapes = Array.from({ length: 1 + r.int(3) }, () => context());
      const vary = (c: Attr[]): Attr[] => {
        const i = r.int(c.length || 1);
        return r.weighted<() => Attr[]>([
          [3, () => c.map((a, k) => (k === i ? { ...a, opt: !a.opt } : a))],
          [2, () => c.filter((_, k) => k !== i)],
          [2, () => [...c, { name: 'extra', ty: r.pick([LONG, STRING]), opt: r.chance(0.3) }]],
          [2, () => c.map((a, k) => (k === i && a.ty.k !== 'record' ? { ...a, ty: a.ty.k === 'Long' ? STRING : LONG } : a))],
          // The same attributes in another order: the same type to Cedar.
          [1, () => [...c].reverse()],
        ])();
      };
      const groups = r.sample(['Tools', 'Batch', 'Risky', 'Audited'], 1 + r.int(4));
      groups.forEach((g, k) => actions.push({ id: g, principals: [], resources: [], context: null, parents: k > 0 && r.chance(0.4) ? [groups[r.int(k)]!] : [] }));
      const all = actions.some((a) => a.id === 'All');
      const count = 4 + r.int(r.chance(0.2) ? 60 : 20);
      for (let i = 0; i < count; i++) {
        const base = r.pick(shapes);
        actions.push({
          id: `Tool${i}`,
          principals: r.weighted([[7, ['User']], [2, ['User', 'Bot']], [1, ['Bot']]]),
          resources: r.weighted([[8, ['Doc']], [1, ['Doc', 'Team']], [1, ['Team']]]),
          context: r.chance(0.75) ? base : r.chance(0.1) ? null : vary(base),
          parents: [...groups.filter(() => r.chance(0.25)), ...(all && r.chance(0.3) ? ['All'] : [])],
        });
      }
    }
    this.world = { ns, entities, actions };
  }
  /** Whether the world has many actions (see `makeWorld`). */
  wide = false;
  /** The actions a request can name that are `group` or, through any number of groups, in it. */
  members(group: ActionDecl): ActionDecl[] {
    const inGroup = new Set([group.id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const a of this.world.actions) if (!inGroup.has(a.id) && a.parents.some((p) => inGroup.has(p))) { inGroup.add(a.id); grew = true; }
    }
    return this.world.actions.filter((a) => inGroup.has(a.id) && a.principals.length > 0);
  }

  renderTy(t: Ty): string {
    switch (t.k) {
      case 'entity': return t.name;
      case 'set': return `Set<${this.renderTy(t.of)}>`;
      case 'record': return `{${this.o()}${this.list(t.attrs.map((a) => `${a.name}${a.opt ? '?' : ''}:${this.o()}${this.renderTy(a.ty)}`))}${this.o()}}`;
      default: return t.k;
    }
  }
  renderWorld(): string {
    const w = this.world;
    const lines: string[] = [];
    for (const e of w.entities) {
      if (e.enumIds) { lines.push(`entity ${e.name} enum [${e.enumIds.map((i) => this.str(i)).join(', ')}];`); continue; }
      const parents = e.parents.length ? ` in [${e.parents.join(', ')}]` : '';
      const attrs = e.attrs.length || this.r.chance(0.3) ? ` ${this.r.chance(0.8) ? '= ' : ''}${this.renderTy({ k: 'record', attrs: e.attrs })}` : '';
      lines.push(`entity ${e.name}${parents}${attrs};`);
    }
    for (const a of w.actions) {
      const id = /^[A-Za-z_]\w*$/.test(a.id) && this.r.chance(0.5) ? a.id : this.str(a.id);
      const parents = a.parents.length ? ` in [${a.parents.map((p) => this.str(p)).join(', ')}]` : '';
      if (!a.principals.length) { lines.push(`action ${id}${parents};`); continue; }
      const parts = [`principal: [${a.principals.join(', ')}]`, `resource: [${a.resources.join(', ')}]`];
      if (a.context) parts.push(`context: ${this.renderTy({ k: 'record', attrs: a.context })}`);
      lines.push(`action ${id}${parents} appliesTo { ${parts.join(', ')} };`);
    }
    return w.ns ? `namespace ${w.ns} {\n  ${lines.join('\n  ')}\n}\n` : lines.join('\n') + '\n';
  }

  // ------------------------------------------------------------ event schemas

  makeEventSchema(): void {
    const r = this.r;
    if (r.chance(0.45)) { this.ev = null; return; }
    const binder = r.pick(['A', 'A', 'Act', 'a', 'T']);
    const extras: EvField[] = [
      { name: 'requestId', type: STRING }, { name: 'sessionId', type: STRING }, { name: 'tenant', type: STRING }, { name: 'seq', type: LONG },
      { name: 'flagged', type: BOOL }, { name: 'cost', type: DECIMAL }, { name: 'actor', type: ent('User') }, { name: 'callerResource', type: 'resourceType' },
      { name: 'meta', type: { rec: [{ name: 'region', type: STRING }, { name: 'rank', type: LONG }] } }, { name: 'pin', type: STRING },
    ];
    const pinCaller = r.chance(0.75);
    const kind = (name: string, decision: boolean, outputs: boolean): EvKind => {
      const fields: EvField[] = [];
      if (r.chance(0.95)) fields.push({ spread: 'inputs' });
      if (outputs && r.chance(0.9)) fields.push({ spread: 'outputs' });
      if (r.chance(0.9)) fields.push({ name: 'callerPrincipal', type: 'principalType', ...(pinCaller ? { pin: 'principal' } : {}) });
      fields.push(...r.sample(extras, r.int(5)));
      return { name, decision, fields: r.chance(0.2) ? r.shuffle(fields) : fields };
    };
    const kinds: EvKind[] = [kind('request', true, false)];
    if (r.chance(0.85)) kinds.push(kind('response', false, true));
    if (r.chance(0.5)) kinds.push(kind('error', false, false));
    if (r.chance(0.3)) kinds.push(kind(r.pick(['audit', 'note', 'event', 'decision']), r.chance(0.2), r.chance(0.5)));
    const ev: EvSchema = { binder, kinds };
    if (r.chance(0.4)) ev.maxWindow = r.pick(['1h', '90m', '24h', '7d', '3600s', '2d']);
    if (r.chance(0.3)) ev.maxHorizon = r.pick(['7d', '30d', '48h', '1d']);
    this.ev = ev;
  }
  evType(t: EvType, binder: string): string {
    if (t === 'principalType' || t === 'resourceType') return `${t}(${binder})`;
    if ('rec' in t) return `{${this.o()}${this.evFields(t.rec, binder)}${this.o()}}`;
    if (t.k === 'Bool' && this.r.chance(0.3)) { this.tag('event:Boolean'); return 'Boolean'; }
    return t.k === 'entity' ? this.q(t.name) : this.renderTy(t);
  }
  evFields(fields: EvField[], binder: string): string {
    return this.list(fields.map((f) => {
      if ('spread' in f) { this.tag(`event:spread-${f.spread}`); return `...${f.spread}(${binder})`; }
      if (f.pin) this.tag('event:pin');
      this.tag(f.type === 'principalType' || f.type === 'resourceType' ? 'event:selector-type' : 'rec' in f.type ? 'event:record-type' : 'event:concrete-type');
      return `${f.pin ? 'pin ' : ''}${f.name}:${this.o()}${this.evType(f.type, binder)}${f.pin ? ` = ${f.pin}` : ''}`;
    }));
  }
  renderEventSchema(): string | undefined {
    const ev = this.ev;
    if (!ev) {
      // A fault in the event schema needs one to be written out.
      if (this.fault?.startsWith('event-')) this.ev = { binder: 'A', kinds: this.defaultKinds() };
      else return undefined;
    }
    const e = this.ev!;
    const directives: string[] = [];
    if (e.maxWindow) { this.tag('event:max_window'); directives.push(`max_window${this.o()}=${this.o()}${e.maxWindow}`); }
    if (e.maxHorizon) { this.tag('event:max_horizon'); directives.push(`max_horizon${this.o()}=${this.o()}${e.maxHorizon}`); }
    if (this.take('event-duplicate-directive')) directives.push(`max_window = 1h`, `max_window = 2h`);
    if (this.take('event-zero-cap')) directives.push(this.r.chance(0.5) ? 'max_window = 0s' : 'max_horizon = 0h');
    if (this.take('event-window-over-horizon')) { directives.length = 0; directives.push('max_window = 2d', 'max_horizon = 1d'); }
    if (this.r.chance(0.3)) directives.reverse();
    const kinds = [...e.kinds];
    if (this.take('event-duplicate-kind')) kinds.push(kinds[0]!);
    if (this.take('event-no-decision')) for (const k of kinds) k.decision = false;
    const out = kinds.map((k) => {
      let fields = this.evFields(k.fields, e.binder);
      if (this.take('event-pin-without-rhs')) fields = `pin extra: String, ${fields}`;
      if (this.take('event-rhs-without-pin')) fields = `extra: String = context.input.doc, ${fields}`;
      if (this.take('event-unknown-type')) fields = `extra: ${this.r.pick(['Nope', 'Set<String>', 'Action', 'string'])}, ${fields}`;
      if (this.take('event-wrong-binder')) fields = `extra: principalType(Z), ${fields}`;
      if (this.take('event-duplicate-field')) fields = `${this.r.pick(['requestId: String, requestId: String', 'input: String', 'extra: Long, extra: String'])}, ${fields}`;
      if (this.take('event-pin-record')) fields = `pin grp: { a: String } = context.input, ${fields}`;
      if (this.take('event-spaced-dots')) fields = `. . .inputs(${e.binder})`;
      if (this.take('event-bare-context-pin')) fields = `pin extra: String = context, ${fields}`;
      if (this.take('event-odd-whitespace')) fields = `${this.r.pick(['\f', '\v', '\u00a0', '\uFEFF', '\u2028'])}${fields}`;
      if (k.decision) this.tag('event:decision');
      return `${k.decision ? `decision${this.s()}` : ''}event${this.o()}<${this.o()}${e.binder}${this.o()}>${this.o()}::${this.o()}${k.name}${this.o()}{${this.o()}${fields}${this.o()}}`;
    });
    return [...directives, ...out].join('\n') + '\n';
  }
  defaultKinds(): EvKind[] {
    const common: EvField[] = [{ name: 'callerPrincipal', type: 'principalType', pin: 'principal' }, { name: 'callerResource', type: 'resourceType' }, { name: 'requestId', type: STRING }, { name: 'sessionId', type: STRING }];
    return [
      { name: 'request', decision: true, fields: [{ spread: 'inputs' }, ...common] },
      { name: 'response', decision: false, fields: [{ spread: 'inputs' }, { spread: 'outputs' }, ...common] },
      { name: 'error', decision: false, fields: [{ spread: 'inputs' }, ...common] },
    ];
  }
  kinds(): EvKind[] { return this.ev?.kinds ?? this.defaultKinds(); }
  maxWindow(): number {
    const parse = (s: string) => Number(/\d+/.exec(s)![0]) * UNITS[s.at(-1)!]!;
    return this.ev?.maxWindow ? parse(this.ev.maxWindow) : this.ev?.maxHorizon ? parse(this.ev.maxHorizon) : 86400;
  }

  /** The scalar leaves of the events of `kind` for `action`: path and type. */
  leaves(action: ActionDecl, kind: EvKind): { path: string; ty: Ty; opt: boolean }[] {
    const out: { path: string; ty: Ty; opt: boolean }[] = [];
    const walk = (path: string, ty: Ty, opt: boolean) => {
      if (ty.k === 'record') for (const a of ty.attrs) walk(`${path}.${a.name}`, a.ty, opt || a.opt);
      else out.push({ path, ty, opt });
    };
    const fields = (fs: EvField[], prefix: string) => {
      for (const f of fs) {
        if ('spread' in f) {
          const name = f.spread === 'inputs' ? 'input' : 'output';
          const a = action.context?.find((x) => x.name === name);
          if (a && a.ty.k === 'record') walk(name, a.ty, false);
        } else if (f.type === 'principalType') { if (action.principals.length === 1) out.push({ path: prefix + f.name, ty: ent(action.principals[0]!), opt: false }); }
        else if (f.type === 'resourceType') { if (action.resources.length === 1) out.push({ path: prefix + f.name, ty: ent(action.resources[0]!), opt: false }); }
        else if ('rec' in f.type) fields(f.type.rec, `${prefix}${f.name}.`);
        else out.push({ path: prefix + f.name, ty: f.type, opt: false });
      }
    };
    fields(kind.fields, '');
    return out;
  }

  // ------------------------------------------------------------ literals and terms

  literal(ty: Ty, temporal: boolean): string {
    const r = this.r;
    switch (ty.k) {
      case 'Long': this.tag(temporal ? 'temporal:integer' : 'policy:number'); return String(r.pick([0, 1, 2, 5, 10, 100, 1000, temporal ? -1 : 7, temporal ? -20 : 3]));
      case 'String': this.tag(temporal ? 'temporal:string' : 'policy:string'); return this.str(r.pick(['a', 'doc-1', 'alice', '', 'x y', 'tab\there', 'q"uote', 'back\\slash', 'é', 'us-east']));
      case 'Bool': this.tag(temporal ? 'temporal:bool' : 'policy:bool'); return r.pick(['true', 'false']);
      case 'decimal': this.tag(temporal ? 'temporal:decimal' : 'policy:extension-call'); return `decimal(${this.str(r.pick(['0.5', '1.0', '10.25', '-3.1', '100.0000']))})`;
      case 'entity': {
        this.tag(temporal ? 'temporal:entity' : 'policy:entity-ref');
        const decl = this.world.entities.find((e) => e.name === ty.name);
        if (decl?.enumIds) return this.uid(ty.name, this.take('bad-enum-id') ? 'blue' : r.pick(decl.enumIds));
        return this.uid(ty.name, r.pick(['alice', 'bob', 'd1', 'x']));
      }
      case 'datetime': return 'datetime("2024-01-01")';
      case 'duration': return 'duration("1h")';
      case 'ipaddr': return 'ip("10.0.0.1")';
      case 'set': return `[${this.literal(ty.of, temporal)}]`;
      case 'record': return '{}';
    }
  }
  otherTy(ty: Ty): Ty { return this.r.pick(([LONG, STRING, BOOL, DECIMAL, ent('User'), ent('Doc')] as Ty[]).filter((t) => !sameTy(t, ty))); }
  window(capSeconds = this.maxWindow()): string {
    this.tag('temporal:within');
    const r = this.r;
    if (this.take('window-over-cap')) { const days = Math.ceil(capSeconds / 86400) + 1 + r.int(30); return `within${this.s()}${days}${this.o()}d`; }
    if (this.take('zero-window')) return `within 0${r.pick(['s', 'm', 'h', 'd'])}`;
    if (this.take('negative-window')) return `within -1h`;
    if (this.take('missing-within')) return r.pick(['', '1h', 'within', 'within 1', 'within h', 'within 1 hour', 'within 1H']);
    const options = (Object.entries(UNITS) as [string, number][]).flatMap(([u, mult]) => [1, 2, 5, 10, 24, 30, 60, 90, 3600].filter((n) => n * mult <= capSeconds).map((n) => `${n}${r.chance(0.1) ? ' ' : ''}${u}`));
    const w = r.pick(options.length ? options : ['1s']);
    this.tag(`temporal:time_unit ${w.at(-1)}`);
    return `within${this.s()}${w}`;
  }

  // ------------------------------------------------------------ temporal conditions

  /** What a policy is written against: the action its scope names (null: any), and the variables in scope. */
  scopeAction: ActionDecl | null = null;
  /** Every action the policy's scope admits (or, inside a test of `action`, every action the test selects). */
  admitted: ActionDecl[] = [];
  vars: { name: string; ty: Ty | 'Timepoint' }[] = [];
  /** Optional context attributes a temporal term read, which the Cedar side must guard: `context.input has note`. */
  guards = new Set<string>();

  /** An action whose events the policy's requests can be correlated with (its pinned caller field can hold the request's principal). */
  eventAction(): ActionDecl {
    const candidates = this.world.actions.filter((a) => a.principals.length > 0);
    if (this.take('unknown-action')) return { id: 'Nope', principals: ['User'], resources: ['Doc'], context: null, parents: [] };
    const want = this.scopeAction?.principals ?? ['User'];
    const fits = candidates.filter((a) => want.every((p) => a.principals.includes(p)));
    if (this.take('predicate-on-undeclared-principal')) return this.r.pick(candidates);
    return this.r.pick(fits.length ? fits : candidates);
  }
  /** Context paths of the policy's action with a scalar type, for `context.<path>` terms. */
  contextPaths(): { path: string; ty: Ty; optional: string[] }[] {
    type Path = { path: string; ty: Ty; optional: string[] };
    const of = (action: ActionDecl): Path[] => {
      const out: Path[] = [];
      const walk = (path: string, attrs: Attr[], optional: string[]) => {
        for (const a of attrs) {
          const p = `${path}.${a.name}`;
          const opt = a.opt ? [...optional, `${path} has ${a.name}`] : optional;
          if (a.ty.k === 'record') walk(p, a.ty.attrs, opt);
          else out.push({ path: p, ty: a.ty, optional: opt });
        }
      };
      if (action.context) walk('context', action.context, []);
      return out;
    };
    if (this.scopeAction) return of(this.scopeAction);
    // A scope that admits several actions: the paths every one of them declares alike.
    if (!this.wide || !this.admitted.length) return [];
    const key = (p: Path) => `${p.path} ${JSON.stringify(p.ty)} ${p.optional.join('&')}`;
    const [first, ...rest] = this.admitted.map((a) => of(a));
    const others = rest.map((paths) => new Set(paths.map(key)));
    return first!.filter((p) => others.every((keys) => keys.has(key(p))));
  }
  contextTerm(ty: Ty): string | null {
    const all = this.contextPaths();
    if (this.take('undeclared-context')) return 'context.input.nope';
    const fits = all.filter((p) => sameTy(p.ty, ty) && (p.optional.length === 0 || this.r.chance(0.5)));
    if (!fits.length) return null;
    const p = this.r.pick(fits);
    if (p.optional.length && !this.take('optional-unguarded')) for (const g of p.optional) this.guards.add(g);
    this.tag('temporal:context_field');
    return p.path;
  }
  /** A term of type `ty` that binds nothing: a literal, a context or scope reference, a wildcard, or a variable already restricted. */
  valueTerm(ty: Ty, allowWild: boolean): string {
    const r = this.r;
    const known = this.vars.filter((v) => v.ty !== 'Timepoint' && sameTy(v.ty, ty));
    const choice = r.weighted<string>([[5, 'lit'], [allowWild ? 2 : 0, 'wild'], [3, 'ctx'], [known.length ? 3 : 0, 'var'], [ty.k === 'entity' ? 2 : 0, 'scope']]);
    if (choice === 'wild') { this.tag('temporal:wildcard'); return r.pick(['*', '*', '_']); }
    if (choice === 'ctx') { const t = this.contextTerm(ty); if (t) return t; }
    if (choice === 'var') { this.tag('temporal:variable'); return r.pick(known).name; }
    if (choice === 'scope' && ty.k === 'entity') {
      const name = ty.name;
      if (this.scopeAction?.principals.length === 1 && this.scopeAction.principals[0] === name) { this.tag('temporal:scope_field'); return 'principal'; }
      if (this.scopeAction?.resources.length === 1 && this.scopeAction.resources[0] === name) { this.tag('temporal:scope_field'); return 'resource'; }
      if (name === 'User' && this.scopeAction?.resources[0] === 'Doc') {
        const owner = this.world.entities.find((e) => e.name === 'Doc')!.attrs.find((a) => a.name === 'owner')!;
        if (!owner.opt) { this.tag('temporal:scope_field-path'); return 'resource.owner'; }
      }
    }
    if (this.take('wrong-literal-type')) return this.literal(this.otherTy(ty), true);
    return this.literal(ty, true);
  }

  /**
   * A predicate. `bind` names variables it must bind, each to a field of its
   * type; the rest of the arguments are values.
   */
  predicate(bind: { name: string; ty: Ty }[] = []): string {
    const r = this.r;
    this.tag('temporal:predicate');
    // An action and kind with a field for every variable to bind.
    let action = this.eventAction(), kind = r.pick(this.kinds());
    for (let tries = 0; tries < 12; tries++) {
      const have = this.leaves(action, kind);
      if (bind.every((b) => have.some((l) => sameTy(l.ty, b.ty) && !l.opt))) break;
      action = this.eventAction(); kind = r.pick(this.kinds());
    }
    const leaves = this.leaves(action, kind).filter((l) => l.ty.k !== 'set' && l.ty.k !== 'datetime' && l.ty.k !== 'duration' && l.ty.k !== 'ipaddr' && !l.opt);
    const used = new Set<string>();
    const args: string[] = [];
    for (const b of bind) {
      const fits = leaves.filter((l) => sameTy(l.ty, b.ty) && !used.has(l.path));
      const leaf = fits.length ? r.pick(fits) : undefined;
      if (!leaf) { args.push(`${b.ty.k === 'entity' ? 'callerPrincipal' : 'requestId'}:${this.o()}${b.name}`); continue; }
      used.add(leaf.path);
      args.push(`${leaf.path}:${this.o()}${b.name}`);
      this.tag('temporal:binding-argument');
    }
    for (const leaf of r.sample(leaves.filter((l) => !used.has(l.path)), r.weighted([[3, 0], [5, 1], [3, 2], [1, 3]]))) {
      if (leaf.path.includes('.')) this.tag('temporal:dotted-field');
      if (this.take('aggregate-as-argument')) { args.push(`${leaf.path}: count for (t: Timepoint). where (${this.predicate()} && tp(t))`); continue; }
      if (this.take('array-argument')) { args.push(`${leaf.path}: [${this.literal(leaf.ty, true)}]`); continue; }
      args.push(`${leaf.path}:${this.o()}${this.valueTerm(leaf.ty, true)}`);
    }
    if (this.take('unknown-field')) args.push(`${r.pick(['nope', 'input.nope', 'output', 'input', 'callerPrincipal.name'])}: *`);
    const kindName = this.take('unknown-kind') ? 'nope' : kind.name;
    const head = `${this.action(action.id)}${this.o()}::${this.o()}${kindName}`;
    const shuffled = r.chance(0.3) ? r.shuffle(args) : args;
    // Field-injection blocks: the arguments may be split over several.
    if (shuffled.length > 1 && r.chance(0.15)) {
      this.tag('temporal:field_block');
      const cut = 1 + r.int(shuffled.length - 1);
      return `${head}{${this.o()}${shuffled.slice(0, cut).join(', ')}${this.o()}}{${shuffled.slice(cut).join(', ')}}`;
    }
    if (shuffled.length && this.take('trailing-comma-temporal')) return `${head}{${shuffled.join(', ')},}`;
    if (r.chance(0.05)) { this.tag('temporal:field_block'); return `${head}{${shuffled.join(', ')}}{}`; }
    return `${head}${this.o()}{${this.o()}${shuffled.join(`,${this.o() || ' '}`)}${this.o()}}`;
  }
  /** An atom that holds at a timepoint and binds `bind`: a predicate, or a parenthesized conjunction of them. */
  atom(bind: { name: string; ty: Ty }[] = [], depth = 0): string {
    const r = this.r;
    if (depth < 2 && r.chance(0.25)) {
      this.tag('temporal:parenthesized');
      const cut = r.int(bind.length + 1);
      const second = r.chance(0.5) ? this.predicate(bind.slice(cut)) : this.past(bind.slice(cut), depth + 1);
      return `(${this.o()}${this.predicate(bind.slice(0, cut))}${this.s()}&&${this.s()}${second}${this.o()})`;
    }
    return this.predicate(bind);
  }
  /** A past operator over an atom. */
  past(bind: { name: string; ty: Ty }[] = [], depth = 0): string {
    const r = this.r;
    const op = r.weighted([[6, 'formerly'], [3, 'previous'], [depth < 2 ? 2 : 0, 'since'], [depth < 1 ? 1 : 0, 'nested']]);
    if (op === 'since') {
      this.tag('temporal:since');
      // The anchor (right) restricts; the left may only use what the anchor binds.
      const left = this.take('since-left-binds') ? this.predicate(bind) : r.chance(0.3) ? `!${this.predicate()}` : this.predicate();
      return `${left}${this.s()}since${this.s()}${this.window()}${this.s()}${this.atom(bind, depth + 1)}`;
    }
    if (op === 'nested') {
      this.tag('temporal:nested-operator');
      return `formerly${this.s()}${this.window()}${this.s()}(${this.predicate(bind)} && ${this.past([], depth + 1)})`;
    }
    this.tag(`temporal:${op}`);
    if (this.take('nested-past-unparenthesized')) return `${op} ${this.window()} ${r.pick(['formerly', 'previous'])} ${this.window()} ${this.predicate(bind)}`;
    if (this.take('bare-conjunction-body')) return `${op} ${this.window()} ${this.predicate(bind)} && ${this.predicate()} since`;
    return `${op}${this.s()}${this.window()}${this.s()}${this.atom(bind, depth + 1)}`;
  }
  varName(): string { return this.r.pick(['x', 'u', 'v', 'n', 'amt', 'who', 'k', 'formerlyX', 'count1', 'tpv', 'principalId', 'sum_', 'in_', 'wherever']) + (this.fresh++ || ''); }
  bindableTy(): Ty { return this.r.weighted<Ty>([[4, LONG], [4, STRING], [1, BOOL], [1, DECIMAL], [2, ent('User')]]); }
  tyName(ty: Ty | 'Timepoint'): string { return ty === 'Timepoint' ? 'Timepoint' : ty.k === 'entity' ? this.q(ty.name) : ty.k; }
  binder(name: string, ty: Ty | 'Timepoint'): string {
    let shown = this.tyName(ty);
    if (this.take('binder-extension-type')) shown = this.r.pick(['datetime', 'duration', 'ipaddr']);
    if (this.take('unknown-binder-type')) shown = this.r.pick(['Nope', 'long', 'Set', 'Timepoints', 'Action']);
    return `(${this.o()}${name}${this.o()}:${this.o()}${shown}${this.o()})`;
  }
  /** A filter over variables already restricted: a comparison or a negated predicate. */
  consumer(v: { name: string; ty: Ty | 'Timepoint' }): string {
    const r = this.r;
    if (v.ty === 'Timepoint') { this.tag('temporal:tp'); return `tp(${v.name})`; }
    const ty = v.ty;
    if (this.take('compare-other-type')) return `${v.name} == ${this.literal(this.otherTy(ty), true)}`;
    if (this.take('order-strings') && ty.k !== 'Long' && ty.k !== 'decimal') return `${v.name} < ${this.literal(ty, true)}`;
    if (this.take('wildcard-operand')) return `${v.name} == *`;
    if (this.take('arith-on-string')) return `${v.name} + 1 == ${ty.k === 'Long' ? '"a"' : '2'}`;
    const ordered = ty.k === 'Long' || ty.k === 'decimal';
    const kind = r.weighted([[4, 'eq'], [ordered ? 4 : 0, 'order'], [2, 'not-pred'], [ty.k === 'Long' ? 0.3 : 0, 'arith'], [2, 'ctx'], [ordered ? 1 : 0, 'paren']]);
    this.tag('temporal:comparison');
    if (kind === 'order') { const op = r.pick(['<', '<=', '>', '>=']); this.tag(`temporal:cmp_op ${op}`); const l = this.literal(ty, true); return r.chance(0.5) ? `${v.name}${this.o()}${op}${this.o()}${l}` : `${l} ${op} ${v.name}`; }
    if (kind === 'paren') { this.tag('temporal:paren_arith'); const op = r.pick(['<', '>=', '==']); this.tag(`temporal:cmp_op ${op}`); return `(${this.o()}${v.name}${this.o()}) ${op} ${this.literal(ty, true)}`; }
    if (kind === 'not-pred') { this.tag('temporal:negation'); const save = this.vars; this.vars = [...save]; const p = this.predicate(); this.vars = save; return `${r.chance(0.2) ? '!!!' : '!'}${this.o()}${r.chance(0.5) ? `${r.pick(['formerly', 'previous'])} ${this.window()} ` : ''}${p}`; }
    if (kind === 'arith') { this.tag('temporal:arithmetic'); const op = r.pick(['+', '-', '*']); return r.chance(0.5) ? `${v.name} ${op} ${r.pick([1, 2, 10])} ${r.pick(['<', '>=', '==', '!='])} ${r.pick([0, 5, 100])}` : `(${v.name} ${op} 2) * ${v.name} > ${r.pick([0, 5])}`; }
    const eq = r.pick(['==', '!=']);
    this.tag(`temporal:cmp_op ${eq}`);
    if (kind === 'ctx') { const t = this.contextTerm(ty); if (t) return `${v.name}${this.o()}${eq}${this.o()}${t}`; }
    return `${v.name} ${eq} ${this.literal(ty, true)}`;
  }
  /** `exists (v: T). …`: the variable is bound by a field, then filtered. */
  exists(depth: number): string {
    const r = this.r;
    this.tag('temporal:exists');
    const v = { name: this.take('binder-reserved-name') ? r.pick(['context', 'action', 'principal', 'resource']) : this.varName(), ty: this.bindableTy() };
    const head = `exists${this.o() || ' '}${this.binder(v.name, v.ty)}${this.o()}.${this.o() || ' '}`;
    if (this.take('unused-exists')) return `${head}${this.past([], depth + 1)}`;
    if (this.take('restrictor-negated')) return `${head}!${this.past([v], depth + 1)}`;
    const save = this.vars;
    let body: string;
    if (this.take('consumer-first')) {
      this.vars = [...save, v];
      const c = this.consumer(v);
      body = `${c} && ${this.past([v], depth + 1)}`;
    } else {
      const producer = this.past([v], depth + 1);
      this.vars = [...save, v];
      const consumers = Array.from({ length: r.weighted([[2, 0], [5, 1], [2, 2]]) }, () => this.consumer(v));
      body = [producer, ...consumers].join(`${this.s()}&&${this.s()}`);
      if (r.chance(0.3) && depth < 1) body += ` && ${this.conjunct(depth + 1)}`;
    }
    this.vars = save;
    return r.chance(0.6) ? `${head}(${this.o()}${body}${this.o()})` : `${head}${body}`;
  }
  /** An aggregate over the history, as a term. */
  aggregate(depth: number): string {
    const r = this.r;
    const t = { name: this.r.pick(['t', 'tp1', 'when_']) + this.fresh++, ty: 'Timepoint' as const };
    const kind = r.weighted([[4, 'count-tp'], [3, 'count-distinct'], [3, 'sum'], [3, 'macro']]);
    const save = this.vars;
    try {
      if (kind === 'macro') {
        this.tag('temporal:macro-call');
        const w = this.window().replace(/^within\s+/, '');
        const which = r.pick(['count_within', 'count_distinct_within', 'sum_within', 'own']);
        if (this.take('unknown-macro')) return `no_such_macro(${w}, ${this.predicate()})`;
        if (this.take('macro-arity')) return `count_within(${w})`;
        if (this.take('macro-wrong-kind')) return r.pick([`count_within(${this.predicate()}, ${w})`, `count_within(${w}, 5)`, `count_within(x, ${this.predicate()})`]);
        if (which === 'count_within') return `count_within(${w},${this.o() || ' '}${this.predicate()})`;
        if (which === 'count_distinct_within') { const k = this.varName(); return `count_distinct_within(${k}, ${w}, ${this.predicate([{ name: k, ty: STRING }])})`; }
        if (which === 'sum_within') { const a = this.varName(); return `sum_within(${a}, ${w}, ${this.predicate([{ name: a, ty: LONG }])})`; }
        const name = this.name('tally');
        this.defs.set(name, `def temporal ${name}(?w, ?p) {\n  count for ($t: Timepoint). where (formerly within ?w (?p && tp($t)))\n};`);
        this.tag('policy:def-temporal');
        return `${name}(${w}, ${this.predicate()})`;
      }
      if (kind === 'count-tp') {
        this.tag('temporal:count');
        const binders = this.take('duplicate-for-binder') ? `${this.binder(t.name, 'Timepoint')}, ${this.binder(t.name, 'Timepoint')}` : this.binder(t.name, this.take('tp-of-long') ? LONG : 'Timepoint');
        const inner = this.take('nested-aggregate') ? `${this.predicate()} && tp(${t.name}) && 0 < count for (z: Timepoint). where (formerly within 1h (${this.predicate()} && tp(z)))` : `${this.atom([], depth + 1)}${this.s()}&&${this.s()}tp(${this.o()}${t.name}${this.o()})`;
        const body = `formerly ${this.window()} (${inner})`;
        return `count${this.s()}for${this.s()}${binders}${this.o()}.${this.s()}where${this.s()}${r.chance(0.5) ? `(${body})` : body}`;
      }
      if (kind === 'count-distinct') {
        this.tag('temporal:count');
        const v = { name: this.varName(), ty: this.bindableTy() };
        return `count for ${this.binder(v.name, v.ty)}. where ${this.past([v], depth + 1)}`;
      }
      this.tag('temporal:sum');
      const a = { name: this.varName(), ty: this.take('sum-of-string') ? STRING : LONG };
      const binders = r.chance(0.7) ? `${this.binder(a.name, a.ty)},${this.o() || ' '}${this.binder(t.name, 'Timepoint')}` : this.binder(a.name, a.ty);
      const withTp = binders.includes(t.name);
      return `sum${this.s()}${a.name}${this.s()}for ${binders}. where (formerly ${this.window()} (${this.predicate([a])}${withTp ? ` && tp(${t.name})` : ''}))`;
    } finally { this.vars = save; }
  }
  /** A comparison with an aggregate on one side. */
  aggregateComparison(depth: number): string {
    const r = this.r;
    const n = String(r.pick([0, 1, 2, 3, 5, 10, 100]));
    const op = r.pick(['<', '<=', '>', '>=', '==', '!=']);
    const agg = this.aggregate(depth);
    this.tag('temporal:comparison'); this.tag(`temporal:cmp_op ${op}`);
    const form = r.weighted([[4, 'right'], [4, 'left'], [0.3, 'arith'], [2, 'bind']]);
    if (form === 'right') return `${n}${this.o() || ' '}${op}${this.o() || ' '}${agg}`;
    if (form === 'left') { this.tag('temporal:paren_agg'); return `(${this.o()}${agg}${this.o()})${this.o() || ' '}${op} ${n}`; }
    if (form === 'arith') {
      this.tag('temporal:arithmetic'); this.tag('temporal:paren_agg');
      return r.chance(0.5) ? `(${agg}) ${r.pick(['-', '+'])} (${this.aggregate(depth)}) ${op} ${n}` : `${r.pick([2, 100])} * (${agg}) ${op} ${n} * (${this.aggregate(depth)})`;
    }
    // `exists (n: Long). ((agg) == n && n > k)`, by hand or with the library's `bind`.
    this.tag('temporal:aggregate-binding');
    const v = this.varName();
    if (r.chance(0.4)) { this.tag('temporal:macro-call'); return `bind(${v}, ${agg.startsWith('count') || agg.startsWith('sum') ? `(${agg})` : agg}, ${v} ${op} ${n})`; }
    return `exists (${v}: Long). ((${agg}) == ${v} && ${v} ${op} ${n})`;
  }
  /** One conjunct of a temporal condition that monitors something. */
  conjunct(depth: number): string {
    const r = this.r;
    const kind = r.weighted([[6, 'past'], [4, 'exists'], [4, 'agg'], [2, 'not'], [depth < 2 ? 1 : 0, 'paren'], [1, 'macro'], [1, 'tp-exists'], [1, 'predicate']]);
    switch (kind) {
      case 'past': return this.past([], depth);
      case 'exists': return this.exists(depth);
      case 'agg': return this.aggregateComparison(depth);
      case 'not': this.tag('temporal:negation'); return `${r.chance(0.15) ? '!!' : '!'}${this.o()}${r.chance(0.5) ? this.past([], depth) : `(${this.conjunct(depth + 1)})`}`;
      case 'paren': this.tag('temporal:parenthesized'); return `(${this.o()}${this.condition(depth + 1)}${this.o()})`;
      case 'macro': {
        this.tag('temporal:macro-call'); this.tag('policy:def-temporal');
        const name = this.name('recent');
        const w = this.window().replace(/^within\s+/, '');
        if (this.take('recursive-macro')) { this.defs.set(name, `def temporal ${name}(?w, ?p) { formerly within ?w ${name}(?w, ?p) };`); return `${name}(${w}, ${this.predicate()})`; }
        if (this.take('sigil-in-policy')) return r.pick([`formerly within ?w ${this.predicate()}`, `exists ($t: Timepoint). formerly within 1h (${this.predicate()} && tp($t))`, `?p`, `formerly within 1h ?p{ requestId: "a" }`]);
        if (this.take('macro-plain-identifier')) { this.defs.set(name, `def temporal ${name}(?w, ?p) { exists (t: Timepoint). formerly within ?w (?p && tp(t)) };`); return r.chance(0.5) ? `${name}(${w}, ${this.predicate()})` : this.predicate(); }
        if (this.take('macro-undeclared-parameter')) { this.defs.set(name, `def temporal ${name}(?w, ?p) { formerly within ${r.pick(['?v ?p', '?w ?q', '?w ?p{ requestId: ?z }'])} };`); return r.chance(0.5) ? `${name}(${w}, ${this.predicate()})` : this.predicate(); }
        if (this.take('macro-constant-value')) { this.defs.set(name, `def temporal ${name}(?w, ?p) { ${r.pick(['1', '"a"', '*', 'context.input', '[count for ($t: Timepoint). where (formerly within ?w (?p && tp($t)))]'])} };`); return this.predicate(); }
        if (r.chance(0.15)) {
          // A value body that is arithmetic over aggregations loads as long as nothing calls it (arithmetic is refused where it is used).
          this.tag('temporal:arithmetic-value-body');
          this.defs.set(name, `def temporal ${name}(?w, ?p) { ${r.pick(['(count for ($t: Timepoint). where (formerly within ?w (?p && tp($t)))) + 1', '2 * (count for ($t: Timepoint). where (formerly within ?w (?p && tp($t))))', '(count for ($t: Timepoint). where (formerly within ?w (?p && tp($t)))) - (count for ($u: Timepoint). where (previous within ?w (?p && tp($u))))'])} };`);
          return this.predicate();
        }
        const shape = r.pick(['once', 'refine', 'fresh', 'value']);
        if (shape === 'once') { this.defs.set(name, `def temporal ${name}(?w, ?p) { formerly within ?w ?p };`); return `${name}(${w}, ${this.predicate()})`; }
        if (shape === 'refine') { this.tag('temporal:sigil-refinement'); this.defs.set(name, `def temporal ${name}(?w, ?p) { formerly within ?w ?p{ requestId: * } };`); return `${name}(${w}, ${this.predicate().replace(/\{[^]*$/, '{}')})`; }
        if (shape === 'fresh') { this.tag('temporal:binder_ref'); this.defs.set(name, `def temporal ${name}(?w, ?p) { exists ($t: Timepoint). formerly within ?w (?p && tp($t)) };`); return `${name}(${w}, ${this.predicate()})`; }
        this.defs.set(name, `def temporal ${name}(?w, ?p) { count for ($t: Timepoint). where (formerly within ?w (?p && tp($t))) };`);
        return `${name}(${w}, ${this.predicate()}) ${r.pick(['>=', '<', '=='])} ${r.pick([1, 2, 3])}`;
      }
      case 'tp-exists': {
        this.tag('temporal:exists'); this.tag('temporal:tp');
        const t = 't' + this.fresh++;
        return `exists ${this.binder(t, 'Timepoint')}. formerly ${this.window()} (${this.predicate()} && tp(${t}))`;
      }
      default: return this.predicate();
    }
  }
  condition(depth = 0): string {
    const r = this.r;
    const n = r.weighted([[7, 1], [3, 2], [1, 3]]);
    const parts = Array.from({ length: n }, () => this.conjunct(depth));
    if (this.take('static-conjunct')) parts.splice(r.int(parts.length + 1), 0, r.pick(['1 == 1', 'true == true', `${this.contextTerm(LONG) ?? '2'} > 1`, '"a" != "b"']));
    if (this.take('unbound-variable')) parts.push(r.pick([`formerly within 1h ${this.predicate().replace(/\{[^]*$/, '{ requestId: loose }')}`, `loose > 1`, `formerly within 1h (${this.predicate()} && tp(loose))`]));
    if (this.take('undeclared-action-literal')) parts.push(`exists (ax: ${this.q('User')}). formerly within 1h (${this.predicate([{ name: 'ax', ty: ent('User') }])} && ax != ${this.action('Nope')})`);
    if (this.ev?.maxHorizon && this.take('horizon-over-cap')) {
      // A chain of windows, each within the window cap, that together look back further than the horizon.
      const cap = this.maxWindow();
      const unit = cap % 86400 === 0 ? 'd' : cap % 3600 === 0 ? 'h' : cap % 60 === 0 ? 'm' : 's';
      const w = `${cap / UNITS[unit]!}${unit}`;
      const levels = 2 + r.int(3);
      parts.push(Array.from({ length: levels }, () => `formerly within ${w} (${this.predicate()} && `).join('') + this.predicate() + ')'.repeat(levels));
    }
    if (n > 1) this.tag('temporal:conjunction');
    return parts.join(`${this.s()}&&${this.s()}`);
  }

  // ------------------------------------------------------------ Cedar expressions

  /** A boolean Cedar expression over the request, meant to type-check for the policy's action. */
  cedarBool(depth = 0): string {
    const r = this.r;
    const a = this.scopeAction;
    const ctx = this.contextPaths().filter((p) => p.optional.length === 0);
    const of = (k: string) => ctx.filter((p) => p.ty.k === k);
    const user = this.world.entities.find((e) => e.name === 'User')!;
    const isUser = (x: ActionDecl) => x.principals.length === 1 && x.principals[0] === 'User';
    const principalIsUser = a ? isUser(a) : this.wide && this.admitted.length > 0 && this.admitted.every(isUser);
    const options: [number, () => string][] = [
      [this.wide ? 4 : 0, () => this.actionTest()],
      [this.wide && depth < 2 ? 5 : 0, () => this.actionGuarded(depth)],
      [of('Long').length ? 5 : 0, () => { this.tag('policy:comparison'); return `${r.pick(of('Long')).path}${this.o() || ' '}${r.pick(['<', '<=', '>', '>=', '==', '!='])}${this.o() || ' '}${this.literal(LONG, false)}`; }],
      [of('Long').length ? 2 : 0, () => { this.tag('policy:arithmetic'); const p = r.pick(of('Long')).path; return r.pick([`${p} + 1 > 2`, `${p} - ${p} == 0`, `${p} * 2 < 100`, `-${p} < 0`, `- - ${p} > 0`, `2 * ${p} + 1 != 3`]); }],
      [of('String').length ? 4 : 0, () => { this.tag('policy:string-test'); const p = r.pick(of('String')).path; if (r.chance(0.08)) { this.tag('policy:string-continuation'); return `${p} != "a\\\n      b"`; } return r.pick([`${p} == ${this.literal(STRING, false)}`, `${p} like "a*"`, `${p} like "*"`, `${p} like "a\\*b"`, `${p} != "x"`, `[${this.str('a')}, "b"].contains(${p})`]); }],
      [of('Bool').length ? 3 : 0, () => { this.tag('policy:bool-attr'); const p = r.pick(of('Bool')).path; return r.pick([p, `!${p}`, `${p} == true`, `!!${p}`, `(${p})`]); }],
      [of('decimal').length ? 2 : 0, () => { this.tag('policy:method-call'); return `${r.pick(of('decimal')).path}.${r.pick(['lessThan', 'lessThanOrEqual', 'greaterThan', 'greaterThanOrEqual'])}(${this.literal(DECIMAL, false)})`; }],
      [of('set').length ? 2 : 0, () => { this.tag('policy:method-call'); const p = r.pick(of('set')).path; return r.pick([`${p}.contains("a")`, `${p}.containsAll(["a", "b"])`, `${p}.containsAny(["a"])`, `!${p}.isEmpty()`, `${p}.contains("a",)`]); }],
      [of('ipaddr').length ? 1 : 0, () => { this.tag('policy:extension-call'); const p = r.pick(of('ipaddr')).path; return r.pick([`${p}.isIpv4()`, `${p}.isInRange(ip("10.0.0.0/8"))`, `${p} == ip("127.0.0.1")`, `!${p}.isLoopback()`]); }],
      [of('datetime').length ? 1 : 0, () => { this.tag('policy:extension-call'); const p = r.pick(of('datetime')).path; return r.pick([`${p} > datetime("2024-01-01")`, `${p}.toDate() == datetime("2024-01-01")`, `${p}.durationSince(datetime("2024-01-01")) < duration("1h")`, `${p}.offset(duration("1d")) > ${p}`]); }],
      [of('entity').length ? 2 : 0, () => { this.tag('policy:entity-test'); const p = r.pick(of('entity')); const n = (p.ty as { name: string }).name; return n === 'User' ? r.pick([`${p.path} == principal`, `${p.path} in ${this.uid('Team', 't1')}`, `${p.path} is ${this.q('User')}`, `${p.path} == ${this.uid('User', 'bob')}`, `${p.path} is ${this.q('User')} in ${this.uid('Team', 't')}`]) : `${p.path} == ${this.literal(p.ty, false)}`; }],
      [a?.context?.some((x) => x.opt) ? 2 : 0, () => { this.tag('policy:has'); const x = r.pick(a!.context!.filter((y) => y.opt)); return r.pick([`context has ${x.name}`, `context has ${this.str(x.name)}`, `!(context has ${x.name})`]); }],
      [this.contextPaths().some((p) => p.optional.length === 1 && p.path.split('.').length === 3) ? 2 : 0, () => {
        this.tag('policy:has-path');
        const p = r.pick(this.contextPaths().filter((x) => x.optional.length === 1 && x.path.split('.').length === 3));
        const [, group, leaf] = p.path.split('.');
        return p.optional[0] === `context.${group} has ${leaf}` ? r.pick([`context has ${group}.${leaf}`, `context.${group} has ${leaf}`, `context has ${group} && context.${group} has ${leaf}`]) : `context has ${group}`;
      }],
      [1, () => { this.tag('policy:has-if'); return r.pick(['{ if: 1 } has if', '{ if: { a: 1 } } has if.a', '{ "then": 1 } has then']); }],
      [principalIsUser ? 3 : 0, () => {
        this.tag('policy:attribute');
        const attr = r.pick(user.attrs);
        const p = r.chance(0.8) ? `principal.${attr.name}` : r.chance(0.7) ? `principal[${this.str(attr.name)}]` : `principal[(${this.str(attr.name)})]`;
        const guard = attr.opt ? `principal has ${attr.name} && ` : '';
        const test = attr.ty.k === 'Long' ? `${p} >= 1` : attr.ty.k === 'String' ? `${p} == "a"` : attr.ty.k === 'Bool' ? p : attr.ty.k === 'decimal' ? `${p}.lessThan(decimal("2.0"))`
          : attr.ty.k === 'set' ? `${p}.contains("a")` : attr.ty.k === 'entity' ? `${p} == principal` : `${p}.city == "x"`;
        return guard ? `(${guard}${test})` : test;
      }],
      [2, () => { this.tag('policy:scope-variable-test'); return r.pick([`principal == ${this.uid('User', 'alice')}`, `principal in ${this.uid('Team', 'eng')}`, `resource == ${this.uid('Doc', 'd1')}`, `principal is ${this.q('User')}`, `resource is ${this.q('Doc')}`, `action == ${this.action(a?.id ?? this.world.actions[0]!.id)}`, `[${this.uid('User', 'a')}, ${this.uid('User', 'b')}].contains(principal)`]); }],
      [1, () => { this.tag('policy:record-literal'); return r.pick([`{ a: 1, "b c": "x" }.a == 1`, `{ if: 1 }["if"] == 1`, `{a: {b: true}}.a.b`, `{ "k": [1, 2] }.k.contains(2)`]); }],
      [depth < 2 ? 2 : 0, () => { this.tag('policy:if'); const e = `if ${this.cedarBool(depth + 1)} then ${this.cedarBool(depth + 1)} else ${this.cedarBool(depth + 1)}`; return depth === 0 && r.chance(0.3) ? e : `(${e})`; }],
      [depth < 2 ? 3 : 0, () => { this.tag('policy:and-or'); return `${this.cedarBool(depth + 1)}${this.s()}${r.pick(['&&', '||'])}${this.s()}${this.cedarBool(depth + 1)}`; }],
      [depth < 2 ? 1 : 0, () => { this.tag('policy:not'); return `!(${this.cedarBool(depth + 1)})`; }],
      [1, () => { this.tag('policy:literal-bool'); return 'true'; }],
      [1, () => {
        this.tag('policy:def-cedar'); this.tag('policy:macro-call');
        const name = this.name('check');
        const long = of('Long');
        if (this.take('macro-in-macro')) { this.defs.set(name, `def cedar ${name}a(?x) { ?x > 1 };\ndef cedar ${name}(?x) { ${name}a(?x) };`); return r.chance(0.5) ? `${name}(3)` : 'true'; }
        if (this.take('cross-dialect-duplicate')) { this.defs.set(name, r.pick([`def cedar ${name}(?x) { ?x > 1 };\ndef temporal ${name}(?w, ?p) { formerly within ?w ?p };`, `def temporal ${name}(?w, ?p) { formerly within ?w ?p };\ndef cedar ${name}(?x) { ?x > 1 };`])); return r.chance(0.5) ? `${name}(3)` : 'true'; }
        if (this.take('def-trailing-comma')) { this.defs.set(name, `def cedar ${name}(?x, ?y,) { ?x > ?y };`); return r.chance(0.5) ? `${name}(3, 2)` : 'true'; }
        if (r.chance(0.12)) {
          // No parameters: the call takes nothing, or a lone comma.
          this.tag('policy:zero-argument-macro');
          this.defs.set(name, `def cedar ${name}() { ${long.length ? `${r.pick(long).path} >= 0` : 'true'} };`);
          return `${name}(${r.pick(['', '', ',', ' , '])})`;
        }
        if (this.take('duplicate-macro')) { this.defs.set(name, `def cedar ${name}(?x) { ?x > 1 };\ndef cedar ${name}(?x) { ?x > 2 };`); return `${name}(3)`; }
        if (this.take('reserved-macro-name')) { const bad = r.pick(['decimal', 'ip', 'formerly', 'count', 'tp', 'true', 'in', 'where']); this.defs.set(bad, `def ${r.pick(['cedar', 'temporal'])} ${bad}(?x) { ?x };`); return 'true'; }
        this.defs.set(name, `def cedar ${name}(?x, ?y) { ?x > ?y${r.chance(0.3) ? ' && ?y >= 0' : ''} };`);
        return `${name}(${long.length ? r.pick(long).path : '5'}, ${r.pick([0, 1, 10])})`;
      }],
    ];
    const expr = r.weighted(options.map(([w, f]) => [w, f] as const))();
    if (this.take('has-true')) return r.pick(['context has true', '{ a: 1 } has false', `${expr} && principal has true`]);
    if (this.take('record-key-true')) return r.pick(['{ true: 1 }["true"] == 1', '{ a: 1, false: 2 }.a == 1']);
    if (this.take('mixed-unary')) return r.pick(['!-1 < 2', '-!true == 1', `!-(1) == 2 || ${expr}`]);
    if (this.take('bare-cr-in-string')) return r.pick(['"a\rb" == "a"', `${expr} && "\r" != ""`]);
    if (this.take('cedar-type-error')) return r.pick([`${expr} && 1`, `"a" < 2`, `principal.nope == 1`, `context.nope`, `1 + "a" == 2`, `principal like "a"`, `[1, "a"].contains(1)`, `${expr} == 3`]);
    return expr;
  }

  /** A test of `action` itself: against an action, a list or a group, and the forms Cedar types but nobody writes. */
  actionTest(): string {
    const r = this.r;
    this.tag('policy:action-test');
    const lit = () => this.action(r.pick(this.world.actions).id);
    const list = () => `[${r.sample(this.world.actions, 1 + r.int(3)).map((x) => this.action(x.id)).join(', ')}]`;
    return r.weighted<() => string>([
      [4, () => `action ${r.pick(['==', '!='])} ${lit()}`],
      [4, () => `action in ${lit()}`],
      [4, () => `${r.chance(0.3) ? '!' : ''}(action in ${list()})`],
      [1, () => `${lit()} ${r.pick(['==', '!=', 'in'])} ${r.pick(['action', lit()])}`],
      [1, () => `action in [action, ${lit()}]`],
      [1, () => `${lit()} in [action, ${lit()}]`],
      [1, () => 'action == action'],
      [1, () => `${list()}.contains(action)`],
      [1, () => `action is ${this.q('Action')}`],
      [1, () => `action is ${this.q('Action')} in ${lit()}`],
      [1, () => `action has ${r.pick(['name', 'level'])}`],
      [0.5, () => `action.${r.pick(['name', 'level'])} == 1`],
      [0.5, () => 'action in principal'],
      [0.5, () => `principal in ${lit()}`],
      [0.5, () => `action in ${this.uid('Team', 'g')}`],
    ])();
  }
  /**
   * A condition written for some of the actions the scope admits, under a test of `action` that selects
   * them. Cedar types the test True or False in each request environment, so the condition is checked
   * only where the test holds, and may read what only those actions' contexts declare.
   */
  actionGuarded(depth: number): string {
    const r = this.r;
    this.tag('policy:action-guarded');
    const from = this.admitted.length ? this.admitted : this.world.actions.filter((a) => a.principals.length > 0);
    const groups = this.world.actions.filter((a) => a.principals.length === 0);
    const kind = r.weighted([[5, 'eq'], [3, 'list'], [groups.length ? 3 : 0, 'group']]);
    let test: string, chosen: ActionDecl[];
    if (kind === 'eq') { chosen = [r.pick(from)]; test = `action == ${this.action(chosen[0]!.id)}`; }
    else if (kind === 'list') { chosen = r.sample(from, 1 + r.int(3)); test = `action in [${chosen.map((x) => this.action(x.id)).join(', ')}]`; }
    else { const g = r.pick(groups); chosen = this.members(g); test = `action in ${this.action(g.id)}`; }
    const save = { scopeAction: this.scopeAction, admitted: this.admitted };
    this.scopeAction = chosen.length === 1 ? chosen[0]! : null;
    this.admitted = chosen;
    const body = this.cedarBool(depth + 1);
    this.scopeAction = save.scopeAction;
    this.admitted = save.admitted;
    const otherwise = r.pick(['true', 'false']);
    // The last form checks the condition where the test does not hold: valid only when it reads nothing of the context.
    return r.weighted([[4, `(${test} && ${body})`], [3, `(if ${test} then ${body} else ${otherwise})`], [2, `(!(${test}) || ${body})`], [1, `(${test} || ${body})`]]);
  }

  // ------------------------------------------------------------ policies

  entityScope(v: 'principal' | 'resource', types: string[]): string {
    const r = this.r;
    const t = types.length ? r.pick(types) : v === 'principal' ? 'User' : 'Doc';
    if (this.take('scope-wrong-type')) return `${v} ${r.pick(['==', 'in', 'is'])} ${r.pick([this.q('Nope'), this.q('Color') + '::"red"', 'Action::"x"'])}${r.chance(0.5) ? '::"a"' : ''}`;
    if (this.take('template-slot')) return `${v} == ?${v}`;
    const form = r.weighted([[8, 'any'], [3, 'eq'], [2, 'in'], [3, 'is'], [1, 'is-in']]);
    this.tag(`policy:scope-${form}`);
    const parent = t === 'User' ? 'Team' : t;
    switch (form) {
      case 'eq': { const e = this.uid(t, r.pick(['alice', 'd1'])); return `${v}${this.o() || ' '}==${this.o() || ' '}${this.paren(e)}`; }
      case 'in': return `${v} in ${this.paren(this.uid(parent, 'g'))}`;
      case 'is': return `${v} is ${this.q(t)}`;
      case 'is-in': return `${v} is ${this.q(t)} in ${this.uid(parent, 'g')}`;
      default: return v;
    }
  }
  /** A scope operand, now and then in parentheses (the scope takes an expression there). */
  paren(e: string): string {
    if (!this.r.chance(0.1)) return e;
    this.tag('policy:scope-parenthesized');
    return this.r.chance(0.8) ? `(${e})` : `((${this.o()}${e}))`;
  }
  policy(index: number): string {
    const r = this.r;
    const actions = this.world.actions.filter((a) => a.principals.length > 0);
    // Most policies name one action, so that context paths mean one thing.
    // In a wide world a scope admits several actions as often as one: that is where one check stands for many.
    const form = r.weighted(this.wide ? [[6, 'eq'], [4, 'in-list'], [4, 'in-group'], [5, 'any']] : [[10, 'eq'], [2, 'in-list'], [1, 'in-group'], [2, 'any']]);
    const one = r.pick(actions);
    this.scopeAction = form === 'eq' ? one : null;
    this.admitted = form === 'eq' ? [one] : actions;
    this.vars = [];
    this.guards = new Set();
    let actionScope: string;
    this.tag(`policy:action-${form}`);
    const groups = this.world.actions.filter((a) => a.principals.length === 0);
    if (this.take('unknown-scope-action')) actionScope = `action == ${this.action('Nope')}`;
    else if (form === 'eq') actionScope = `action${this.o() || ' '}==${this.o() || ' '}${this.paren(this.action(one.id))}`;
    else if (form === 'in-list') {
      // Now and then a group among the listed actions, in a wide world.
      const listed = r.sample(this.wide && r.chance(0.3) ? this.world.actions : actions, 1 + r.int(this.wide ? 4 : 2));
      this.admitted = [...new Set(listed.flatMap((a) => this.members(a)))];
      actionScope = `action in ${this.paren(`[${this.list(listed.map((a) => this.paren(this.action(a.id))))}]`)}`;
    } else if (form === 'in-group') {
      const g = this.wide ? (groups.length ? r.pick(groups) : undefined) : this.world.actions.find((a) => a.id === 'All');
      this.admitted = this.members(g ?? one);
      actionScope = `action in ${this.action((g ?? one).id)}`;
    } else actionScope = 'action';
    // Most policies over several actions read what every one of them declares; a few are written for one of them only.
    if (this.wide && !this.scopeAction && this.admitted.length && r.chance(0.12)) { this.tag('policy:written-for-one-action'); this.scopeAction = r.pick(this.admitted); }
    const principal = this.entityScope('principal', this.scopeAction?.principals ?? ['User']);
    const resource = this.entityScope('resource', this.scopeAction?.resources ?? ['Doc']);

    const clauses: string[] = [];
    const n = r.weighted([[1, 0], [8, 1], [4, 2], [1, 3]]);
    for (let i = 0; i < n; i++) {
      const kw = r.chance(0.8) ? 'when' : 'unless';
      const kind = r.weighted([[6, 'temporal'], [4, 'cedar'], [2, 'mixed'], [1, 'guardrails']]);
      this.tag(`policy:${kw}`);
      if (kind === 'cedar') { this.tag('policy:cedar-clause'); clauses.push(`${kw}${this.o() || ' '}{${this.o() || ' '}${this.cedarBool()}${this.o() || ' '}}`); continue; }
      if (kind === 'guardrails') { this.tag('policy:guardrails'); clauses.push(`${kw} guardrails {${this.cedarBool()}}`); continue; }
      const before = new Set(this.guards);
      const body = this.condition();
      const fresh = [...this.guards].filter((g) => !before.has(g));
      const marker = `temporal${this.o()}{${this.o() || ' '}${body}${this.o() || ' '}}`;
      if (kind === 'temporal' && !fresh.length) { this.tag('policy:temporal-clause'); clauses.push(`${kw}${this.s()}${marker}`); continue; }
      // A temporal marker inside a Cedar expression, with the `has` tests its optional reads need.
      this.tag('policy:temporal-in-expression');
      const guards = fresh.length ? fresh.join(' && ') : this.cedarBool(1);
      const joined = fresh.length || r.chance(0.7) ? `${guards} && ${marker}` : r.pick([`${marker} && ${guards}`, `(${marker}) || ${guards}`, `if ${guards} then ${marker} else false`, `!${marker}`]);
      clauses.push(`${fresh.length ? 'when' : kw} { ${joined} }`);
    }
    const annotations: string[] = [];
    if (r.chance(0.2)) { this.tag('policy:annotation'); annotations.push(r.pick([`@id("p${index}")`, '@note', '@reason("why")', '@if("x")', '@permit', `@id("p${index}")\n@tag("t")`])); }
    else if (r.chance(0.04)) { this.tag('policy:annotation-spaced'); annotations.push(r.pick(['@ note', '@\n  reason("why")', '@ // c\nnote("x")'])); }
    let effect = r.chance(0.6) ? 'permit' : 'forbid';
    if (this.take('bad-effect')) effect = r.pick(['allow', 'Permit', 'deny', 'if']);
    this.tag(`policy:${effect}`);
    // The scope names each variable at most once, in any order; one that is left out is unconstrained.
    let parts = [principal, actionScope, resource];
    if (r.chance(0.12)) { this.tag('policy:scope-omitted'); parts = parts.filter((x) => !['principal', 'action', 'resource'].includes(x) || r.chance(0.3)); }
    if (r.chance(0.1)) { this.tag('policy:scope-reordered'); parts = r.shuffle(parts); }
    if (this.take('scope-duplicate-variable')) parts.splice(r.int(parts.length + 1), 0, r.pick(['principal', 'action', 'resource', 'context', 'principal == ?principal', 'x']));
    let scope = `${parts.join(`,${this.o() || ' '}`)}${r.chance(0.1) ? ',' : ''}`;
    if (this.take('odd-whitespace')) scope = `${r.pick(['\f', '\v', '\u00a0', '\uFEFF', '\u2028', '\u0085'])}${scope}`;
    return `${annotations.length ? annotations.join('\n') + '\n' : ''}${effect}${this.o()}(${this.o()}${scope}${this.o()})${clauses.length ? '\n' + clauses.join('\n') : ''}${this.o()};`;
  }
}

// ---------------------------------------------------------------- token faults

const TOKEN = /"(?:\\.|[^"\\])*"|[A-Za-z_][A-Za-z0-9_]*|[0-9]+|::|==|!=|<=|>=|&&|\|\||\.\.\.|\/\/[^\n]*|\s+|./gsu;
const POOL = ['(', ')', '{', '}', '[', ']', ',', ';', ':', '::', '.', '!', '-', '*', '+', '==', '=', '<', '&&', '||', '?', '$', '@', '"', '"a"', '1', '0', '-1', '99999999999999999999',
  'if', 'then', 'else', 'in', 'has', 'like', 'is', 'true', 'false', 'when', 'unless', 'permit', 'forbid', 'principal', 'action', 'resource', 'context', 'temporal', 'guardrails', 'def', 'cedar',
  'formerly', 'previous', 'since', 'within', 'exists', 'count', 'sum', 'for', 'where', 'tp', 'decimal', 'h', 'd', 'x', '_', 'Timepoint', 'Long', 'String',
  'event', 'decision', 'pin', 'inputs', 'outputs', 'principalType', 'resourceType', 'max_window', 'max_horizon', '...', '/* c */', '// c\n', '\uFEFF', '\u00a0', '\\'];
/** One token-level edit of `text`. Returns the new text and what was done. */
function tokenFault(r: Rng, text: string): [string, string] {
  const toks = text.match(TOKEN) ?? [];
  const solid = toks.map((t, i) => [t, i] as const).filter(([t]) => !/^\s+$/.test(t));
  if (!solid.length) return [r.pick(POOL), 'insert-into-empty'];
  const [, at] = r.pick(solid);
  const kind = r.weighted([[5, 'delete'], [3, 'duplicate'], [3, 'swap'], [6, 'replace'], [4, 'insert'], [3, 'glue'], [2, 'split'], [2, 'string'], [2, 'number'], [1, 'case'], [1, 'truncate']]);
  const out = [...toks];
  switch (kind) {
    case 'delete': out.splice(at, 1); break;
    case 'duplicate': out.splice(at, 0, toks[at]!); break;
    case 'swap': { const next = solid.find(([, i]) => i > at); if (next) { out[at] = toks[next[1]]!; out[next[1]] = toks[at]!; } else out.splice(at, 1); break; }
    case 'replace': out[at] = r.pick(POOL); break;
    case 'insert': out.splice(at, 0, r.pick(POOL), r.chance(0.5) ? ' ' : ''); break;
    case 'glue': { if (at + 1 < out.length && /^\s+$/.test(out[at + 1]!)) out.splice(at + 1, 1); else if (at > 0 && /^\s+$/.test(out[at - 1]!)) out.splice(at - 1, 1); else out.splice(at, 0, toks[at]!); break; }
    case 'split': { const t = toks[at]!; if (t.length > 1) { const cut = 1 + r.int(t.length - 1); out[at] = `${t.slice(0, cut)}${r.pick([' ', '\n', '//\n'])}${t.slice(cut)}`; } else out[at] = t + ' ' + t; break; }
    case 'string': { const strings = solid.filter(([t]) => t.startsWith('"')); if (strings.length) { const [t, i] = r.pick(strings); out[i] = r.pick([`"${t.slice(1, -1)}\\q"`, '"\\u{1F600}"', '"\\x41"', '"\\xff"', '"\\0"', '"a\nb"', `"${t.slice(1, -1)}`, '"\\*"', '"\\u{D800}"', `'${t.slice(1, -1)}'`, '"\\u{0}"', '"\\\'"']); } else out[at] = '"s"'; break; }
    case 'number': { const numbers = solid.filter(([t]) => /^[0-9]+$/.test(t)); if (numbers.length) { const [, i] = r.pick(numbers); out[i] = r.pick(['9223372036854775807', '9223372036854775808', '0', '00', '007', '1_000', '1.5', '0x10', '1e3', '18446744073709551616', '-0']); } else out[at] = '1'; break; }
    case 'case': { const t = toks[at]!; out[at] = t[0] === t[0]!.toUpperCase() ? t[0]!.toLowerCase() + t.slice(1) : t[0]!.toUpperCase() + t.slice(1); break; }
    default: out.length = at; break;
  }
  return [out.join(''), kind];
}

// ---------------------------------------------------------------- a case

/** Case `index` of run `seed`. */
export function generate(seed: number, index: number): GenCase {
  const r = new Rng(caseSeed(seed, index));
  const g = new Gen(r);
  const mode = r.weighted([[50, 'valid'], [28, 'semantic'], [22, 'token']]);
  if (mode === 'semantic') g.fault = r.pick(FAULTS);
  g.makeWorld();
  g.makeEventSchema();
  const count = r.weighted([[6, 1], [3, 2], [1, 3], [0.3, 0]]);
  const policies = Array.from({ length: count }, (_, i) => g.policy(i));
  let eventSchema = g.renderEventSchema();
  let schema = g.renderWorld();
  // Macro definitions go before, between or after the policies, or into a library of their own.
  const defs = [...g.defs.values()];
  let macros: string | undefined;
  let text: string;
  if (defs.length && r.chance(0.2)) {
    g.tag('policy:macro-library');
    // A library replaces the built-in one, so it carries the built-in macros a case may call.
    macros = `${LIBRARY}\n${defs.join('\n')}\n`;
    text = policies.join('\n\n');
  } else {
    const items = r.chance(0.8) ? [...defs, ...policies] : r.shuffle([...defs, ...policies]);
    text = items.join('\n\n');
  }
  text = `${r.chance(0.1) ? '// policies\n' : ''}${text}\n`;
  let fault: string | undefined = g.fault && g.faultMade ? `semantic:${g.fault}` : undefined;
  if (mode === 'token') {
    const where = r.weighted([[12, 'policies'], [eventSchema === undefined ? 0 : 5, 'eventSchema'], [3, 'schema'], [macros === undefined ? 0 : 3, 'macros']]);
    let kind: string;
    if (where === 'policies') [text, kind] = tokenFault(r, text);
    else if (where === 'eventSchema') [eventSchema, kind] = tokenFault(r, eventSchema!);
    else if (where === 'macros') [macros, kind] = tokenFault(r, macros!);
    else [schema, kind] = tokenFault(r, schema);
    fault = `token:${kind}@${where}`;
  }
  return { name: `seed ${seed} case ${index}`, schema, policies: text, ...(eventSchema === undefined ? {} : { eventSchema }), ...(macros === undefined ? {} : { macros }), tags: [...g.tags].sort(), ...(fault ? { fault } : {}) };
}

/** The reference's built-in macro library, for cases that pass a library of their own. */
const LIBRARY = `def temporal count_within(?w, ?s) {
    count for ($t: Timepoint). where (formerly within ?w (?s && tp($t)))
};
def temporal sum_within(?a, ?w, ?body) {
    sum ?a for (?a: Long), ($t: Timepoint). where (formerly within ?w (?body && tp($t)))
};
def temporal count_distinct_within(?k, ?w, ?s) {
    count for (?k: String). where (formerly within ?w ?s)
};
def temporal bind(?n, ?A, ?B) {
    exists (?n: Long). (?A == ?n && ?B)
};`;
