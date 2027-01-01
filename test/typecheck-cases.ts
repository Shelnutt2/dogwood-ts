/**
 * Hand-written policy sets for the Cedar type checker and the temporal
 * validity rules, grouped by rule family. Each case is
 * `[name, Cedar schema, policies, expected, event schema?, more?]`: `expected`
 * is `null` when the set must load, otherwise a fragment of the diagnostic it
 * must be refused with. Without an event schema the built-in one applies
 * (write `undefined` in that position when only `more` is given).
 *
 * `test/typecheck.test.ts` checks this package against the expectations.
 * `test/validator-parity.ts` runs the same cases through the reference
 * validator, so an expectation here cannot drift from what the reference does:
 * every accept and reject below was confirmed that way.
 */
export type Case = [name: string, schema: string, policies: string, expected: string | null, eventSchema?: string, more?: CaseInputs];
/** What else a case is loaded with: a macro library in place of the built-in one, and provider declarations (the text of a `providers.json`). */
export interface CaseInputs { macros?: string; providers?: string }

const MINIMAL = 'entity U; action a appliesTo { principal: [U], resource: [U] };';

const ACTION_ATTRIBUTE = 'entity U = { a: Action }; action a appliesTo { principal: [U], resource: [U] };';

const APP = `
namespace App {
  type Common = { n: Long, s?: String };
  entity Group;
  entity User in [Group] = { name: String, age?: Long, manager?: User, c: Common, tagsA: Set<String> } tags String;
  entity Doc = { owner: User, size: Long, when: datetime, ip?: ipaddr, price: decimal, ttl: duration };
  entity Color enum ["red", "green"];
  action "view", "edit" appliesTo { principal: [User], resource: [Doc], context: { x: Long, opt?: String, color: Color, rec: { a?: { b?: Long } }, providers?: Long, "a__temporal_0"?: Bool, "__temporal_x": Long } };
  action "admin";
  action "grouped" in ["admin"] appliesTo { principal: [User, Group], resource: [Doc], context: {} };
}`;

const HISTORY = `
namespace App {
  entity Group;
  entity User in [Group] = { name: String, age?: Long };
  entity Doc = { owner: User };
  action "view", "edit" appliesTo { principal: [User], resource: [Doc], context: { x: Long, opt?: String, input: { document: String } } };
}`;

const TWO_PRINCIPALS = 'entity A = { x: Long }; entity B; action a appliesTo { principal: [A, B], resource: [A] };';

/** For the rules of src/temporal-validity.ts: two principal types that differ, optional attributes at every level. */
const VALIDITY = `
namespace App {
  entity Team;
  entity User in [Team] = { team?: String, level?: Long, home?: { city: String, zip?: Long }, name: String };
  entity Strict = { must: String, name: String };
  entity Doc = { owner?: User, title: String };
  action "Read" appliesTo { principal: [User, Strict], resource: [Doc], context: { input: { document: String, n?: Long, deep?: { x: String } } } };
  action "Write" appliesTo { principal: [User, Strict], resource: [Doc], context: { input: { document: String, n?: Long } } };
  action "One" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String, n?: Long } } };
}`;

