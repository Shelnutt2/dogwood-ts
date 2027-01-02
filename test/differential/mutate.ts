/**
 * Mutation mode: take a shipped corpus case (read as data) and change policy
 * constants, operators and window sizes, and trace timestamps and values.
 *
 * Every mutation is a small, token-level edit, so most mutants still load and
 * differ from the original in exactly the place where two implementations can
 * disagree: a boundary, an operator, an ordering. A minority are syntax edits
 * (a token dropped, doubled or swapped), which probe that both sides accept
 * and reject the same texts.
 */
import type { Case } from './case.ts';
import { splitStatements } from './corpus.ts';
import type { Rng } from './prng.ts';

interface Tok { k: 'str' | 'int' | 'ident' | 'op' | 'comment'; s: number; e: number; text: string }

/** A lossless-enough scan of policy or trace text: strings, comments, integers, identifiers, operators. */
export function scan(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const push = (k: Tok['k'], s: number, e: number) => out.push({ k, s, e, text: src.slice(s, e) });
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') { const s = i; while (i < src.length && src[i] !== '\n') i++; push('comment', s, i); continue; }
    if (ch === '"') {
      const s = i++;
      while (i < src.length && src[i] !== '"') i += src[i] === '\\' ? 2 : 1;
      i = Math.min(i + 1, src.length);
      push('str', s, i);
      continue;
    }
    if (/[0-9]/.test(ch)) { const s = i; while (i < src.length && /[0-9]/.test(src[i]!)) i++; push('int', s, i); continue; }
    if (/[A-Za-z_]/.test(ch)) { const s = i; while (i < src.length && /[A-Za-z0-9_]/.test(src[i]!)) i++; push('ident', s, i); continue; }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||', '::'].includes(two)) { push('op', i, i + 2); i += 2; continue; }
    push('op', i, i + 1);
    i++;
  }
  return out;
}

const splice = (src: string, t: { s: number; e: number }, text: string): string => src.slice(0, t.s) + text + src.slice(t.e);

const UNIT: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const I64_MAX = 9223372036854775807n, I64_MIN = -9223372036854775808n;

/** The `within N unit` windows of a policy text, in seconds, with the token positions of N and unit. */
function windows(src: string): { n: Tok; unit: Tok; seconds: number }[] {
  const toks = scan(src);
  const out: { n: Tok; unit: Tok; seconds: number }[] = [];
  toks.forEach((t, i) => {
    const n = toks[i + 1], unit = toks[i + 2];
    if (t.k === 'ident' && t.text === 'within' && n?.k === 'int' && unit?.k === 'ident' && unit.text in UNIT) {
      out.push({ n, unit, seconds: Number(n.text) * UNIT[unit.text]! });
    }
  });
  return out;
}

type PolicyMutation = (src: string, rng: Rng) => string | null;

const nearInt = (rng: Rng, text: string): string => {
  const v = BigInt(text);
  const options = [v + 1n, v - 1n > 0n ? v - 1n : 0n, 0n, 1n, v * 2n, v + 2n, I64_MAX, 2n ** 31n, 2n ** 53n].filter((x) => x !== v && x >= 0n && x <= I64_MAX);
  return String(rng.pick(options));
};

const CMP = ['==', '!=', '<', '<=', '>', '>='];

/** Integer tokens that are a constant in an expression: not part of a window, and not a digit run inside an identifier. */
function constants(src: string): Tok[] {
  const toks = scan(src);
  return toks.filter((t, i) => t.k === 'int' && !(toks[i - 1]?.k === 'ident' && toks[i - 1]!.text === 'within') && !(toks[i - 1]?.k === 'op' && toks[i - 1]!.text === '.'));
}

