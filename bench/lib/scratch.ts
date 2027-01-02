/**
 * Where the suite puts the files another program has to read: the policies,
 * schemas and traces handed to the reference CLI.
 *
 * One directory per run, made with mkdtemp: a name nobody can predict, mode
 * 0700, so no other user of the machine can have put anything where the run
 * writes, or read what it writes. Files in it are created 0600. It is made
 * under $BENCH_SCRATCH when that is set and under the system's temporary
 * directory otherwise, never at a fixed name, and it is removed when the
 * process that made it ends: at the end of the run, on an error, and on an
 * interrupt.
 *
 * The process that starts a run makes the directory (`newRunDir`) and hands
 * it to the scenario processes it forks in BENCH_RUN_DIR. A scenario is
 * stopped with SIGKILL when it overruns its budget and could not tidy up
 * after itself, so the directory is the runner's to remove.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const RUN_DIR = 'BENCH_RUN_DIR';
const PRIVATE_FILE = { mode: 0o600 } as const;
/** The exit status a shell reports for a process ended by each signal. */
const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Makes this run's directory, exports it to the processes started from here,
 * and removes it when this process ends. `before` runs first on the way out,
 * for what must be stopped before the files go (a scenario's process).
 */
export function newRunDir(before: () => void = () => {}): string {
  const parent = process.env['BENCH_SCRATCH'];
  let dir: string;
  if (parent === undefined || parent === '') {
    dir = mkdtempSync(join(tmpdir(), 'dogwood-ts-bench-'));
  } else {
    mkdirSync(parent, { recursive: true });
    dir = mkdtempSync(join(resolve(parent), 'run-'));
  }
  process.env[RUN_DIR] = dir;
  process.once('exit', () => {
    before();
    rmSync(dir, { recursive: true, force: true });
  });
  // A signal's default action ends the process without running 'exit' handlers; exiting from a handler runs them.
  for (const [signal, status] of Object.entries(SIGNALS)) process.once(signal, () => process.exit(status));
  return dir;
}

/**
 * A new directory for one scenario, beneath the run's. A scenario process
 * started on its own, with no runner above it, makes (and removes) a run
 * directory itself.
 */
export function scratchDir(name: string): string {
  const run = process.env[RUN_DIR];
  return mkdtempSync(join(run === undefined || run === '' ? newRunDir() : run, `${name}-`));
}

/** Writes `text` to a new file `name` in `dir`, readable by this user only, and returns its path. */
export function writePrivate(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text, PRIVATE_FILE);
  return path;
}

/** Removes a scenario's directory once it is done with it. The run's directory goes with the runner whatever happens here. */
export function removeScratch(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
