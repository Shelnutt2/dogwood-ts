/**
 * Run-time behaviour the corpora do not pin down, checked against the
 * reference implementation: how names in a schema resolve, and each way a
 * decision fails closed (the reference guide's FailClosed table, section 6.2
 * of its formal specification chapter).
 *
 * The cases below are this repository's own. What the reference prints for
 * each was recorded with its CLI (`dogwood replay`) into
 * fixtures/replay-reference.json:
 *
 *   node test/reference-differential.ts            compare with the recording; exit 1 on a difference
 *   DOGWOOD_BIN=<reference binary> node test/reference-differential.ts --record
 *
 * Most cases end with a request whose verdict shows whether the event before
 * it entered history: a `forbid` that fires only if it did.
 *
 * Three more groups: `time:` (events out of order in time, within a key and
 * across keys), `unordered:` (`previous`, `since` and `formerly` over a key
 * whose own timestamps go backwards, under each pin layout; only
 * `monotonicTime: false` takes such a trace) and `trace:` (59 spellings of
 * one trace line, to hold the trace reader to the reference's).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, parseTrace } from '../src/index.ts';

export interface Case {
  /** `<group>: <what it shows>`; the group is the row of the report. */
  name: string;
  schema: string;
  policies: string;
  /** Absent: the built-in event schema, on both sides. */
  eventSchema?: string;
  trace: string[];
  /**
   * Set where this implementation deliberately does not print what the
   * reference prints: what it prints instead, and why. The reference's output
   * is still recorded, and the two must differ in exactly this way.
   */
  differsByDesign?: { output: string; why: string };
  /**
   * Engine options the case needs, on our side only. `monotonicTime: false` is how a trace whose
   * timestamps go backwards on one key is taken at all: the reference's `replay` checks no order.
   * A case with options is decided twice, from the index and by rescanning, and the two must agree.
   */
  options?: { monotonicTime?: boolean };
}

// ---------------------------------------------------------------- fail-closed decisions

const APP = `
namespace App {
  entity Team;
  entity Org;
  entity User in [Team] = { team?: String, level?: Long, boss?: User, home?: { city: String, zip?: Long }, ip?: ipaddr, labels?: Set<String>, color?: Color, score?: decimal, act?: Action };
  entity Strict = { must: String };
  entity Doc;
  entity Color enum ["red", "green"];
  action "Read" appliesTo { principal: [User, Strict, Color], resource: [Doc], context: { input: { document: String, n?: Long, who?: User, color?: Color } } };
  action "Write" appliesTo { principal: [User, Strict, Color], resource: [Doc], context: { input: { document: String } } };
  action "Bare" appliesTo { principal: [User], resource: [Doc] };
  action "Group";
}`;
/** Rule 1 denies a Write once a Read request is in history, so the second decision shows whether the first event was recorded. */
const WATCH = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource)
when temporal { formerly within 1h App::Action::"Read"::request{} };`;

interface Req { ts?: number; action?: string; principal?: string | null; resource?: string | null; caller?: string; entities?: string; context?: string | null; input?: string }
/** One request line. `context` is the text inside `request_context(…)`; null leaves the group out. */
const request = ({ ts = 0, action = 'Read', principal = 'App::User::"alice"', resource = 'App::Doc::"d1"', caller = principal ?? 'App::User::"alice"', entities = '', context = 'input: { document: "d" }', input = '{ document: "d" }' }: Req = {}): string => {
  const scope = [principal === null ? '' : `principal: ${principal}`, resource === null ? '' : `resource: ${resource}`].filter(Boolean).join(', ');
  return `@${ts} ${scope ? `scope(${scope}) ` : ''}${entities ? `entities(${entities}) ` : ''}${context === null ? '' : `request_context(${context}) `}` +
    `App::Action::"${action}"::request(input: ${input}, callerPrincipal: ${caller}, callerResource: ${resource ?? 'App::Doc::"d1"'}, requestId: "r${ts}")`;
};
const write = (principal = 'App::User::"alice"') => request({ ts: 10, action: 'Write', principal });
/** A fail-closed case: the event under test, then the Write that shows whether it was recorded. */
const failClosed = (name: string, first: Req, more: Partial<Case> = {}): Case =>
  ({ name, schema: APP, policies: WATCH, trace: [request(first), write(first.principal ?? undefined)], ...more });
const entity = (name: string, entities: string, more: Req = {}): Case => failClosed(`entities: ${name}`, { entities, ...more });

/** An event schema without the caller fields, so an event conforms whatever its scope. */
const NO_CALLER = `decision event <A>::request { ...inputs(A), requestId: String }`;

const FAIL_CLOSED: Case[] = [
  failClosed('baseline: a conforming request is allowed and recorded', {}),
  // 1. FailClosed-Scope
  failClosed('scope: no principal, under the default event schema', { principal: null }),
  failClosed('scope: no resource, under the default event schema', { resource: null }),
  failClosed('scope: no principal, where the event conforms without one', { principal: null }, { eventSchema: NO_CALLER }),
  failClosed('scope: no resource, where the event conforms without one', { resource: null }, { eventSchema: NO_CALLER }),
  failClosed('scope: neither, where the event conforms without them', { principal: null, resource: null }, { eventSchema: NO_CALLER }),
  // 2. FailClosed-Event
  failClosed('event: a logged field of the wrong type', { input: '{ document: 5 }' }),
  failClosed('event: a required logged field missing', { input: '{ n: 1 }' }),
  failClosed('event: a logged field the signature does not declare', { input: '{ document: "d", extra: 1 }' }),
  failClosed('event: the logged caller is not the principal', { caller: 'App::User::"bob"' }),
  failClosed('event: the logged caller has a type the action does not apply to', { principal: 'App::Doc::"x"' }),
  { name: 'event: an action the schema does not declare', schema: APP, policies: WATCH, trace: [request({ action: 'Nope' }), write()] },
  { name: 'event: an action group, which applies to nothing', schema: APP, policies: WATCH, trace: [request({ action: 'Group' }), write()] },
  // 3. FailClosed-Request
  failClosed('request: the context lacks a required attribute', { context: 'input: { }' }),
  failClosed('request: the context has no input at all', { context: null }),
  failClosed('request: the context has an undeclared attribute', { context: 'input: { document: "d" }, extra: 1' }),
  failClosed('request: a nested undeclared attribute', { context: 'input: { document: "d", extra: 1 }' }),
  failClosed('request: a context attribute of the wrong type', { context: 'input: { document: 5 }' }),
  failClosed('request: an optional context attribute of the wrong type', { context: 'input: { document: "d", n: "one" }' }),
  failClosed('request: a context entity of the wrong type', { context: 'input: { document: "d", who: App::Doc::"d1" }' }),
  failClosed('request: a context enum entity that is not one of its ids', { context: 'input: { document: "d", color: App::Color::"blue" }' }),
  failClosed('request: a context enum entity that is one of its ids', { context: 'input: { document: "d", color: App::Color::"red" }' }),
  failClosed('request: the logged input differs from the context input, both conforming', { context: 'input: { document: "other" }' }),
  failClosed('request: a principal type the action does not apply to, where the event conforms', { principal: 'App::Team::"t"' }, { eventSchema: NO_CALLER }),
  failClosed('request: a resource type the action does not apply to, where the event conforms', { resource: 'App::User::"u"' }, { eventSchema: NO_CALLER }),
  failClosed('request: an enum principal that is not one of its ids', { principal: 'App::Color::"blue"' }),
  failClosed('request: an enum principal that is one of its ids', { principal: 'App::Color::"red"' }),
  failClosed('request: a principal type the schema does not declare', { principal: 'App::Ghost::"g"' }, { eventSchema: NO_CALLER }),
  { name: 'request: an action without a context, given an empty one', schema: APP, policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: App::User::"alice", resource: App::Doc::"d1") App::Action::"Bare"::request(requestId: "r0")'] },
  { name: 'request: an action without a context, given an attribute', schema: APP, policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: App::User::"alice", resource: App::Doc::"d1") request_context(extra: 1) App::Action::"Bare"::request(requestId: "r0")'] },
  { name: 'request: a context attribute named like a provider leaf, which the schema declares',
    schema: 'entity U; action a appliesTo { principal: [U], resource: [U], context: { providers?: Long } };', policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: U::"u", resource: U::"u") request_context(providers: 1) Action::"a"::request(requestId: "r0")', '@1 scope(principal: U::"u", resource: U::"u") Action::"a"::request(requestId: "r1")'] },
  { name: 'request: a context attribute named like a provider leaf, which the schema does not declare',
    schema: 'entity U; action a appliesTo { principal: [U], resource: [U], context: { n?: Long } };', policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: U::"u", resource: U::"u") request_context(providers: 1) Action::"a"::request(requestId: "r0")'] },
  { name: 'request: a context attribute named like a temporal leaf',
    schema: 'entity U; action a appliesTo { principal: [U], resource: [U], context: { n?: Long } };', policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: U::"u", resource: U::"u") request_context(policy_0__temporal_0: true) Action::"a"::request(requestId: "r0")'] },
  // 4. FailClosed-Entities
  entity('a conforming principal', 'App::User::"alice": { team: "eng", level: 3 }'),
  entity('an attribute the type does not declare', 'App::User::"alice": { id: "alice" }'),
  entity('an attribute of the wrong type', 'App::User::"alice": { team: 5 }'),
  entity('a required attribute missing', 'App::Strict::"s": { }'),
  entity('a required attribute present', 'App::Strict::"s": { must: "x" }'),
  entity('a principal with a required attribute, not supplied at all', '', { principal: 'App::Strict::"s"' }),
  entity('an entity nobody refers to, which does not conform', 'App::User::"zed": { team: 5 }'),
  entity('an entity type the schema does not declare', 'App::Ghost::"g": { }'),
  entity('an entity reference of the wrong type', 'App::User::"alice": { boss: App::Doc::"d1" }'),
  entity('an entity reference of the right type', 'App::User::"alice": { boss: App::User::"bob" }'),
  entity('a nested record lacking a required attribute', 'App::User::"alice": { home: { zip: 1 } }'),
  entity('a nested record with an undeclared attribute', 'App::User::"alice": { home: { city: "x", street: "y" } }'),
  entity('a nested record that conforms', 'App::User::"alice": { home: { city: "x" } }'),
  entity('a set with an element of the wrong type', 'App::User::"alice": { labels: ["a", 1] }'),
  entity('an empty set', 'App::User::"alice": { labels: [] }'),
  entity('a set where a string is declared', 'App::User::"alice": { team: ["a"] }'),
  entity('an extension value of the right type', 'App::User::"alice": { ip: ip("10.0.0.1") }'),
  entity('a string where an extension value is declared', 'App::User::"alice": { ip: "10.0.0.1" }'),
  entity('an extension value of another type', 'App::User::"alice": { ip: decimal("1.0") }'),
  entity('a decimal where a decimal is declared', 'App::User::"alice": { score: decimal("1.5") }'),
  entity('an enum attribute that is one of its ids', 'App::User::"alice": { color: App::Color::"red" }'),
  entity('an enum attribute that is not one of its ids', 'App::User::"alice": { color: App::Color::"blue" }'),
  entity('an enum entity that is not one of its ids', 'App::Color::"blue": { }'),
  entity('an enum entity that is one of its ids', 'App::Color::"red": { }'),
  entity('an enum entity with an attribute', 'App::Color::"red": { shade: 1 }'),
  entity('a parent of an allowed type', 'App::User::"alice": { } in [App::Team::"t"]'),
  entity('a parent of a type the entity type is not declared in', 'App::User::"alice": { } in [App::Org::"o"]'),
  entity('a parent of its own type, which is not declared', 'App::User::"alice": { } in [App::User::"bob"]'),
  entity('a parent of a type the schema does not declare', 'App::User::"alice": { } in [App::Ghost::"g"]'),
  entity('a parent that is an enum entity with a bad id', 'App::Team::"t": { } in [App::Color::"blue"]'),
  entity('an attribute naming a declared action', 'App::User::"alice": { act: App::Action::"Read" }'),
  entity('an attribute naming an action the schema does not declare', 'App::User::"alice": { act: App::Action::"Nope" }'),
  entity('an entity with the uid of a declared action', 'App::Action::"Read": { extra: 1 }'),
  entity('an entity of the action type that is not a declared action', 'App::Action::"Nope": { }'),
  { name: 'entities: a cycle in the supplied hierarchy', schema: 'entity G in [G]; entity U in [G]; action a appliesTo { principal: [U], resource: [U] };', policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: U::"u", resource: U::"u") entities(G::"a": { } in [G::"b"], G::"b": { } in [G::"a"]) Action::"a"::request(requestId: "r0")'] },
  { name: 'entities: an entity that is its own parent', schema: 'entity G in [G]; entity U in [G]; action a appliesTo { principal: [U], resource: [U] };', policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: U::"u", resource: U::"u") entities(G::"a": { } in [G::"a"]) Action::"a"::request(requestId: "r0")'] },
  { name: 'entities: a chain of parents without a cycle', schema: 'entity G in [G]; entity U in [G]; action a appliesTo { principal: [U], resource: [U] };', policies: 'permit (principal in G::"c", action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: U::"u", resource: U::"u") entities(U::"u": { } in [G::"a"], G::"a": { } in [G::"b"], G::"b": { } in [G::"c"]) Action::"a"::request(requestId: "r0")'] },
  { name: 'entities: a parent allowed only through another type', schema: 'entity Org; entity G in [Org]; entity U in [G]; action a appliesTo { principal: [U], resource: [U] };', policies: 'permit (principal, action, resource);', eventSchema: NO_CALLER,
    trace: ['@0 scope(principal: U::"u", resource: U::"u") entities(U::"u": { } in [Org::"o"]) Action::"a"::request(requestId: "r0")'] },
  entity('two entities, the second not conforming', 'App::User::"alice": { team: "eng" }, App::User::"bob": { level: "high" }'),
  // 7. FailClosed-Temporal, and the specification's `missingScopeEntity`: a leaf reads an attribute of an entity the event may not supply.
  ...[['supplied', 'App::Strict::"s": { must: "d" }'], ['not supplied', '']].map(([which, entities]): Case => ({
    name: `temporal: a leaf reads a required attribute of a principal that is ${which}`, schema: APP,
    policies: `permit (principal, action, resource);
