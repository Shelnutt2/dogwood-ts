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

export const CASES: Case[] = [...FAIL_CLOSED, ...NAMES];

// ---------------------------------------------------------------- running and comparing

/** What the engine prints for a case, in the reference CLI's layout. */
export function ours(c: Case): string {
  const lines: string[] = [];
  let engine: Engine;
  try {
    engine = new Engine({ policies: c.policies, schema: c.schema, ...(c.eventSchema === undefined ? {} : { eventSchema: c.eventSchema }) });
  } catch (e) { return `FAILED: ${(e as Error).message}`; }
  let n = 0;
  for (const ev of parseTrace(c.trace.join('\n'))) {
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
 * and is left out; every other error is compared in full. A case that does
 * not load on either side is compared as that alone.
 */
export const comparable = (output: string): string => (/(^|\n)FAILED:/.test(output) ? 'FAILED: the policy set or the schema does not load' : output.split('\n').map((l) => l.trimEnd()
  .replace(/\[rules: ([\d, ]+)\]$/, (_, list: string) => `[rules: ${list.split(', ').map(Number).sort((a, b) => a - b).join(', ')}]`)
  // The reference lists the types an action applies to in no fixed order.
  .replace(/\(it applies to (`[^)]*`)\)$/, (_, list: string) => `(it applies to ${list.split(', ').sort().join(', ')})`)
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
