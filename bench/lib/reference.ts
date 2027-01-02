/**
 * The same workloads through the reference implementation, where it can be
 * driven from here:
 *
 * - `cli`: the reference's `dogwood replay` binary. It replays a whole trace
 *   file per process, so a run includes process start, lowering the policies
 *   and parsing the trace. The cost of one decision is taken as the difference
 *   between replaying a history plus D requests and the same history plus one
 *   request, divided by D - 1. This engine is timed the same way through
 *   `bench/replay-cli.ts`, and also in-process for contrast.
 * - `wasm`: the published `@aws/dogwood-wasm` package's live authorizer, called
 *   in-process once per event, exactly as `Engine.process` is.
 *
 * Neither is part of this repository. Point at them with environment
 * variables; when one is missing the scenario reports `skipped` and says so.
 *
 *   DOGWOOD_CLI=/path/to/dogwood            (or DOGWOOD_REPO=/path/to/dogwood, using target/release/dogwood)
 *   DOGWOOD_WASM_DIR=/path/to/node_modules/@aws/dogwood-wasm
 *   BENCH_SCRATCH=/path/for/generated/traces  (default: the system temp directory)
 *
 * The policies and traces the CLI reads are written to a directory of this run
 * alone and removed afterwards (lib/scratch.ts).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Event, Value } from '../../src/index.ts';
import { buildEngine, engineOptions, sources } from './driver.ts';
import { REPO_ROOT } from './machine.ts';
import { baseResult } from './measure.ts';
import { removeScratch, scratchDir, writePrivate } from './scratch.ts';
import { median, summarize } from './stats.ts';
import type { ReferenceScenario, Reporter, ScenarioResult, Table } from './types.ts';
import { DEFAULT_SPEC, historyEvent, requestEvent, toTraceLine, type WorkloadSpec } from './workload.ts';

const now = () => performance.now();
const round = (n: number, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);
const RAISED = { historyLimit: 'raised', stepBudget: 'default' } as const;

// ---------------------------------------------------------------- reference CLI

export function cliPath(): string | undefined {
  const explicit = process.env['DOGWOOD_CLI'];
  if (explicit) return explicit;
  const repo = process.env['DOGWOOD_REPO'];
  return repo ? join(repo, 'target', 'release', 'dogwood') : undefined;
}

/** `started` is false when the program could not be run at all: no such file, or not one this user may execute. */
export function spawnTimed(cmd: string, args: string[]): { ms: number; stdout: string; ok: boolean; stderr: string; started: boolean } {
  const t = now();
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  const code = (r.error as { code?: unknown } | undefined)?.code;
  return { ms: now() - t, stdout: r.stdout ?? '', ok: r.status === 0, stderr: (r.stderr ?? '').slice(0, 300), started: code !== 'ENOENT' && code !== 'EACCES' && code !== 'ENOTDIR' };
}

/**
 * The reference CLI, found by running it: its path and what it says its
 * version is, or `missing` with the path that was tried (none when nothing is
 * configured). Whether the file exists is not asked first; it is run, and a
 * binary that is not there is the error of that one call.
 */
export function referenceCli(): { path: string; version: string } | { missing: string | undefined } {
  const path = cliPath();
  if (!path) return { missing: undefined };
  const r = spawnTimed(path, ['--version']);
  return r.started ? { path, version: r.stdout.trim() } : { missing: path };
}

/** Verdict lines with whitespace collapsed and rule indexes sorted: the reference lists determining rules in no fixed order. */
const verdictLines = (stdout: string) => stdout.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
  .map((l) => l.replace(/\[rules: ([\d, ]+)\]/, (_m, list: string) => `[rules: ${list.split(',').map(Number).sort((x, y) => x - y).join(', ')}]`));

function runCli(sc: ReferenceScenario, io: Reporter): ScenarioResult {
  const started = now();
  const res = baseResult(sc, { target: 'cli', quick: sc.quick });
  const found = referenceCli();
  if ('missing' in found) {
    res.status = 'skipped';
    res.notes.push(`the reference CLI was not found${found.missing ? ` at ${found.missing}` : ''}: set DOGWOOD_CLI to a built \`dogwood\` binary, or DOGWOOD_REPO to a checkout with target/release/dogwood`);
    return res;
  }
  const { path: cli, version } = found;
  res.params['reference'] = version;
  const dir = scratchDir('reference');
  try {
    replayThroughCli(sc, io, res, cli, version, dir);
  } finally {
    removeScratch(dir);
  }
  res.wallMs = Math.round(now() - started);
  return res;
}