forbid (principal is App::Strict, action == App::Action::"Write", resource)
when temporal { !(formerly within 1h App::Action::"Read"::request{ input.document: principal.must }) };`,
    trace: [request({ principal: 'App::Strict::"s"', entities: entities! }), request({ ts: 10, action: 'Write', principal: 'App::Strict::"s"', entities: entities! })],
  })),
];

// ---------------------------------------------------------------- name resolution in a schema

/** One decision, allowed only if the schema's names resolve as Cedar resolves them. */
const resolves = (name: string, schema: string, event: string, policies = 'permit (principal, action, resource);', eventSchema = NO_CALLER): Case =>
  ({ name: `names: ${name}`, schema, policies, eventSchema, trace: [event] });

const NAMES: Case[] = [
  // The two reproducers of the bug this file was first written for.
  { name: 'names: appliesTo in a namespace names top-level entity types',
    schema: 'entity User; entity Gateway; namespace Ops { action "Read" appliesTo { principal: [User], resource: [Gateway], context: { input: { doc: String } } }; }',
    policies: 'permit (principal, action == Ops::Action::"Read", resource) when { context.input.doc == "a" };',
    trace: ['@10 scope(principal: User::"alice", resource: Gateway::"gw1") request_context(input: { doc: "a" }) Ops::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: User::"alice", callerResource: Gateway::"gw1", requestId: "u1")'] },
  { name: 'names: an event refused for its types would hide a forbid',
    schema: `entity User; entity Gateway;
      action "Write" appliesTo { principal: [User], resource: [Gateway], context: { input: { doc: String } } };
      namespace Ops { action "Read" appliesTo { principal: [User], resource: [Gateway], context: { input: { doc: String } } }; }`,
    policies: 'permit (principal, action, resource);\nforbid (principal, action == Action::"Write", resource) when temporal { formerly within 1h Ops::Action::"Read"::request{} };',
    trace: [
      '@10 scope(principal: User::"alice", resource: Gateway::"gw1") request_context(input: { doc: "a" }) Ops::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: User::"alice", callerResource: Gateway::"gw1", requestId: "u1")',
      '@20 scope(principal: User::"alice", resource: Gateway::"gw1") request_context(input: { doc: "a" }) Action::"Write"::request(input: { doc: "a" }, callerPrincipal: User::"alice", callerResource: Gateway::"gw1", requestId: "u2")',
    ] },
  resolves('an action parent written Action::"x" in a namespace is the top-level action',
    'entity U; action "ops"; namespace N { action "Read" in [Action::"ops"] appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: U::"u", resource: U::"u") N::Action::"Read"::request(requestId: "r")', 'permit (principal, action in Action::"ops", resource);'),
  resolves('an action parent written Action::"x" is the namespace\'s own action when it has one',
    'entity U; namespace N { action "ops"; action "Read" in [Action::"ops"] appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: U::"u", resource: U::"u") N::Action::"Read"::request(requestId: "r")', 'permit (principal, action in N::Action::"ops", resource);'),
  resolves('a bare action parent is an action of the same namespace',
    'entity U; namespace N { action ops; action "Read" in [ops] appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: U::"u", resource: U::"u") N::Action::"Read"::request(requestId: "r")', 'permit (principal, action in N::Action::"ops", resource);'),
  resolves('appliesTo prefers the namespace\'s own entity type',
    'namespace N { entity U; action a appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") N::Action::"a"::request(requestId: "r")'),
  resolves('appliesTo does not admit the top-level type when the name is the namespace\'s own',
    'entity V; namespace N { entity U; action a appliesTo { principal: [U], resource: [U, V] }; }',
    '@0 scope(principal: U::"u", resource: V::"v") N::Action::"a"::request(requestId: "r")'),
  resolves('a context attribute type falls back to the top-level entity type',
    'entity U; namespace N { action a appliesTo { principal: [U], resource: [U], context: { who: U } }; }',
    '@0 scope(principal: U::"u", resource: U::"u") request_context(who: U::"x") N::Action::"a"::request(requestId: "r")'),
  resolves('a context attribute of a top-level entity type is not the namespace-qualified one',
    'entity U; namespace N { action a appliesTo { principal: [U], resource: [U], context: { who: U } }; }',
    '@0 scope(principal: U::"u", resource: U::"u") request_context(who: N::U::"x") N::Action::"a"::request(requestId: "r")'),
  resolves('a context attribute type falls back to the top-level common type',
    'type Name = String; entity U; namespace N { action a appliesTo { principal: [U], resource: [U], context: { name: Name } }; }',
    '@0 scope(principal: U::"u", resource: U::"u") request_context(name: "x") N::Action::"a"::request(requestId: "r")'),
  resolves('in a type position a common type comes before an entity type of the same name',
    'namespace N { type T = Long; entity T; entity U; action a appliesTo { principal: [U], resource: [U], context: { t: T } }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") request_context(t: 1) N::Action::"a"::request(requestId: "r")'),
  resolves('and the entity type of that name is then not a value of it',
    'namespace N { type T = Long; entity T; entity U; action a appliesTo { principal: [U], resource: [U], context: { t: T } }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") request_context(t: N::T::"x") N::Action::"a"::request(requestId: "r")'),
  resolves('in appliesTo the same name is the entity type',
    'namespace N { type T = Long; entity T; action a appliesTo { principal: [T], resource: [T] }; }',
    '@0 scope(principal: N::T::"u", resource: N::T::"u") N::Action::"a"::request(requestId: "r")'),
  resolves('an entity type may be named like a built-in type, and the name then means the entity type',
    'namespace N { entity ipaddr; entity U; action a appliesTo { principal: [U], resource: [U], context: { at: ipaddr } }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") request_context(at: N::ipaddr::"x") N::Action::"a"::request(requestId: "r")'),
  { ...resolves('where the built-in of that name is then not accepted',
    'namespace N { entity ipaddr; entity U; action a appliesTo { principal: [U], resource: [U], context: { at: ipaddr } }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") request_context(at: ip("10.0.0.1")) N::Action::"a"::request(requestId: "r")'),
    differsByDesign: {
      output: '@0 (time point 0): DENY\n    error: nonconforming request: the context of `N::Action::"a"`: `at` is an ipaddr, but its declared type is `N::ipaddr`',
      why: 'Same denial and same check. The reference quotes an extension value as written (`ip("10.0.0.1")`); values here do not keep their source text, so the message names the type.',
    } },
  resolves('__cedar::ipaddr is the built-in whatever the namespace declares',
    'namespace N { entity ipaddr; entity U; action a appliesTo { principal: [U], resource: [U], context: { at: __cedar::ipaddr } }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") request_context(at: ip("10.0.0.1")) N::Action::"a"::request(requestId: "r")'),
  resolves('an entity shape may not be a common type name: Cedar\'s grammar wants a record there',
    'type Shape = { team: String }; entity U = Shape; action a appliesTo { principal: [U], resource: [U] };',
    '@0 scope(principal: U::"u", resource: U::"u") entities(U::"u": { team: "eng" }) Action::"a"::request(requestId: "r")', 'permit (principal, action, resource) when { principal.team == "eng" };'),
  resolves('an entity parent in a namespace falls back to the top-level type',
    'entity Team; namespace N { entity U in [Team]; action a appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") entities(N::U::"u": { } in [Team::"t"]) N::Action::"a"::request(requestId: "r")', 'permit (principal in Team::"t", action, resource);'),
  resolves('and is not then the namespace-qualified type',
    'entity Team; namespace N { entity U in [Team]; action a appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") entities(N::U::"u": { } in [N::Team::"t"]) N::Action::"a"::request(requestId: "r")'),
  resolves('an entity attribute type falls back to the top-level entity type',
    'entity Team; namespace N { entity U = { team: Team }; action a appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") entities(N::U::"u": { team: Team::"t" }) N::Action::"a"::request(requestId: "r")', 'permit (principal, action, resource) when { principal.team == Team::"t" };'),
  resolves('a common type refers to types of its own namespace, wherever it is used',
    'namespace A { entity T; type Ref = { t: T }; } namespace B { entity T; entity U; action a appliesTo { principal: [U], resource: [U], context: { r: A::Ref } }; }',
    '@0 scope(principal: B::U::"u", resource: B::U::"u") request_context(r: { t: A::T::"x" }) B::Action::"a"::request(requestId: "r")'),
  resolves('and not to the types of the namespace that uses it',
    'namespace A { entity T; type Ref = { t: T }; } namespace B { entity T; entity U; action a appliesTo { principal: [U], resource: [U], context: { r: A::Ref } }; }',
    '@0 scope(principal: B::U::"u", resource: B::U::"u") request_context(r: { t: B::T::"x" }) B::Action::"a"::request(requestId: "r")'),
  resolves('a context declared by a common type',
    'namespace N { type Ctx = { input: { doc: String } }; entity U; action a appliesTo { principal: [U], resource: [U], context: Ctx }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") request_context(input: { doc: "d" }) N::Action::"a"::request(input: { doc: "d" }, requestId: "r")'),
  resolves('the event signature of an action whose context is a common type',
    'namespace N { type Ctx = { input: { doc: String } }; entity U; action a appliesTo { principal: [U], resource: [U], context: Ctx }; }',
    '@0 scope(principal: N::U::"u", resource: N::U::"u") request_context(input: { doc: "d" }) N::Action::"a"::request(input: { doc: 5 }, requestId: "r")'),
  resolves('the caller type of an action that names a top-level entity type',
    'entity U; namespace N { action a appliesTo { principal: [U], resource: [U] }; }',
    '@0 scope(principal: U::"u", resource: U::"u") N::Action::"a"::request(callerPrincipal: U::"u", callerResource: U::"u", requestId: "r")', 'permit (principal, action, resource);',
    'decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }'),
  resolves('an enum entity type named from another namespace',
    'namespace A { entity Color enum ["red"]; } namespace B { entity U; action a appliesTo { principal: [U], resource: [U], context: { c: A::Color } }; }',
    '@0 scope(principal: B::U::"u", resource: B::U::"u") request_context(c: A::Color::"blue") B::Action::"a"::request(requestId: "r")'),
];

// ---------------------------------------------------------------- time, and history that was refused

const TIMED = `namespace App { entity User; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { document?: String } } };
 action "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { document?: String } } };
}`;
/** Rule 1 denies a Write once a Read response is in history. */
const AFTER_READ = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource)
when temporal { formerly within 1h App::Action::"Read"::response{} };`;
const at = (ts: number, action: string, kind: string, who = 'alice') => `@${ts} scope(principal: App::User::"${who}", resource: App::Doc::"d1") ${kind === 'request' ? 'request_context(input: { }) ' : ''}App::Action::"${action}"::${kind}(input: { }, callerPrincipal: App::User::"${who}", callerResource: App::Doc::"d1", requestId: "r", sessionId: "s")`;
const timed = (what: string, trace: string[], differsByDesign?: Case['differsByDesign']): Case =>
  ({ name: `time: ${what}`, schema: TIMED, policies: AFTER_READ, trace, ...(differsByDesign ? { differsByDesign } : {}) });
