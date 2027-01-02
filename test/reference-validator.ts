/**
 * Both validators behind one interface: the reference `dogwood validate`
 * (a binary, given the case as files) and this package's load-time
 * validation. Shared by `validator-parity.ts` (the corpora and the
 * hand-written cases), `validator-cases-record.ts` (the recorded fixture) and
 * `validator-gen/run.ts` (generated cases).
 *
 * The reference binary only reads what it is given as data; nothing from a
 * case is executed.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Engine, DogwoodError, type Options } from '../src/index.ts';
import { TypecheckError, describeFinding } from '../src/typecheck.ts';
import { corpusProviders } from './rhai-providers.ts';

/** One policy set as both validators are given it. */
export interface Case {
  corpus: string;
  name: string;
  policies: string;
  schema: string;
  /** Absent: each side uses its built-in event schema. */
  eventSchema?: string;
  /** A macro library passed beside the policies (`--macros`). */
  macros?: string;
  /** Path of a `providers.json`, when the case has one on disk. */
  providers?: string;
  /** The text of a `providers.json`, for a case that carries its own. */
  providersJson?: string;
  /** For this repository's own cases: whether the reference is expected to accept. */
  expectAccept?: boolean;
}

/**
 * A verdict and where the validator stopped. For the reference: `parse`
 * (syntax or macro error, from `check-parse`), `lower` (a fatal error after
 * parsing), or the codes of its validation findings (`extension` for temporal
 * and provider findings, `cedar`, `context`, `schema`). For this package:
 * `lexer`, `parser`, `macro`, `schema`, `temporal` (validate.ts and
 * temporal-validity.ts), `provider` (providers.ts, provider-validate.ts), or
 * for the type checker the kinds of its findings (`cedar-syntax`,
 * `cedar-type`, `cedar-promoted`, `cedar-context`, `cedar-schema`).
 */
export interface Verdict { accepted: boolean; classes: string[]; messages: string[] }

/**
 * A cap on reference processes shared by every script running on the machine:
 * with `DOGWOOD_REF_SLOTS=<directory>` set, a reference process runs only
 * while holding one of `DOGWOOD_REF_MAX` (default 6) slot directories in it.
 * A slot whose holder has exited is taken over.
 */
async function withSlot<T>(f: () => Promise<T>): Promise<T> {
  const root = process.env['DOGWOOD_REF_SLOTS'];
  if (!root) return f();
  const max = Number(process.env['DOGWOOD_REF_MAX'] ?? 6);
  mkdirSync(root, { recursive: true });
  for (;;) {
    for (let i = 0; i < max; i++) {
      const slot = join(root, `slot-${i}`);
      try { mkdirSync(slot); } catch {
        // Held. Take it over only if the holder is gone.
        let pid = NaN;
        try { pid = Number(readFileSync(join(slot, 'pid'), 'utf8')); } catch { continue; }
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        if (alive) continue;
        try { rmSync(slot, { recursive: true, force: true }); mkdirSync(slot); } catch { continue; }
      }
      writeFileSync(join(slot, 'pid'), String(process.pid));
      try { return await f(); } finally { try { rmSync(join(slot, 'pid'), { force: true }); rmdirSync(slot); } catch { /* taken over */ } }
    }
    await new Promise((r) => setTimeout(r, 5 + Math.random() * 20));
  }
}

