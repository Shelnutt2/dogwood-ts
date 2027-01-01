// Copied into an empty project by scripts/pack-check.mjs and run against the
// installed tarball. It proves the compiled JavaScript loads through the
// package's `exports` map and makes real decisions. It must not import
// anything except `dogwood-ts` and Node built-ins.
import assert from 'node:assert/strict';
import { DogwoodError, Engine, parseTraceLine } from 'dogwood-ts';

const schema = `
namespace Ops {
  entity Agent; entity Gateway;
  action "Read" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { doc: String } } };
  action "Write" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { doc: String } } };
}`;
const eventSchema = `
decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }`;
const policies = 'permit (principal, action == Ops::Action::"Read", resource);';

const request = (ts, action) => parseTraceLine(
  `@${ts} scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") request_context(input: { doc: "d" }) ` +
  `Ops::Action::"${action}"::request(input: { doc: "d" }, callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "r${ts}")`);

const engine = new Engine({ policies, schema, eventSchema });
// `await` keeps this valid whether `process` returns an Outcome or a Promise of one.
const read = await engine.process(request(1, 'Read'));
assert.equal(read.decision?.allowed, true, 'a permitted request is allowed');
const write = await engine.process(request(2, 'Write'));
assert.equal(write.decision?.allowed, false, 'a request no policy permits is denied');
assert.throws(() => new Engine({ policies: 'permit (principal, action, resource) when {', schema, eventSchema }), DogwoodError,
  'a policy set that does not parse does not load');

// An information provider, through the same public entry point.
const guarded = new Engine({
  policies: 'permit (principal, action == Ops::Action::"Read", resource) when { Docs::Safe(context.input.doc).ok };',
  schema, eventSchema,
  providers: {
    declarations: { availableProviders: { 'Docs::Safe': {
      argumentTypes: [{ paramType: 'string' }],
      outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] },
    } } },
    implementations: { 'Docs::Safe': async ([doc]) => { if (doc !== 'd') throw new Error('unknown document'); return { ok: true }; } },
  },
});
assert.equal((await guarded.processAsync(request(1, 'Read'))).decision?.allowed, true, 'a provider that answers yes lets the permit apply');
assert.equal((await guarded.process(request(2, 'Read'))).decision?.allowed, false, 'an asynchronous provider cannot be waited for by process: deny');
assert.throws(() => new Engine({ policies: 'permit (principal, action, resource) when { Docs::Safe("d").ok };', schema, eventSchema }), DogwoodError,
  'a provider call with no declared provider does not load');
console.log('smoke: compiled package allows, denies and refuses to load as expected, with and without a provider');