const GAP = 'The reference\'s `replay` takes the out-of-order response into history, and the `forbid` fires. Here the response is refused (a key\'s time does not run backwards) and leaves a gap on its key, and the request is denied for the gap: the same verdict for another reason. With `onHistoryGap: \'report\'` the request would be allowed.';
const TIME: Case[] = [
  timed('a response stamped one second behind its own key\'s last event', [at(10, 'Read', 'request'), at(9, 'Read', 'response'), at(11, 'Write', 'request')], {
    output: '@10 (time point 0): ALLOW  [rules: 0]\n@11 (time point 1): DENY\n    error: the history of this partition key has a gap: a history event was refused at 11 (timestamp went backwards); decisions on the key are denied until the gap is acknowledged (acknowledgeGap)',
    why: GAP,
  }),
  timed('a response stamped behind another key\'s event only', [at(10, 'Read', 'request', 'bob'), at(9, 'Read', 'response'), at(11, 'Write', 'request')]),
  timed('another key stamped two seconds ahead', [at(10, 'Read', 'request'), at(12, 'Read', 'request', 'mallory'), at(11, 'Read', 'response'), at(13, 'Write', 'request')]),
  timed('another key stamped a year ahead', [at(10 + 365 * 86400, 'Read', 'request', 'mallory'), at(11, 'Read', 'response'), at(13, 'Write', 'request')]),
  timed('the window boundary', [at(0, 'Read', 'response'), at(3600, 'Write', 'request'), at(3601, 'Write', 'request')]),
];