function replayThroughCli(sc: ReferenceScenario, io: Reporter, res: ScenarioResult, cli: string, version: string, dir: string): void {
  const spec: WorkloadSpec = { ...DEFAULT_SPEC };
  const src = sources(spec);
  const file = (name: string, text: string) => writePrivate(dir, name, text);
  const policy = file('policy.dw', src.policies), schema = file('schema.cedarschema', src.schema), events = file('events.dwschema', src.eventSchema);
  const replayTs = join(REPO_ROOT, 'bench', 'replay-cli.ts');
  const sizes: [n: number, d: number][] = sc.quick ? [[100, 200], [1000, 200]] : [[100, 200], [1000, 200], [10_000, 100], [100_000, 20]];
  const runs = sc.quick ? 2 : 3;
  const table: Table = {
    title: `Whole-trace replay in a fresh process: reference CLI (${version}) against \`node bench/replay-cli.ts\`, typical 10-rule set, one key`,
    columns: ['history events', 'D', 'reference: history + 1 request (s)', 'reference: history + D requests (s)', 'reference: per added decision (ms)',
      'dogwood-ts: history + 1 (s)', 'dogwood-ts: history + D (s)', 'dogwood-ts: per added decision (ms)', 'dogwood-ts in-process decision p50 (ms)', 'verdicts agreeing'],
    rows: [],
  };
  res.tables = [table];
  res.metrics = {};
  let mismatches = 0;
  for (const [n, d] of sizes) {
    io.phase(`reference CLI at ${n} history events`);
    const history = Array.from({ length: n }, (_, i) => toTraceLine(historyEvent(spec, 0, i)));
    const requests = Array.from({ length: d }, (_, j) => toTraceLine(requestEvent(spec, 0, n, j)));
    const one = file(`trace-${n}-1.log`, [...history, requests[0]!].join('\n') + '\n');
    const many = file(`trace-${n}-${d}.log`, [...history, ...requests].join('\n') + '\n');
    const time = (cmd: string, lead: string[], trace: string) => {
      const all = Array.from({ length: runs }, () => spawnTimed(cmd, [...lead, trace]));
      const bad = all.find((r) => !r.ok);
      if (bad) throw new Error(`${cmd} failed on ${trace}: ${bad.stderr}`);
      return { ms: median(all.map((r) => r.ms)), stdout: all[0]!.stdout };
    };
    const refArgs = ['replay', policy, '--policy-schema', schema, '--event-schema', events, '--trace'];
    const tsArgs = [replayTs, policy, schema, events];
    const ref1 = time(cli, refArgs, one), refD = time(cli, refArgs, many);
    const ts1 = time(process.execPath, tsArgs, one), tsD = time(process.execPath, tsArgs, many);
    const perRef = (refD.ms - ref1.ms) / (d - 1), perTs = (tsD.ms - ts1.ms) / (d - 1);

    const driver = buildEngine(engineOptions(src, RAISED));
    for (let i = 0; i < n; i++) driver.process(historyEvent(spec, 0, i));
    const inProcess = summarize(Array.from({ length: d }, (_, j) => { const ev = requestEvent(spec, 0, n, j); const t = now(); driver.process(ev); return now() - t; }));

    const a = verdictLines(refD.stdout), b = verdictLines(tsD.stdout);
    let agree = 0;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] === b[i]) agree++;
      else if (mismatches++ === 0) res.notes.push(`VERDICT MISMATCH at ${n} history events, decision ${i}: reference "${a[i]}", dogwood-ts "${b[i]}"`);
    }
    table.rows.push([n, d, round(ref1.ms / 1000, 3), round(refD.ms / 1000, 3), round(perRef, 3), round(ts1.ms / 1000, 3), round(tsD.ms / 1000, 3), round(perTs, 3), round(inProcess.p50, 3), `${agree}/${Math.max(a.length, b.length)}`]);
    res.metrics[`referencePerDecisionMs@${n}`] = round(perRef, 3);
    res.metrics[`tsProcessPerDecisionMs@${n}`] = round(perTs, 3);
    io.partial(res);
  }
  res.metrics['verdictMismatches'] = mismatches;
  res.notes.push(
    'whole-trace times include process start, policy loading and trace parsing for both implementations (and Node start-up plus TypeScript stripping for dogwood-ts)',
    '"per added decision" is (time with D requests - time with 1 request) / (D - 1): start-up and history loading cancel, run-to-run noise does not',
    mismatches ? `${mismatches} verdict line(s) differed from the reference` : 'every verdict line, including the determining rules, matched the reference',
  );
}

