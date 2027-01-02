// Copied into an empty project by scripts/pack-check.mjs and run against the
// installed tarball, in a project where `pg` is NOT installed. It proves that
// `dogwood-ts/postgres` loads and works without the driver (it takes the
// caller's pool and never imports `pg`), that it fails closed, and that the
// package's internals cannot be imported. It must not import anything except
// `dogwood-ts`, `dogwood-ts/postgres` and Node built-ins.
import assert from 'node:assert/strict';
import { DogwoodError, parseTraceLine } from 'dogwood-ts';
import * as postgres from 'dogwood-ts/postgres';
import { PostgresEngine } from 'dogwood-ts/postgres';

await assert.rejects(import('pg'), { code: 'ERR_MODULE_NOT_FOUND' }, 'this project must not have pg installed, or the check proves nothing');

const schema = `
namespace Ops {
  entity Agent; entity Gateway;
  action "Read" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { doc: String } } };
}`;
const eventSchema = `
decision event <A>::request { ...inputs(A), pin callerPrincipal: principalType(A) = principal, callerResource: resourceType(A), requestId: String }`;
const policies = 'permit (principal, action == Ops::Action::"Read", resource) when { Docs::Safe(context.input.doc).ok };';
const providers = {
  declarations: { availableProviders: { 'Docs::Safe': {
    argumentTypes: [{ paramType: 'string' }],
    outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] },
  } } },
  implementations: { 'Docs::Safe': async ([doc]) => ({ ok: doc === 'd' }) },
};
const request = (doc) => parseTraceLine(
  `@1 scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") request_context(input: { doc: "${doc}" }) ` +
  `Ops::Action::"Read"::request(input: { doc: "${doc}" }, callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "r")`);

// No database: the request is denied with the reason, and the promise does not reject.
const unreachable = new PostgresEngine({ policies, schema, eventSchema, providers }, { pool: { connect: () => Promise.reject(new Error('connection refused')) } });
assert.deepEqual(await unreachable.process(request('d')), {
  recorded: false, reason: 'connection refused', decision: { allowed: false, rules: [], errors: ['connection refused'] },
});

// A stand-in for a `pg.Pool` that answers the store's statements for one empty partition key:
// enough to run a whole transaction (lock, stamp, window, provider, insert, commit) in the compiled code.
function standIn(fingerprint, commitTag) {
  const statements = [];
  const client = {
    async query(text, values = []) {
      statements.push(text);
      // The lock statement reads nothing: what the store is bound to comes back with the key's row, read under the lock.
      if (/pg_advisory_xact_lock/.test(text)) { assert.equal(text, 'SELECT pg_advisory_xact_lock($1::bigint)'); return { rows: [{}] }; }
      if (/^\s*UPDATE /.test(text)) return { rows: [], rowCount: 0 };
      if (/^\s*INSERT INTO .*keys/.test(text)) {
        return { rows: [{ key_id: '1', last_ts: '1700000000', last_seq: '1', live: '1', bytes: String(values[2]), gap_at: null, gap_count: '0', gap_cause: null, clock: '1700000000', fingerprint, schema_version: '1', gen: 'g', prev_gen: null, epoch: 'e' }], rowCount: 1 };
      }
      if (/^\s*SELECT ts::text/.test(text)) return { rows: [] };
      if (/^\s*INSERT INTO .*events/.test(text)) { assert.equal(values.length, 8); assert.match(String(values[7]), /^[0-9]+$/, 'the event is stored with its size'); return { rows: [], rowCount: 1 }; }
      if (text === 'COMMIT') return { rows: [], command: commitTag };
      return { rows: [], command: text.split(' ')[0] };
    },
    release() {},
  };
  return { pool: { connect: async () => client }, statements };
}
const probe = new PostgresEngine({ policies, schema, eventSchema, providers }, { pool: standIn('', 'COMMIT').pool });
assert.match(probe.store.fingerprint, /^[0-9a-f]{64}$/, 'the fingerprint is a SHA-256 from node:crypto');

const ok = standIn(probe.store.fingerprint, 'COMMIT');
const engine = new PostgresEngine({ policies, schema, eventSchema, providers }, { pool: ok.pool });
assert.deepEqual(await engine.process(request('d')), { recorded: true, ts: 1700000000, seq: 1, decision: { allowed: true, rules: [0], errors: [] } });
assert.equal(ok.statements[0], 'BEGIN ISOLATION LEVEL READ COMMITTED');
assert.equal(ok.statements.at(-1), 'COMMIT');
assert.equal((await engine.process(request('other'))).decision?.allowed, false, 'the provider says no');

// The same transaction whose COMMIT is not confirmed is a deny.
const aborted = new PostgresEngine({ policies, schema, eventSchema, providers }, { pool: standIn(probe.store.fingerprint, 'ROLLBACK').pool });
const unconfirmed = await aborted.process(request('d'));
assert.deepEqual([unconfirmed.recorded, unconfirmed.decision?.allowed, unconfirmed.commitUnknown], [false, false, true]);
// And a store bound to another event schema is refused.
const foreign = new PostgresEngine({ policies, schema, eventSchema, providers }, { pool: standIn('0'.repeat(64), 'COMMIT').pool });
assert.match((await foreign.process(request('d'))).reason, /different event schema or partition definition/);

// The test-only hooks are not exported, and nothing outside the two entry points can be imported.
assert.equal(Object.keys(postgres).some((name) => /hook|unsafe/i.test(name)), false);
const internals = [
  'dogwood-ts/postgres-store', 'dogwood-ts/dist/postgres-store.js', 'dogwood-ts/dist/postgres.js', 'dogwood-ts/dist/index.js',
  'dogwood-ts/dist/engine.js', 'dogwood-ts/dist/codec.js', 'dogwood-ts/src/postgres-store.ts', 'dogwood-ts/postgres/internal',
  'dogwood-ts/postgres/internal/unvalidated', 'dogwood-ts/internal/unvalidated', 'dogwood-ts/internal/unvalidated.js',
  'dogwood-ts/dist/internal/unvalidated.js', 'dogwood-ts/src/internal/unvalidated.ts',
];
for (const specifier of internals) {
  await assert.rejects(import(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, `${specifier} must not be importable`);
}

// Validation cannot be switched off through this entry point either: it exports no key for that, and the
// published package has no switch (smoke-internals.mjs proves that by importing the internal files by path).
assert.deepEqual(Object.keys(postgres).filter((name) => typeof postgres[name] === 'symbol'), [], 'the Postgres entry point exports no symbol');
const illTyped = { policies: 'permit (principal, action == Ops::Action::"Read", resource) when { principal.nope == 1 };', schema, eventSchema };
const anyPool = { pool: standIn('', 'COMMIT').pool };
assert.throws(() => new PostgresEngine(illTyped, anyPool), DogwoodError, 'a policy set that does not type check does not load');
assert.throws(() => new PostgresEngine({ ...illTyped, unsafeSkipValidation: true }, anyPool), DogwoodError, 'no option skips validation');
assert.throws(() => new PostgresEngine(illTyped, { ...anyPool, unsafeSkipValidation: true }), DogwoodError, 'no store option skips validation');
for (const lookAlike of [Symbol('dogwood-ts unvalidated load'), Symbol.for('dogwood-ts unvalidated load'), true, 'UNVALIDATED', {}]) {
  assert.throws(() => new PostgresEngine(illTyped, anyPool, lookAlike), DogwoodError, 'a look-alike key does not skip validation');
}
console.log(`smoke-postgres: dogwood-ts/postgres loads without pg, allows only on a confirmed commit, fails closed; ${internals.length} deep imports refused and validation cannot be skipped`);