// ---------------------------------------------------------------- a key whose own timestamps go backwards

const ORDERED = `namespace App { entity User; entity Doc;
 type In = { doc: String, n: Long };
 action "Read", "Write", "Pay" appliesTo { principal: [User], resource: [Doc], context: { input: In } };
}`;
const LOGGED = 'requestId: String, sessionId: String,';
const eventKinds = (request: string, others = request): string =>
  `decision event <A>::request {\n    ...inputs(A),\n    ${request}\n}\nevent <A>::response {\n    ...inputs(A), ...outputs(A),\n    ${others}\n}\nevent <A>::error {\n    ...inputs(A),\n    ${others}\n}\n`;
/** How the events are pinned. The first four make the pin the partition key; the last two leave one history for all. */
const PIN_LAYOUTS: [name: string, eventSchema: string | undefined][] = [
  ['principal pin', undefined],
  ['resource pin', eventKinds(`callerPrincipal: principalType(A), pin callerResource: resourceType(A) = resource, ${LOGGED}`)],
  ['principal and resource pins', eventKinds(`pin callerPrincipal: principalType(A) = principal, pin callerResource: resourceType(A) = resource, ${LOGGED}`)],
  ['context pin', eventKinds('callerPrincipal: principalType(A), callerResource: resourceType(A), pin sessionId: String = context.input.doc, requestId: String,')],
  ['no pin', eventKinds(`callerPrincipal: principalType(A), callerResource: resourceType(A), ${LOGGED}`)],
  ['principal pin on requests only', eventKinds(`pin callerPrincipal: principalType(A) = principal, callerResource: resourceType(A), ${LOGGED}`, `callerPrincipal: principalType(A), callerResource: resourceType(A), ${LOGGED}`)],
];
const FORBID_WRITE = (condition: string): string => `forbid (principal, action == App::Action::"Write", resource) when temporal { ${condition} };`;
const OVER_HISTORY: [name: string, policies: string][] = [
  ['previous', `permit (principal, action, resource);\n${FORBID_WRITE('previous within 5s App::Action::"Read"::request{ }')}`],
  ['since', `permit (principal, action, resource);\n${FORBID_WRITE('App::Action::"Write"::request{ } since within 5s App::Action::"Read"::request{ }')}\n${FORBID_WRITE('!App::Action::"Pay"::request{ } since within 5s App::Action::"Read"::request{ }')}`],
  ['formerly', `permit (principal, action, resource);\n${FORBID_WRITE('formerly within 5s App::Action::"Read"::request{ }')}`],
];
const did = (ts: number, action: string, who = 'bob', doc = 'd1'): string =>
  `@${ts} scope(principal: App::User::"${who}", resource: App::Doc::"${doc}") request_context(input: { doc: "a", n: 1 }) App::Action::"${action}"::request(input: { doc: "a", n: 1 }, callerPrincipal: App::User::"${who}", callerResource: App::Doc::"${doc}", requestId: "r", sessionId: "a")`;
const ORDERS: [name: string, trace: string[]][] = [
  ['Read @36, Pay @41, Write @40', [did(36, 'Read'), did(41, 'Pay'), did(40, 'Write')]],
  ['Read @36, Pay @1000, Write @40', [did(36, 'Read'), did(1000, 'Pay'), did(40, 'Write')]],
  ['Read @36, Pay @0, Write @40', [did(36, 'Read'), did(0, 'Pay'), did(40, 'Write')]],
  ['Read @36, Write @40, Write @38', [did(36, 'Read'), did(40, 'Write'), did(38, 'Write')]],
  ['Read @50, Write @40', [did(50, 'Read'), did(40, 'Write')]],
  ['in order, Read @36, Pay @39, Write @40', [did(36, 'Read'), did(39, 'Pay'), did(40, 'Write')]],
  ['in order, Read @36, Write @38, Write @40', [did(36, 'Read'), did(38, 'Write'), did(40, 'Write')]],
  ['another principal between, Read @36, alice Pay @41, Write @40', [did(36, 'Read'), did(41, 'Pay', 'alice'), did(40, 'Write')]],
  ['another principal between, Read @36, alice Pay @0, Write @40', [did(36, 'Read'), did(0, 'Pay', 'alice'), did(40, 'Write')]],
  ['another resource between, Read @36, Pay on d2 @0, Write @40', [did(36, 'Read'), did(0, 'Pay', 'bob', 'd2'), did(40, 'Write')]],
];
const UNORDERED_KEY = 'policy 1: the timestamps of this partition key go backwards, and `previous` and `since` have no defined meaning over such a history';
const POSITIONAL = 'A trace like this is outside the reference\'s contract: its live authorizer refuses a timestamp that goes backwards, as this engine does by default, and its replay and its partitioned mode read `previous` and `since` over it differently. This engine denies the decision instead of choosing one (README, "Time is per partition key, and never runs backwards on a key").';
/**
 * The cases of the group that differ (52 of the 180), with what this engine decides at each decision
 * (`A0`: allowed by rule 0; `D1`: denied by rule 1; `U1`: denied because rule 1 asks for the order of
 * a key's events and the key's timestamps go backwards).
 */
