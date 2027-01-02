/**
 * Decisions in which an event carries a long value, or many, and a policy set
 * reads it many times: the class of security review G-41, where each read of
 * an entity cost time in proportion to its id and was charged one step.
 *
 * The cases are made, not listed: every place an event can hold a long value
 * (`ENTITIES`, `STRINGS`) under every operator that takes one (`ON_ENTITY`,
 * `ON_STRING`), then the shapes no product gives (many long values in one
 * table, values in history, provider calls that differ only in one argument).
 * A new operator, or a new place, is one line here, and is then measured by
 * `probe-budget-worst` and bounded by test/long-values.test.ts.
 */
import { long, type Event, type Options, type Value } from '../../src/index.ts';
import type { Shaped } from './types.ts';

/** Characters in a long value: as long as one can be under the default `maxEventBytes` where the event holds it six times. */
export const LONG = 300_000;
/** The policies that read it. */
export const READS = 1000;
/** Just past the longest string V8 hashes by its content in Node 22 and 24 (src/text-map.ts), so that many of one length are the worst keys a table can have. */
const KEY = 16_384;

/** A long name of an attribute: every policy that reads it is as long. */
const NAME = 20_000;
/** A long id where it is pinned, and so part of the partition key. */
const PINNED = 4000;

const PERMIT = 'permit (principal, action, resource);';
const many = (n: number, policy: (i: number) => string): string => `${PERMIT}\n${Array.from({ length: n }, (_, i) => policy(i)).join('\n')}`;
/** `n` forbids, none of which applies: each reads what `reads` reads, and then asks something false. */
const forbids = (n: number, reads: (i: number) => string): string => many(n, (i) => `forbid (principal, action == App::Action::"Read", resource) when { ${reads(i)} };`);

const SCHEMA = `namespace App {
  entity Group in [Group] { level: Long, name: String } tags String;
  entity User in [Group] { level: Long, name: String, boss: Group } tags String;
  entity Doc;
  type Input = { s: String, t: String, ss: Set<String>, ts: Set<String>, g: Group, gs: Set<Group>, r: { name: String }, rs: Set<{ name: String }>, pin: String };
  action "Read", "Check" appliesTo { principal: [User], resource: [Doc], context: { input: Input } };
}`;
/**
 * The default event schema without its pin: a pinned field is part of the
 * partition key, which has a bound of its own, and the principal's id is to be long here.
 */
const UNPINNED = `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }`;
const str = (s: string): Value => s;
const set = (items: Value[]): Value => ({ k: 'set', items });
const record = (fields: Record<string, Value>): Value => ({ k: 'record', fields: new Map(Object.entries(fields)) });
const groupOf = (id: string): Value => ({ k: 'entity', type: 'App::Group', id });
/** Long texts of one length that differ only at their ends. */
const alike = (n: number, chars = KEY, tag = ''): string[] => Array.from({ length: n }, (_, i) => `${'k'.repeat(chars - 8)}${tag}${String(i).padStart(8 - tag.length, '0')}`);

interface Parts {
  ts?: number; action?: string; who?: string; input?: Record<string, Value>; logged?: Record<string, Value>;
  group?: string; name?: string; parents?: string[]; tags?: [string, string][];
}
function request(p: Parts): Event {
  const who = p.who ?? 'm', group = p.group ?? 'g', small: Record<string, Value> = { s: str('x'), t: str('x'), ss: set([]), ts: set([]), g: groupOf('g'), gs: set([]), r: record({ name: 'x' }), rs: set([]), pin: str('x') };
  return {
    ts: p.ts ?? 5, kind: 'request', ns: 'App::Action', action: p.action ?? 'Read',
    principal: { type: 'App::User', id: who }, resource: { type: 'App::Doc', id: 'd' },
    context: new Map([['input', record({ ...small, ...p.input })]]),
    logged: new Map<string, Value>([['input', record({ ...small, ...p.logged })], ['callerPrincipal', { k: 'entity', type: 'App::User', id: who }], ['callerResource', { k: 'entity', type: 'App::Doc', id: 'd' }], ['requestId', 'r']]),
    entities: new Map([
      [`App::User::${JSON.stringify(who)}`, { attrs: new Map<string, Value>([['level', long(1n)], ['name', p.name ?? 'n'], ['boss', groupOf(group)]]), parents: (p.parents ?? [group]).map((id) => ({ type: 'App::Group', id })), tags: new Map<string, Value>(p.tags ?? [['k', 'v']]) }],
      [`App::Group::${JSON.stringify(group)}`, { attrs: new Map<string, Value>([['level', long(1n)], ['name', p.name ?? 'n']]), parents: [], tags: new Map<string, Value>(p.tags ?? [['k', 'v']]) }],
    ]),
  };
}