// ---------------------------------------------------------------- wasm live authorizer

interface WasmAuthorizer { isAuthorized(ev: unknown): { allowed: boolean; determining_rules: number[]; errors: string[] } | undefined; free(): void }
interface WasmModule { DogwoodAuthorizer: new (policies: string, schema: string, eventSchema: string) => WasmAuthorizer }

function toWasmValue(v: Value): unknown {
  if (typeof v !== 'object') return v;
  switch (v.k) {
    case 'long': return Number(v.v);
    case 'entity': return { __entity: { type: v.type, id: v.id } };
    case 'set': return v.items.map(toWasmValue);
    case 'record': return Object.fromEntries([...v.fields].map(([k, x]) => [k, toWasmValue(x)]));
    default: throw new Error(`no wasm rendering for ${v.k}`);
  }
}
/** The live authorizer takes grouped records only and mirrors the caller fields from the scope itself. */
function toWasmEvent(ev: Event): unknown {
  const groups = (m: Map<string, Value>) => Object.fromEntries([...m].filter(([, v]) => typeof v === 'object' && v.k === 'record').map(([k, v]) => [k, toWasmValue(v)]));
  return {
    action: `${ev.ns}::${ev.action}`, kind: ev.kind, timestamp: ev.ts, principal: ev.principal, resource: ev.resource,
    logged: groups(ev.logged), context: groups(ev.context),
    entities: [...ev.entities].map(([id, data]) => {
      const m = /^(.*)::(".*")$/.exec(id)!;
      return { type: m[1]!, id: JSON.parse(m[2]!) as string, attrs: Object.fromEntries([...data.attrs].map(([k, v]) => [k, toWasmValue(v)])) };
    }),
  };
}