const POSITIONAL_VERDICTS: Record<string, string> = {
  'previous, principal pin: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'previous, principal pin: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'previous, principal pin: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'previous, principal pin: Read @36, Write @40, Write @38': 'A0 D1 U1',
  'previous, principal pin: Read @50, Write @40': 'A0 U1',
  'previous, principal pin: another resource between, Read @36, Pay on d2 @0, Write @40': 'A0 A0 U1',
  'previous, resource pin: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'previous, resource pin: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'previous, resource pin: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'previous, resource pin: Read @36, Write @40, Write @38': 'A0 D1 U1',
  'previous, resource pin: Read @50, Write @40': 'A0 U1',
  'previous, resource pin: another principal between, Read @36, alice Pay @41, Write @40': 'A0 A0 U1',
  'previous, resource pin: another principal between, Read @36, alice Pay @0, Write @40': 'A0 A0 U1',
  'previous, principal and resource pins: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'previous, principal and resource pins: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'previous, principal and resource pins: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'previous, principal and resource pins: Read @36, Write @40, Write @38': 'A0 D1 U1',
  'previous, principal and resource pins: Read @50, Write @40': 'A0 U1',
  'previous, context pin: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'previous, context pin: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'previous, context pin: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'previous, context pin: Read @36, Write @40, Write @38': 'A0 D1 U1',
  'previous, context pin: Read @50, Write @40': 'A0 U1',
  'previous, context pin: another principal between, Read @36, alice Pay @41, Write @40': 'A0 A0 U1',
  'previous, context pin: another principal between, Read @36, alice Pay @0, Write @40': 'A0 A0 U1',
  'previous, context pin: another resource between, Read @36, Pay on d2 @0, Write @40': 'A0 A0 U1',
  'since, principal pin: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'since, principal pin: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'since, principal pin: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'since, principal pin: Read @36, Write @40, Write @38': 'A0 D1+2 U1',
  'since, principal pin: Read @50, Write @40': 'A0 U1',
  'since, principal pin: another resource between, Read @36, Pay on d2 @0, Write @40': 'A0 A0 U1',
  'since, resource pin: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'since, resource pin: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'since, resource pin: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'since, resource pin: Read @36, Write @40, Write @38': 'A0 D1+2 U1',
  'since, resource pin: Read @50, Write @40': 'A0 U1',
  'since, resource pin: another principal between, Read @36, alice Pay @41, Write @40': 'A0 A0 U1',
  'since, resource pin: another principal between, Read @36, alice Pay @0, Write @40': 'A0 A0 U1',
  'since, principal and resource pins: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'since, principal and resource pins: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'since, principal and resource pins: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'since, principal and resource pins: Read @36, Write @40, Write @38': 'A0 D1+2 U1',
  'since, principal and resource pins: Read @50, Write @40': 'A0 U1',
  'since, context pin: Read @36, Pay @41, Write @40': 'A0 A0 U1',
  'since, context pin: Read @36, Pay @1000, Write @40': 'A0 A0 U1',
  'since, context pin: Read @36, Pay @0, Write @40': 'A0 A0 U1',
  'since, context pin: Read @36, Write @40, Write @38': 'A0 D1+2 U1',
  'since, context pin: Read @50, Write @40': 'A0 U1',
  'since, context pin: another principal between, Read @36, alice Pay @41, Write @40': 'A0 A0 U1',
  'since, context pin: another principal between, Read @36, alice Pay @0, Write @40': 'A0 A0 U1',
  'since, context pin: another resource between, Read @36, Pay on d2 @0, Write @40': 'A0 A0 U1',
};
const verdictLines = (trace: string[], verdicts: string): string => verdicts.split(' ').map((v, i) => {
  const at = `${trace[i]!.split(' ')[0]} (time point ${i})`;
  return v[0] === 'U' ? `${at}: DENY\n    error: ${UNORDERED_KEY}` : `${at}: ${v[0] === 'A' ? 'ALLOW' : 'DENY'}  [rules: ${v.slice(1).split('+').join(', ')}]`;
}).join('\n');
const UNORDERED: Case[] = OVER_HISTORY.flatMap(([operator, policies]) => PIN_LAYOUTS.flatMap(([layout, eventSchema]) => ORDERS.map(([order, trace]): Case => {
  const name = `${operator}, ${layout}: ${order}`;
  const verdicts = POSITIONAL_VERDICTS[name];
  return {
    name: `unordered: ${name}`, schema: ORDERED, policies, trace, options: { monotonicTime: false },
    ...(eventSchema === undefined ? {} : { eventSchema }),
    ...(verdicts === undefined ? {} : { differsByDesign: { output: verdictLines(trace, verdicts), why: POSITIONAL } }),
  };
})));

// ---------------------------------------------------------------- how a trace line is read

const SPELL = `namespace App { entity User; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s?: String, n?: Long, d?: decimal, b?: Bool, set?: Set<Long> } } };
}`;
/** One permit per observable property: the rules of the decision show how the value was read. */
const SPELL_POLICIES = `permit (principal, action, resource) when { context.input has s && context.input.s == "A" };
permit (principal, action, resource) when { context.input has n && context.input.n > 5 };
permit (principal, action, resource) when { context.input has n && context.input.n < 0 };
permit (principal, action, resource) when { context.input has d && context.input.d.greaterThan(decimal("1.0")) };
permit (principal, action, resource) when { context.input has s };
permit (principal, action, resource) when { context.input has n };
permit (principal, action, resource) when { context.input has set && context.input.set.contains(5) };
permit (principal == App::User::"A", action, resource);`;
const line = (input: string, who = '"alice"', pre = '', post = '') => `@5${pre} scope(principal: App::User::${who}, resource: App::Doc::"d1") request_context(input: ${input}) App::Action::"Read"::request(input: ${input}, callerPrincipal: App::User::${who}, callerResource: App::Doc::"d1", requestId: "r")${post}`;
/** Spellings of one trace line, each read by the reference's trace reader (`log_parse.rs`) and by `parseTraceLine`. */
const SPELLINGS: [string, string][] = [
  ['s "A"', line('{ s: "A" }')],
  ['s "\\x41"', line('{ s: "\\x41" }')],
  ['s "\\u{41}"', line('{ s: "\\u{41}" }')],
  ['s "\\u{0_041}"', line('{ s: "\\u{0_041}" }')],
  ['s "\\u0041"', line('{ s: "\\u0041" }')],
  ['s "\\101"', line('{ s: "\\101" }')],
  ["s 'A'", line("{ s: 'A' }")],
  ['s "A" with \\\' escape', line(`{ s: "\\'" }`)],
  ['s "\\*"', line('{ s: "\\*" }')],
  ['s "\\a"', line('{ s: "\\a" }')],
  ['s "\\xff"', line('{ s: "\\xff" }')],
  ['s raw newline-free tab', line('{ s: "A\tB" }')],
  ['s 2^63 bare int', line('{ s: 9223372036854775808 }')],
  ['n 2^63', line('{ n: 9223372036854775808 }')],
  ['n 2^63-1', line('{ n: 9223372036854775807 }')],
  ['n -2^63', line('{ n: -9223372036854775808 }')],
  ['n -2^63-1', line('{ n: -9223372036854775809 }')],
  ['n 007', line('{ n: 007 }')],
  ['n - 7 (space)', line('{ n: - 7 }')],
  ['n --7', line('{ n: --7 }')],
  ['n +7', line('{ n: +7 }')],
  ['n 7 with comment after', line('{ n: 7 // x\n }')],
  ['n 1_000', line('{ n: 1_000 }')],
  ['n 1e3', line('{ n: 1e3 }')],
  ['n 0x10', line('{ n: 0x10 }')],
  ['n 7.0', line('{ n: 7.0 }')],
  ['d 1.5', line('{ d: 1.5 }')],
  ['d -1.5', line('{ d: -1.5 }')],
  ['d - -1.5', line('{ d: --1.5 }')],
  ['d decimal("1.5")', line('{ d: decimal("1.5") }')],
  ['d 1.50000', line('{ d: 1.50000 }')],
  ['d 1 . 5', line('{ d: 1 . 5 }')],
  ['d 1.5.5', line('{ d: 1.5.5 }')],
  ['d 922337203685477.5808', line('{ d: 922337203685477.5808 }')],
  ['b True', line('{ b: True }')],
  ['set [5,]', line('{ set: [5,] }')],
  ['set [,5]', line('{ set: [,5] }')],
  ['set [5 5]', line('{ set: [5 5] }')],
  ['trailing comma record', line('{ n: 7, }')],
  ['string key', line('{ "n": 7 }')],
  ['key true', line('{ true: 7 }')],
  ['NBSP between tokens', line('{ n:\u00a07 }')],
  ['BOM inside', line('{ n: \uFEFF7 }')],
  ['comment tail', line('{ n: 7 }', '"alice"', '', ' // tail')],
  ['text after', line('{ n: 7 }', '"alice"', '', ' x')],
  ['principal "\\x41"', line('{ }', '"\\x41"')],
  ['principal id unicode escape', line('{ }', '"\\u{41}"')],
  ['two spaces after ts', line('{ n: 7 }', '"alice"', ' ')],
  ['tab after ts', line('{ n: 7 }', '"alice"', '\t')],
  ['ts negative', line('{ n: 7 }').replace('@5', '@-5')],
  ['ts +5', line('{ n: 7 }').replace('@5', '@+5')],
  ['ts 5.5', line('{ n: 7 }').replace('@5', '@5.5')],
  ['ts 2^53', line('{ n: 7 }').replace('@5', '@9007199254740992')],
  ['ts 2^63', line('{ n: 7 }').replace('@5', '@9223372036854775808')],
  ['ts 2^53+1', line('{ n: 7 }').replace('@5', '@9007199254740993')],
  ['ts 05', line('{ n: 7 }').replace('@5', '@05')],
  ['leading space', ' ' + line('{ n: 7 }')],
  ['CR at end', line('{ n: 7 }') + '\r'],
  ['lowercase type keyword in entity id', line('{ }', '"alice"').replace('App::Doc::"d1")', 'App::Doc::"d1",)')],
];
const BIG_TS = 'The reference keeps a timestamp as a 64-bit integer. Here it is a JavaScript number, exact up to 2^53 - 1 seconds (some 285 million years); a timestamp beyond that is not an integer the engine can order exactly, and the event is refused.';
const SPELLED: Case[] = SPELLINGS.map(([what, text]) => ({
  name: `trace: ${what}`, schema: SPELL, policies: SPELL_POLICIES, trace: [text],
  ...(what === 'ts 2^53' || what === 'ts 2^53+1'
    ? { differsByDesign: { output: '@9007199254740992 (time point 0): DENY\n    error: nonconforming decision event: timestamp is not an integer', why: BIG_TS } }
    : {}),
}));

