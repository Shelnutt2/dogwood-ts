/** Markdown rendering of a run file, shared by the runner (terminal and `.md`) and nothing else. */
import type { RunFile, ScenarioResult, Table } from './types.ts';

export const fmt = (n: number | undefined, digits = 3): string => {
  if (n === undefined || Number.isNaN(n)) return '';
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n)) return n.toLocaleString('en-US');
  const a = Math.abs(n);
  if (a >= 1000) return Math.round(n).toLocaleString('en-US');
  if (a >= 100) return n.toFixed(Math.min(digits, 1));
  if (a >= 10) return n.toFixed(Math.min(digits, 2));
  return n.toFixed(digits);
};
const int = (n: number | undefined) => (n === undefined ? '' : Math.round(n).toLocaleString('en-US'));
const cell = (v: string | number) => String(v).replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function table(columns: string[], rows: (string | number)[][]): string {
  const head = `| ${columns.map(cell).join(' | ')} |`;
  const rule = `| ${columns.map(() => '---').join(' | ')} |`;
  return [head, rule, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
}
const renderTable = (t: Table) => `**${t.title}**\n\n${table(t.columns, t.rows.map((r) => r.map((v) => (typeof v === 'number' ? fmt(v) : v))))}`;

export const STATUS_TEXT: Record<ScenarioResult['status'], string> = {
  ok: 'ok', partial: 'PARTIAL', 'did-not-finish': 'DID NOT FINISH', failed: 'FAILED', 'not-implemented': 'NOT YET IMPLEMENTED', skipped: 'SKIPPED',
};

function spread(r: ScenarioResult, pick: 'p50' | 'p99'): string {
  const rounds = r.latency?.rounds ?? [];
  if (rounds.length < 2) return '';
  const values = rounds.map((x) => x[pick]);
  return `${fmt(Math.min(...values))} to ${fmt(Math.max(...values))}`;
}

function size(r: ScenarioResult): string {
  const p = r.params;
  if (r.kind === 'latency') return `${int(Number(p['eventsPerKeyReached'] ?? p['eventsPerKey']))} x ${int(Number(p['keys']))}`;
  if (r.kind === 'stream') return `${int(r.ingest?.events)} of ${int(Number(p['events']))} over ${int(Number(p['keys']))}`;
  if (r.kind === 'workers') return `${int(Number(p['eventsPerKey']))} x ${int(Number(p['keysPerWorker']))} x ${p['workers']} workers`;
  return '';
}

const MEASURED = ['Scenario', 'Status', 'Rules', 'Events per key x keys', 'Decisions', 'p50 ms', 'p90 ms', 'p99 ms', 'max ms', 'p50 across rounds', 'p99 across rounds', 'Decisions/s', 'Append events/s', 'Heap B/event', 'Peak RSS MB', 'Load ms (p50)', 'Policy set heap MB', 'Allow / forbid / no permit / error'];

/** Verdict mix: allowed / denied by a forbid / denied for want of a permit / denied with an error. */
export function mix(r: ScenarioResult): string {
  const v = r.verdicts;
  if (!v) return '';
  if (v.forbidden === undefined) return `${v.allow} / ${v.deny - v.errors} denied / ${v.errors}`;
  return `${v.allow} / ${v.forbidden} / ${v.deny - v.errors - v.forbidden} / ${v.errors}`;
}

function measuredRow(r: ScenarioResult): (string | number)[] {
  const l = r.latency;
  return [
    r.id, STATUS_TEXT[r.status], String(r.params['rules'] ?? ''), size(r), int(l?.n),
    fmt(l?.p50), fmt(l?.p90), fmt(l?.p99), fmt(l?.max), spread(r, 'p50'), spread(r, 'p99'),
    r.throughput ? fmt(r.throughput.decisionsPerSec, 1) : '',
    r.kind === 'stream' ? int(r.throughput?.eventsPerSec) : int(r.ingest?.eventsPerSec),
    r.memory?.heapBytesPerEvent ? int(r.memory.heapBytesPerEvent) : '',
    r.memory ? fmt(r.memory.peakRssMB, 0) : '',
    fmt(r.load?.ms.p50, 2),
    r.load?.heapMB === undefined ? '' : fmt(r.load.heapMB, 2),
    mix(r),
  ];
}

const POSTGRES = ['Scenario', 'Status', 'Events per key x keys', 'Calls in flight', 'Threads', 'Events sent', 'Decisions', 'Decision p50 ms', 'p90 ms', 'p99 ms', 'max ms', 'Decisions/s', 'Events/s',
  'Append p50 ms', 'Append p99 ms', 'Append max ms', 'Statements per decision / append', 'Table bytes/event', 'Allow / forbid / no permit / error'];

function postgresRow(r: ScenarioResult): (string | number)[] {
  const l = r.latency, m = r.metrics ?? {}, p = r.params;
  const sent = (l?.n ?? 0) + (m['appends'] ?? 0);
  return [
    r.id, STATUS_TEXT[r.status], `${int(Number(p['eventsPerKey']))} x ${int(Number(p['keys']))}`, String(p['clients'] ?? ''), p['threads'] ? String(p['threads']) : '1', sent ? int(sent) : '', int(l?.n),
    fmt(l?.p50), fmt(l?.p90), fmt(l?.p99), fmt(l?.max),
    r.throughput ? fmt(r.throughput.decisionsPerSec, 1) : '', int(r.throughput?.eventsPerSec),
    fmt(m['appendP50Ms']), fmt(m['appendP99Ms']), fmt(m['appendMaxMs']),
    m['statementsPerDecision'] === undefined ? '' : `${fmt(m['statementsPerDecision'], 2)} / ${fmt(m['statementsPerAppend'], 2)}`,
    int(m['tableBytesPerEvent']), mix(r),
  ];
}

export function renderMarkdown(run: RunFile): string {
  const m = run.machine;
  const out: string[] = [];
  out.push(`# dogwood-ts benchmark results (${run.mode})`, '');
  out.push(table(['', ''], [
    ['Date', m.date], ['Commit', `${m.commit}${m.dirty ? ' (with uncommitted changes under src/ or bench/)' : ''}`],
    ['CPU', `${m.cpu}, ${m.cores} logical cores`], ['RAM', `${m.ramGB} GB (${m.freeRamGB} GB free at start)`], ['OS', m.os], ['Node', `${m.node} (V8 ${m.v8})`],
    ['Load average at start (1/5/15 min)', m.loadAverage.join(' / ')], ['Load average at end', run.loadAverageEnd.join(' / ')],
    ['Wall time', `${fmt(run.wallSeconds, 0)} s`],
  ]), '');
  out.push('Latency is per `Engine.process` call on a decision request, in milliseconds, measured inside the scenario\'s own process. "Across rounds" is the lowest and highest per-round figure; each round rebuilds the engine and replays the same input. "Append events/s" is history-only events through `process` while loading history (in the live-stream group it is every event of the mixed stream, requests included). "Heap B/event" is `heapUsed` growth after a forced GC per retained event, and "Policy set heap" is the same for `new Engine` alone. In the worker-thread group, decisions/s is all workers\' decisions over the wall-clock time from the start signal to the last worker finishing, and the "rounds" are the workers. "Allow / forbid / no permit / error" counts the measured decisions by outcome: allowed, denied because a `forbid` held, denied because no `permit` held, and denied with an error (a refused request or a failed evaluation).', '');
  if (run.notRun.length) out.push('**Not run in this mode:**', '', ...run.notRun.map((n) => `- ${n}`), '');

  const groups = [...new Set(run.results.map((r) => r.group))];
  for (const g of groups) {
    const rs = run.results.filter((r) => r.group === g);
    out.push(`## ${g}`, '');
    const measured = rs.filter((r) => r.kind === 'latency' || r.kind === 'stream' || r.kind === 'workers');
    if (measured.length) out.push(table(MEASURED, measured.map(measuredRow)), '');
    const postgres = rs.filter((r) => r.kind === 'postgres');
    if (postgres.length) {
      out.push('Each figure is one `await PostgresEngine.process(event)`: one transaction, as the caller sees it. In the single-caller scenarios decisions and appends are sent one at a time; in the others the given number of calls are in flight at once and "Events/s" is everything they sent over the wall-clock time. The server\'s settings are in the notes under the table: read them before comparing these figures with anything.', '');
      out.push(table(POSTGRES, postgres.map(postgresRow)), '');
      measured.push(...postgres);
    }
    // A note every scenario of the group carries (the server's settings) is printed once.
    const everywhere = rs.length > 1 ? (rs[0]!.notes.filter((n) => rs.every((r) => r.notes.includes(n)))) : [];
    if (everywhere.length) out.push(...everywhere.map((n) => `- every scenario in this group: ${n}`), '');
    for (const r of rs) {
      const other = !measured.includes(r);
      if (other) out.push(`### ${r.id}: ${r.title}`, '', `Status: **${STATUS_TEXT[r.status]}**${r.wallMs ? ` (${fmt(r.wallMs / 1000, 1)} s)` : ''}`, '');
      for (const t of r.tables ?? []) out.push(other ? renderTable(t) : `${r.id}: ${renderTable(t)}`, '');
      const own = r.notes.filter((n) => !everywhere.includes(n));
      if (own.length) out.push(...own.map((n) => `- ${other ? '' : `\`${r.id}\`: `}${n}`), '');
    }
    const titles = measured.map((r) => `- \`${r.id}\`: ${r.title}`);
    if (titles.length) out.push('<details><summary>What each scenario is</summary>', '', ...titles, '', '</details>', '');
  }
  return out.join('\n');
}

/** A one-line account of a finished scenario, for the runner's progress output. */
export function oneLine(r: ScenarioResult): string {
  const bits = [STATUS_TEXT[r.status], `${fmt(r.wallMs / 1000, 1)}s`];
  if (r.latency) bits.push(`p50 ${fmt(r.latency.p50)} ms`, `p99 ${fmt(r.latency.p99)} ms`, `n=${r.latency.n}`);
  if (r.verdicts) bits.push(`allow/forbid/no-permit/error ${mix(r).replace(/ /g, '')}`);
  return bits.join(', ');
}