const POLICY_MUTATIONS: Record<string, PolicyMutation> = {
  'policy-constant': (src, rng) => {
    const ints = constants(src);
    if (!ints.length) return null;
    const t = rng.pick(ints);
    return splice(src, t, nearInt(rng, t.text));
  },
  'policy-string': (src, rng) => {
    const toks = scan(src);
    // A string that is a value, not the id of an entity or action (`Type::"id"`) or an annotation.
    const strs = toks.filter((t, i) => t.k === 'str' && toks[i - 1]?.text !== '::' && toks[i - 1]?.text !== '(');
    if (!strs.length) return null;
    const t = rng.pick(strs);
    const others = strs.filter((x) => x.text !== t.text).map((x) => x.text);
    const inner = t.text.slice(1, -1);
    const options = [...others, '""', `"${inner}x"`, `"${inner.slice(0, -1)}"`, `"${inner.toUpperCase()}"`, '"*"', `"${inner} "`].filter((x) => x !== t.text);
    return splice(src, t, rng.pick(options));
  },
  'policy-entity-id': (src, rng) => {
    const toks = scan(src);
    const ids = toks.filter((t, i) => t.k === 'str' && toks[i - 1]?.text === '::' && toks[i - 2]?.text !== 'Action' && toks[i + 1]?.text !== '::');
    if (!ids.length) return null;
    const t = rng.pick(ids);
    const others = ids.filter((x) => x.text !== t.text).map((x) => x.text);
    return splice(src, t, rng.pick([...others, `"${t.text.slice(1, -1)}2"`]));
  },
  'window-size': (src, rng) => {
    const ws = windows(src);
    if (!ws.length) return null;
    const w = rng.pick(ws);
    const n = Number(w.n.text);
    return splice(src, w.n, String(rng.pick([n + 1, Math.max(1, n - 1), n * 2, Math.max(1, Math.floor(n / 2)), 1, 2, n * 60, 0].filter((x) => x !== n))));
  },
  'window-unit': (src, rng) => {
    const ws = windows(src);
    if (!ws.length) return null;
    const w = rng.pick(ws);
    return splice(src, w.unit, rng.pick(['s', 'm', 'h', 'd'].filter((u) => u !== w.unit.text)));
  },
  'comparison-operator': (src, rng) => {
    const ops = scan(src).filter((t) => t.k === 'op' && CMP.includes(t.text));
    if (!ops.length) return null;
    const t = rng.pick(ops);
    return splice(src, t, rng.pick(CMP.filter((o) => o !== t.text)));
  },
  'boolean-operator': (src, rng) => {
    const ops = scan(src).filter((t) => t.k === 'op' && (t.text === '&&' || t.text === '||'));
    if (!ops.length) return null;
    const t = rng.pick(ops);
    return splice(src, t, t.text === '&&' ? '||' : '&&');
  },
  'temporal-operator': (src, rng) => {
    const ops = scan(src).filter((t) => t.k === 'ident' && (t.text === 'formerly' || t.text === 'previous'));
    if (!ops.length) return null;
    const t = rng.pick(ops);
    return splice(src, t, t.text === 'formerly' ? 'previous' : 'formerly');
  },
  negation: (src, rng) => {
    const toks = scan(src);
    const bangs = toks.filter((t, i) => t.k === 'op' && t.text === '!' && toks[i + 1]?.text !== '=');
    const heads = toks.filter((t) => t.k === 'ident' && (t.text === 'formerly' || t.text === 'previous'));
    if (bangs.length && (rng.chance(0.5) || !heads.length)) return splice(src, rng.pick(bangs), '');
    if (!heads.length) return null;
    const t = rng.pick(heads);
    return splice(src, { s: t.s, e: t.s }, '!');
  },
  effect: (src, rng) => {
    const ops = scan(src).filter((t) => t.k === 'ident' && (t.text === 'permit' || t.text === 'forbid'));
    if (!ops.length) return null;
    const t = rng.pick(ops);
    return splice(src, t, t.text === 'permit' ? 'forbid' : 'permit');
  },
  'when-unless': (src, rng) => {
    const ops = scan(src).filter((t) => t.k === 'ident' && (t.text === 'when' || t.text === 'unless'));
    if (!ops.length) return null;
    const t = rng.pick(ops);
    return splice(src, t, t.text === 'when' ? 'unless' : 'when');
  },
  'event-kind': (src, rng) => {
    const toks = scan(src);
    const kinds = toks.filter((t, i) => t.k === 'ident' && ['request', 'response', 'error'].includes(t.text) && toks[i - 1]?.text === '::' && toks[i - 2]?.k === 'str');
    if (!kinds.length) return null;
    const t = rng.pick(kinds);
    return splice(src, t, rng.pick(['request', 'response', 'error'].filter((k) => k !== t.text)));
  },
  wildcard: (src, rng) => {
    // Replace a named argument's value with a wildcard, or a wildcard with a constant.
    const toks = scan(src);
    const values = toks.filter((t, i) => toks[i - 1]?.text === ':' && toks[i - 2]?.k === 'ident' && (t.k === 'str' || t.k === 'int' || t.text === '_' || t.text === '*') && (toks[i + 1]?.text === ',' || toks[i + 1]?.text === '}'));
    if (!values.length) return null;
    const t = rng.pick(values);
    return splice(src, t, t.text === '_' || t.text === '*' ? rng.pick(['"a"', '1', t.text === '_' ? '*' : '_']) : rng.pick(['_', '*']));
  },
};