// ---------------------------------------------------------------- text that is not a value Cedar accepts

const UNREAD = `namespace App { entity Team; entity User in [Team] = { score?: decimal, ip?: ipaddr, name?: String, nest?: { d?: decimal }, ds?: Set<decimal> } tags decimal; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { d?: decimal, a?: ipaddr, t?: datetime, u?: duration, s?: String, n?: Long, ds?: Set<decimal>, r?: { d?: decimal } } } };
 action "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { d?: decimal } } };
}`;
/** Rule 1 denies a Write once a Read request is in history, rule 2 once a Read response is: the Write shows whether the event before it was recorded. */
const UNREAD_POLICIES = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };
forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::response{} };`;
const read = (context: string, logged = '{ }', entities = '', kind = 'request') =>
  `@0 scope(principal: App::User::"alice", resource: App::Doc::"d1") ${entities ? `entities(${entities}) ` : ''}request_context(input: ${context}) App::Action::"Read"::${kind}(input: ${logged}, callerPrincipal: App::User::"alice", callerResource: App::Doc::"d1", requestId: "r0")`;
const thenWrite = '@10 scope(principal: App::User::"alice", resource: App::Doc::"d1") request_context(input: { }) App::Action::"Write"::request(input: { }, callerPrincipal: App::User::"alice", callerResource: App::Doc::"d1", requestId: "r10")';
const alice = (attrs: string, who = 'App::User::"alice"') => `${who}: ${attrs}`;
const unreadable = (what: string, first: string, differsByDesign?: Case['differsByDesign']): Case =>
  ({ name: `unreadable: ${what}`, schema: UNREAD, policies: UNREAD_POLICIES, trace: [first, thenWrite], ...(differsByDesign ? { differsByDesign } : {}) });
/**
 * Where the text is decides what happens. In a logged field the event does
 * not conform and is not recorded; in the request context or in entity data
 * the request is denied and recorded, so the Write after it is denied by
 * rule 1. A history-only event is recorded with whatever context it carries.
 */
const UNREADABLE: Case[] = [
  unreadable('control, a decimal Cedar accepts', read('{ d: 1.5 }', '{ d: 1.5 }')),
  unreadable('context only, d 1.50000', read('{ d: 1.50000 }')),
  unreadable('context only, d decimal("x")', read('{ d: decimal("x") }')),
  unreadable('context only, d beyond the range of a decimal', read('{ d: 922337203685477.5808 }')),
  unreadable('context only, a ip("999.0.0.1")', read('{ a: ip("999.0.0.1") }')),
  unreadable('context only, t datetime("yesterday")', read('{ t: datetime("yesterday") }')),
  unreadable('context only, u duration("x")', read('{ u: duration("x") }')),
  unreadable('context only, in a set', read('{ ds: [1.5, 1.50000] }')),
  unreadable('context only, in a nested record', read('{ r: { d: 1.50000 } }')),
  unreadable('context only, where a String is declared', read('{ s: 1.50000 }')),
  unreadable('context only, an ip where a Long is declared', read('{ n: ip("999.0.0.1") }')),
  unreadable('context only, in an attribute the action does not declare', read('{ zzz: 1.50000 }')),
  unreadable('logged only', read('{ }', '{ d: 1.50000 }')),
  unreadable('logged and context', read('{ d: 1.50000 }', '{ d: 1.50000 }')),
  unreadable('entity attribute, score 1.50000', read('{ }', '{ }', alice('{ score: 1.50000 }'))),
  unreadable('entity attribute, score decimal("x")', read('{ }', '{ }', alice('{ score: decimal("x") }'))),
  unreadable('entity attribute, score beyond the range of a decimal', read('{ }', '{ }', alice('{ score: 922337203685477.5808 }'))),
  unreadable('entity attribute, ip("999.0.0.1")', read('{ }', '{ }', alice('{ ip: ip("999.0.0.1") }'))),
  unreadable('entity attribute, datetime("yesterday")', read('{ }', '{ }', alice('{ score: datetime("yesterday") }'))),
  unreadable('entity attribute, duration("x")', read('{ }', '{ }', alice('{ score: duration("x") }'))),
  unreadable('entity attribute, where a String is declared', read('{ }', '{ }', alice('{ name: 1.50000 }'))),
  unreadable('entity attribute, in a nested record', read('{ }', '{ }', alice('{ nest: { d: 1.50000 } }'))),
  unreadable('entity attribute, in a set', read('{ }', '{ }', alice('{ ds: [1.50000] }'))),
  unreadable('entity attribute the type does not declare', read('{ }', '{ }', alice('{ zzz: 1.50000 }'))),
  unreadable('entity attribute of an entity the request does not name', read('{ }', '{ }', alice('{ score: 1.50000 }', 'App::User::"bob"'))),
  unreadable('entity attribute of an entity of no declared type', read('{ }', '{ }', alice('{ score: 1.50000 }', 'App::Nope::"x"'))),
  unreadable('context and entity attribute: the context is reported', read('{ d: 1.50000 }', '{ }', alice('{ score: 1.50000 }'))),
  unreadable('a response with unreadable context is history all the same', read('{ d: 1.50000 }', '{ }', '', 'response')),
  unreadable('a response with an unreadable entity attribute is history all the same', read('{ }', '{ }', alice('{ score: 1.50000 }'), 'response')),
  unreadable('a response that logs unreadable text is refused', read('{ }', '{ d: 1.50000 }', '', 'response'), {
    output: '@10 (time point 0): DENY\n    error: the history of this partition key has a gap: a history event was refused at 0 (the text `1.50000` is not a `decimal` Cedar accepts); decisions on the key are denied until the gap is acknowledged (acknowledgeGap)',
    why: 'The reference refuses the response (`REJECTED, not ingested`) and allows the Write after it. Here the refused response leaves a gap on its key and the Write is denied for the gap. With `onHistoryGap: \'report\'` the Write would be allowed, as in the reference.',
  }),
];

// ---------------------------------------------------------------- spellings the validator audit made loadable

/**
 * Ways of writing a policy that the reference reads and this package used to
 * refuse or read differently (docs/validator-audit.md). Each now loads; these
 * cases check that it also decides as the reference does.
 */
const policySpelled = (name: string, policies: string, trace: string[], more: Partial<Case> = {}): Case => ({ name: `spelling: ${name}`, schema: APP, policies, trace, ...more });
const bob = 'App::User::"bob"';
const POLICY_SPELLINGS: Case[] = [
  policySpelled('a forbid after a comment that a carriage return ends', 'permit (principal, action, resource); // the rest of this line is a comment\rforbid (principal, action == App::Action::"Write", resource);',
    [request(), write()]),
  policySpelled('a temporal condition after a comment that a carriage return ends', `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource) when temporal { // c\r formerly within 1h App::Action::"Read"::request{} };`, [request(), write()]),
  policySpelled('a scope that names no variable', 'permit ();', [request(), write()]),
  policySpelled('a scope that is one comma', 'permit (,);', [request()]),
  policySpelled('a scope in another order, one variable left out', 'permit (resource == App::Doc::"d1", principal is App::User);',
    [request(), request({ ts: 1, resource: 'App::Doc::"d2"' })]),
  policySpelled('a scope with only the action', 'permit (action == App::Action::"Read");', [request(), write()]),
  policySpelled('parenthesized scope operands', 'permit (principal == (App::User::"alice"), action in ([(App::Action::"Read")]), resource in ((App::Doc::"d1")));',
    [request(), request({ ts: 1, principal: bob }), write()]),
  policySpelled('a string continued over a line', 'permit (principal, action == App::Action::"Read", resource) when { context.input.document == "d\\\n       oc" };',
    [request({ context: 'input: { document: "doc" }', input: '{ document: "doc" }' }), request({ ts: 1 })]),
  policySpelled('an annotation with space after the @', '@ id("one")\n@// c\nreason("x")\npermit (principal, action, resource);', [request()]),
  policySpelled('a lone comma for no arguments, and a parenthesized index', `def cedar yes() { true };
permit (principal, action == App::Action::"Read", resource) when { yes(,) && context[("input")].document == "d" };`, [request(), request({ ts: 1, context: 'input: { document: "e" }', input: '{ document: "e" }' })]),
  policySpelled('a macro named after a request variable', `def cedar principal(?x) { ?x == App::User::"alice" };
permit (principal, action, resource) when { principal(principal) };`, [request(), request({ ts: 1, principal: bob })]),
];

