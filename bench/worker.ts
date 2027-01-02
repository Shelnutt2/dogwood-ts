/** Entry point of one benchmark worker thread (see `runWorkers` in `lib/measure.ts`). */
import { parentPort, workerData } from 'node:worker_threads';
import { workerMain, type WorkerJob } from './lib/measure.ts';

const port = parentPort;
if (!port) throw new Error('bench/worker.ts runs only as a worker thread');

const ready = () => new Promise<void>((go) => {
  port.once('message', () => go());
  port.postMessage({ type: 'ready' });
});
const done = await workerMain(workerData as WorkerJob, ready);
port.postMessage({ type: 'done', done }, [done.latencies.buffer as ArrayBuffer]);
