/** Entry point of one Postgres client thread (see `runPostgres` in `lib/postgres.ts`). */
import { parentPort, workerData } from 'node:worker_threads';
import { pgWorkerMain, type PgJob } from './lib/postgres.ts';

const port = parentPort;
if (!port) throw new Error('bench/pg-worker.ts runs only as a worker thread');

const ready = () => new Promise<void>((go) => {
  port.once('message', () => go());
  port.postMessage({ type: 'ready' });
});
const done = await pgWorkerMain(workerData as PgJob, ready);
port.postMessage({ type: 'done', done }, [done.decisionMs.buffer as ArrayBuffer, done.appendMs.buffer as ArrayBuffer]);
