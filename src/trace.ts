/** Events, and Dogwood's `.log` trace format. */
import { Cursor, DogwoodError, lex } from './lexer.ts';
import { entity, extension, long, uid, type Value } from './values.ts';

export type EntityUid = { type: string; id: string };
export interface EntityData { attrs: Map<string, Value>; parents: EntityUid[]; tags?: Map<string, Value> }

export interface Event {
  /** Seconds. Assign this at ingestion; never trust a client's clock. */
  ts: number;
  principal?: EntityUid;
  resource?: EntityUid;
  /** e.g. `Drupe::Action` */
  ns: string;
  action: string;
  kind: string;
  /** What goes into history and what predicates match. */
  logged: Map<string, Value>;
  /** The Cedar request context (`context.*`). */
  context: Map<string, Value>;
  entities: Map<string, EntityData>;
}

function value(c: Cursor): Value {
  const t = c.peek();
  if (c.eat('-')) {
    const v = value(c);
    if (typeof v !== 'object' || (v.k !== 'long' && v.k !== 'decimal')) c.fail('expected a number');
    return { k: v.k, v: -v.v };
  }
  if (t.k === 'int') {
    c.next();
    if (c.eat('.')) return extension('decimal', `${t.v}.${c.next().v}`);
    return long(BigInt(t.v));
  }
  if (t.k === 'string') { if (t.stars) c.fail('bad escape'); return c.next().v; }
  if (c.eat('[')) {
    const items: Value[] = [];
    while (!c.eat(']')) { items.push(value(c)); if (!c.is(']')) c.expect(','); }
    return { k: 'set', items };
  }
  if (c.is('{')) return { k: 'record', fields: fields(c, '{', '}') };
  if (c.eat('true')) return true;
  if (c.eat('false')) return false;
  if (c.is('null')) c.fail('null is not a value');
  if (c.is('(', 1)) {
    const name = c.ident();
    c.expect('(');
    const s = c.next();
    c.expect(')');
    return extension(name, s.v);
  }
  const u = uidTok(c);
  return entity(u.type, u.id);
}
function uidTok(c: Cursor): EntityUid {
  const parts = [c.ident()];
  c.expect('::');
  while (c.peek().k === 'ident') { parts.push(c.ident()); c.expect('::'); }
  if (c.peek().k !== 'string') c.fail('expected an entity id');
  return { type: parts.join('::'), id: c.next().v };
}
function fields(c: Cursor, open: string, close: string): Map<string, Value> {
  const out = new Map<string, Value>();
  c.expect(open);
  while (!c.eat(close)) {
    const k = c.peek().k === 'string' ? c.next().v : c.ident();
    c.expect(':');
    if (out.has(k)) c.fail(`duplicate field ${k}`);
    if (!c.eat('null')) out.set(k, value(c));
    if (!c.is(close)) c.expect(',');
  }
  return out;
}

export function parseTraceLine(line: string): Event {
  const m = /^@(-?\d+)\s+/.exec(line);
  if (!m) throw new DogwoodError('a trace line starts with @<timestamp>');
  const c = new Cursor(lex(line.slice(m[0].length)));
  const ev: Event = { ts: Number(m[1]), ns: '', action: '', kind: '', logged: new Map(), context: new Map(), entities: new Map() };
  if (c.is('scope')) {
    c.next();
    const s = fields(c, '(', ')');
    for (const k of ['principal', 'resource'] as const) {
      const v = s.get(k);
      if (typeof v === 'object' && v.k === 'entity') ev[k] = { type: v.type, id: v.id };
    }
  }
  if (c.is('entities')) {
    c.next();
    c.expect('(');
    while (!c.eat(')')) {
      const u = uidTok(c);
      c.expect(':');
      const data: EntityData = { attrs: fields(c, '{', '}'), parents: [] };
      if (c.eat('in')) {
        c.expect('[');
        while (!c.eat(']')) { data.parents.push(uidTok(c)); if (!c.is(']')) c.expect(','); }
      }
      ev.entities.set(uid(u), data);
      if (!c.is(')')) c.expect(',');
    }
  }
  if (c.is('request_context')) { c.next(); ev.context = fields(c, '(', ')'); }
  const head = uidTok(c);
  ev.ns = head.type;
  ev.action = head.id;
  c.expect('::');
  ev.kind = c.ident();
  ev.logged = fields(c, '(', ')');
  if (c.peek().k !== 'eof') c.fail('unexpected text after the event');
  return ev;
}
export const parseTrace = (log: string): Event[] =>
  log.split('\n').map((l) => l.trim()).filter(Boolean).map(parseTraceLine);