type Place = [what: string, expr: string, event: (long: string) => Event];
/** Where an event can name an entity. */
const ENTITIES: Place[] = [
  ['the principal', 'principal', (id) => request({ who: id, input: { gs: set([groupOf('h')]) } })],
  ['an entity in the context', 'context.input.g', (id) => request({ group: id, input: { g: groupOf(id), gs: set([groupOf(id)]) } })],
  ['an entity in an attribute', 'principal.boss', (id) => request({ group: id, input: { g: groupOf(id), gs: set([groupOf(id)]) } })],
];
const ON_ENTITY: [what: string, reads: (e: string, i: number) => string][] = [
  ['an attribute', (e, i) => `${e}.level == ${i + 2}`],
  ['`has`', (e) => `!(${e} has level)`],
  ['`hasTag`', (e, i) => `${e}.hasTag("t${i}")`],
  ['`in` a literal', (e, i) => `${e} in App::Group::"g${i}"`],
  ['`in` a set of literals', (e, i) => `${e} in [App::Group::"g${i}", App::Group::"h${i}"]`],
  ['`in` a set of the context', (e, i) => `!(${e} in context.input.gs) && context.input.s == "p${i}"`],
  ['`is ... in`', (e, i) => `${e} is ${e === 'principal' ? 'App::User' : 'App::Group'} in App::Group::"g${i}"`],
  ['`==` another value', (e, i) => `${e} == ${e === 'principal' ? 'principal' : 'context.input.g'} && context.input.s == "p${i}"`],
  ['`contains` in a set made of it', (e, i) => `[${e}].contains(${e}) && context.input.s == "p${i}"`],
  ['`==` of records that hold it', (e, i) => `{ a: ${e} } == { a: ${e} } && context.input.s == "p${i}"`],
];
/** Where an event can hold a string. */
const STRINGS: Place[] = [
  ['a string of the context', 'context.input.s', (s) => request({ input: { s, t: s } })],
  ['a string in an attribute', 'principal.name', (s) => request({ name: s, input: { t: s } })],
  ['a string in a tag', 'principal.getTag("k")', (s) => request({ tags: [['k', s]], input: { t: s } })],
];
const ON_STRING: [what: string, reads: (s: string, i: number) => string][] = [
  ['`==` an equal string', (s, i) => `${s} == context.input.t && context.input.pin == "p${i}"`],
  ['`==` a literal', (s, i) => `${s} == "p${i}"`],
  ['`like`, the ends', (s, i) => `${s} like "*x${i}"`],
  ['`like`, a search', (s, i) => `${s} like "*x${i}*"`],
  ['`contains` in a set made of it', (s, i) => `[${s}].contains(context.input.t) && context.input.pin == "p${i}"`],
  ['`containsAll` of nine', (s, i) => `["1", "2", "3", "4", "5", "6", "7", "8", ${s}].containsAll([context.input.t, "1", "2", "3", "4", "5", "6", "7", "8"]) && context.input.pin == "p${i}"`],
  ['`==` of records that hold it', (s, i) => `{ a: ${s} } == { a: context.input.t } && context.input.pin == "p${i}"`],
  ['`==` of nine records that hold it', (s, i) => `[${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `{ a: "${n}" }`).join(', ')}, { a: ${s} }] == [${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `{ a: "${n}" }`).join(', ')}, { a: context.input.t }] && context.input.pin == "p${i}"`],
  ['a tag\'s key', (s, i) => `principal.hasTag(${s}) && context.input.pin == "p${i}"`],
];

