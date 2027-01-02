/**
 * Runs worker.ts in a child process under a watchdog. The worker rewrites a
 * small progress file before every input; when the file stops changing for
 * `stallMs` the worker is killed and the caller learns which input (iteration
 * or label) it was stuck on. A worker that dies (out of memory, a V8 fatal
 * error) is reported the same way.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Msg, WorkerConfig } from './worker.ts';

export interface Segment {
  messages: Msg[];
  /** Killed by the watchdog. */
  stalled: boolean;
  /** Exited by itself without finishing (crash of the process, not of an input). */
  died: boolean;
  exitCode: number | null;
  signal: string | null;
  /** The last thing the worker said it was about to do. */
  last: { iteration: number; label: string } | null;
}

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'worker.ts');

/** Where progress and result files go: $FUZZ_SCRATCH if set, otherwise a fresh temporary directory. */
export function scratchDir(): { dir: string; cleanup: () => void } {
  const fixed = process.env['FUZZ_SCRATCH'];
  if (fixed) { mkdirSync(fixed, { recursive: true }); return { dir: fixed, cleanup: () => {} }; }
  const dir = mkdtempSync(join(tmpdir(), 'dogwood-fuzz-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// A supervisor that is interrupted must not leave a worker running for the rest of its time.
const live = new Set<ChildProcess>();
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(sig, () => { for (const c of live) c.kill('SIGKILL'); process.exit(130); });
}

let serial = 0;
export function runWorker(base: Omit<WorkerConfig, 'progressPath' | 'resultsPath'>, scratch: string, stallMs: number): Promise<Segment> {
  const id = `${process.pid}-${++serial}`;
  const cfg: WorkerConfig = { ...base, progressPath: join(scratch, `progress-${id}.json`), resultsPath: join(scratch, `results-${id}.jsonl`) };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--expose-gc', '--max-old-space-size=1536', WORKER, JSON.stringify(cfg)], { stdio: ['ignore', 'inherit', 'inherit'] });
    live.add(child);
    let lastSeq = -1, lastChange = Date.now(), stalled = false;
    const readProgress = (): { seq: number; iteration: number; label: string } | null => {
      try { return JSON.parse(readFileSync(cfg.progressPath, 'utf8').trim()) as { seq: number; iteration: number; label: string }; } catch { return null; }
    };
    const timer = setInterval(() => {
      const p = readProgress();
      if (p && p.seq !== lastSeq) { lastSeq = p.seq; lastChange = Date.now(); return; }
      if (Date.now() - lastChange > stallMs) { stalled = true; child.kill('SIGKILL'); }
    }, 50);
    child.on('exit', (exitCode, signal) => {
      live.delete(child);
      clearInterval(timer);
      const messages: Msg[] = [];
      let results = '';
      try { results = readFileSync(cfg.resultsPath, 'utf8'); }
      catch (e) { if ((e as { code?: unknown } | null)?.code !== 'ENOENT') throw e; /* the worker wrote nothing */ }
      for (const line of results.split('\n')) {
        if (!line) continue;
        try { messages.push(JSON.parse(line) as Msg); } catch { /* a line cut off by the kill */ }
      }
      const p = readProgress();
      rmSync(cfg.progressPath, { force: true });
      rmSync(cfg.resultsPath, { force: true });
      const finished = messages.some((m) => m.type === 'done');
      resolve({ messages, stalled, died: !stalled && !finished, exitCode, signal, last: p ? { iteration: p.iteration, label: p.label } : null });
    });
  });
}
