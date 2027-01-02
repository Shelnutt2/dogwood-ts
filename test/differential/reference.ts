/**
 * Runs the reference `dogwood` CLI on a case: `validate` decides accept or
 * reject, `replay` gives the per-decision verdicts. Nothing here is trusted
 * beyond its exit code and JSON output; every run has a timeout.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { writeCase, type Case, type CaseFiles, type Outcome, type Rejected, type Verdict } from './case.ts';

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }

/**
 * The child processes now running. When this process is told to stop (a `timeout`, Ctrl-C, a cancelled job),
 * they are stopped with it: the reference has no step budget, and a replay left behind can run for hours.
 */
const live = new Set<ChildProcess>();
let hooked = false;
function stopChildrenOnSignal(): void {
  if (hooked) return;
  hooked = true;
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) {
    process.once(signal, () => {
      for (const child of live) child.kill('SIGKILL');
      process.exit(code);
    });
  }
}

export function run(bin: string, args: string[], timeoutMs: number, options: { cwd?: string } = {}): Promise<RunResult> {
  stopChildrenOnSignal();
  return new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, killSignal: 'SIGKILL', windowsHide: true, ...options }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: number | string; killed?: boolean; signal?: string }) | null;
      const timedOut = Boolean(e && (e.killed || e.signal === 'SIGKILL'));
      const code = e ? (typeof e.code === 'number' ? e.code : null) : 0;
      live.delete(child);
      resolve({ code, stdout: String(stdout), stderr: String(stderr), timedOut });
    });
    live.add(child);
  });
}

export function referenceBin(): string {
  const bin = process.env['DOGWOOD_BIN'] ?? (process.env['DOGWOOD_REPO'] ? join(process.env['DOGWOOD_REPO'], 'target/release/dogwood') : '');
  if (!bin || !existsSync(bin)) {
    throw new Error('set DOGWOOD_BIN to the reference `dogwood` CLI built from the pinned commit (or DOGWOOD_REPO to a checkout with target/release/dogwood)');
  }
  return bin;
}

/** Keep i64 timestamps exact: JSON.parse would round anything past 2^53. */
const exactTimestamps = (json: string): string => json.replace(/("timestamp":\s*)(-?\d+)/g, '$1"$2"');

type Json = Record<string, unknown>;
function parseJson(text: string): Json | null {
  try {
    const v: unknown = JSON.parse(exactTimestamps(text));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
  } catch { return null; }
}

const common = (f: CaseFiles): string[] => [
  '--format', 'json',
  ...(f.eventSchema ? ['--event-schema', f.eventSchema] : []),
  ...(f.macros ? ['--macros', f.macros] : []),
];

export interface ReferenceOptions { bin: string; timeoutMs: number }

/** The reference's view of a case whose files are already on disk. */
export async function referenceOutcome(f: CaseFiles, o: ReferenceOptions): Promise<Outcome> {
  const v = await run(o.bin, ['validate', ...common(f), '--policy-schema', f.schema, f.policy], o.timeoutMs);
  if (v.timedOut) return { kind: 'error', message: `validate timed out after ${o.timeoutMs}ms` };
  const report = parseJson(v.stdout);
  if (!report) return { kind: 'error', message: `validate: exit ${v.code}, unparseable output: ${(v.stdout || v.stderr).slice(0, 300)}` };
  if (!('passed' in report)) {
    // A fatal parse, macro, lowering or schema error.
    return { kind: 'reject', stage: 'fatal', codes: [String(report['code'] ?? 'fatal')], messages: [String(report['message'] ?? '')] };
  }
  if (report['passed'] !== true) {
    const errors = (report['errors'] as Json[] | undefined) ?? [];
    return { kind: 'reject', stage: 'validation', codes: errors.map((e) => String(e['code'] ?? '')), messages: errors.map((e) => String(e['message'] ?? '')) };
  }

  const r = await run(o.bin, ['replay', ...common(f), '--policy-schema', f.schema, '--trace', f.trace, f.policy], o.timeoutMs);
  if (r.timedOut) return { kind: 'error', message: `replay timed out after ${o.timeoutMs}ms` };
  const out = parseJson(r.stdout);
  if (!out) return { kind: 'error', message: `replay: exit ${r.code}, unparseable output: ${(r.stdout || r.stderr).slice(0, 300)}` };
  if (!Array.isArray(out['verdicts'])) {
    // The policy set lowered under `validate`, so a fatal error here is the trace.
    return { kind: 'trace-error', message: String(out['message'] ?? '') };
  }
  const verdicts: Verdict[] = (out['verdicts'] as Json[]).map((x) => ({
    timestamp: String(x['timestamp']),
    allow: x['verdict'] === 'allow',
    rules: [...(x['determining_rules'] as number[])].sort((a, b) => a - b),
    errors: (x['errors'] as string[]) ?? [],
  }));
  const rejected: Rejected[] = ((out['rejected'] as Json[] | undefined) ?? []).map((x) => ({ position: Number(x['position']), reason: String(x['reason']) }));
  return { kind: 'accept', verdicts, rejected };
}

/** Bounded pool of worker slots; each slot owns one directory that is rewritten per case. */
export class Pool {
  private free: number[];
  private waiting: ((slot: number) => void)[] = [];

  constructor(size: number) { this.free = Array.from({ length: size }, (_, i) => i); }

  async use<T>(task: (slot: number) => Promise<T>): Promise<T> {
    const slot = this.free.pop() ?? (await new Promise<number>((resolve) => this.waiting.push(resolve)));
    try { return await task(slot); } finally {
      const next = this.waiting.shift();
      if (next) next(slot); else this.free.push(slot);
    }
  }
}

/** Write the case into the slot's directory and ask the reference about it. */
export function referenceOnCase(c: Case, slotDir: string, o: ReferenceOptions): Promise<Outcome> {
  return referenceOutcome(writeCase(c, slotDir), o);
}