const DECLARATIONS = { availableProviders: {
  'Risk::Ok': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'bool' } },
  'Risk::Of': { argumentTypes: [{ paramType: 'string' }, { paramType: 'string' }], outputType: { paramType: 'bool' } },
  'Risk::Any': { argumentTypes: [{ paramType: 'set', items: { paramType: 'string' } }], outputType: { paramType: 'bool' } },
} };
const providers = (evaluation: 'all' | 'reached', fails = false): Partial<Options> => {
  const evaluate = (...args: unknown[]): boolean => { if (fails) throw new Error(`cannot rate ${String(args[0])}`); return true; };
  return { providers: { declarations: DECLARATIONS, implementations: { 'Risk::Ok': { evaluate }, 'Risk::Of': { evaluate }, 'Risk::Any': { evaluate } }, evaluation } } as Partial<Options>;
};
/** A forbid over history: a request of action `Check` is decided against the `Read`s before it. */
const temporal = (n: number, condition: (i: number) => string): string => many(n, (i) => `forbid (principal, action == App::Action::"Check", resource) when temporal { ${condition(i)} };`);
const READ = (args: string): string => `App::Action::"Read"::request{ ${args} }`;

const case_ = (name: string, policies: string, trace: () => Event[], options: Partial<Options> = {}, schema = SCHEMA): Shaped => ({ name, schema, policies, trace, options: { eventSchema: UNPINNED, ...options } });

