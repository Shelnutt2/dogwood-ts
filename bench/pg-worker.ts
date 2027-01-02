/** Entry point of one Postgres client process (see `runPostgres` in `lib/postgres.ts`). */
import { pgWorkerMain, type PgJob } from './lib/postgres.ts';

if (!process.send) throw new Error('bench/pg-worker.ts runs only as a child process of a Postgres scenario');
const send = (m: unknown) => new Promise<void>((sent) => { process.send!(m, () => sent()); });
const next = <T>() => new Promise<T>((got) => { process.once('message', (m) => got(m as T)); });

const job = await next<PgJob>();
const ready = async () => { const go = next<string>(); await send({ type: 'ready' }); await go; };
const done = await pgWorkerMain(job, ready);
await send({ type: 'done', done });
process.exit(0);
