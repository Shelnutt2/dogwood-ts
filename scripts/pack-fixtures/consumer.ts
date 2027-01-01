// Copied into an empty project by scripts/pack-check.mjs and type-checked with
// `tsc --strict` against the declarations shipped in the tarball. It is never
// run. It must not import anything except `dogwood-ts`.
import { DEFAULT_EVENT_SCHEMA, DogwoodError, Engine, entity, long, parseTrace, parseTraceLine } from 'dogwood-ts';
import type { Decision, EntityUid, Event, Options, Outcome, Value } from 'dogwood-ts';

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

// @ts-expect-error -- `policies` must be a string; the declarations are strict enough to say so.
const bad: Options = { policies: 1, schema: '' };

export { allowed, bad, error, events, principal, values };