// ---------------------------------------------------------------- the types an event schema names

/**
 * A field the event schema declares by name has the type the reference reads
 * its text as (`namedFieldType`, src/schema.ts): a built-in name, else an
 * entity type of the action's namespace or as written, else a type nothing is
 * known of, which every value is an instance of. The validator and the check
 * an event passes before it is recorded must read it alike, or a policy set
 * loads and then every event of it is refused.
 */
const TYPED = (more = '') => `${more}
namespace App {
  type Email = String;
  entity User;
  entity Doc = { owner: User };
  entity Color enum ["red", "green"];
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } };
}`;
const typedSchema = (field: string): string => `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, ${field} }`;
const typedEvent = (ts: number, action: string, extra: string, input = '{ document: "d" }'): string =>
  `@${ts} scope(principal: App::User::"alice", resource: App::Doc::"d1") entities(App::Doc::"d1": { owner: App::User::"alice" }) request_context(input: { document: "d" }) ` +
  `App::Action::"${action}"::request(input: ${input}, callerPrincipal: App::User::"alice", requestId: "r${ts}"${extra ? `, ${extra}` : ''})`;
const after = (predicate: string): string => `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request${predicate} };`;
/** A Read that logs `first`, then a Write that logs `second` (a conforming value) and is denied only if the Read was recorded and matched. */
const typed = (name: string, field: string, first: string, second: string, predicate = '{}', schema = TYPED()): Case =>
  ({ name: `event types: ${name}`, schema, eventSchema: typedSchema(field), policies: after(predicate), trace: [typedEvent(0, 'Read', first), typedEvent(10, 'Write', second)] });
const EVENT_TYPES: Case[] = [
  typed('`Boolean`, a true the rule asks for', 'flag: Boolean', 'flag: true', 'flag: false', '{ flag: true }'),
  typed('`Boolean`, a false the rule does not ask for', 'flag: Boolean', 'flag: false', 'flag: false', '{ flag: true }'),
  typed('`Boolean` holding a Long', 'flag: Boolean', 'flag: 1', 'flag: false'),
  typed('`Boolean` holding a String', 'flag: Boolean', 'flag: "true"', 'flag: false'),
  typed('`Bool` holding a Long', 'flag: Bool', 'flag: 1', 'flag: false'),
  typed('`Boolean` not logged', 'flag: Boolean', '', 'flag: false'),
  typed('an entity type named without its namespace', 'who: User', 'who: App::User::"bob"', 'who: App::User::"bob"', '{ who: App::User::"bob" }'),
  typed('an entity type named without its namespace, another entity', 'who: User', 'who: App::User::"carol"', 'who: App::User::"bob"', '{ who: App::User::"bob" }'),
  typed('an entity type named without its namespace holding an entity of another type', 'who: User', 'who: App::Doc::"d1"', 'who: App::User::"bob"'),
  typed('an entity type named without its namespace holding a String', 'who: User', 'who: "bob"', 'who: App::User::"bob"'),
  typed('an entity type named without its namespace holding an entity of an undeclared type', 'who: User', 'who: User::"bob"', 'who: App::User::"bob"'),
  typed('an entity type named in full', 'who: App::User', 'who: App::User::"bob"', 'who: App::User::"bob"', '{ who: App::User::"bob" }'),
  typed('an entity type named in full holding an entity of another type', 'who: App::User', 'who: App::Doc::"d1"', 'who: App::User::"bob"'),
  typed('an entity type pinned to an attribute of the resource', 'pin who: User = resource.owner', 'who: App::User::"alice"', 'who: App::User::"alice"'),
  typed('a pinned entity type holding an entity of another type', 'pin who: User = resource.owner', 'who: App::Doc::"d1"', 'who: App::User::"alice"'),
  typed('a pinned entity type holding another entity of its type', 'pin who: User = resource.owner', 'who: App::User::"bob"', 'who: App::User::"alice"'),
  typed('an enumerated type named without its namespace, one of its ids', 'c: Color', 'c: App::Color::"red"', 'c: App::Color::"red"', '{ c: App::Color::"red" }'),
  typed('an enumerated type named without its namespace, not one of its ids', 'c: Color', 'c: App::Color::"blue"', 'c: App::Color::"red"'),
  typed('a name only the empty namespace declares', 'g: Group', 'g: Group::"g"', 'g: Group::"g"', '{ g: Group::"g" }', TYPED('entity Group;')),
  typed('a name only the empty namespace declares holding an entity of another type', 'g: Group', 'g: App::User::"bob"', 'g: Group::"g"', '{}', TYPED('entity Group;')),
  typed('a common type is not followed: a String', 'e: Email', 'e: "a@b"', 'e: "a@b"'),
  typed('a common type is not followed: a Long', 'e: Email', 'e: 5', 'e: "a@b"'),
  typed('a type nothing declares holds any value', 'g: Ghost', 'g: 5', 'g: "x"'),
  typed('`__cedar::String` holding a String', 'x: __cedar::String', 'x: "a"', 'x: "a"'),
  typed('`__cedar::String` holding a Long', 'x: __cedar::String', 'x: 5', 'x: "a"'),
  typed('`String` holding a Long', 'x: String', 'x: 5', 'x: "a"'),
  typed('`Long` holding a String', 'n: Long', 'n: "5"', 'n: 5'),
  typed('`decimal` holding a Long', 'd: decimal', 'd: 5', 'd: 1.5'),
  typed('`Decimal` is not a built-in name', 'd: Decimal', 'd: "x"', 'd: 1.5'),
  typed('`datetime` holding a String', 't: datetime', 't: "2024-01-01"', 't: datetime("2024-01-01")'),
  typed('`datetime` holding a datetime', 't: datetime', 't: datetime("2024-01-01")', 't: datetime("2024-01-01")'),
  { name: 'event types: a group named `input` the schema writes out is typed by the context', schema: TYPED(), policies: after('{}'),
    eventSchema: 'decision event <A>::request { input: { document: Long }, callerPrincipal: principalType(A), requestId: String }',
    trace: [typedEvent(0, 'Read', ''), typedEvent(10, 'Write', '')] },
  { name: 'event types: a group named `input` the schema writes out, holding what it wrote', schema: TYPED(), policies: after('{}'),
    eventSchema: 'decision event <A>::request { input: { document: Long }, callerPrincipal: principalType(A), requestId: String }',
    trace: [typedEvent(0, 'Read', '', '{ document: 5 }'), typedEvent(10, 'Write', '')] },
  { name: 'event types: a written-out `input` group without a field the context requires', schema: TYPED(), policies: after('{}'),
    eventSchema: 'decision event <A>::request { input: { other: Long }, callerPrincipal: principalType(A), requestId: String }',
    trace: [typedEvent(0, 'Read', '', '{ other: 5 }'), typedEvent(10, 'Write', '', '{ other: 5 }')] },
  { name: 'event types: a written-out `input` field the context requires, not logged', schema: TYPED(), policies: after('{}'),
    eventSchema: 'decision event <A>::request { input: { document: Long }, callerPrincipal: principalType(A), requestId: String }',
    trace: [typedEvent(0, 'Read', '', '{ }'), typedEvent(10, 'Write', '')] },
  ...([
    ['a nested written-out field is typed by the context', '{ meta: { region: Long } }', '{ meta: { region: "eu" } }'],
    ['a nested written-out field holding what the event schema wrote', '{ meta: { region: Long } }', '{ meta: { region: 5 } }'],
    ['a nested written-out field the context makes optional, not logged', '{ meta: { zip: String } }', '{ meta: { } }'],
    ['a nested written-out field the context makes optional, of the context\'s type', '{ meta: { zip: String } }', '{ meta: { zip: 5 } }'],
    ['a nested written-out field the context makes optional, of the written type', '{ meta: { zip: String } }', '{ meta: { zip: "x" } }'],
    ['a written-out field where the context has a record, holding the record', '{ meta: String }', '{ meta: { region: "eu" } }'],
    ['a written-out field where the context has a record, holding a String', '{ meta: String }', '{ meta: "eu" }'],
    ['a written-out field where the context has a record, holding a record with an attribute too many', '{ meta: String }', '{ meta: { region: "eu", more: 1 } }'],
    ['a written-out `output` group is typed as written when the context has no output', '{ document: Long }', '{ document: 5 }'],
  ] as const).map(([name, group, logged], i): Case => ({
    name: `event types: ${name}`, schema: TYPED().replaceAll('input: { document: String }', 'input: { document: String, meta: { region: String, zip?: Long } }'), policies: after('{}'),
    eventSchema: `decision event <A>::request { ${i === 8 ? 'output' : 'input'}: ${group}, callerPrincipal: principalType(A), requestId: String }`,
    trace: [`@0 scope(principal: App::User::"alice", resource: App::Doc::"d1") request_context(input: { document: "d", meta: { region: "eu" } }) App::Action::"Read"::request(${i === 8 ? 'output' : 'input'}: ${logged}, callerPrincipal: App::User::"alice", requestId: "r0")`,
      `@10 scope(principal: App::User::"alice", resource: App::Doc::"d1") request_context(input: { document: "d", meta: { region: "eu" } }) App::Action::"Write"::request(callerPrincipal: App::User::"alice", requestId: "r10")`],
  })),
  // derive.rs `context_subrecord`: only a record is spread. Found by the differential tests (docs/testing.md).
  ...([
    ['holding the Long the context declares', 'input: 5, '],
    ['holding a record', 'input: { a: 1 }, '],
    ['holding a String, beside an `output` of the wrong type', 'input: "s", output: 5, '],
    ['not logged at all', ''],
    ['not logged, beside an `output`', 'output: "x", '],
  ] as const).map(([name, logged]): Case => ({
    name: `event types: a spread \`input\` that is not a record is no field: ${name}`,
    schema: 'namespace N { entity U; entity R; action "go" appliesTo { principal: U, resource: R, context: { input: Long, output?: String } }; }',
    policies: 'permit (principal, action, resource) when temporal { previous within 1h N::Action::"go"::request{} };',
    eventSchema: 'decision event <A>::request { ...inputs(A), ...outputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }',
    trace: [0, 10].map((ts) => `@${ts} scope(principal: N::U::"u", resource: N::R::"r") request_context(input: 5) N::Action::"go"::request(${logged}callerPrincipal: N::U::"u", callerResource: N::R::"r", requestId: "q${ts}")`),
  })),
];

