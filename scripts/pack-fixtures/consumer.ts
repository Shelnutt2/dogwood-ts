// Copied into an empty project by scripts/pack-check.mjs and type-checked with
// `tsc --strict` against the declarations shipped in the tarball. It is never
// run. It must not import anything except `dogwood-ts`.
import { DEFAULT_EVENT_SCHEMA, DogwoodError, Engine, decimal, entity, long, parseTrace, parseTraceLine } from 'dogwood-ts';
import type { Decision, EntityUid, Event, Options, Outcome, Value } from 'dogwood-ts';
import type { ProviderCallInfo, ProviderData, ProviderDecimal, ProviderFunction, ProviderImplementation, ProviderMethod, ProviderOptions } from 'dogwood-ts';

const options: Options = { policies: '', schema: '', eventSchema: DEFAULT_EVENT_SCHEMA };
const engine: Engine = new Engine(options);
const event: Event = parseTraceLine('');
const events: Event[] = parseTrace('');
const outcome: Outcome = await engine.process(event);
const decision: Decision | undefined = outcome.decision;
const allowed: boolean = decision?.allowed === true;
const principal: EntityUid | undefined = event.principal;
const values: Value[] = [entity('Ops::Agent', 'a'), long(1n)];
const error: Error = new DogwoodError('x');

// Information providers: the whole interface is usable from the shipped declarations.
const score: ProviderDecimal = decimal('0.25');
const evaluate: ProviderFunction = async (args: readonly ProviderData[], info: ProviderCallInfo) => {
  const signal: AbortSignal = info.signal;
  return { score, first: args[0] ?? null, aborted: signal.aborted, budget: BigInt(info.timeoutMs) };
};
const above: ProviderMethod = (input, args) => input !== null && args.length === 1;
const implementation: ProviderImplementation = { evaluate, methods: { above }, timeoutMs: 500 };
const providers: ProviderOptions = { declarations: { availableProviders: {} }, implementations: { 'Risk::Score': implementation }, timeoutMs: 2000, evaluation: 'all' };
const withProviders: Options = { ...options, providers };
const later: Promise<Outcome> = new Engine(withProviders).processAsync(event);
const warnings: readonly string[] = engine.warnings;
// @ts-expect-error -- a provider cannot return a Date: only plain data crosses the boundary.
const wrong: ProviderFunction = () => new Date();

// @ts-expect-error -- `policies` must be a string; the declarations are strict enough to say so.
const bad: Options = { policies: 1, schema: '' };

export { allowed, bad, error, events, later, principal, values, warnings, wrong };
