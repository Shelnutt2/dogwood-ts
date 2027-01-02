// Child process for the wasm oracle. It loads the third-party package
// `@aws/dogwood-wasm` (untrusted code: never loaded into the test process) and
// answers one JSON request per line on stdin with one JSON line on stdout.
// The parent starts it with no network and with Node's permission model
// restricted to reading the package directory; see wasm-oracle.ts.
'use strict';
const readline = require('node:readline');

const pkg = process.env.DOGWOOD_WASM_PKG;
let dw;
try {
  dw = require(pkg);
} catch (e) {
  process.stdout.write(JSON.stringify({ fatal: `cannot load ${pkg}: ${e && e.message}` }) + '\n');
  process.exit(2);
}

const nul = (x) => (x === undefined ? null : x);
const describe = (e) => {
  const d = e && e.diagnostic;
  return { name: e && e.name, message: d && d.message ? d.message : String(e && e.message), code: d && d.code };
};
// A wasm trap leaves the module unusable: answer, then exit so the parent starts a fresh one.
const trapped = (e) => e instanceof WebAssembly.RuntimeError || (e && e.name === 'RangeError');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const out = { id: req.id };
  let die = false;
  try {
    if (req.op === 'version') {
      out.version = require(require('node:path').join(pkg, 'package.json')).version;
    } else {
      try {
        out.validate = dw.validate(req.policy, req.schema, nul(req.eventSchema), null, nul(req.macros));
      } catch (e) {
        if (trapped(e)) throw e;
        out.validateError = describe(e);
      }
      if (out.validate && out.validate.passed) {
        try {
          // Timestamps past 2^53 would lose precision as JS numbers; the parent compares them as strings.
          out.replay = dw.replay(req.policy, req.schema, req.log, nul(req.eventSchema), null, nul(req.macros));
        } catch (e) {
          if (trapped(e)) throw e;
          out.replayError = describe(e);
        }
      }
    }
  } catch (e) {
    out.trap = `${e && e.name}: ${e && e.message}`;
    die = true;
  }
  process.stdout.write(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) + '\n', () => { if (die) process.exit(3); });
});
rl.on('close', () => process.exit(0));