/** The binders of a policy text: `(name: Type` after `exists`, `for` or a comma. Token positions of the name and of the type's first word. */
function binders(toks: Tok[]): { name: Tok; type: Tok }[] {
  const out: { name: Tok; type: Tok }[] = [];
  toks.forEach((t, i) => {
    const before = toks[i - 2], type = toks[i + 2];
    if (t.k === 'ident' && toks[i - 1]?.text === '(' && toks[i + 1]?.text === ':' && type?.k === 'ident'
      && (before?.text === 'exists' || before?.text === 'for' || before?.text === ',')) out.push({ name: t, type });
  });
  return out;
}

/**
 * Edits to the binding structure of a temporal condition: which variable is declared, with what type, and
 * where it is used. Most mutants break a rule of the reference's checker (a free variable, a variable nothing
 * restricts, a reserved or repeated name, a type the field cannot hold), and both sides must refuse them.
 */
const BINDING_MUTATIONS: Record<string, PolicyMutation> = {
  'binding-name': (src, rng) => {
    const bs = binders(scan(src));
    if (!bs.length) return null;
    const b = rng.pick(bs);
    const others = bs.map((x) => x.name.text).filter((n) => n !== b.name.text);
    const name = rng.pick([...others, ...others, 'principal', 'action', 'resource', 'context', 'within', 'tp', `${b.name.text}2`]);
    // Half the time only the declaration changes, which leaves the uses free. Otherwise every use is renamed
    // with it, and the condition stays well formed unless the name itself is the problem.
    if (rng.chance(0.5)) return splice(src, b.name, name);
    const toks = scan(src);
    const uses = toks.filter((t, i) => t.k === 'ident' && t.text === b.name.text && toks[i - 1]?.text !== '.' && toks[i - 1]?.text !== '::' && toks[i + 1]?.text !== '::'
      && (toks[i + 1]?.text !== ':' || t.s === b.name.s));
    let out = src;
    for (const t of uses.reverse()) out = splice(out, t, name);
    return out;
  },
  'binding-type': (src, rng) => {
    const toks = scan(src);
    const bs = binders(toks);
    if (!bs.length) return null;
    const b = rng.pick(bs);
    const others = bs.map((x) => x.type.text).filter((n) => n !== b.type.text);
    return splice(src, b.type, rng.pick([...others, 'Long', 'String', 'Bool', 'Boolean', 'decimal', 'Decimal', 'Timepoint', 'datetime', 'long', 'X::Long', 'Action'].filter((n) => n !== b.type.text)));
  },
  'binding-use': (src, rng) => {
    // A use of a variable becomes another variable or a constant; a constant that is an argument or an operand becomes a variable.
    const toks = scan(src);
    const bs = binders(toks);
    if (!bs.length) return null;
    const names = [...new Set(bs.map((b) => b.name.text))];
    const declared = new Set(bs.map((b) => b.name.s));
    const uses = toks.filter((t, i) => t.k === 'ident' && names.includes(t.text) && !declared.has(t.s) && toks[i - 1]?.text !== '.' && toks[i - 1]?.text !== '::' && toks[i + 1]?.text !== ':' && toks[i + 1]?.text !== '::');
    const values = toks.filter((t, i) => (t.k === 'int' || t.k === 'str') && (toks[i - 1]?.text === ':' || CMP.includes(toks[i - 1]?.text ?? '')) && toks[i - 2]?.text !== '(' && !(toks[i - 2]?.k === 'ident' && toks[i - 2]!.text === 'within'));
    const pool = [...uses, ...values];
    if (!pool.length) return null;
    const t = rng.pick(pool);
    const options = [...names.filter((n) => n !== t.text), ...(uses.includes(t) ? ['1', '"a"', '_', `${t.text}2`] : [])];
    return options.length ? splice(src, t, rng.pick(options)) : null;
  },
  'binding-tp': (src, rng) => {
    const toks = scan(src);
    const bs = binders(toks);
    const tps = toks.filter((t, i) => t.k === 'ident' && toks[i - 1]?.text === '(' && toks[i - 2]?.text === 'tp' && toks[i + 1]?.text === ')');
    if (!tps.length) return null;
    const t = rng.pick(tps);
    const options = [...bs.map((b) => b.name.text), 'u', '_'].filter((n) => n !== t.text);
    return splice(src, t, rng.pick(options));
  },
};

