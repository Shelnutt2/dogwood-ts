/**
 * A second oracle: the published `@aws/dogwood-wasm` package.
 *
 * It is third-party code, so it is never imported here. It runs in a child
 * process with no network (`unshare -rn`, a fresh user + network namespace)
 * and under Node's permission model (read access to the package directory and
 * the child script only; no child processes, workers, addons or writes).
 *
 * The package is NOT a dependency of this repo. Install it yourself, outside
 * the repo, and point DOGWOOD_WASM_DIR at the directory that has it in
 * `node_modules`:
 *
 *   mkdir -p "$DIR" && cd "$DIR" && npm install --ignore-scripts @aws/dogwood-wasm@1.2.0
 *   DOGWOOD_WASM_DIR="$DIR" node test/differential/run.ts --oracle wasm ...
 *
 * Version caveat: 1.2.0 embeds dogwood-language 1.2.0 and Cedar 4.14, not the
 * pinned 1.3.0 / Cedar 4.16. See docs/testing.md.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { policyText, traceText, type Case, type Outcome, type Rejected, type Verdict } from './case.ts';

type Json = Record<string, unknown>;
interface Pending { resolve: (v: Json) => void; timer: NodeJS.Timeout }

export interface WasmOptions { timeoutMs: number; scratch: string }

export class WasmOracle {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private pkg: string;
  private script: string;
  private sandbox: string[];
  private options: WasmOptions;
  /** One request at a time: the child is a single wasm instance. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: WasmOptions) {
    this.options = options;
    const dir = process.env['DOGWOOD_WASM_DIR'];
    const pkg = dir ? join(dir, 'node_modules/@aws/dogwood-wasm') : '';
    if (!pkg || !existsSync(join(pkg, 'package.json'))) {
      throw new Error('the wasm oracle needs DOGWOOD_WASM_DIR: a directory outside this repo where you ran `npm install --ignore-scripts @aws/dogwood-wasm@1.2.0`');
    }
    this.pkg = realpathSync(pkg);
    this.script = join(dirname(fileURLToPath(import.meta.url)), 'wasm-child.cjs');
    // No network: a new user namespace (so no privileges are needed) with an empty network namespace.
    if (spawnSync('unshare', ['-rn', 'true']).status !== 0) {
      throw new Error('the wasm oracle runs third-party code and refuses to start without network isolation: `unshare -rn` is not available here');
    }
    this.sandbox = ['-rn', '--', process.execPath, '--permission', `--allow-fs-read=${this.pkg}`, `--allow-fs-read=${this.script}`, this.script];
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn('unshare', this.sandbox, {
      // A minimal environment: nothing from this process's environment reaches the third-party code.
      env: { DOGWOOD_WASM_PKG: this.pkg, PATH: process.env['PATH'] ?? '' },
      cwd: this.options.scratch,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg: Json;
      try { msg = JSON.parse(line) as Json; } catch { return; }
      const p = this.pending.get(Number(msg['id']));
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(Number(msg['id']));
      p.resolve(msg);
    });
    child.stderr.on('data', () => { /* drained; the child's stderr is not trusted output */ });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.resolve({ id, trap: 'the wasm child exited' }); }
      this.pending.clear();
    });
    return child;
  }

  private request(body: Json): Promise<Json> {
    const run = (): Promise<Json> => new Promise<Json>((resolve) => {
      this.child ??= this.start();
      const child = this.child;
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        child.kill('SIGKILL');
        resolve({ id, trap: `timed out after ${this.options.timeoutMs}ms` });
      }, this.options.timeoutMs);
      this.pending.set(id, { resolve, timer });
      child.stdin.write(JSON.stringify({ ...body, id }) + '\n');
    });
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async version(): Promise<string> { return String((await this.request({ op: 'version' }))['version'] ?? 'unknown'); }

  async outcome(c: Case): Promise<Outcome> {
    const r = await this.request({
      op: 'case', policy: policyText(c), schema: c.schema, log: traceText(c),
      ...(c.eventSchema !== undefined ? { eventSchema: c.eventSchema } : {}),
      ...(c.macros !== undefined ? { macros: c.macros } : {}),
    });
    if (r['trap'] || r['fatal']) return { kind: 'error', message: `wasm: ${String(r['trap'] ?? r['fatal'])}` };
    const fatal = r['validateError'] as Json | undefined;
    if (fatal) return { kind: 'reject', stage: 'fatal', codes: [String(fatal['code'] ?? 'fatal')], messages: [String(fatal['message'] ?? '')] };
    const v = r['validate'] as Json | undefined;
    if (!v) return { kind: 'error', message: 'wasm: no validate report' };
    if (v['passed'] !== true) {
      const errors = (v['errors'] as Json[] | undefined) ?? [];
      return { kind: 'reject', stage: 'validation', codes: errors.map((e) => String(e['code'] ?? '')), messages: errors.map((e) => String(e['message'] ?? '')) };
    }
    const bad = r['replayError'] as Json | undefined;
    if (bad) return { kind: 'trace-error', message: String(bad['message'] ?? '') };
    const rep = r['replay'] as Json | undefined;
    if (!rep || !Array.isArray(rep['verdicts'])) return { kind: 'error', message: 'wasm: no replay report' };
    const verdicts: Verdict[] = (rep['verdicts'] as Json[]).map((x) => ({
      timestamp: String(x['timestamp']),
      allow: x['verdict'] === 'allow',
      rules: [...(x['determining_rules'] as number[])].sort((a, b) => a - b),
      errors: (x['errors'] as string[]) ?? [],
    }));
    const rejected: Rejected[] = ((rep['rejected'] as Json[] | undefined) ?? []).map((x) => ({ position: Number(x['position']), reason: String(x['reason']) }));
    return { kind: 'accept', verdicts, rejected };
  }

  async close(): Promise<void> {
    await this.queue.catch(() => undefined);
    this.child?.stdin.end();
    this.child?.kill('SIGKILL');
    this.child = null;
  }
}
