/**
 * The TypeScript counterpart of `dogwood replay`, used only to time this
 * engine the same way the reference CLI is timed: one process that reads the
 * files, parses the trace, replays it and prints a verdict per decision.
 *
 *   node bench/replay-cli.ts <policies.dw> <schema.cedarschema> <events.dwschema> <trace.log>
 *
 * The output matches the reference's human format line for line, with rule
 * indexes in ascending order. The retention limits are lifted: the reference
 * has none, and the traces here exceed the defaults.
 */
import { readFileSync } from 'node:fs';
import { Engine, parseTraceLine } from '../src/index.ts';
import { unlimitedHistory } from './lib/driver.ts';

const [policies, schema, eventSchema, trace] = process.argv.slice(2).map((p) => readFileSync(p, 'utf8'));
if (policies === undefined || schema === undefined || eventSchema === undefined || trace === undefined) {
  console.error('usage: node bench/replay-cli.ts <policies.dw> <schema.cedarschema> <events.dwschema> <trace.log>');
  process.exit(2);
}
const engine = new Engine({ policies, schema, eventSchema, ...unlimitedHistory() });
const out: string[] = [];
let n = 0;
for (const line of trace.split('\n')) {
  if (!line.trim()) continue;
  const ev = parseTraceLine(line);
  const d = engine.process(ev).decision;
  if (!d) continue;
  const rules = d.rules.length ? `  [rules: ${[...d.rules].sort((a, b) => a - b).join(', ')}]` : '';
  out.push(`@${ev.ts} (time point ${n++}): ${d.allowed ? 'ALLOW' : 'DENY'}${rules}`);
}
process.stdout.write(out.join('\n') + (out.length ? '\n' : ''));