/** Syntax edits: the mutant is usually not a policy any more, and both sides must say so. */
const SYNTAX_MUTATIONS: Record<string, PolicyMutation> = {
  'syntax-drop-token': (src, rng) => {
    const toks = scan(src).filter((t) => t.k !== 'comment');
    if (!toks.length) return null;
    return splice(src, rng.pick(toks), '');
  },
  'syntax-double-token': (src, rng) => {
    const toks = scan(src).filter((t) => t.k !== 'comment');
    if (!toks.length) return null;
    const t = rng.pick(toks);
    return splice(src, { s: t.e, e: t.e }, ` ${t.text}`);
  },
  'syntax-swap-tokens': (src, rng) => {
    const toks = scan(src).filter((t) => t.k !== 'comment');
    if (toks.length < 2) return null;
    const i = rng.int(toks.length - 1);
    const a = toks[i]!, b = toks[i + 1]!;
    return src.slice(0, a.s) + b.text + src.slice(a.e, b.s) + a.text + src.slice(b.e);
  },
  'syntax-unparenthesize': (src, rng) => {
    const toks = scan(src);
    const opens = toks.map((t, i) => ({ t, i })).filter((x) => x.t.text === '(');
    if (!opens.length) return null;
    const open = rng.pick(opens);
    let depth = 0;
    for (let j = open.i; j < toks.length; j++) {
      if (toks[j]!.text === '(') depth++;
      if (toks[j]!.text === ')' && --depth === 0) return splice(splice(src, toks[j]!, ''), open.t, '');
    }
    return null;
  },
  'syntax-parenthesize': (src, rng) => {
    const toks = scan(src).filter((t) => t.k === 'ident' || t.k === 'int' || t.k === 'str');
    if (!toks.length) return null;
    const t = rng.pick(toks);
    return splice(src, t, `(${t.text})`);
  },
  'syntax-keyword': (src, rng) => {
    const toks = scan(src).filter((t) => t.k === 'ident' && ['within', 'since', 'exists', 'where', 'for', 'count', 'sum', 'tp', 'temporal', 'has', 'like', 'in', 'is', 'if', 'then', 'else'].includes(t.text));
    if (!toks.length) return null;
    const t = rng.pick(toks);
    return splice(src, t, rng.pick(['within', 'since', 'exists', 'where', 'for', 'in', 'is', 'has', 'like', t.text.toUpperCase(), `${t.text}x`].filter((k) => k !== t.text)));
  },
};

// ---------------------------------------------------------------- the trace

const stamp = (line: string): { ts: bigint; rest: string } | null => {
  const m = /^@(-?\d+)(.*)$/s.exec(line);
  return m ? { ts: BigInt(m[1]!), rest: m[2]! } : null;
};

type TraceMutation = (lines: string[], rng: Rng, windowSeconds: number[]) => string[] | null;