function runWasm(sc: ReferenceScenario, io: Reporter): ScenarioResult {
  const started = now();
  const res = baseResult(sc, { target: 'wasm', quick: sc.quick });
  const dir = process.env['DOGWOOD_WASM_DIR'];
  // One read: the package is there if its package.json can be read, and nothing is checked first and used after.
  let manifest: string | undefined;
  if (dir) {
    try {
      manifest = readFileSync(join(dir, 'package.json'), 'utf8');
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
    }
  }
  if (!dir || manifest === undefined) {
    res.status = 'skipped';
    res.notes.push('the wasm build was not found: install @aws/dogwood-wasm somewhere outside this repository and set DOGWOOD_WASM_DIR to its package directory');
    return res;
  }
  const pkg = JSON.parse(manifest) as { name: string; version: string; license?: string };
  res.params['reference'] = `${pkg.name}@${pkg.version} (${pkg.license ?? 'no licence field'})`;
  const wasm = createRequire(import.meta.url)(dir) as WasmModule;
  // The reference's default event schema, pinned to the caller: the only shape its live authorizer can be fed in full.
  const spec: WorkloadSpec = { ...DEFAULT_SPEC, pin: 'principal' };
  const src = sources(spec);
  const sizes: [n: number, d: number][] = sc.quick ? [[100, 100], [1000, 100]] : [[100, 200], [1000, 200], [10_000, 100], [100_000, 10]];
  const table: Table = {
    title: `In-process, one call per event: ${pkg.name}@${pkg.version} live authorizer against Engine.process, typical 10-rule set, default (principal-pinned) event schema, one key`,
    columns: ['history events', 'decisions (wasm / dogwood-ts)', 'wasm: load (ms)', 'wasm: append (µs/event)', 'wasm: decision p50 (ms)', 'wasm: p99 (ms)',
      'dogwood-ts: load (ms)', 'dogwood-ts: append (µs/event)', 'dogwood-ts: decision p50 (ms)', 'dogwood-ts: p99 (ms)', 'verdicts agreeing'],
    rows: [],
  };
  res.tables = [table];
  res.metrics = {};
  let mismatches = 0;
  const perSizeBudgetMs = sc.budgetMs * 0.8 / sizes.length;
  const side99 = (x: number, side: { ms: number[] }) => (side.ms.length ? round(x, 3) : '');
  for (const [n, d] of sizes) {
    io.phase(`wasm at ${n} history events`);
    const stop = now() + perSizeBudgetMs;
    // One engine at a time, so neither one's memory management is charged to the other.
    interface Side { load: number; appendMs: number; loaded: number; ms: number[]; verdicts: string[] }
    const run = (build: () => { prepare(ev: Event): () => string | undefined; close(): void }, until: number): Side => {
      let t = now();
      const engine = build();
      const side: Side = { load: now() - t, appendMs: 0, loaded: 0, ms: [], verdicts: [] };
      try {
        for (let i = 0; i < n && now() < until; i++, side.loaded++) {
          const call = engine.prepare(historyEvent(spec, 0, i));
          t = now(); call(); side.appendMs += now() - t;
        }
        if (side.loaded < n) return side;
        for (let j = 0; j < d && (j < 3 || now() < until); j++) {
          const call = engine.prepare(requestEvent(spec, 0, n, j));
          t = now(); const v = call(); side.ms.push(now() - t);
          side.verdicts.push(v ?? 'no decision');
        }
        return side;
      } finally {
        engine.close();
      }
    };
    const sorted = (rules: number[]) => [...rules].sort((a, b) => a - b).join(',');
    const w = run(() => {
      const auth = new wasm.DogwoodAuthorizer(src.policies, src.schema, src.eventSchema);
      return {
        // Converting the event to the wasm input shape happens in prepare(), outside the timed call.
        prepare: (ev) => { const input = toWasmEvent(ev); return () => { const r = auth.isAuthorized(input); return r && `${r.allowed}:${sorted(r.determining_rules)}`; }; },
        close: () => auth.free(),
      };
    }, now() + perSizeBudgetMs * 0.75);
    const t = run(() => {
      const driver = buildEngine(engineOptions(src, RAISED));
      return { prepare: (ev) => () => { const o = driver.process(ev).decision; return o && `${o.allowed}:${sorted(o.rules)}`; }, close: () => {} };
    }, stop);
    const perEvent = (s: Side) => (s.loaded ? round(s.appendMs / s.loaded * 1000, 1) : '');
    if (w.loaded < n || t.loaded < n) {
      res.status = 'partial';
      res.notes.push(`at ${n} history events, loading did not finish within its share of the budget (wasm ${w.loaded} loaded, dogwood-ts ${t.loaded} loaded)`);
    }
    const common = Math.min(w.verdicts.length, t.verdicts.length);
    let agree = 0;
    for (let j = 0; j < common; j++) {
      if (w.verdicts[j] === t.verdicts[j]) agree++;
      else if (mismatches++ === 0) res.notes.push(`VERDICT MISMATCH at ${n} history events, decision ${j}: wasm ${w.verdicts[j]}, dogwood-ts ${t.verdicts[j]}`);
    }
    if (w.loaded === n && w.ms.length < d) { res.status = 'partial'; res.notes.push(`at ${n} history events the wasm build completed ${w.ms.length} of ${d} decisions in its share of the budget`); }
    const ws = summarize(w.ms), ts = summarize(t.ms);
    const shown = (x: number, side: Side) => (side.ms.length ? round(x, 3) : 'did not finish');
    table.rows.push([n, `${w.ms.length} / ${t.ms.length}`, round(w.load, 1), perEvent(w), shown(ws.p50, w), side99(ws.p99, w), round(t.load, 1), perEvent(t), shown(ts.p50, t), side99(ts.p99, t), common ? `${agree}/${common}` : '']);
    if (w.ms.length) res.metrics[`wasmDecisionP50Ms@${n}`] = round(ws.p50, 3);
    if (t.ms.length) res.metrics[`tsDecisionP50Ms@${n}`] = round(ts.p50, 3);
    io.partial(res);
  }
  res.metrics['verdictMismatches'] = mismatches;
  res.notes.push(
    'both engines receive the same events in the same order, one engine after the other in one process; converting each event to the wasm input shape is outside the timed call',
    'the first row of each load column includes one-time compilation (wasm instantiation, JIT warm-up)',
    'the wasm authorizer keeps every event (no horizon pruning) and crosses the JS/wasm boundary on every call; that boundary cost is part of what a Node host would pay',
    mismatches ? `${mismatches} verdict(s) differed from the wasm build` : 'every verdict, including the determining rules, matched the wasm build',
  );
  res.wallMs = Math.round(now() - started);
  return res;
}

export function runReference(sc: ReferenceScenario, io: Reporter): ScenarioResult {
  return sc.target === 'cli' ? runCli(sc, io) : runWasm(sc, io);
}
