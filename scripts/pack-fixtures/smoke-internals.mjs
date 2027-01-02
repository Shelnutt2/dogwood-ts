// Copied into an empty project by scripts/pack-check.mjs and run against the
// installed tarball.
//
// The package's `exports` map keeps `import 'dogwood-ts/dist/…'` from
// resolving, but it does nothing about an import by file path: anything in
// node_modules/dogwood-ts/dist/ can be loaded that way. So this imports every
// shipped file by path and proves that the two test-only switches the
// repository has (loading a policy set without validation, and the Postgres
// store's test hooks) do not exist in what is published, whichever file is
// imported and whatever is put on Object.prototype.
//
// It must not import anything except Node built-ins and files of the
// installed package, by path.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = join(dirname(fileURLToPath(import.meta.url)), 'node_modules', 'dogwood-ts', 'dist');
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
const modules = new Map();
for (const file of walk(dist).filter((name) => name.endsWith('.js')).sort()) {
  modules.set(relative(dist, file).split(sep).join('/'), await import(pathToFileURL(file).href));
}
assert.ok(modules.size >= 20, 'every shipped module was imported by path');

// 1. Nothing any shipped file exports sets a hook or turns validation off, and no export is a key (a symbol).
const suspicious = [], symbols = [];
for (const [path, module] of modules) {
  for (const name of Object.keys(module)) {
    if (/unsafe|hook|unvalidated|validation|skip|assert\w*incremental|everyenvironment|observer|typecheckmode/i.test(name)) suspicious.push(`${path}: ${name}`);
    if (typeof module[name] === 'symbol') symbols.push(`${path}: ${name}`);
  }
}
assert.deepEqual(suspicious, [
  'internal/assert-incremental.js: assertsIncremental', 'internal/test-hooks.js: testHooks',
  'internal/typecheck-mode.js: checksEveryEnvironment', 'internal/typecheck-mode.js: typecheckObserver', 'internal/unvalidated.js: validationIsOff',
]);
assert.deepEqual(symbols, []);

// 2. The two internal modules, imported by path, are inert.
const validation = modules.get('internal/unvalidated.js');
assert.deepEqual(Object.keys(validation), ['validationIsOff']);
assert.equal(validation.validationIsOff(), false);
const asserting = modules.get('internal/assert-incremental.js');
assert.deepEqual(Object.keys(asserting), ['assertsIncremental']);
assert.equal(asserting.assertsIncremental(), false);
const hooks = modules.get('internal/test-hooks.js');
assert.deepEqual(Object.keys(hooks), ['testHooks']);
const none = hooks.testHooks({});
assert.equal(Object.getPrototypeOf(none), null);
assert.equal(Object.isFrozen(none), true);
assert.deepEqual(Reflect.ownKeys(none), []);
assert.throws(() => { none.skipKeyLock = true; }, TypeError, 'the answer cannot be written to');
// The type checker's test switch (check every request environment one at a time, and count) is not there either.
const typecheckMode = modules.get('internal/typecheck-mode.js');
assert.deepEqual(Object.keys(typecheckMode), ['checksEveryEnvironment', 'typecheckObserver']);
assert.equal(typecheckMode.checksEveryEnvironment(), false);
assert.equal(typecheckMode.typecheckObserver(), undefined);
assert.throws(() => { typecheckMode.typecheckObserver = () => () => undefined; }, TypeError);
// A module's exports cannot be replaced from outside it.
assert.throws(() => { validation.validationIsOff = () => true; }, TypeError);
assert.throws(() => { hooks.testHooks = () => ({ skipKeyLock: true }); }, TypeError);
assert.throws(() => { hooks.unsafeSetTestHooks = () => undefined; }, TypeError);

// 3. Validation cannot be skipped, through any file and with anything on Object.prototype.
const schema = `
namespace Ops {
  entity Agent; entity Gateway;
  action "Read" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { doc: String } } };
}`;
const eventSchema = `
decision event <A>::request { ...inputs(A), pin callerPrincipal: principalType(A) = principal, callerResource: resourceType(A), requestId: String }`;
const illTyped = { policies: 'permit (principal, action == Ops::Action::"Read", resource) when { principal.nope == 1 };', schema, eventSchema };
const { DogwoodError } = modules.get('lexer.js');
const engines = [modules.get('engine.js').Engine, modules.get('index.js').Engine];
assert.equal(engines[0], engines[1], 'the entry point and the file are the same module');
const polluted = {
  skipKeyLock: true, now: () => 5, hash: () => 1n, at: () => { throw new Error('an inherited hook ran'); },
  validationIsOff: () => true, unvalidated: true, UNVALIDATED: true, unsafeSkipValidation: true, depth: 1, onPolicyError: 'skip', onHistoryGap: 'report',
};
let attempts = 0;
const refusesIllTyped = (label) => {
  for (const Engine of engines) {
    for (const extra of [[], [Symbol('dogwood-ts unvalidated load')], [Symbol.for('dogwood-ts unvalidated load')], [true], ['UNVALIDATED'], [{}]]) {
      assert.throws(() => new Engine(illTyped, ...extra), DogwoodError, `${label}: a policy set that does not type check does not load`);
      assert.throws(() => new Engine({ ...illTyped, unsafeSkipValidation: true }, ...extra), DogwoodError, label);
      attempts += 2;
    }
  }
};
refusesIllTyped('as installed');