const TRACE_MUTATIONS: Record<string, TraceMutation> = {
  /** Move one event exactly onto, one before, or one past the edge of a window that starts at an earlier event. */
  'timestamp-window-edge': (lines, rng, ws) => {
    if (lines.length < 2 || !ws.length) return null;
    const j = rng.range(1, lines.length - 1), i = rng.int(j);
    const a = stamp(lines[i]!), b = stamp(lines[j]!);
    if (!a || !b) return null;
    const out = [...lines];
    out[j] = `@${a.ts + BigInt(rng.pick(ws)) + BigInt(rng.pick([-1, 0, 0, 1]))}${b.rest}`;
    return out;
  },
  'timestamp-nudge': (lines, rng) => {
    if (!lines.length) return null;
    const i = rng.int(lines.length), a = stamp(lines[i]!);
    if (!a) return null;
    const out = [...lines];
    out[i] = `@${a.ts + BigInt(rng.pick([-1, 1, -60, 60, 3600, -3600]))}${a.rest}`;
    return out;
  },
  /** Give an event the timestamp of its predecessor. */
  'timestamp-tie': (lines, rng) => {
    if (lines.length < 2) return null;
    const i = rng.range(1, lines.length - 1), a = stamp(lines[i - 1]!), b = stamp(lines[i]!);
    if (!a || !b) return null;
    const out = [...lines];
    out[i] = `@${a.ts}${b.rest}`;
    return out;
  },
  /** Stretch or shrink every gap after one point. */
  'timestamp-shift-tail': (lines, rng, ws) => {
    if (lines.length < 2) return null;
    const from = rng.range(1, lines.length - 1);
    const delta = BigInt(rng.pick([1, -1, 59, 61, ...(ws.length ? [rng.pick(ws), -rng.pick(ws)] : [])]));
    return lines.map((l, i) => { const a = stamp(l); return a && i >= from ? `@${a.ts + delta}${a.rest}` : l; });
  },
  'event-duplicate': (lines, rng) => {
    if (!lines.length) return null;
    const i = rng.int(lines.length);
    return [...lines.slice(0, i + 1), lines[i]!, ...lines.slice(i + 1)];
  },
  'event-drop': (lines, rng) => {
    if (lines.length < 2) return null;
    const i = rng.int(lines.length);
    return lines.filter((_, k) => k !== i);
  },
  /** Swap two neighbours, keeping the timestamps where they were: the order of events changes, time does not. */
  'event-swap': (lines, rng) => {
    if (lines.length < 2) return null;
    const i = rng.int(lines.length - 1), a = stamp(lines[i]!), b = stamp(lines[i + 1]!);
    if (!a || !b) return null;
    const out = [...lines];
    out[i] = `@${a.ts}${b.rest}`;
    out[i + 1] = `@${b.ts}${a.rest}`;
    return out;
  },
  'value-integer': (lines, rng) => {
    const at = lines.map((l, i) => ({ i, toks: scan(l).filter((t, k, all) => t.k === 'int' && all[k - 1]?.text !== '@' && all[k - 1]?.text !== '.' && all[k + 1]?.text !== '.' && !(all[k - 1]?.text === '-' && all[k - 2]?.text === '@')) })).filter((x) => x.toks.length);
    if (!at.length) return null;
    const { i, toks } = rng.pick(at);
    const t = rng.pick(toks);
    const out = [...lines];
    out[i] = splice(lines[i]!, t, rng.chance(0.15) ? String(rng.pick([I64_MAX, -I64_MIN - 1n])) : nearInt(rng, t.text));
    return out;
  },
  // Entity data the schema does not allow: an entity of an undeclared type, or an attribute no type declares.
  // The reference fails the decision (Cedar checks the entity store); on a history-only event nobody looks.
  'entity-data': (lines, rng) => {
    const at = lines.map((l, i) => ({ i, toks: scan(l) })).filter((x) => x.toks.some((t, k) => t.text === 'scope' && x.toks[k + 1]?.text === '('));
    if (!at.length) return null;
    const { i, toks } = rng.pick(at);
    const line = lines[i]!, out = [...lines];
    const insert = (after: Tok, text: string) => { out[i] = splice(line, { s: after.e, e: after.e }, text); return out; };
    const env = toks.findIndex((t, k) => t.text === 'entities' && toks[k + 1]?.text === '(');
    if (env >= 0) {
      const brace = toks.findIndex((t, k) => k > env && t.text === '{');
      if (brace >= 0 && rng.chance(0.5)) return insert(toks[brace]!, toks[brace + 1]?.text === '}' ? ' zz_extra: 1 ' : ' zz_extra: 1,');
      return insert(toks[env + 1]!, toks[env + 2]?.text === ')' ? 'Zz::NoSuchType::"x": {}' : 'Zz::NoSuchType::"x": {}, ');
    }
    let depth = 0;
    for (let k = toks.findIndex((t) => t.text === 'scope') + 1; k < toks.length; k++) {
      if (toks[k]!.text === '(') depth++;
      else if (toks[k]!.text === ')' && --depth === 0) return insert(toks[k]!, ' entities(Zz::NoSuchType::"x": {})');
    }
    return null;
  },
  // A value of another type: in the entity data, the request context or the logged record, wherever it lands.
  'value-type': (lines, rng) => {
    const at = lines.map((l, i) => { const all = scan(l); return { i, toks: all.filter((t, k) => all[k - 1]?.text === ':' && (t.k === 'str' || (t.k === 'int' && all[k + 1]?.text !== '.'))) }; }).filter((x) => x.toks.length);
    if (!at.length) return null;
    const { i, toks } = rng.pick(at);
    const t = rng.pick(toks);
    const out = [...lines];
    out[i] = splice(lines[i]!, t, t.k === 'str' ? rng.pick(['7', 'true', '[]']) : rng.pick(['"7"', 'false', '{}']));
    return out;
  },
  'value-string': (lines, rng) => {
    const at = lines.map((l, i) => { const all = scan(l); return { i, toks: all.filter((t, k) => t.k === 'str' && all[k - 1]?.text === ':' ) }; }).filter((x) => x.toks.length);
    if (!at.length) return null;
    const { i, toks } = rng.pick(at);
    const t = rng.pick(toks);
    const pool = [...new Set(at.flatMap((x) => x.toks.map((y) => y.text)))].filter((x) => x !== t.text);
    const out = [...lines];
    out[i] = splice(lines[i]!, t, rng.pick([...pool, '""', `"${t.text.slice(1, -1)}x"`, '"ü😀"', '"a\\"b"', '"a\\\\b"']));
    return out;
  },
  'value-boolean': (lines, rng) => {
    const at = lines.map((l, i) => ({ i, toks: scan(l).filter((t) => t.k === 'ident' && (t.text === 'true' || t.text === 'false')) })).filter((x) => x.toks.length);
    if (!at.length) return null;
    const { i, toks } = rng.pick(at);
    const t = rng.pick(toks);
    const out = [...lines];
    out[i] = splice(lines[i]!, t, t.text === 'true' ? 'false' : 'true');
    return out;
  },
  /** Change who an event is about: another entity id that occurs in the trace. */
  'value-entity-id': (lines, rng) => {
    const at = lines.map((l, i) => { const all = scan(l); return { i, toks: all.filter((t, k) => t.k === 'str' && all[k - 1]?.text === '::' && all[k + 1]?.text !== '::' && all[k - 2]?.text !== 'Action') }; }).filter((x) => x.toks.length);
    if (!at.length) return null;
    const { i, toks } = rng.pick(at);
    const t = rng.pick(toks);
    const pool = [...new Set(at.flatMap((x) => x.toks.map((y) => y.text)))].filter((x) => x !== t.text);
    if (!pool.length) return null;
    const out = [...lines];
    // Every occurrence on the line, so the scope and the logged caller still agree (most of the time).
    out[i] = rng.chance(0.8) ? lines[i]!.split(t.text).join(rng.pick(pool)) : splice(lines[i]!, t, rng.pick(pool));
    return out;
  },
};