/** A scratch directory for the files the reference is given, and the function that runs it. */
export function referenceRunner(bin: string): { reference: (c: Case) => Promise<Verdict>; close: () => void } {
  const scratch = mkdtempSync(join(tmpdir(), 'dogwood-parity-'));
  let scratchDirs = 0;
  type Report = { passed?: boolean; message?: string; errors?: { code: string; message: string }[] };
  const run = (args: string[]) => withSlot(() => new Promise<{ status: number | null; json?: Report; raw: string }>((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') { reject(error); return; }
      let json: Report | undefined;
      try { json = JSON.parse(stdout) as Report; } catch { json = undefined; }
      resolve({ status: error ? (error.code as number) : 0, json, raw: (stdout + stderr).trim() });
    });
  }));
  async function reference(c: Case): Promise<Verdict> {
    const dir = join(scratch, String(scratchDirs++));
    mkdirSync(dir);
    const file = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p; };
    const providers = c.providers ?? (c.providersJson === undefined ? undefined : file('providers.json', c.providersJson));
    const common = ['--format', 'json', ...(c.eventSchema === undefined ? [] : ['--event-schema', file('event.dwschema', c.eventSchema)]),
      ...(c.macros === undefined ? [] : ['--macros', file('macros.dw', c.macros)]),
      ...(providers ? ['--providers', providers] : [])];
    const policies = file('policies.dw', c.policies);
    try {
      const v = await run(['validate', '--policy-schema', file('schema.cedarschema', c.schema), ...common, policies]);
      if (v.status === 0 && v.json?.passed === true) return { accepted: true, classes: [], messages: [] };
      if (v.status === 0) throw new Error(`${c.corpus}/${c.name}: the reference exited 0 without accepting: ${v.raw.slice(0, 300)}`);
      if (v.json?.errors?.length) {
        return { accepted: false, classes: [...new Set(v.json.errors.map((e) => e.code))].sort(), messages: v.json.errors.map((e) => `${e.code}: ${e.message}`) };
      }
      if (v.json?.message === undefined) throw new Error(`${c.corpus}/${c.name}: the reference exited ${v.status} without a diagnostic: ${v.raw.slice(0, 300)}`);
      const parsed = await run(['check-parse', ...common, policies]);
      return { accepted: false, classes: [parsed.status === 0 ? 'lower' : 'parse'], messages: [v.json.message] };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { reference, close: () => rmSync(scratch, { recursive: true, force: true }) };
}

/** This package's verdict on a case: what `new Engine(...)` does with it. */
export function ours(c: Case): Verdict {
  const options: Options = { policies: c.policies, schema: c.schema, ...(c.eventSchema === undefined ? {} : { eventSchema: c.eventSchema }), ...(c.macros === undefined ? {} : { macros: c.macros }) };
  const declarations = c.providers ? readFileSync(c.providers, 'utf8') : c.providersJson;
  if (declarations !== undefined) {
    // Stub implementations: nothing of a case's scripts is read or run, and a case is not rejected for having nothing to run.
    options.providers = { declarations, implementations: corpusProviders(c.providers ? dirname(c.providers) : '', declarations, true).implementations };
  }
  try {
    new Engine(options);
    return { accepted: true, classes: [], messages: [] };
  } catch (e) {
    if (!(e instanceof DogwoodError)) throw new Error(`${c.corpus}/${c.name}: crashed instead of rejecting: ${(e as Error).stack}`);
    if (e instanceof TypecheckError) return { accepted: false, classes: [...new Set(e.findings.map((f) => `cedar-${f.kind}`))].sort(), messages: e.findings.map(describeFinding) };
    return { accepted: false, classes: [stage(e)], messages: [e.message] };
  }
}
/** The module that raised the error names the stage; tokens are read lazily, so a lexer frame wins. */
function stage(e: DogwoodError): string {
  const frames = (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l));
  if (frames.some((l) => /\bat lex \(/.test(l))) return 'lexer';
  for (const l of frames) {
    const file = /\/src\/([a-z-]+)\.ts/.exec(l)?.[1];
    if (file === 'parser') return 'parser';
    if (file === 'providers' || file === 'provider-validate') return 'provider';
    if (file === 'macros' || file === 'engine') return 'macro';
    if (file === 'validate' || file === 'temporal-validity') return 'temporal';
    if (file === 'schema' || file === 'cedar-schema' || file === 'event-schema') return 'schema';
  }
  return 'unknown';
}

/** The reference classes each of our classes may correspond to. */
export const SAME_CLASS: Record<string, string[]> = {
  lexer: ['parse'],
  parser: ['parse'],
  // The reference expands macros while parsing; a use it cannot type is found when lowering.
  macro: ['parse', 'lower'],
  // validate.ts covers what the reference splits between its temporal well-formedness
  // check (fatal, before lowering) and its temporal type checker (`extension` findings).
  temporal: ['parse', 'lower', 'extension'],
  'cedar-syntax': ['parse', 'lower'],
  'cedar-type': ['cedar'],
  'cedar-promoted': ['cedar'],
  // The reference reports its context-read and enumerated-type findings under the code `extension`.
  'cedar-context': ['extension'],
  'cedar-schema': ['extension', 'lower'],
  schema: ['lower', 'schema'],
  // Provider declarations and argument forms are refused before validation (fatal); the rest are validation findings.
  provider: ['parse', 'lower', 'extension'],
};
export const sameClass = (ref: Verdict, us: Verdict): boolean => us.classes.some((k) => (SAME_CLASS[k] ?? []).some((x) => ref.classes.includes(x)));