export const FAMILIES: Record<string, Case[]> = {
  'schema': [
    ['enum ancestor schema', 'entity E enum ["a"]; entity U in [E]; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'the enumerated entity type `E` is an ancestor of `U`; every ancestor of an entity type must be a standard entity type'],
    ['enum ancestor schema no policies', 'entity E enum ["a"]; entity U in [E]; action a appliesTo { principal: [U], resource: [U] };', '', 'the enumerated entity type `E` is an ancestor of `U`; every ancestor of an entity type must be a standard entity type'],
    ['empty schema', '', 'permit (principal, action, resource);', 'unable to find an applicable action given the policy scope constraints'],
    ['no-namespace', 'entity U; action a appliesTo { principal: [U], resource: [U], context: { n: Long } };', 'permit (principal, action == Action::"a", resource) when { context.n > 0 };', null],
    ['schema ok', MINIMAL, 'permit (principal, action, resource);', null],
    ['schema undefined entity in appliesTo', 'entity U; action a appliesTo { principal: [V], resource: [U] };', 'permit (principal, action, resource);', 'failed to resolve type: V'],
    ['schema undefined attr type', 'entity U = { x: Nope }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'failed to resolve type: Nope'],
    ['schema duplicate entity', 'entity U; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'entity type `U` is declared twice'],
    ['schema duplicate action', 'entity U; action a appliesTo { principal: [U], resource: [U] }; action a;', 'permit (principal, action, resource);', 'an action is declared twice'],
    ['schema duplicate attr', 'entity U = { x: Long, x: String }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema undefined parent entity', 'entity U in [V]; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'failed to resolve type: V'],
    ['schema entity cycle', 'entity U in [V]; entity V in [U]; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema action cycle', 'entity U; action a in [b] appliesTo { principal: [U], resource: [U] }; action b in [a];', 'permit (principal, action, resource);', 'cycle in action hierarchy'],
    ['schema action self parent', 'entity U; action a in [a] appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'cycle in action hierarchy'],
    ['schema undefined action parent', 'entity U; action a in [zz] appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'undeclared action Action::"zz" in the `in` list of Action::"a"'],
    ['schema common type cycle', 'type A = B; type B = A; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'cycle in common type references containing `A`'],
    ['schema common type self record', 'type A = { a: A }; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'cycle in common type references containing `A`'],
    ['schema empty principal list', 'entity U; action a appliesTo { principal: [], resource: [U] };', 'permit (principal, action, resource);', 'for action "a", the `principal` list is empty'],
    ['schema missing resource', 'entity U; action a appliesTo { principal: [U] };', 'permit (principal, action, resource);', 'for action "a", `appliesTo` needs both a principal and a resource'],
    ['schema appliesTo empty', 'entity U; action a appliesTo { };', 'permit (principal, action, resource);', `expected 'principal', 'resource' or 'context'`],
    ['schema context not record', 'entity U; action a appliesTo { principal: [U], resource: [U], context: Long };', 'permit (principal, action, resource);', 'the context of action "a" is declared with a type other than a record'],
    ['schema context common type', 'type C = { n: Long }; entity U; action a appliesTo { principal: [U], resource: [U], context: C };', 'permit (principal, action, resource) when { context.n == 1 };', null],
    ['schema context entity type', 'entity U; action a appliesTo { principal: [U], resource: [U], context: U };', 'permit (principal, action, resource);', 'the context of action "a" is declared with a type other than a record'],
    ['schema duplicate namespace', 'namespace A { entity U; action a appliesTo { principal: [U], resource: [U] }; } namespace A { entity V; }', 'permit (principal, action, resource);', 'duplicate namespace `A`'],
    ['schema nested namespace', 'namespace A { namespace B { entity U; } }', 'permit (principal, action, resource);', 'expected a schema declaration'],
    ['schema entity named Action', 'entity Action; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'entity type `Action` may not be named `Action`'],
    ['schema type shadows builtin', 'type Long = String; entity U = { x: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == "s" };', 'this uses a reserved schema keyword: `Long`'],
    ['schema type named Set', 'type Set = String; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'this uses a reserved schema keyword: `Set`'],
    ['schema type named Bool', 'type Bool = String; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'this uses a reserved schema keyword: `Bool`'],
    ['schema type named Entity', 'type Entity = String; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'this uses a reserved schema keyword: `Entity`'],
    ['schema type named ipaddr', 'type ipaddr = String; entity U = { x: ipaddr }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == "s" };', null],
    ['schema __cedar type', 'entity U = { x: __cedar::Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == 1 };', null],
    ['schema __cedar unknown', 'entity U = { x: __cedar::Nope }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'failed to resolve type: __cedar::Nope'],
    ['schema __cedar namespace', 'namespace __cedar { entity U; }', 'permit (principal, action, resource);', `'__cedar' is a reserved identifier`],
    ['schema entity vs common same name', 'type U = Long; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema attr refers entity/common clash', 'type T = Long; entity T; entity U = { x: T }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == 1 };', null],
    ['schema ns resolution prefers local', 'entity U; namespace N { entity U = { a: Long }; entity V = { u: U }; action a appliesTo { principal: [V], resource: [V] }; }', 'permit (principal, action, resource) when { principal.u.a == 1 };', 'definition of `N::U` illegally shadows the existing definition of `U`'],
    ['schema ns falls back to global', 'entity U = { a: Long }; namespace N { entity V = { u: U }; action a appliesTo { principal: [V], resource: [V] }; }', 'permit (principal, action, resource) when { principal.u.a == 1 };', null],
    ['schema qualified action parent', 'namespace N { entity V; action g; action a in [N::Action::"g"] appliesTo { principal: [V], resource: [V] }; }', 'permit (principal, action in N::Action::"g", resource);', null],
    ['schema cross-ns action parent', 'namespace M { action g; } namespace N { entity V; action a in [M::Action::"g"] appliesTo { principal: [V], resource: [V] }; }', 'permit (principal, action in M::Action::"g", resource);', null],
    ['schema enum empty', 'entity E enum []; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'expected a string'],
    ['schema enum dup ids', 'entity E enum ["a", "a"]; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema enum with attrs', 'entity E enum ["a"] = { x: Long }; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', `expected ';'`],
    ['schema enum as principal', 'entity E enum ["a"]; action a appliesTo { principal: [E], resource: [E] };', 'permit (principal == E::"a", action, resource);', null],
    ['schema enum in parent', 'entity G; entity E enum ["a"]; action a appliesTo { principal: [E], resource: [E] };', 'permit (principal, action, resource);', null],
    ['schema tags', 'entity U tags Set<String>; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.hasTag("a") && principal.getTag("a").contains("b") };', null],
    ['schema annotations', '@doc("x") entity U; @a action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema dup annotations', '@doc("x") @doc("y") entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'duplicate annotation @doc'],
    ['schema attr annotations', 'entity U = { @doc("x") a: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema string attr names', 'entity U = { "a b": Long, "if": Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal["a b"] == 1 && principal["if"] == 1 };', null],
    ['schema reserved attr ident', 'entity U = { if: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', `'if' is a reserved identifier`],
    ['schema keyword-ish attr', 'entity U = { entity: Long, action: Long, type: Long, namespace: Long, in: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', `'in' is a reserved identifier`],
    ['schema keyword-ish attr 2', 'entity U = { entity: Long, action: Long, type: Long, namespace: Long, appliesTo: Long, principal: Long, tags: Long, enum: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema entity named type', 'entity type; action a appliesTo { principal: [type], resource: [type] };', 'permit (principal, action, resource);', null],
    ['schema entity named namespace', 'entity namespace; action a appliesTo { principal: [namespace], resource: [namespace] };', 'permit (principal, action, resource);', null],
    ['schema entity named in', 'entity in; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', `'in' is a reserved identifier`],
    ['schema action named in', 'entity U; action in appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', `'in' is a reserved identifier`],
    ['schema action string names', 'entity U; action "a b", "c" appliesTo { principal: [U], resource: [U] };', 'permit (principal, action == Action::"a b", resource);', null],
    ['schema action attributes', 'entity U; action a appliesTo { principal: [U], resource: [U] } attributes {};', 'permit (principal, action, resource);', null],
    ['schema action attributes nonempty', 'entity U; action a appliesTo { principal: [U], resource: [U] } attributes { x: 1 };', 'permit (principal, action, resource);', `expected '}'`],
    ['schema trailing commas', 'entity U = { a: Long, }; action a appliesTo { principal: [U,], resource: [U], context: { x: Long, }, };', 'permit (principal, action, resource);', null],
    ['schema multi entity decl', 'entity A, B in [C] = { x: Long }; entity C; action a appliesTo { principal: [A, B], resource: [C] };', 'permit (principal, action, resource) when { principal.x == 1 && principal in C::"c" };', null],
    ['schema entity without braces eq', 'entity U = { }; action a appliesTo { principal: U, resource: U };', 'permit (principal, action, resource);', null],
    ['schema entity in single', 'entity G; entity U in G; action a appliesTo { principal: U, resource: U };', 'permit (principal in G::"g", action, resource);', null],
    ['schema dup principal types', 'entity U; action a appliesTo { principal: [U, U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['schema dup appliesTo key', 'entity U; action a appliesTo { principal: [U], principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'duplicate `principal` declaration in action "a"'],
    ['schema comments', `// c
entity U; /* block */ action a appliesTo { principal: [U], resource: [U] };`, 'permit (principal, action, resource);', 'unexpected character "/"'],
    ['schema line comments only', `// c
entity U; // x
action a appliesTo { principal: [U], resource: [U] };`, 'permit (principal, action, resource);', null],
    ['schema missing semicolon', 'entity U action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', `expected ';'`],
    ['schema optional entity attr set of entity', 'entity U = { friends?: Set<U> }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal has friends && resource in principal.friends };', null],
    ['schema Set of set', 'entity U = { s: Set<Set<Long>> }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.s.contains([1]) };', null],
    ['schema external', 'external entity X; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', '`external` declarations (Cedar RFC 116) are not supported'],
    ['schema json format', '{ "": { "entityTypes": { "U": {} }, "actions": { "a": { "appliesTo": { "principalTypes": ["U"], "resourceTypes": ["U"] } } } } }', 'permit (principal, action, resource);', 'expected a schema declaration'],
    ['schema unicode attr', 'entity U = { "é": Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal["é"] == 1 };', null],
    ['schema bad escape', 'entity U = { "\\q": Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'bad escape'],
    ['schema Bool vs Boolean', 'entity U = { b: Boolean }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'failed to resolve type: Boolean'],
    ['schema common type used in ns', 'type T = { a: Long }; namespace N { entity U = { t: T }; action a appliesTo { principal: [U], resource: [U] }; }', 'permit (principal, action, resource) when { principal.t.a == 1 };', null],
    ['schema common type forward ref', 'entity U = { t: T }; type T = { a: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.t.a == 1 };', null],
    ['schema entity qualified ref', 'namespace N { entity U; } namespace M { action a appliesTo { principal: [N::U], resource: [N::U] }; }', 'permit (principal is N::U, action == M::Action::"a", resource);', null],
    ['schema action in other ns unqualified', 'namespace N { entity U; action a appliesTo { principal: [U], resource: [U] }; }', 'permit (principal, action == Action::"a", resource);', 'unrecognized action `Action::"a"`'],
    ['schema action applies to action type', 'entity U; action a appliesTo { principal: [Action], resource: [U] };', 'permit (principal, action, resource);', 'undeclared entity type: Action'],
    ['schema entity attr of action type', ACTION_ATTRIBUTE, 'permit (principal, action, resource);', null],
    ['dup attr first is Long', 'entity U = { x: Long, x: String }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == 1 };', 'the types Long and String are not compatible'],
    ['dup attr last is String', 'entity U = { x: Long, x: String }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == "s" };', null],
    ['dup attr optional first', 'entity U = { x?: Long, x: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == 1 };', null],
    ['dup attr optional last', 'entity U = { x: Long, x?: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.x == 1 };', 'unable to guarantee safety of access to optional attribute `x` on entity type `U`'],
    ['dup ctx attr', 'entity U; action a appliesTo { principal: [U], resource: [U], context: { x: Long, x: String } };', 'permit (principal, action, resource) when { context.x == "s" };', null],
    ['common self set', 'type A = Set<A>; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'cycle in common type references containing `A`'],
    ['common chain ok', 'type A = B; type B = { n: Long }; entity U = { a: A }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.a.n == 1 };', null],
    ['common type to entity self', 'type A = { u: U }; entity U = { a: A }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.a.u.a.u == principal };', null],
    ['rfc70 entity shadows entity', 'entity U; namespace N { entity U; } action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'definition of `N::U` illegally shadows the existing definition of `U`'],
    ['rfc70 common shadows common', 'type T = Long; namespace N { type T = String; } entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'definition of `N::T` illegally shadows the existing definition of `T`'],
    ['rfc70 common shadows entity', 'entity T; namespace N { type T = String; } entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'definition of `N::T` illegally shadows the existing definition of `T`'],
    ['rfc70 entity shadows common', 'type T = Long; namespace N { entity T; } entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'definition of `N::T` illegally shadows the existing definition of `T`'],
    ['rfc70 action shadows action', 'entity U; action a appliesTo { principal: [U], resource: [U] }; namespace N { action a; }', 'permit (principal, action, resource);', 'definition of `N::Action::"a"` illegally shadows the existing definition of `Action::"a"`'],
    ['rfc70 same ns entity+common', 'namespace N { type T = Long; entity T; entity U; action a appliesTo { principal: [U], resource: [U] }; }', 'permit (principal, action, resource);', null],
    ['rfc70 two namespaces same name', 'namespace M { entity T; } namespace N { entity T; action a appliesTo { principal: [T], resource: [M::T] }; }', 'permit (principal, action, resource);', null],
    ['action type no actions in ns', 'namespace M { entity V = { a: Action }; } namespace N { entity U; action a appliesTo { principal: [U], resource: [U] }; }', 'permit (principal, action, resource);', 'failed to resolve type: Action'],
    ['action type global from ns no local actions', 'entity W; action g appliesTo { principal: [W], resource: [W] }; namespace N { entity U = { a: Action }; }', 'permit (principal, action, resource);', null],
    ['action type memberOf', 'entity U in [Action]; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', 'undeclared entity type: Action'],
    ['action type tags', 'entity U tags Action; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
    ['action attributes no appliesTo', 'entity U; action g attributes {}; action a in [g] appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource);', null],
  ],
  'temporal leaves and context reads': [
    ['context whole no temporal', APP, 'permit (principal, action == App::Action::"view", resource) when { context == context };', null],
    ['context providers', APP, 'permit (principal, action == App::Action::"view", resource) when { context has providers };', 'the rule reads the request context attribute `providers`, a name reserved for the value of a temporal or provider leaf'],
    ['context providers attr', APP, 'permit (principal, action == App::Action::"view", resource) when { context has providers && context.providers == 1 };', 'the rule reads the request context attribute `providers`, a name reserved for the value of a temporal or provider leaf'],
    ['context hoisted name', APP, 'permit (principal, action == App::Action::"view", resource) when { context has a__temporal_0 };', 'the rule reads the request context attribute `a__temporal_0`, a name reserved for the value of a temporal or provider leaf'],
    ['context hoisted-like name', APP, 'permit (principal, action == App::Action::"view", resource) when { context.__temporal_x == 1 };', null],
    ['temporal only', HISTORY, 'permit (principal, action == App::Action::"view", resource) when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', null],
    ['context whole no temporal, history schema', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context == context };', null],
    ['context whole with temporal', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context == context } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', 'the rule reads the request context whole, not through one of its attributes, in a policy set with temporal or provider leaves'],
    ['context whole in other policy with temporal', HISTORY, `permit (principal, action == App::Action::"view", resource) when { context == context };
permit (principal, action == App::Action::"view", resource) when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };`, 'the rule reads the request context whole, not through one of its attributes, in a policy set with temporal or provider leaves'],
    ['context in set with temporal', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { [context].contains(context) } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', 'the rule reads the request context whole, not through one of its attributes, in a policy set with temporal or provider leaves'],
    ['context has with temporal', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context has opt } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', null],
    ['context attr with temporal', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context.x == 1 } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', null],
    ['temporal and plain', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context.x == 1 } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } } unless { context.x == 2 };', null],
    ['temporal with bad plain', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context.x == "s" } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', 'the types Long and String are not compatible'],
    ['temporal unless', HISTORY, 'permit (principal, action == App::Action::"view", resource) unless temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', null],
    ['temporal on any action', HISTORY, 'permit (principal, action, resource) when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', null],
    ['temporal, scope impossible', HISTORY, 'permit (principal is App::Doc, action, resource) when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } };', 'unable to find an applicable action given the policy scope constraints'],
    ['temporal then guarded access', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context has opt } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } } when { context.opt == "a" };', null],
    ['guard after temporal', HISTORY, 'permit (principal, action == App::Action::"view", resource) when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } } when { context has opt } when { context.opt == "a" };', null],
    ['access before guard around temporal', HISTORY, 'permit (principal, action == App::Action::"view", resource) when { context.opt == "a" } when temporal { formerly within 1h App::Action::"view"::request{ input.document: "a" } } when { context has opt };', 'unable to guarantee safety of access to optional attribute `opt` in context for App::Action::"view"'],
  ],
  'capabilities for optional attributes': [
    ['optional unguarded', APP, 'permit (principal, action == App::Action::"view", resource) when { context.opt == "a" };', 'unable to guarantee safety of access to optional attribute `opt` in context for App::Action::"view"'],
    ['optional guarded', APP, 'permit (principal, action == App::Action::"view", resource) when { context has opt && context.opt == "a" };', null],
    ['optional guarded across clauses', APP, 'permit (principal, action == App::Action::"view", resource) when { context has opt } when { context.opt == "a" };', null],
    ['optional guarded across 3 clauses', APP, 'permit (principal, action == App::Action::"view", resource) when { context has opt } when { true } when { context.opt == "a" };', null],
    ['optional guarded across 4 clauses', APP, 'permit (principal, action == App::Action::"view", resource) when { context has opt } when { context.x == 1 } when { context.x == 2 } when { context.opt == "a" };', null],
    ['optional guard in later clause', APP, 'permit (principal, action == App::Action::"view", resource) when { context.opt == "a" } when { context has opt };', 'unable to guarantee safety of access to optional attribute `opt` in context for App::Action::"view"'],
    ['unless has then access', APP, 'permit (principal, action == App::Action::"view", resource) unless { context has opt } when { context.opt == "a" };', 'unable to guarantee safety of access to optional attribute `opt` in context for App::Action::"view"'],
    ['unless !has then access', APP, 'permit (principal, action == App::Action::"view", resource) unless { !(context has opt) } when { context.opt == "a" };', 'unable to guarantee safety of access to optional attribute `opt` in context for App::Action::"view"'],
    ['or guard', APP, 'permit (principal, action == App::Action::"view", resource) when { context has opt || context.opt == "a" };', 'unable to guarantee safety of access to optional attribute `opt` in context for App::Action::"view"'],
    ['if guard', APP, 'permit (principal, action == App::Action::"view", resource) when { if context has opt then context.opt == "a" else false };', null],
    ['if guard else', APP, 'permit (principal, action == App::Action::"view", resource) when { if context has opt then true else context.opt == "a" };', 'unable to guarantee safety of access to optional attribute `opt` in context for App::Action::"view"'],
    ['nested has path', APP, 'permit (principal, action == App::Action::"view", resource) when { context has rec.a.b && context.rec.a.b == 1 };', null],
    ['nested has path partial', APP, 'permit (principal, action == App::Action::"view", resource) when { context has rec.a && context.rec.a.b == 1 };', 'unable to guarantee safety of access to optional attribute `rec.a.b` in context for App::Action::"view"'],
    ['entity optional via principal', APP, 'permit (principal, action == App::Action::"view", resource) when { principal has age && principal.age > 3 };', null],
    ['entity optional unguarded', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.age > 3 };', 'unable to guarantee safety of access to optional attribute `age` on entity type `App::User`'],
    ['entity chain', APP, 'permit (principal, action == App::Action::"view", resource) when { principal has manager && principal.manager.name == "x" };', null],
    ['entity chain unguarded inner', APP, 'permit (principal, action == App::Action::"view", resource) when { principal has manager && principal.manager.age == 1 };', 'unable to guarantee safety of access to optional attribute `age` on entity type `App::User`'],
    ['common type attr', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.c.n == 1 && principal.c has s && principal.c.s == "" };', null],
    ['tags get unguarded', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.getTag("a") == "x" };', 'unable to guarantee safety of access to tag `"a"` on entity type `App::User`'],
    ['string has', APP, 'permit (principal, action == App::Action::"view", resource) when { context has "opt" && context.opt == "a" };', null],
    ['string has odd', APP, 'permit (principal, action == App::Action::"view", resource) when { context.rec has "a b" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['two envs attr guarded by is', TWO_PRINCIPALS, 'permit (principal, action, resource) when { principal is A && principal.x == 1 };', null],
    ['two envs has guard', TWO_PRINCIPALS, 'permit (principal, action, resource) when { principal has x && principal.x == 1 };', null],
  ],
  'attribute access': [
    ['missing attr', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.nope == 1 };', 'attribute `nope` on entity type `App::User` not found'],
    ['has missing attr', APP, 'permit (principal, action == App::Action::"view", resource) when { principal has nope };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action attr', APP, 'permit (principal, action == App::Action::"view", resource) when { action.x == 1 };', 'attribute `x` on entity type `App::Action` not found'],
    ['record literal missing', APP, 'permit (principal, action == App::Action::"view", resource) when { {a: 1}.b == 1 };', 'attribute `b` not found'],
    ['entity literal attr', APP, 'permit (principal, action == App::Action::"view", resource) when { App::User::"a".name == "x" };', null],
    ['action type attr', ACTION_ATTRIBUTE, 'permit (principal, action, resource) when { principal.a == action };', null],
    ['action type attr eq literal', ACTION_ATTRIBUTE, 'permit (principal, action, resource) when { principal.a == Action::"a" };', null],
    ['action type attr in', 'entity U = { a: Action }; action g; action a in [g] appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.a in Action::"g" };', null],
    ['action type attr attr', ACTION_ATTRIBUTE, 'permit (principal, action, resource) when { principal.a has x };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action type set attr', 'entity U = { a: Set<Action> }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.a.contains(action) };', null],
    ['two envs attr on one', TWO_PRINCIPALS, 'permit (principal, action, resource) when { principal.x == 1 };', 'attribute `x` on entity type `B` not found'],
    ['record has', MINIMAL, 'permit (principal, action, resource) when { {a: 1} has a && {a: 1} has b };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['record has or', MINIMAL, 'permit (principal, action, resource) when { {a: 1} has a || {a: 1} has b };', null],
    ['has on long', MINIMAL, 'permit (principal, action, resource) when { 1 has a };', 'unexpected type: expected __cedar::internal::AnyEntity, or __cedar::internal::OpenRecord{} but saw Long'],
    ['attr on long', MINIMAL, 'permit (principal, action, resource) when { (1).a == 1 };', 'unexpected type: expected __cedar::internal::AnyEntity, or __cedar::internal::OpenRecord{} but saw Long'],
  ],
  'tags': [
    ['tags has/get', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.hasTag("a") && principal.getTag("a") == "x" };', null],
    ['tags on untagged', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.hasTag("a") };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['tags get on untagged', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.hasTag("a") && resource.getTag("a") == "x" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['hasTag non-string', 'entity U tags Long; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.hasTag(1) };', 'unexpected type: expected String but saw Long'],
    ['getTag typed', 'entity U tags Long; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.hasTag("k") && principal.getTag("k") + 1 == 2 };', null],
    ['getTag other key', 'entity U tags Long; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.hasTag("k") && principal.getTag("j") == 2 };', 'unable to guarantee safety of access to tag `"j"` on entity type `U`'],
    ['getTag dynamic key', 'entity U = { k: String } tags Long; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.hasTag(principal.k) && principal.getTag(principal.k) == 2 };', null],
  ],
  'extension types': [
    ['lt datetime', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.when < datetime("2024-01-01") };', null],
    ['lt duration', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.ttl <= duration("1h") };', null],
    ['lt decimal', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.price < decimal("1.0") };', 'unexpected type: expected datetime, or duration, or Long but saw decimal'],
    ['decimal method', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.price.lessThan(decimal("1.0")) };', null],
    ['datetime mixed', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.when < duration("1h") };', 'unexpected type: expected datetime but saw duration'],
    ['ip methods', APP, 'permit (principal, action == App::Action::"view", resource) when { resource has ip && resource.ip.isIpv4() && resource.ip.isInRange(ip("10.0.0.0/8")) };', null],
    ['ip bad literal', APP, 'permit (principal, action == App::Action::"view", resource) when { ip("nope").isIpv4() };', 'error during extension function argument validation: failed to parse as IP address: `"nope"`'],
    ['ip nonliteral', APP, 'permit (principal, action == App::Action::"view", resource) when { ip(principal.name).isIpv4() };', 'extension constructors may not be called with non-literal expressions'],
    ['decimal bad', APP, 'permit (principal, action == App::Action::"view", resource) when { decimal("1") == decimal("1.0") };', 'error during extension function argument validation: failed to parse as a decimal value: `"1"`'],
    ['datetime ops', APP, 'permit (principal, action == App::Action::"view", resource) when { resource.when.offset(duration("1h")).durationSince(resource.when).toHours() > 0 && resource.when.toDate() == resource.when && resource.when.toTime() < duration("2h") };', null],
    ['isInRange arity', APP, 'permit (principal, action == App::Action::"view", resource) when { ip("10.0.0.1").isInRange(ip("10.0.0.0/8"), ip("10.0.0.0/8")) };', '`isInRange` takes exactly one argument, got 2'],
    ['decimal arity', APP, 'permit (principal, action == App::Action::"view", resource) when { decimal("1.0", "2.0") == decimal("1.0") };', '`decimal` takes exactly one argument, got 2'],
    ['dead branch bad literal', MINIMAL, 'permit (principal, action, resource) when { true || ip("nope").isIpv4() };', null],
  ],
  'built-in call syntax': [
    ['unknown method', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.frob() };', 'unknown method `frob`'],
    ['contains arity', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.contains("a", "b") };', '`contains` takes exactly one argument, got 2'],
    ['isEmpty arity', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.isEmpty(1) };', '`isEmpty` takes no arguments, got 1'],
  ],
  'equality': [
    ['eq incompatible', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x == "a" };', 'the types Long and String are not compatible'],
    ['eq literal incompatible', APP, 'permit (principal, action == App::Action::"view", resource) when { 1 == "a" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['neq literal incompatible', APP, 'permit (principal, action == App::Action::"view", resource) when { 1 != "a" };', null],
    ['impossible eq types', APP, 'permit (principal, action == App::Action::"view", resource) when { principal == resource };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['record eq', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.c == {n: 1} };', 'the types {n: Long,} and {n: Long,s?: String,} are not compatible'],
    ['record eq same', APP, 'permit (principal, action == App::Action::"view", resource) when { context.rec == {} };', 'the types {} and {a?: {b?: Long,},} are not compatible'],
    ['entity eq literal', APP, 'permit (principal, action == App::Action::"view", resource) when { principal == App::User::"a" };', null],
    ['entity eq diff literal types', APP, 'permit (principal, action == App::Action::"view", resource) when { App::User::"a" == App::Doc::"a" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['entity eq action', MINIMAL, 'permit (principal, action, resource) when { principal == action };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['eq sets', MINIMAL, 'permit (principal, action, resource) when { [1] == [2] };', null],
    ['eq set diff types', MINIMAL, 'permit (principal, action, resource) when { [1] == ["a"] };', 'the types Set<Long> and Set<String> are not compatible'],
    ['eq bool singleton', MINIMAL, 'permit (principal, action, resource) when { (1 == 1) == true };', null],
    ['eq true false', MINIMAL, 'permit (principal, action, resource) when { true == false };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
  ],
  'comparison and arithmetic': [
    ['lt strings', APP, 'permit (principal, action == App::Action::"view", resource) when { "a" < "b" };', 'unexpected type: expected datetime, or duration, or Long but saw String'],
    ['arith', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x + 1 * 2 - 3 == 0 };', null],
    ['arith string', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x + "a" == 0 };', 'unexpected type: expected Long but saw String'],
    ['neg', APP, 'permit (principal, action == App::Action::"view", resource) when { -context.x == 0 };', null],
    ['long overflow literal', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x == 9223372036854775807 };', null],
    ['string concat lt', MINIMAL, 'permit (principal, action, resource) when { 1 < 2 && 2 <= 3 && 3 > 2 && 3 >= 3 };', null],
    ['mul non-const', 'entity U = { n: Long }; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { principal.n * principal.n == 4 };', null],
    ['huge int literal', MINIMAL, 'permit (principal, action, resource) when { 9223372036854775808 == 1 };', 'integer out of range'],
    ['neg min literal', MINIMAL, 'permit (principal, action, resource) when { -9223372036854775808 == 1 };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
  ],
  'sets and like': [
    ['like ok', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.name like "a*" };', null],
    ['like long', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x like "a*" };', 'unexpected type: expected String but saw Long'],
    ['contains', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.contains("a") };', null],
    ['contains wrong elem', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.contains(1) };', 'the types Long and String are not compatible'],
    ['containsAll', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.containsAll(["a", "b"]) };', null],
    ['containsAny wrong', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.containsAny([1]) };', 'the types Set<Long> and Set<String> are not compatible'],
    ['isEmpty', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.isEmpty() };', null],
    ['empty set', APP, 'permit (principal, action == App::Action::"view", resource) when { principal.tagsA.containsAll([]) };', 'empty set literals are forbidden in policies'],
    ['mixed set', APP, 'permit (principal, action == App::Action::"view", resource) when { [1, "a"].contains(1) };', 'the types Long and String are not compatible'],
    ['set of sets', APP, 'permit (principal, action == App::Action::"view", resource) when { [[1], [2]].contains([1]) };', null],
    ['set lub bool', APP, 'permit (principal, action == App::Action::"view", resource) when { [true, false, context.x == 1].contains(true) };', null],
    ['dead branch empty set', MINIMAL, 'permit (principal, action, resource) when { true || [].isEmpty() };', null],
    ['like on entity', MINIMAL, 'permit (principal, action, resource) when { principal like "*" };', 'unexpected type: expected String but saw U'],
    ['nested sets lub', MINIMAL, 'permit (principal, action, resource) when { [[1], ["a"]].isEmpty() };', 'the types Set<Long> and Set<String> are not compatible'],
  ],
  'hierarchy tests: in and is': [
    ['in entity', APP, 'permit (principal, action == App::Action::"view", resource) when { principal in App::Group::"g" };', null],
    ['in set', APP, 'permit (principal, action == App::Action::"view", resource) when { principal in [App::Group::"g", App::Group::"h"] };', null],
    ['in impossible', APP, 'permit (principal, action == App::Action::"view", resource) when { resource in App::Group::"g" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['in non-entity', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x in App::Group::"g" };', 'unexpected type: expected __cedar::internal::AnyEntity but saw Long'],
    ['is ok', APP, 'permit (principal, action == App::Action::"view", resource) when { principal is App::User };', null],
    ['is other', APP, 'permit (principal, action == App::Action::"view", resource) when { principal is App::Doc };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['is unknown', APP, 'permit (principal, action == App::Action::"view", resource) when { principal is App::Nope };', 'unrecognized entity type `App::Nope`'],
    ['is in', APP, 'permit (principal, action == App::Action::"view", resource) when { principal is App::User in App::Group::"g" };', null],
    ['principal in self type', 'entity U in [U]; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal in U::"x", action, resource) when { principal in resource };', null],
    ['principal in action', MINIMAL, 'permit (principal, action, resource) when { principal in action };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['principal in action literal', MINIMAL, 'permit (principal, action, resource) when { principal in Action::"a" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['transitive in', 'entity A; entity B in [A]; entity C in [B]; action a appliesTo { principal: [C], resource: [C] };', 'permit (principal in A::"a", action, resource);', null],
    ['two envs one impossible', 'entity A; entity B; action a appliesTo { principal: [A, B], resource: [A] };', 'permit (principal, action, resource) when { principal is A };', null],
    ['scope is narrows', TWO_PRINCIPALS, 'permit (principal is A, action, resource) when { principal.x == 1 };', null],
  ],
  'entity literals and enumerated types': [
    ['enum ok', APP, 'permit (principal, action == App::Action::"view", resource) when { context.color == App::Color::"red" };', null],
    ['enum bad', APP, 'permit (principal, action == App::Action::"view", resource) when { context.color == App::Color::"blue" };', 'entity `App::Color::"blue"` is of an enumerated entity type, but `"blue"` is not declared as a valid eid'],
    ['unknown entity literal', APP, 'permit (principal, action == App::Action::"view", resource) when { principal == App::Nope::"x" };', 'unrecognized entity type `App::Nope`'],
    ['scope principal enum bad', 'entity E enum ["x"]; action a appliesTo { principal: [E], resource: [E] };', 'permit (principal == E::"y", action, resource);', 'entity `E::"y"` is of an enumerated entity type, but `"y"` is not declared as a valid eid'],
    ['scope principal in enum bad', 'entity E enum ["x"]; entity U; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal in E::"y", action, resource);', 'entity `E::"y"` is of an enumerated entity type, but `"y"` is not declared as a valid eid'],
    ['dead branch unknown type', MINIMAL, 'permit (principal, action, resource) when { true || principal is Nope };', 'unrecognized entity type `Nope`'],
    ['dead branch unknown entity', MINIMAL, 'permit (principal, action, resource) when { true || principal == Nope::"x" };', 'unrecognized entity type `Nope`'],
  ],
  'actions': [
    ['unknown action literal', APP, 'permit (principal, action == App::Action::"view", resource) when { action == App::Action::"nope" };', 'unrecognized action `App::Action::"nope"`'],
    ['action literal eq other', APP, 'permit (principal, action == App::Action::"view", resource) when { action == App::Action::"edit" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action in group', APP, 'permit (principal, action, resource) when { action in App::Action::"admin" };', null],
    ['scope action group', APP, 'permit (principal, action in App::Action::"admin", resource) when { true };', null],
    ['scope action no appliesTo', APP, 'permit (principal, action == App::Action::"admin", resource) when { true };', 'unable to find an applicable action given the policy scope constraints'],
    ['scope action list', APP, 'permit (principal, action in [App::Action::"view", App::Action::"edit"], resource) when { context.x == 1 };', null],
    ['scope action list ctx mismatch', APP, 'permit (principal, action in [App::Action::"view", App::Action::"grouped"], resource) when { context.x == 1 };', 'attribute `x` in context for App::Action::"grouped" not found'],
    ['action has', APP, 'permit (principal, action == App::Action::"view", resource) when { action has x };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action eq in when true', APP, 'permit (principal, action == App::Action::"view", resource) when { action == App::Action::"view" };', null],
    ['action in list literal', APP, 'permit (principal, action == App::Action::"view", resource) when { action in [App::Action::"view", App::Action::"admin"] };', null],
    ['action type in ns', 'namespace N { entity U = { a: Action }; action a appliesTo { principal: [U], resource: [U] }; }', 'permit (principal, action, resource) when { principal.a == action };', null],
    ['action type global from ns', 'action g; namespace N { entity U = { a: Action }; action a appliesTo { principal: [U], resource: [U] }; }', 'permit (principal, action, resource) when { principal.a == Action::"g" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action type context', 'entity U; action a appliesTo { principal: [U], resource: [U], context: { a: Action } };', 'permit (principal, action, resource) when { context.a == action };', null],
    ['entity is action type', MINIMAL, 'permit (principal, action, resource) when { principal is Action };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action in action', MINIMAL, 'permit (principal, action, resource) when { action in action };', null],
    ['action in principal', MINIMAL, 'permit (principal, action, resource) when { action in principal };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action in unknown action', MINIMAL, 'permit (principal, action, resource) when { action in Action::"zz" };', 'unrecognized action `Action::"zz"`'],
    ['action in [known, unknown]', MINIMAL, 'permit (principal, action, resource) when { action in [Action::"a", Action::"zz"] };', 'unrecognized action `Action::"zz"`'],
    ['action in entity literal', MINIMAL, 'permit (principal, action, resource) when { action in U::"u" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['action in [action]', MINIMAL, 'permit (principal, action, resource) when { action in [action] };', null],
    ['literal action in literal', 'entity U; action g; action a in [g] appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { Action::"a" in Action::"g" };', null],
    ['literal action not in literal', 'entity U; action g; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource) when { Action::"a" in Action::"g" };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['scope action unknown', MINIMAL, 'permit (principal, action == Action::"zz", resource);', 'unrecognized action `Action::"zz"`'],
    ['scope action in unknown', MINIMAL, 'permit (principal, action in [Action::"zz"], resource);', 'unrecognized action `Action::"zz"`'],
    ['scope action in mixed', MINIMAL, 'permit (principal, action in [Action::"a", Action::"zz"], resource);', 'unrecognized action `Action::"zz"`'],
    ['scope action wrong type', MINIMAL, 'permit (principal, action == U::"a", resource);', 'unable to find an applicable action given the policy scope constraints'],
    ['scope principal eq action', MINIMAL, 'permit (principal == Action::"a", action, resource);', 'unable to find an applicable action given the policy scope constraints'],
  ],
  'scope and applicable actions': [
    ['scope principal wrong type', APP, 'permit (principal == App::Doc::"d", action == App::Action::"view", resource) when { true };', 'unable to find an applicable action given the policy scope constraints'],
    ['scope principal is wrong', APP, 'permit (principal is App::Doc, action == App::Action::"view", resource) when { true };', 'unable to find an applicable action given the policy scope constraints'],
    ['scope principal in group', APP, 'permit (principal in App::Group::"g", action == App::Action::"view", resource) when { true };', null],
    ['scope resource in group', APP, 'permit (principal, action == App::Action::"view", resource in App::Group::"g") when { true };', 'unable to find an applicable action given the policy scope constraints'],
    ['scope is in', APP, 'permit (principal is App::User in App::Group::"g", action, resource) when { true };', null],
    ['scope unknown type', APP, 'permit (principal is App::Nope, action, resource) when { true };', 'unrecognized entity type `App::Nope`'],
    ['any scope', APP, 'permit (principal, action, resource) when { true };', null],
    ['any scope ctx', APP, 'permit (principal, action, resource) when { context.x == 1 };', 'attribute `x` in context for App::Action::"grouped" not found'],
    ['scope resource is in', 'entity G; entity U in [G]; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource is U in G::"g");', null],
    ['scope resource is in wrong', 'entity G; entity U in [G]; action a appliesTo { principal: [U], resource: [U] };', 'permit (principal, action, resource is G in U::"g");', 'unable to find an applicable action given the policy scope constraints'],
  ],
  'booleans, conditionals and records': [
    ['record literal', APP, 'permit (principal, action == App::Action::"view", resource) when { {a: 1, b: "x"}.a == 1 };', null],
    ['bool ops type', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x && true };', 'unexpected type: expected Bool but saw Long'],
    ['not type', APP, 'permit (principal, action == App::Action::"view", resource) when { !context.x };', 'unexpected type: expected Bool but saw Long'],
    ['if branches differ', APP, 'permit (principal, action == App::Action::"view", resource) when { (if context.x == 1 then 1 else "a") == 1 };', 'the types Long and String are not compatible'],
    ['if test non-bool', APP, 'permit (principal, action == App::Action::"view", resource) when { if context.x then true else false };', 'unexpected type: expected Bool but saw Long'],
    ['record literal dup keys', MINIMAL, 'permit (principal, action, resource) when { {a: 1, a: 2}.a == 1 };', 'duplicate record key a'],
    ['if returns entity', MINIMAL, 'permit (principal, action, resource) when { (if principal == resource then principal else resource) == principal };', null],
  ],
  'impossible policies and unreachable code': [
    ['plain ok', APP, 'permit (principal, action == App::Action::"view", resource) when { context.x == 1 };', null],
    ['when false', APP, 'permit (principal, action == App::Action::"view", resource) when { false };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['unless true', APP, 'permit (principal, action == App::Action::"view", resource) unless { true };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['error in dead branch', MINIMAL, 'permit (principal, action, resource) when { false && principal.nope == 1 };', 'policy is impossible: the policy expression evaluates to false for all valid requests'],
    ['error in dead branch or', MINIMAL, 'permit (principal, action, resource) when { true || principal.nope == 1 };', null],
    ['error in dead if', MINIMAL, 'permit (principal, action, resource) when { if true then true else principal.nope == 1 };', null],
    ['unless false error', MINIMAL, 'permit (principal, action, resource) unless { false && principal.nope == 1 };', null],
  ],
  'policy sets': [
    ['two policies one bad', APP, `permit (principal, action == App::Action::"view", resource) when { context.x == 1 };
permit (principal, action == App::Action::"view", resource) when { context.x == "a" };`, 'the types Long and String are not compatible'],
    ['forbid', APP, 'forbid (principal, action == App::Action::"view", resource) when { context.x == 1 };', null],
    ['annotations', APP, `@id("a")
permit (principal, action == App::Action::"view", resource) when { context.x == 1 };`, null],
    ['empty policy set', APP, '', null],
    ['namespaced unknown Action type literal', MINIMAL, 'permit (principal, action, resource) when { action == Nope::Action::"a" };', 'unrecognized action `Nope::Action::"a"`'],
  ],
  'temporal validity': [
    ['ctx optional unguarded', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } };', 'no `has` test guarding it'],
    ['ctx optional guarded', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when { context.input has n && temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } };', null],
    ['ctx optional guarded by earlier when', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when { context.input has n } when temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } };', null],
    ['ctx optional guarded after', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when { temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } && context.input has n };', 'no `has` test guarding it'],
    ['ctx optional in or', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when { context.input has n || temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } };', 'no `has` test guarding it'],
    ['ctx optional if-then', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when { if context.input has n then temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } else false };', null],
    ['ctx optional if-else', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when { if context.input has n then false else temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } };', 'no `has` test guarding it'],
    ['ctx optional comparison', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { context.input.n == 3 && formerly within 1h App::Action::"Read"::request{} };', 'does not vary with the timepoint'],
    ['ctx required', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: context.input.document } };', null],
    ['principal optional unguarded', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: principal.team } };', 'no `has` test guarding it'],
    ['principal optional guarded', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { principal has team && temporal { formerly within 1h App::Action::"Read"::request{ input.document: principal.team } } };', null],
    ['principal required', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: principal.name } };', null],
    ['principal attr missing on one type', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: principal.must } };', 'does not resolve for every entity'],
    ['principal attr narrowed by is', VALIDITY, 'permit (principal is App::Strict, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: principal.must } };', null],
    ['principal attr unknown', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: principal.nope } };', 'does not resolve for every entity'],
    ['principal attr wrong type', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: principal.level } };', 'no `has` test guarding it'],
    ['principal nested optional', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { principal has home && temporal { formerly within 1h App::Action::"Read"::request{ input.n: principal.home.zip } } };', 'no `has` test guarding it'],
    ['principal nested guarded', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { principal has home.zip && temporal { formerly within 1h App::Action::"Read"::request{ input.n: principal.home.zip } } };', null],
    ['resource required', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: resource.title } };', null],
    ['resource optional entity', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ callerPrincipal: resource.owner } };', 'no `has` test guarding it'],
    ['bare principal', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ callerPrincipal: principal } };', null],
    ['binder narrower than field', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: App::User). formerly within 1h App::Action::"Read"::request{ callerPrincipal: x } };', 'binds the variable'],
    ['binder of resource type', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: App::Doc). formerly within 1h App::Action::"Read"::request{ callerResource: x } };', null],
    ['binder wrong prim', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: Long). formerly within 1h App::Action::"Read"::request{ input.document: x } };', 'but got'],
    ['ctx unknown path', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: context.input.nope } };', 'is not in the schema'],
    ['ctx path on multi-action scope, optional', VALIDITY, 'permit (principal, action, resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } };', 'no `has` test guarding it'],
    ['ctx deep only on some actions', VALIDITY, 'permit (principal, action, resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.document: context.input.deep.x } };', 'record has no field'],
    ['pin: predicate action admits fewer principal types', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"One"::request{} };', 'correlates the field'],
    ['pin: narrowed by is', VALIDITY, 'permit (principal is App::User, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"One"::request{} };', null],
    ['pin: same types', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };', null],
    ['scope arg bare principal wider than field', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"One"::request{ callerPrincipal: principal } };', 'correlates the field'],
    ['scope arg bare resource', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ callerResource: resource } };', null],
    ['scope arg bare principal as resource', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ callerResource: principal } };', 'but got'],
    ['scope arg attr entity', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { resource has owner && temporal { formerly within 1h App::Action::"Read"::request{ callerPrincipal: resource.owner } } };', null],
    ['scope arg attr string into long', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.n: principal.name } };', 'but got'],
    ['binder equals single field type', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: App::User). formerly within 1h App::Action::"One"::request{ callerPrincipal: x } };', null],
    ['binder undeclared entity', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: App::Nope). formerly within 1h App::Action::"One"::request{ callerPrincipal: x } };', 'unknown type'],
    ['binder unqualified entity', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: User). formerly within 1h App::Action::"One"::request{ callerPrincipal: x } };', 'unknown type'],
    ['binder ipaddr', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: ipaddr). formerly within 1h App::Action::"One"::request{ requestId: x } };', 'unknown type'],
    ['scope cmp optional', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal.level == 3) };', 'no `has` test guarding it'],
    ['scope cmp required wrong type', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal.name == 3) };', 'equality requires both sides to have the same type'],
    ['scope cmp required ok', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal.name == "a") };', null],
    ['scope cmp order strings', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal.name < "a") };', 'comparison requires numeric operands'],
    ['ctx via unless guard', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) unless { context.input has n } when temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } };', 'no `has` test guarding it'],
    ['ctx guard inside unless', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) unless { context.input has n && temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } };', null],
    ['ctx guard negated', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when { !(context.input has n) && temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } };', 'no `has` test guarding it'],
    ['ctx has path guard', VALIDITY, 'permit (principal, action == App::Action::"Read", resource) when { context has input.deep && temporal { formerly within 1h App::Action::"Read"::request{ input.document: context.input.deep.x } } };', null],
    ['action group scope', VALIDITY, 'permit (principal, action in [App::Action::"Write", App::Action::"One"], resource) when { context.input has n && temporal { formerly within 1h App::Action::"Read"::request{ input.n: context.input.n } } };', null],
    ['in agg body', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { (count for (t: Timepoint). where (formerly within 1h (App::Action::"Read"::request{ input.n: context.input.n } && tp(t)))) > 2 };', 'no `has` test guarding it'],
    ['scope cmp entity vs other entity literal', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal == App::Doc::"d") };', null],
    ['scope cmp entity vs same entity literal', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal == App::User::"d") };', null],
    ['scope cmp principal vs resource', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal == resource) };', null],
    ['scope cmp union principal vs literal of one', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal == App::User::"d") };', null],
    ['scope cmp with binder', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: String). formerly within 1h (App::Action::"Read"::request{ input.document: x } && principal.name == x) };', null],
    ['scope cmp with binder wrong', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: Long). formerly within 1h (App::Action::"Read"::request{ input.n: x } && principal.name == x) };', 'equality requires both sides to have the same type'],
    ['scope cmp with context', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal.name == context.input.document) };', null],
    ['scope cmp with context wrong', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { context.input has n && temporal { formerly within 1h (App::Action::"Read"::request{} && principal.name == context.input.n) } };', 'equality requires both sides to have the same type'],
    ['scope cmp long order', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { principal has level && temporal { formerly within 1h (App::Action::"Read"::request{} && principal.level > 3) } };', null],
    ['scope cmp attr differs by type', VALIDITY, 'permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h (App::Action::"Read"::request{} && principal.name == "x") };', null],
    ['scope cmp record attr', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { principal has home && temporal { formerly within 1h (App::Action::"Read"::request{} && principal.home == principal.home) } };', null],
    ['scope cmp resource entity attr vs principal', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when { resource has owner && temporal { formerly within 1h (App::Action::"Read"::request{} && resource.owner == principal) } };', null],
    ['for duplicates', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { (count for (x: String), (x: String). where (formerly within 1h App::Action::"Read"::request{ input.document: x })) > 1 };', 'more than once'],
    ['for distinct', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { (count for (x: String), (t: Timepoint). where (formerly within 1h (App::Action::"Read"::request{ input.document: x } && tp(t)))) > 1 };', null],
    ['for duplicates in sum', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { (sum n for (n: Long), (n: Long). where (formerly within 1h App::Action::"Read"::request{ input.n: n })) > 1 };', 'more than once'],
    ['nested exists shadowing', VALIDITY, 'permit (principal, action == App::Action::"One", resource) when temporal { exists (x: String). (formerly within 1h App::Action::"Read"::request{ input.document: x } && exists (x: String). formerly within 1h App::Action::"Read"::request{ input.document: x }) };', null],
  ],
  'temporal validity: pins': [
    ["pin ctx required", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, null, `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = context.tenant_id }`],
    ["pin ctx optional on the rule's action", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id?: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, "which is not a declared, required attribute", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = context.tenant_id }`],
    ["pin ctx absent on the rule's action", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: {  input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, "which is not a declared, required attribute", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = context.tenant_id }`],
    ["pin ctx wrong type on the rule's action", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: Long, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, "the field cannot hold it", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = context.tenant_id }`],
    ["pin scope attr required", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, null, `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = principal.tenant }`],
    ["pin scope attr optional", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, "which is not a declared, required attribute", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = principal.opt }`],
    ["pin scope attr wrong type", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, "the field cannot hold it", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = principal.n }`],
    ["pin scope attr absent", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, "which is not a declared, required attribute", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = principal.nope }`],
    ["pin resource bare into principal-typed field", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, "the field cannot hold it", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin who: principalType(A) = resource }`],
    ["pin nested ctx", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`, null, `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin doc: String = context.input.document }`],
    ["pin unused event kind", `namespace App {
  entity User = { tenant: String, opt?: String, n: Long };
  entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { tenant_id: String, input: { document: String } } };
  action "Write" appliesTo { principal: [User], resource: [Doc], context: {  input: { document: String } } };
}`, `permit (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} && context.input.document == "x" };`, "does not vary with the timepoint", `decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), requestId: String, pin tenant_id: String = context.tenant_id }`],
  ],
};