/** Every case. `chars` is the length of the one long value, `reads` the policies that read it. */
export function longValues(chars = LONG, reads = READS): Shaped[] {
  const text = 'v'.repeat(chars), out: Shaped[] = [];
  for (const [places, operators] of [[ENTITIES, ON_ENTITY], [STRINGS, ON_STRING]] as const) {
    for (const [place, expr, event] of places) for (const [operator, read] of operators) {
      // A tag may be read only where `hasTag` has been asked.
      const guard = expr.includes('getTag') ? 'principal.hasTag("k") && ' : '';
      out.push(case_(`${place}: ${operator}`, forbids(reads, (i) => `${guard}${read(expr, i)}`), () => [event(text)]));
    }
  }
  const scoped = (scope: (i: number) => string): string => many(reads, (i) => `forbid (principal ${scope(i)}, action, resource);`);
  out.push(
    case_('the principal: `in` in a scope', scoped((i) => `in App::Group::"g${i}"`), () => [request({ who: text })]),
    case_('the principal: `==` in a scope, as long a literal', many(20, () => `forbid (principal == App::User::"${text.slice(1)}w", action, resource);`), () => [request({ who: text })]),
    case_('the principal\'s group: `in` in a scope', scoped((i) => `in App::Group::"g${i}"`), () => [request({ group: text })]),
    // An escaped character takes ten to twenty times as long to quote as another.
    case_('the principal, of characters JSON escapes: an attribute', forbids(reads, (i) => `principal.level == ${i + 2}`), () => [request({ who: '\ud800'.repeat(chars >> 1) })]),
    case_('a string of characters JSON escapes: `==` of nine records that hold it', forbids(reads, (i) => ON_STRING[7]![1]('context.input.s', i)), () => [request({ input: { s: '\ud800'.repeat(chars), t: '\ud800'.repeat(chars) } })]),
    case_('a record\'s attribute with a long name', many(100, (i) => `forbid (principal, action, resource) when { context.input.r["${text.slice(0, NAME)}"] == "p${i}" };`), () => [request({ input: { r: record({ [text.slice(0, NAME)]: 'x' }) }, logged: { r: record({ [text.slice(0, NAME)]: 'x' }) } })], {}, SCHEMA.replaceAll('{ name: String }', `{ "${text.slice(0, NAME)}": String }`)),

    // Many long values in one table, alike but for their ends.
    case_('100 long members: `containsAll`', forbids(reads, (i) => `context.input.ss.containsAll(context.input.ts) && context.input.pin == "p${i}"`), () => [request({ input: { ss: set(alike(50)), ts: set(alike(50)) } })]),
    case_('100 long members: `==` of sets', forbids(reads, (i) => `context.input.ss == context.input.ts && context.input.pin == "p${i}"`), () => [request({ input: { ss: set(alike(50)), ts: set(alike(50).reverse()) } })]),
    case_('100 long members: `contains` of one that is not there', forbids(reads, (i) => `context.input.ss.contains(context.input.s) && context.input.pin == "p${i}"`), () => [request({ input: { ss: set(alike(90)), s: alike(1, KEY, 'x')[0]! } })]),
    case_('60 records with long fields: `==` of sets', forbids(reads, (i) => `context.input.rs == context.input.rs && context.input.pin == "p${i}"`), () => [request({ input: { rs: set(alike(60).map((name) => record({ name }))) } })]),
    case_('100 entities with long ids: `in` a set', forbids(reads, (i) => `principal in context.input.gs && context.input.pin == "p${i}"`), () => [request({ parents: alike(50), input: { gs: set(alike(40, KEY, 'x').map(groupOf)) } })]),
    // Sixty compared at each read take 30 microseconds, so more reads than elsewhere.
    case_('60 tags with long keys: `hasTag`', forbids(20 * reads, (i) => `principal.hasTag(context.input.s) && context.input.pin == "p${i}"`), () => [request({ tags: alike(60).map((k) => [k, 'v']), input: { s: alike(1, KEY, 'x')[0]! } })]),

    // Provider calls. Which are made is the policies' choice; how long an argument is, the event's.
    ...(['reached', 'all'] as const).flatMap((mode) => [
      case_(`a provider's argument, one call (${mode})`, forbids(reads, (i) => `context.input.pin == "p${i}" || Risk::Ok(context.input.s) == false`), () => [request({ input: { s: text } })], providers(mode)),
      case_(`a provider's argument, a call a policy (${mode})`, forbids(reads, (i) => `Risk::Of(context.input.s, "p${i}") == false`), () => [request({ input: { s: text } })], providers(mode)),
      case_(`an entity as a provider's argument, a call a policy (${mode})`, forbids(reads, (i) => `Risk::Any([principal.name, context.input.s, "p${i}"]) == false`), () => [request({ name: text, input: { s: text } })], providers(mode)),
    ]),
    case_('a provider that fails and quotes its argument, a call a policy', forbids(reads, (i) => `Risk::Of(context.input.s, "p${i}") == false`), () => [request({ input: { s: text.slice(0, chars / 10) } })], { ...providers('reached', true), onPolicyError: 'skip' }),

    // Values in history: bound, compared, pinned, and made into the keys of rows.
    ...[true, false].flatMap((incremental) => {
      const how = incremental ? '' : ', rescanning', options = { incremental };
      const long20 = (action: string, pin = text): Event[] => [...Array.from({ length: 20 }, (_, i) => request({ ts: i, who: text.slice(0, 1000), input: { pin }, logged: { pin } })), request({ ts: 30, action, who: text.slice(0, 1000), input: { pin: `${pin.slice(1)}w` }, logged: { pin: 'x' } })];
      const rows = (n: number): Event[] => [...alike(n).map((s, i) => request({ ts: i, logged: { s } })), request({ ts: n, action: 'Check' })];
      return [
        case_(`a long value in 20 events, compared with the request's${how}`, temporal(reads, (i) => `formerly within 1h ${READ('input.pin: context.input.pin')} && !(formerly within ${i + 1}s ${READ('input.s: "never"')})`), () => long20('Check'), options),
        case_(`a long value in 20 events, bound and joined${how}`, temporal(reads, (i) => `exists (p: String). formerly within 1h (${READ('input.pin: p')} && formerly within ${i + 3600}s ${READ('input.pin: p, input.s: "never"')})`), () => long20('Check'), options),
        case_(`1,000 long values in history, counted apart${how}`, temporal(4, (i) => `count_distinct_within(k, 24h, ${READ('input.s: k')}) > ${1_000_000 + i}`), () => rows(1000), options),
        case_(`a long principal in 1,000 events, pinned${how}`, temporal(reads, (i) => `count_within(${i + 3600}s, ${READ('input.pin: "x"')}) > 1000000`), () => [...Array.from({ length: 1000 }, (_, i) => request({ ts: i, who: text.slice(0, PINNED) })), request({ ts: 1000, action: 'Check', who: text.slice(0, PINNED) })], { ...options, eventSchema: undefined }),
        case_(`a long principal in 20 events, compared with the request's${how}`, temporal(reads, (i) => `count_within(${i + 3600}s, ${READ('callerPrincipal: principal')}) > 1000000`), () => [...Array.from({ length: 20 }, (_, i) => request({ ts: i, who: text })), request({ ts: 30, action: 'Check', who: text })], options),
      ];
    }),
  );
  return out;
}