export const CASES: Case[] = [...FAIL_CLOSED, ...NAMES, ...TIME, ...UNORDERED, ...SPELLED, ...UNREADABLE, ...POLICY_SPELLINGS, ...EVENT_TYPES];

// ---------------------------------------------------------------- running and comparing

/** What the engine prints for a case, in the reference CLI's layout. */
export function ours(c: Case): string {
  const indexed = decided(c, {});
  if (c.options === undefined) return indexed;
  const rescanned = decided(c, { incremental: false });
  return indexed === rescanned ? indexed : `FAILED: the incremental and the rescanning evaluator differ\nincremental:\n${indexed}\nrescanning:\n${rescanned}`;
}
function decided(c: Case, more: { incremental?: boolean }): string {
  const lines: string[] = [];
  let engine: Engine;
  try {
    engine = new Engine({ policies: c.policies, schema: c.schema, ...(c.eventSchema === undefined ? {} : { eventSchema: c.eventSchema }), ...c.options, ...more });
  } catch (e) { return `FAILED: ${(e as Error).message}`; }
  let n = 0;
  let events;
  try { events = parseTrace(c.trace.join('\n')); } catch (e) { return `FAILED: trace: ${(e as Error).message}`; }
  for (const ev of events) {
    const d = engine.process(ev).decision;
    if (!d) continue;
    lines.push(`@${ev.ts} (time point ${n++}): ${d.allowed ? 'ALLOW' : 'DENY'}${d.rules.length ? `  [rules: ${d.rules.join(', ')}]` : ''}`);
    for (const e of d.errors) lines.push(`    error: ${e}`);
  }
  return lines.join('\n');
}

/**
 * What is compared: every decision, the rules that determined it (sorted; the
 * reference lists them in no fixed order), and for a fail-closed decision the
 * check that failed it. The sentence after `nonconforming decision event:` is
 * the reference's own wording of a check this implementation words itself,
 * and is left out. So is the sentence after `error while evaluating ...
 * extension function:`, which in the reference is Cedar's own account of why
 * a text is not a value of an extension type. Every other error is compared
 * in full. A case that does not load on either side is compared as that
 * alone.
 */
export const comparable = (output: string): string => (/(^|\n)FAILED:/.test(output) ? 'FAILED: the policy set, the schema or the trace does not load' : output.split('\n').map((l) => l.trimEnd()
  .replace(/\[rules: ([\d, ]+)\]$/, (_, list: string) => `[rules: ${list.split(', ').map(Number).sort((a, b) => a - b).join(', ')}]`)
  // The reference lists the types an action applies to in no fixed order.
  .replace(/\(it applies to (`[^)]*`)\)$/, (_, list: string) => `(it applies to ${list.split(', ').sort().join(', ')})`)
  .replace(/^(\s+error: entity attribute: in attribute `[^`]*` of .*: error while evaluating `[a-z]+` extension function): .*$/, '$1: (reason)')
  .replace(/^(\s+error: nonconforming decision event): .*$/, '$1: (reason)')).join('\n'));

const FIXTURE = join(import.meta.dirname, 'fixtures/replay-reference.json');
export const recorded = (): { reference: string; outputs: Record<string, string> } => JSON.parse(readFileSync(FIXTURE, 'utf8')) as { reference: string; outputs: Record<string, string> };

function record(binary: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'dogwood-ts-replay-'));
  const outputs: Record<string, string> = {};
  try {
    CASES.forEach((c, i) => {
      const at = join(dir, String(i));
      mkdirSync(at);
      const file = (name: string, text: string) => { writeFileSync(join(at, name), text); return join(at, name); };
      const args = ['replay', '--policy-schema', file('schema.cedarschema', c.schema), '--trace', file('trace.log', `${c.trace.join('\n')}\n`),
        ...(c.eventSchema === undefined ? [] : ['--event-schema', file('event.dwschema', c.eventSchema)]), file('policy.dw', c.policies)];
      let out: string;
      try { out = execFileSync(binary, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
        const failed = e as { stdout?: string; stderr?: string };
        out = `${failed.stdout ?? ''}\nFAILED: ${failed.stderr ?? String(e)}`;
      }
      if (c.name in outputs) throw new Error(`two cases are named "${c.name}"`);
      outputs[c.name] = out.trimEnd();
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
  writeFileSync(FIXTURE, `${JSON.stringify({ reference: version, outputs }, null, 2)}\n`);
  console.log(`recorded ${CASES.length} cases from ${version}`);
}

/** How a case stands against the recording: `same`, `by design` (it differs in exactly the way the case says), or `different`. */
export function compare(c: Case, reference: string | undefined): { verdict: 'same' | 'by design' | 'different'; reference: string; ours: string } {
  const want = comparable(reference ?? '(not recorded)'), mine = comparable(ours(c));
  const verdict = c.differsByDesign === undefined ? (mine === want ? 'same' : 'different')
    : mine === comparable(c.differsByDesign.output) && mine !== want && reference !== undefined ? 'by design' : 'different';
  return { verdict, reference: want, ours: mine };
}

if (process.argv[1]?.endsWith('reference-differential.ts')) {
  if (process.argv.includes('--record')) record(process.env['DOGWOOD_BIN'] ?? (() => { throw new Error('--record needs DOGWOOD_BIN, the path to the reference binary'); })());
  const want = recorded().outputs;
  const count = { same: 0, 'by design': 0, different: 0 };
  const show = process.argv.includes('--all');
  for (const c of CASES) {
    const r = compare(c, want[c.name]);
    count[r.verdict]++;
    if (r.verdict === 'same' && !show) continue;
    console.log(`${{ same: 'same     ', 'by design': 'BY DESIGN', different: 'DIFFERENT' }[r.verdict]} ${c.name}`);
    if (r.verdict === 'by design') console.log(`    ${c.differsByDesign!.why}`);
    const a = r.reference.split('\n'), b = r.ours.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i] || show) console.log(`    reference: ${a[i] ?? ''}\n    ours:      ${b[i] ?? ''}`);
  }
  console.log(`reference differential: ${count.same} of ${CASES.length} cases match the reference, ${count['by design']} differ by design, ${count.different} differ unexpectedly`);
  if (count.different) process.exitCode = 1;
}