/**
 * Damage to the syntax of one trace line. Both parsers must then agree on whether the line can be read
 * (this engine may refuse more, never less: see `trace-strictness` in compare.ts) and, when both read it,
 * on what it says.
 */
const onOneLine = (lines: string[], rng: Rng, edit: (line: string, toks: Tok[]) => string | null): string[] | null => {
  if (!lines.length) return null;
  const i = rng.int(lines.length);
  const next = edit(lines[i]!, scan(lines[i]!));
  if (next === null || next === lines[i]) return null;
  const out = [...lines];
  out[i] = next;
  return out;
};
const TRACE_SYNTAX_MUTATIONS: Record<string, TraceMutation> = {
  'trace-syntax-drop-token': (lines, rng) => onOneLine(lines, rng, (l, toks) => (toks.length ? splice(l, rng.pick(toks), '') : null)),
  'trace-syntax-double-token': (lines, rng) => onOneLine(lines, rng, (l, toks) => {
    if (!toks.length) return null;
    const t = rng.pick(toks);
    return splice(l, { s: t.e, e: t.e }, rng.chance(0.5) ? ` ${t.text}` : t.text);
  }),
  'trace-syntax-swap-tokens': (lines, rng) => onOneLine(lines, rng, (l, toks) => {
    if (toks.length < 2) return null;
    const i = rng.int(toks.length - 1), a = toks[i]!, b = toks[i + 1]!;
    return l.slice(0, a.s) + b.text + l.slice(a.e, b.s) + a.text + l.slice(b.e);
  }),
  'trace-syntax-number-form': (lines, rng) => onOneLine(lines, rng, (l, toks) => {
    const ints = toks.filter((t) => t.k === 'int');
    if (!ints.length) return null;
    const t = rng.pick(ints), n = t.text;
    return splice(l, t, rng.pick([`+${n}`, `0${n}`, `${n}.0`, `${n}e1`, `- ${n}`, `0x${n}`, `${n}_0`, `${n}.`, `.${n}`, `${n}L`, `"${n}"`, `--${n}`, `${n}99999999999999999999`]));
  }),
  'trace-syntax-insert': (lines, rng) => onOneLine(lines, rng, (l, toks) => {
    if (!toks.length) return null;
    const t = rng.pick(toks);
    return splice(l, { s: t.e, e: t.e }, rng.pick([',', ' ,', ')', '(', '}', '{', ']', '[', ':', '::', ' x', ' null', ' true', '"', "'", '\\', '#', ' // c', ' /* c */', ';', '=', '@', '-']));
  }),
  // White space where it may not be: after any word, or at any character of the line.
  'trace-syntax-space': (lines, rng) => onOneLine(lines, rng, (l, toks) => {
    const ws = rng.pick([' ', ' ', '\t', '\r', '\u00a0', '\ufeff', '\u0085', '\v', '\u2028']);
    if (toks.length && rng.chance(0.6)) { const t = rng.pick(toks); return splice(l, { s: t.e, e: t.e }, ws); }
    const at = rng.int(l.length + 1);
    return l.slice(0, at) + ws + l.slice(at);
  }),
  'trace-syntax-cut-line': (lines, rng) => onOneLine(lines, rng, (l) => (l.length > 1 ? l.slice(0, 1 + rng.int(l.length - 1)) : null)),
  'trace-syntax-join-lines': (lines, rng) => {
    if (lines.length < 2) return null;
    const i = rng.int(lines.length - 1);
    return [...lines.slice(0, i), `${lines[i]!} ${lines[i + 1]!}`, ...lines.slice(i + 2)];
  },
};

