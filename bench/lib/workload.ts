/**
 * Deterministic benchmark workloads: a Cedar schema, an event schema, a policy
 * set and an event stream, all pure functions of a `WorkloadSpec`.
 *
 * The shapes follow the Dogwood documentation examples (`desk_governance`,
 * `access_not_revoked_since_grant`, `refund_budget_settled_plus_current`,
 * `alert_total_transfer_over_200`): approval gates, separation of duty, rate
 * limits and spending caps as counts and sums over a window, and the
 * "open session" `since` idiom. Only constructs both this engine and the
 * reference's default build accept are used (no experimental arithmetic, no
 * information providers).
 *
 * History is one event per second per key. A window of W seconds therefore
 * covers W events of a key's history: `1m` is 60 events, `1h` is 3,600, and
 * the `long` window (30 days) covers every history size in the matrix.
 *
 * Everything generated passes the engine's own checks (the Cedar type
 * checker, temporal validity, request and entity conformance), so a measured
 * decision is an evaluation, never a refusal. The harness counts allows,
 * forbids, denies for want of a permit and error denies per scenario, and
 * says so when a scenario's verdicts are all one way.
 */
import { entity, long, type Event, type Value } from '../../src/index.ts';
import { Rng, mix32 } from './prng.ts';

/**
 * Bump when the generated policies or events change, so that two result files
 * are only treated as "the same input" when they are. `compare.ts` compares
 * verdicts only between equal versions.
 *
 * 1: the first suite (measured on the import commit).
 * 2: principals are unequally busy and per-principal thresholds sit between
 *    them; every principal logs in at the start; measured requests share one
 *    second; aggregation rules use minute, hour and day windows.
 */
export const WORKLOAD_VERSION = 2;

export type Mix = 'typical' | 'cedar' | 'temporal' | 'aggregate' | 'since';
export type Windows = 'mixed' | 'short' | 'long';

export interface WorkloadSpec {
  seed: number;
  /** Number of policies in the set. */
  rules: number;
  /**
   * `wide`: ten rules per tool action, so a request is in scope of about ten
   * rules however large the set is. `dense`: every rule is about one action,
   * so a request evaluates all of them.
   */
  shape: 'wide' | 'dense';
  /** `wide` only: rules on each action, so `rules / rulesPerAction` actions. Default 10. */
  rulesPerAction?: number;
  /** Declare at least this many actions in the Cedar schema, whether or not a rule names them. */
  declaredActions?: number;
  mix: Mix;
  windows: Windows;
  /**
   * `tenant`: every event kind is pinned to `context.tenant`, so history is
   * per tenant and several principals share it (separation of duty needs that).
   * `principal`: the reference's default event schema, pinned to the caller,
   * so a key is one principal. `none`: one shared history.
   */
  pin: 'tenant' | 'principal' | 'none';
  /** e.g. `2h`. Windows are clamped to it. Omitted: no horizon, and `max_window = 30d`. */
  maxHorizon?: string;
  /** Distinct principals acting inside one key (always one when `pin` is `principal`). */
  agentsPerKey: number;
  /**
   * The most history events any window can hold, when that is fewer than one
   * per second of window: a store that stamps events from its own clock puts
   * a whole freshly loaded history inside every window. Thresholds scale by it.
   */
  windowEvents?: number;
}

export const DEFAULT_SPEC: WorkloadSpec = { seed: 1, rules: 10, shape: 'wide', mix: 'typical', windows: 'mixed', pin: 'tenant', agentsPerKey: 4 };

const NS = 'Bench';
const ACTIONS = `${NS}::Action`;
const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
/** The window that covers every history size in the matrix (1,000,000 events at one per second). */
export const LONG_WINDOW = 30 * 86400;
const SHORT_WINDOW = 60;
export const HOT_TOOLS = 4;
/** Share of history events that are tool responses (the rest: 6% logins, 1.2% logouts, 20.8% approvals). */
const TOOL_SHARE = 0.72;
const LOGIN_SHARE = 0.06, LOGOUT_SHARE = 0.012;
const APPROVE_SHARE = 1 - TOOL_SHARE - LOGIN_SHARE - LOGOUT_SHARE;
/**
 * Principals are not equally busy: one of them makes this share of a key's
 * tool responses (agent 0) and another this share of its approvals (agent 1),
 * 1.6 times an equal share; the rest split what is left. Requests come from
 * all of them equally. Per-principal limits therefore bind for some requests
 * and not for others, whatever the history size.
 */
