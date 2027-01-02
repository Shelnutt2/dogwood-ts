/**
 * The rescanning evaluator of several source trees on the same input: one key,
 * the typical rules one at a time and together. The suite is bound to this
 * tree's API, so it cannot time another commit; this can, as long as that
 * commit's `Engine` takes the same events:
 *
 *     git worktree add /tmp/before <commit>
 *     node bench/rescan-ab.ts /tmp/before/src src
 *
 * Options: `--events N` (default 100000), `--windows short|mixed|long` (default
 * short: every window one minute). Every engine is built with `incremental:
 * false` and its limits lifted; a tree from before one of those options
 * existed does not read it, and was rescanning anyway.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rescanRuleSets } from './lib/probes.ts';
import { median } from './lib/stats.ts';
import { DEFAULT_SPEC, cedarSchema, eventSchema, historyEvent, requestEvent, type WorkloadSpec } from './lib/workload.ts';

const USAGE = 'usage: node bench/rescan-ab.ts [--events N] [--windows short|mixed|long] <src dir> [<src dir> ...]';
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); process.exit(0); }
const refuse: (why: string) => never = (why) => {
  console.error(`bench/rescan-ab.ts: ${why}\n${USAGE}`);
  process.exit(2);
};
const option = (name: string, fallback: string): string => {
  const at = args.indexOf(name);
  if (at < 0) return fallback;
  const [, value] = args.splice(at, 2);
  return value ?? refuse(`${name} needs a value`);
};
const events = Number(option('--events', '100000'));
const windows = option('--windows', 'short');
if (windows !== 'short' && windows !== 'mixed' && windows !== 'long') refuse(`--windows ${windows}: short, mixed or long`);
if (!Number.isInteger(events) || events < 1) refuse('--events takes a positive whole number');
const unknown = args.find((a) => a.startsWith('-'));
if (unknown !== undefined) refuse(`unknown option ${unknown}`);
if (args.length < 1) refuse('no source tree was named');

const spec: WorkloadSpec = { ...DEFAULT_SPEC, windows };
const BIG = Number.MAX_SAFE_INTEGER;
const sets = rescanRuleSets(spec);
const p50: number[][] = sets.map(() => []);
const trees: { dir: string; mod: any }[] = [];
for (const dir of args) trees.push({ dir, mod: await import(pathToFileURL(resolve(dir, 'index.ts')).href) });

// Rule set by rule set, one tree after the other, so that a change in the machine's load falls on every tree.
for (const [k, [name, text]] of sets.entries()) {
  for (const { dir, mod } of trees) {
    const options: Record<string, unknown> = { policies: text, schema: cedarSchema(spec), eventSchema: eventSchema(spec), historyLimit: BIG, maxWindowBytes: BIG, stepBudget: BIG, incremental: false };
    if (typeof mod.MemoryStore === 'function') options['store'] = new mod.MemoryStore({ maxEvents: BIG, maxBytes: BIG });
    const engine = new mod.Engine(options);
    for (let i = 0; i < events; i++) {
      const out = engine.process(historyEvent(spec, 0, i));
      if (out.recorded === false) throw new Error(`${dir}: a history event was refused at ${i}: ${out.reason}`);
    }
    const ms: number[] = [];
    for (let d = 0; d < 21; d++) {
      const ev = requestEvent(spec, 0, events, d);
      const t = performance.now();
      engine.process(ev);
      ms.push(performance.now() - t);
    }
    p50[k]!.push(median(ms));
    process.stderr.write(`${dir}: ${name}: ${median(ms).toFixed(3)} ms\n`);
  }
}

const cell = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(3));
console.log(`Rescanning evaluator, one key of ${events.toLocaleString('en-US')} events, ${windows} windows: decision p50 ms over 21 decisions\n`);
console.log(`| rules | ${args.join(' | ')} |${args.length > 1 ? ' last / first |' : ''}`);
console.log(`| --- |${args.map(() => ' --- |').join('')}${args.length > 1 ? ' --- |' : ''}`);
for (const [k, [name]] of sets.entries()) {
  const row = p50[k]!;
  console.log(`| ${name} | ${row.map(cell).join(' | ')} |${args.length > 1 ? ` ${(row[row.length - 1]! / row[0]!).toFixed(1)}x |` : ''}`);
}