export const MUTATION_KINDS = [...Object.keys(TRACE_SYNTAX_MUTATIONS), ...Object.keys(POLICY_MUTATIONS), ...Object.keys(BINDING_MUTATIONS), ...Object.keys(SYNTAX_MUTATIONS), ...Object.keys(TRACE_MUTATIONS)];

/**
 * One mutant of `base`. One to three edits; at least one always lands when
 * the case has anything to edit. The mutant's features name the edits made.
 */
export function mutateCase(base: Case, rng: Rng, index: number): Case {
  let policy = base.statements.join('\n');
  let trace = [...base.trace];
  const done: string[] = [];
  const edits = rng.weighted([[55, 1], [30, 2], [15, 3]] as const);
  // A syntax edit rarely leaves a policy that loads, so it is the only edit when chosen.
  const syntax = rng.chance(0.12);
  // Likewise for a trace line (8% of mutants).
  if (!syntax && rng.chance(0.08 / 0.88)) {
    for (let attempts = 0; attempts < 20; attempts++) {
      const kind = rng.pick(Object.keys(TRACE_SYNTAX_MUTATIONS));
      const next = TRACE_SYNTAX_MUTATIONS[kind]!(trace, rng, []);
      if (!next) continue;
      return { ...base, id: `mut-${index}-${base.id}`, trace: next, features: [`mutation:${kind}`] };
    }
  }

  // One mutant in twelve of a case that declares a variable gets one edit to its binding structure, alone.
  if (!syntax && rng.chance(1 / 12) && binders(scan(policy)).length) {
    for (let attempts = 0; attempts < 20; attempts++) {
      const kind = rng.pick(Object.keys(BINDING_MUTATIONS));
      const next = BINDING_MUTATIONS[kind]!(policy, rng);
      if (next === null || next === policy) continue;
      return { ...base, id: `mut-${index}-${base.id}`, statements: splitStatements(next), features: [`mutation:${kind}`] };
    }
  }

  for (let n = 0, attempts = 0; n < edits && attempts < 40; attempts++) {
    const where = syntax ? 'syntax' : rng.weighted([[55, 'policy'], [45, 'trace']] as const);
    if (where === 'trace') {
      const kind = rng.pick(Object.keys(TRACE_MUTATIONS));
      const next = TRACE_MUTATIONS[kind]!(trace, rng, windows(policy).map((w) => w.seconds).filter((s) => s > 0));
      if (!next) continue;
      trace = next;
      done.push(kind);
      n++;
    } else {
      const table = where === 'syntax' ? SYNTAX_MUTATIONS : POLICY_MUTATIONS;
      const kind = rng.pick(Object.keys(table));
      const next = table[kind]!(policy, rng);
      if (next === null || next === policy) continue;
      policy = next;
      done.push(kind);
      n++;
      if (syntax) break;
    }
  }

  // Timestamp edits can put an event before its predecessor. The reference CLI accepts any order
  // but this engine refuses time going backwards, so most mutants are put back in time order
  // (a stable sort: ties keep their order); the rest exercise the non-monotone path.
  if (!rng.chance(0.1)) {
    const keyed = trace.map((l, i) => ({ l, i, ts: stamp(l)?.ts }));
    if (keyed.every((k) => k.ts !== undefined)) {
      keyed.sort((a, b) => (a.ts! < b.ts! ? -1 : a.ts! > b.ts! ? 1 : a.i - b.i));
      trace = keyed.map((k) => k.l);
    }
  } else if (done.some((d) => d.startsWith('timestamp') || d === 'event-swap')) done.push('unsorted');

  return {
    ...base,
    id: `mut-${index}-${base.id}`,
    statements: splitStatements(policy),
    trace,
    features: [...done.map((d) => `mutation:${d}`), ...(done.length ? [] : ['mutation:none'])],
  };
}

