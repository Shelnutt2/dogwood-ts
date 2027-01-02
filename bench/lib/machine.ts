/** Where and when a benchmark ran: recorded in every result file. */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface Machine {
  cpu: string;
  cores: number;
  ramGB: number;
  freeRamGB: number;
  os: string;
  node: string;
  v8: string;
  commit: string;
  /** Uncommitted changes under `src/` or `bench/` when the run started. */
  dirty: boolean;
  date: string;
  /** 1, 5 and 15 minute load averages when the run started. */
  loadAverage: number[];
}

function git(args: string[]): string {
  try { return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
}

const round = (n: number, digits = 2) => Number(n.toFixed(digits));

export function machine(): Machine {
  const cpus = os.cpus();
  return {
    cpu: cpus[0]?.model.trim() ?? 'unknown',
    cores: cpus.length,
    ramGB: round(os.totalmem() / 2 ** 30, 1),
    freeRamGB: round(os.freemem() / 2 ** 30, 1),
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    node: process.version,
    v8: process.versions.v8,
    commit: git(['rev-parse', '--short=12', 'HEAD']) || 'unknown',
    dirty: git(['status', '--porcelain', '--', 'src', 'bench']) !== '',
    date: new Date().toISOString(),
    loadAverage: os.loadavg().map((x) => round(x)),
  };
}

export const loadAverage = (): number[] => os.loadavg().map((x) => round(x));

let collect: (() => void) | undefined;
/** Force a full garbage collection, with or without `--expose-gc` on the command line. */
export function forceGc(): void {
  if (!collect) {
    const exposed = (globalThis as { gc?: () => void }).gc;
    if (exposed) collect = exposed;
    else {
      v8.setFlagsFromString('--expose-gc');
      collect = vm.runInNewContext('gc') as () => void;
    }
  }
  collect();
  collect();
}

export interface Memory { heapUsed: number; rss: number }
export function memoryAfterGc(): Memory {
  forceGc();
  const m = process.memoryUsage();
  return { heapUsed: m.heapUsed, rss: m.rss };
}
/** Peak resident set size of this process so far, in bytes. */
export const peakRss = (): number => process.resourceUsage().maxRSS * 1024;