const busyShare = (agentCount: number): number => (agentCount === 1 ? 1 : Math.min(0.9, 1.6 / agentCount));
const TEAMS = ['ops', 'sales', 'treasury', 'support'] as const;

export function seconds(duration: string): number {
  const m = /^(\d+)([smhd])$/.exec(duration);
  if (!m) throw new Error(`bad duration ${duration}`);
  return Number(m[1]) * UNITS[m[2]!]!;
}
const duration = (s: number): string => (s % 86400 === 0 ? `${s / 86400}d` : s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`);

const agents = (spec: WorkloadSpec): number => (spec.pin === 'principal' ? 1 : spec.agentsPerKey);
const perAction = (spec: WorkloadSpec): number => spec.rulesPerAction ?? 10;
export const toolCount = (spec: WorkloadSpec): number => Math.max(spec.declaredActions ?? 1, spec.shape === 'dense' ? 1 : Math.ceil(spec.rules / perAction(spec)));
const hotTools = (spec: WorkloadSpec): number => Math.min(HOT_TOOLS, toolCount(spec));

// ---------------------------------------------------------------- schemas

export function cedarSchema(spec: WorkloadSpec): string {
  const tenant = spec.pin === 'principal' ? '' : ', tenant: String';
  const tools = Array.from({ length: toolCount(spec) }, (_, k) =>
    `  action "Tool${k}" appliesTo { principal: [Agent], resource: [Gateway], context: { input: ToolInput, output?: ToolOutput${tenant} } };`);
  return `namespace ${NS} {
  entity Gateway;
  entity Agent = { team: String, level: Long };
  type ToolInput = { invoice: String, amount: Long, memo: String };
  type ToolOutput = { amount: Long };
  type ApproveInput = { invoice: String };
  type ApproveOutput = { approved: Bool };
  type SessionInput = { device: String };
  type SessionOutput = { ok: Bool };
  action "Login" appliesTo { principal: [Agent], resource: [Gateway], context: { input: SessionInput, output?: SessionOutput${tenant} } };
  action "Logout" appliesTo { principal: [Agent], resource: [Gateway], context: { input: SessionInput, output?: SessionOutput${tenant} } };
  action "Approve" appliesTo { principal: [Agent], resource: [Gateway], context: { input: ApproveInput, output?: ApproveOutput${tenant} } };
${tools.join('\n')}
}
`;
}

export function eventSchema(spec: WorkloadSpec): string {
  const tenant = spec.pin === 'tenant' ? '\n    pin tenant: String = context.tenant,' : '';
  const caller = spec.pin === 'principal' ? 'pin callerPrincipal: principalType(A) = principal,' : 'callerPrincipal: principalType(A),';
  const body = (spread: string) => `{
    ${spread}
    ${caller}
    callerResource: resourceType(A),
    requestId: String,${tenant}
}`;
  const caps = spec.maxHorizon ? `max_horizon = ${spec.maxHorizon}\n` : `max_window = ${duration(LONG_WINDOW)}\n`;
  return `${caps}decision event <A>::request ${body('...inputs(A),')}
event <A>::response ${body('...inputs(A), ...outputs(A),')}
event <A>::error ${body('...inputs(A),')}
`;
}

// ---------------------------------------------------------------- policies

/** What a template needs to know about the stream to set thresholds that some principals cross and others do not. */
interface Shape {
  /** Window text (`1h`), its length, and how many history events it can hold, for a rule whose natural window is `natural` seconds. */
  window(natural: number): { text: string; secs: number; events: number };
  /** Share of history events that are one principal's responses from one tool, if principals were equally busy. */
  perPrincipalTool: number;
  /** Share of history events that are one principal's approvals, if principals approved equally often. */
  perPrincipalApproval: number;
  /** Expected share of the invoice blocks in a window that the busy principal, and any other, touches with one tool. */
  touched: { busy: number; other: number };
  rng: Rng;
}
type Template = (tool: string, s: Shape) => string;
const act = (name: string) => `${ACTIONS}::"${name}"`;
const scope = (tool: string, principal = 'principal') => `(${principal}, action == ${act(tool)}, resource)`;
/**
 * A threshold between what an ordinary principal reaches (0.8 of `even`, the
 * equal-shares figure) and what the busy one reaches (1.6 of it), so a rule
 * fires for some requests and not for others at every history size.
 */
const between = (s: Shape, even: number, lo = 1.1, hi = 1.3) => Math.max(1, Math.round(even * (lo + s.rng.float() * (hi - lo))));

/** Separation of duty: someone else approved this invoice. Natural window 1h. */
const sod: Template = (tool, s) => `permit ${scope(tool)}
when temporal {
  exists (who: ${NS}::Agent). (
    formerly within ${s.window(3600).text} ${act('Approve')}::response{ input.invoice: context.input.invoice, output.approved: true, callerPrincipal: who }
    && who != principal
  )
};`;
/** A retry of an invoice this tool handled moments ago. Natural window 1m. */
const recent: Template = (tool, s) => `permit ${scope(tool)}
when temporal {
  formerly within ${s.window(60).text} ${act(tool)}::response{ input.invoice: context.input.invoice }
};`;
/** Rate limit per principal. */
const rate = (natural: number): Template => (tool, s) => {
  const w = s.window(natural);
  return `forbid ${scope(tool)}
when temporal {
  exists (n: Long). (
    (count for (t: Timepoint). where (
      formerly within ${w.text} (${act(tool)}::response{ callerPrincipal: principal } && tp(t))
    )) == n
    && n > ${between(s, w.events * s.perPrincipalTool)}
  )
};`;
};
/** Spending cap per principal. */
const spend = (natural: number): Template => (tool, s) => {
  const w = s.window(natural);
  return `forbid ${scope(tool)}
when temporal {
  exists (total: Long). (
    (sum a for (a: Long), (t: Timepoint). where (
      formerly within ${w.text} (${act(tool)}::response{ output.amount: a, callerPrincipal: principal } && tp(t))
    )) == total
    && total > ${between(s, w.events * s.perPrincipalTool * 250.5)}
  )
};`;
};
/** Open session: logged in and not logged out since. Natural window 8h. */
const session: Template = (tool, s) => `forbid ${scope(tool)}
unless temporal {
  !${act('Logout')}::response{ callerPrincipal: principal }
  since within ${s.window(8 * 3600).text}
  ${act('Login')}::response{ callerPrincipal: principal, output.ok: true }
};`;
/** Distinct invoices one principal touched with one tool. */
const distinct = (natural: number): Template => (tool, s) => {
  const w = s.window(natural);
  const blocks = w.events / 8 + 3;
  const share = s.touched.busy === s.touched.other ? s.touched.busy * 1.15 : (s.touched.busy + s.touched.other) / 2;
  return `forbid ${scope(tool)}
when temporal {
  exists (n: Long). (
    (count for (inv: String). where (
      formerly within ${w.text} ${act(tool)}::response{ input.invoice: inv, callerPrincipal: principal }
    )) == n
    && n > ${between(s, blocks * share, 0.97, 1.03)}
  )
};`;
};
/** A principal who has approved little lately may act: a count as a permit, true from an empty history on. */
const approvals = (natural: number): Template => (tool, s) => {
  const w = s.window(natural);
  return `permit ${scope(tool)}
when temporal {
  exists (n: Long). (
    (count for (t: Timepoint). where (
      formerly within ${w.text} (${act('Approve')}::response{ output.approved: true, callerPrincipal: principal } && tp(t))
    )) == n
    && n <= ${between(s, w.events * s.perPrincipalApproval)}
  )
};`;
};

const admin: Template = (tool, s) => `permit ${scope(tool, `principal is ${NS}::Agent`)}
when { principal.level >= ${s.rng.range(9, 10)} };`;
const petty: Template = (tool, s) => `permit ${scope(tool)}
when { context.input.amount <= ${s.rng.range(3, 8)} };`;
const memo: Template = (tool, s) => `forbid ${scope(tool)}
when { context.input.memo like "*${s.rng.pick(['override', 'bypass', 'urgent wire'])}*" };`;
const large: Template = (tool, s) => `forbid ${scope(tool)}
when { context.input.amount > ${s.rng.range(440, 480)} && principal.team != "treasury" };`;
const blocked: Template = (tool, s) => `forbid ${scope(tool)}
when { ["blocked-${s.rng.int(100)}", "blocked-${s.rng.int(100)}", "blocked-${s.rng.int(100)}"].contains(context.input.invoice) };`;

const HOUR = 3600, DAY = 86400;
const CEDAR = [admin, memo, large, blocked, petty];
const TEMPORAL = [sod, recent, rate(HOUR), spend(DAY), session];
const TEMPLATES: Record<Mix, Template[]> = {
  // Five temporal rules interleaved with five plain Cedar rules.
  typical: [sod, admin, recent, memo, rate(HOUR), large, spend(DAY), blocked, session, petty],
  cedar: CEDAR,
  temporal: TEMPORAL,
  // Counts and sums over minute, hour and day windows, as permits and as forbids.
  aggregate: [petty, rate(60), spend(HOUR), distinct(HOUR), approvals(HOUR), rate(HOUR), spend(DAY), distinct(60), approvals(DAY), rate(DAY)],
  since: [session, admin],
};

export function policies(spec: WorkloadSpec): string {
  const horizon = spec.maxHorizon ? seconds(spec.maxHorizon) : LONG_WINDOW;
  const window = (natural: number) => {
    const secs = Math.min(horizon, spec.windows === 'short' ? SHORT_WINDOW : spec.windows === 'long' ? LONG_WINDOW : natural);
    // One event a second fills a window of W seconds with W events. Under a database clock the whole history is inside every window.
    return { text: duration(secs), secs, events: spec.windowEvents ?? secs };
  };
  const a = agents(spec), busy = busyShare(a), other = a === 1 ? 1 : (1 - busy) / (a - 1);
  // Invoices come in blocks of eight history positions; a principal touches a block with one tool or does not.
  const touches = (share: number) => 1 - Math.exp((-TOOL_SHARE * 8 * share) / hotTools(spec));
  const shape = {
    window,
    perPrincipalTool: TOOL_SHARE / (hotTools(spec) * a),
    perPrincipalApproval: APPROVE_SHARE / a,
    touched: { busy: touches(busy), other: touches(other) },
  };
  const templates = TEMPLATES[spec.mix];
  const out: string[] = [];
  for (let r = 0; r < spec.rules; r++) {
    const tool = spec.shape === 'dense' ? 0 : Math.floor(r / perAction(spec));
    const rng = new Rng(mix32(spec.seed, r, 0x51ed));
    out.push(`@id("r${r}")\n${templates[r % templates.length]!(`Tool${tool}`, { ...shape, rng })}`);
  }
  return out.join('\n\n') + '\n';
}

// ---------------------------------------------------------------- events

/** Timestamp of history position 0. */
export const T0 = 1_000_000;
const gateway = { type: `${NS}::Gateway`, id: 'gw' };
const tenantOf = (key: number) => `t${key}`;
const agentOf = (key: number, a: number) => ({ type: `${NS}::Agent`, id: `t${key}-a${a}` });
export const record = (fields: [string, Value][]): Value => ({ k: 'record', fields: new Map(fields) });
/** Invoices are approved in blocks of eight history positions, so a request can name a recently approved one without any generator state. */
const invoice = (key: number, i: number) => `inv-${key}-${Math.max(0, i) >> 3}`;

/** One event of the benchmark schema. `output` is logged only when given; requests pass none. */
export function makeEvent(spec: WorkloadSpec, ts: number, key: number, agent: number, action: string, kind: string, input: Value, output: Value | undefined, id: string): Event {
  const principal = agentOf(key, agent);
  const logged = new Map<string, Value>([['input', input]]);
  if (output !== undefined) logged.set('output', output);
  logged.set('callerPrincipal', entity(principal.type, principal.id));
  logged.set('callerResource', entity(gateway.type, gateway.id));
  const context = new Map<string, Value>([['input', input]]);
  // The principal-pinned shape carries only what the reference's live authorizer can be handed:
  // grouped records plus the caller fields it mirrors from the scope.
  if (spec.pin !== 'principal') {
    logged.set('requestId', id);
    context.set('tenant', tenantOf(key));
  }
  if (spec.pin === 'tenant') logged.set('tenant', tenantOf(key));
  return { ts, principal, resource: gateway, ns: ACTIONS, action, kind, logged, context, entities: new Map() };
}

/**
 * History event `i` of key `key`: a response (never a decision), so loading
 * history costs no policy evaluation on an engine that evaluates on request.
 * Every principal logs in at the start; after that about 6% of events are
 * logins, 1.2% logouts, 20.8% approvals and 72% tool responses.
 */
export function historyEvent(spec: WorkloadSpec, key: number, i: number): Event {
  const rng = new Rng(mix32(spec.seed, key, i));
  const u = rng.float();
  const count = agents(spec);
  const any = rng.int(count);
  /** The busy principal with its share, otherwise one of the others. */
  const skewed = (busy: number) => (count === 1 ? 0 : rng.chance(busyShare(count)) ? busy : (busy + 1 + rng.int(count - 1)) % count);
  const ts = T0 + i;
  const id = `h${key}-${i}`;
  const login = (agent: number) => makeEvent(spec, ts, key, agent, 'Login', 'response', record([['device', `d${rng.int(3)}`]]), record([['ok', true]]), id);
  if (i < count) return login(i);
  if (u < LOGIN_SHARE) return login(any);
  if (u < LOGIN_SHARE + LOGOUT_SHARE) return makeEvent(spec, ts, key, any, 'Logout', 'response', record([['device', `d${rng.int(3)}`]]), undefined, id);
  if (u < 1 - TOOL_SHARE) return makeEvent(spec, ts, key, skewed(1 % count), 'Approve', 'response', record([['invoice', invoice(key, i)]]), record([['approved', true]]), id);
  const agent = skewed(0);
  const amount = long(BigInt(rng.range(1, 500)));
  const input = record([['invoice', invoice(key, i - rng.int(24))], ['amount', amount], ['memo', 'settled']]);
  return makeEvent(spec, ts, key, agent, `Tool${rng.int(hotTools(spec))}`, 'response', input, record([['amount', amount]]), id);
}

const MEMOS = ['monthly run', 'vendor payment', 'refund', 'top-up', 'reconciliation'];

/**
 * Decision request number `d` for a key that holds `i` history events. Most
 * name a recently approved invoice; some name an unknown one, some are large,
 * and a few carry a memo a `like` rule forbids.
 *
 * Every request on one history carries the timestamp of position `i`: a
 * burst in one second. Measured decisions therefore all look at the same
 * windows of history, however many of them there are; if each took a second,
 * a one-minute window would hold nothing but earlier requests after sixty.
 */
export function requestEvent(spec: WorkloadSpec, key: number, i: number, d: number): Event {
  const rng = new Rng(mix32(spec.seed ^ 0x5bd1e995, key, mix32(i, d, 0x9e37)));
  const agent = rng.int(agents(spec));
  const inv = rng.chance(0.2) ? `new-${key}-${i}-${d}` : invoice(key, i - 1 - rng.int(40));
  const amount = rng.chance(0.03) ? rng.range(450, 900) : rng.chance(0.1) ? rng.range(1, 8) : rng.range(9, 440);
  const memo = rng.chance(0.01) ? 'please override the limit' : rng.pick(MEMOS);
  const input = record([['invoice', inv], ['amount', long(BigInt(amount))], ['memo', memo]]);
  const ev = makeEvent(spec, T0 + i, key, agent, `Tool${rng.int(hotTools(spec))}`, 'request', input, undefined, `q${key}-${i}-${d}`);
  const who = ev.principal!;
  const level = 1 + (mix32(spec.seed, key, agent) % 10);
  ev.entities.set(`${who.type}::${JSON.stringify(who.id)}`, {
    attrs: new Map<string, Value>([['team', TEAMS[agent % TEAMS.length]!], ['level', long(BigInt(level))]]),
    parents: [],
  });
  return ev;
}

/**
 * A mixed live stream for one key: position `i` is a request with probability
 * `requestShare`, otherwise a history event. Used for throughput runs where
 * decisions and appends interleave and `max_horizon` bounds retention.
 */
export function streamEvent(spec: WorkloadSpec, key: number, i: number, requestShare: number): Event {
  const isRequest = mix32(spec.seed ^ 0x27d4eb2f, key, i) / 4294967296 < requestShare;
  return isRequest ? requestEvent(spec, key, i, 0) : historyEvent(spec, key, i);
}

// ---------------------------------------------------------------- trace text

const quote = (s: string) => JSON.stringify(s);
function valueText(v: Value): string {
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return quote(v);
  switch (v.k) {
    case 'long': return v.v.toString();
    case 'entity': return `${v.type}::${quote(v.id)}`;
    case 'set': return `[${v.items.map(valueText).join(', ')}]`;
    case 'record': return `{ ${fieldsText(v.fields)} }`;
    default: throw new Error(`the benchmark trace writer does not handle ${v.k}`);
  }
}
const fieldsText = (m: Map<string, Value>) => [...m].map(([k, v]) => `${k}: ${valueText(v)}`).join(', ');

/** One line of Dogwood's `.log` trace format, as read by `parseTraceLine` and by `dogwood replay`. */
export function toTraceLine(ev: Event): string {
  const uidText = (e: { type: string; id: string }) => `${e.type}::${quote(e.id)}`;
  let line = `@${ev.ts} scope(principal: ${uidText(ev.principal!)}, resource: ${uidText(ev.resource!)})`;
  // The entity map is keyed by uid text (`Type::"id"`), which is what the trace format wants.
  if (ev.entities.size) line += ` entities(${[...ev.entities].map(([id, d]) => `${id}: { ${fieldsText(d.attrs)} }`).join(', ')})`;
  line += ` request_context(${fieldsText(ev.context)})`;
  return `${line} ${ev.ns}::${quote(ev.action)}::${ev.kind}(${fieldsText(ev.logged)})`;
}