/**
 * `--mode mutate-schema`: one edit to the Cedar schema of a corpus case (or, one time in five when the case
 * has one, to its event schema), the policies and the trace left alone. Both sides must then agree on whether
 * the schema can be used at all, and, when it can, on what every event and decision of the trace means under it.
 */
const SCHEMA_MUTATIONS: Record<string, PolicyMutation> = {
  ...Object.fromEntries(Object.entries(SYNTAX_MUTATIONS).filter(([k]) => ['syntax-drop-token', 'syntax-double-token', 'syntax-swap-tokens'].includes(k)).map(([k, f]) => [k.replace('syntax-', ''), f])),
  // A type name replaced by another name the schema uses, or by a built-in.
  'type-name': (src, rng) => {
    const toks = scan(src).filter((t) => t.k !== 'comment');
    const uses = toks.filter((t, k) => t.k === 'ident' && (toks[k - 1]?.text === ':' || toks[k - 1]?.text === '<' || toks[k - 1]?.text === '[' || toks[k - 1]?.text === '='));
    if (!uses.length) return null;
    const names = [...new Set(toks.filter((t) => t.k === 'ident').map((t) => t.text))];
    return splice(src, rng.pick(uses), rng.pick([...names, 'Long', 'String', 'Bool', 'Set<Long>', 'decimal', 'ipaddr', '__cedar::Long', 'NoSuchType']));
  },
  // A declaration keyword replaced by another, or by something that is not one.
  'keyword': (src, rng) => {
    const words = ['entity', 'action', 'type', 'namespace', 'appliesTo', 'principal', 'resource', 'context', 'in', 'enum', 'tags', 'event', 'decision', 'pin', 'max_window', 'max_horizon'];
    const toks = scan(src).filter((t) => t.k === 'ident' && words.includes(t.text));
    if (!toks.length) return null;
    return splice(src, rng.pick(toks), rng.pick([...words, 'Entity', 'x']));
  },
  // An attribute made optional or required, a separator changed.
  'punctuation': (src, rng) => {
    const toks = scan(src).filter((t) => t.k === 'op');
    if (!toks.length) return null;
    return splice(src, rng.pick(toks), rng.pick(['?:', ':', ',', ';', '', '=', '::', '{', '}', '[', ']', '<', '>', '(', ')', '?', '"', '@a("b")']));
  },
  // One statement written twice, or left out.
  'statement': (src, rng) => {
    const semis = scan(src).filter((t) => t.text === ';');
    if (semis.length < 2) return null;
    const i = rng.int(semis.length - 1), from = semis[i]!.e, to = semis[i + 1]!.e;
    return rng.chance(0.5) ? src.slice(0, to) + src.slice(from, to) + src.slice(to) : src.slice(0, from) + src.slice(to);
  },
  // A number changed (a window cap, mostly).
  'number': (src, rng) => {
    const ints = scan(src).filter((t) => t.k === 'int');
    if (!ints.length) return null;
    return splice(src, rng.pick(ints), rng.pick(['0', '1', '-1', '9223372036854775807', '9223372036854775808', '99999999999999999999', '007', '1.5']));
  },
};

export function mutateSchemaCase(base: Case, rng: Rng, index: number): Case {
  const onEvents = base.eventSchema !== undefined && rng.chance(0.2);
  const src = onEvents ? base.eventSchema! : base.schema;
  for (let attempts = 0; attempts < 20; attempts++) {
    const kind = rng.pick(Object.keys(SCHEMA_MUTATIONS));
    const next = SCHEMA_MUTATIONS[kind]!(src, rng);
    if (next === null || next === src) continue;
    const which = onEvents ? 'event-schema' : 'schema';
    return { ...base, id: `mutschema-${index}-${base.id}`, ...(onEvents ? { eventSchema: next } : { schema: next }), features: [`mutation:${which}-${kind}`] };
  }
  return { ...base, id: `mutschema-${index}-${base.id}`, features: ['mutation:none'] };
}