// 4. The Postgres store takes the key lock and the database clock, whatever a hook could have been.
const { PostgresEngine } = modules.get('postgres.js');
const { PostgresStore } = modules.get('postgres-store.js');
assert.equal(modules.get('postgres.js').PostgresStore, PostgresStore);
const policies = 'permit (principal, action == Ops::Action::"Read", resource);';
const request = () => modules.get('trace.js').parseTraceLine(
  '@1 scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") request_context(input: { doc: "d" }) ' +
  'Ops::Action::"Read"::request(input: { doc: "d" }, callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "r")');
function standIn(fingerprint) {
  const log = [];
  const client = {
    async query(text, values = []) {
      log.push({ text, values });
      if (/pg_advisory_xact_lock/.test(text)) return { rows: [{}] };
      if (/^\s*UPDATE /.test(text)) return { rows: [], rowCount: 0 };
      if (/^\s*INSERT INTO .*keys/.test(text)) {
        return { rows: [{ key_id: '1', last_ts: '1700000000', last_seq: '1', live: '1', bytes: String(values[2]), gap_at: null, gap_count: '0', gap_cause: null, clock: '1700000000', fingerprint, schema_version: '1', gen: 'g', prev_gen: null, epoch: 'e' }], rowCount: 1 };
      }
      if (/^\s*SELECT ts::text/.test(text)) return { rows: [] };
      if (/^\s*INSERT INTO .*events/.test(text)) return { rows: [], rowCount: 1 };
      if (text === 'COMMIT') return { rows: [], command: 'COMMIT' };
      return { rows: [], command: text.split(' ')[0] };
    },
    release() {},
  };
  return { pool: { connect: async () => client }, log };
}
const fingerprint = new PostgresEngine({ policies, schema, eventSchema }, { pool: standIn('').pool }).store.fingerprint;
async function locksAndStamps(label) {
  const db = standIn(fingerprint);
  const engine = new PostgresEngine({ policies, schema, eventSchema }, { pool: db.pool });
  // Whatever the repository's tests can do to a store, tried on this one: there is no setter to call, and a
  // hook left on the store object itself is not read.
  Object.assign(engine.store, { skipKeyLock: true, now: () => 5, hash: () => 1n, hooks: { skipKeyLock: true, now: () => 5 } });
  assert.equal(hooks.testHooks(engine.store), none);
  const outcome = await engine.process(request());
  assert.deepEqual(outcome, { recorded: true, ts: 1700000000, seq: 1, decision: { allowed: true, rules: [0], errors: [] } }, label);
  const texts = db.log.map((q) => q.text);
  assert.equal(texts[0], 'BEGIN ISOLATION LEVEL READ COMMITTED');
  const lock = db.log.find((q) => q.text === 'SELECT pg_advisory_xact_lock($1::bigint)');
  assert.ok(lock, `${label}: the key lock is taken`);
  assert.match(String(lock.values[0]), /^-?[0-9]{6,}$/, 'with the SHA-256 lock id, not a replaced hash');
  assert.ok(texts.indexOf(lock.text) < texts.findIndex((text) => /^\s*UPDATE /.test(text)), 'before the key is read');
  const stamps = db.log.filter((q) => /^\s*(UPDATE|INSERT INTO) .*keys/s.test(q.text));
  assert.equal(stamps.length, 2);
  for (const q of stamps) {
    assert.match(q.text, /clock_timestamp\(\)/, `${label}: the stamp is the database clock`);
    // The key's lock id, the key, the event's size, and the lock id of the store-wide gap's row: no time among them.
    assert.equal(q.values.length, 4, 'and no time is sent from the client');
    assert.match(String(q.values[2]), /^[0-9]+$/);
    assert.match(String(q.values[3]), /^-?[0-9]{6,}$/);
    assert.notEqual(q.values[0], '1');
  }
}
await locksAndStamps('as installed');

// 5. The same, with every name a switch has ever had on Object.prototype.
for (const [name, value] of Object.entries(polluted)) Object.prototype[name] = value;
try {
  assert.equal(validation.validationIsOff(), false);
  assert.equal(hooks.testHooks({}), none);
  refusesIllTyped('with Object.prototype polluted');
  await locksAndStamps('with Object.prototype polluted');
} finally {
  for (const name of Object.keys(polluted)) delete Object.prototype[name];
}

console.log(`smoke-internals: ${modules.size} shipped files imported by path; no way to skip validation (${attempts} attempts refused) and no test hooks: the store takes the key lock and the database clock`);
