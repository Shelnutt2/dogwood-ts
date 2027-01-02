import { own } from './own.ts';

export type TokKind = 'ident' | 'int' | 'string' | 'punct' | 'param' | 'binder' | 'annot' | 'eof';
/** `stars` is written only on a string with a `\\*` escape, and read with `own`. */
export interface Tok { k: TokKind; v: string; pos: number; /** Offsets in `v` of `\\*` escapes (legal only in `like` patterns). */ stars?: number[] }

const PUNCT = ['::', '==', '!=', '<=', '>=', '&&', '||', '{', '}', '(', ')', '[', ']', ',', ';', ':', '.', '<', '>', '!', '+', '-', '*', '/', '%', '='];

export class DogwoodError extends Error {}

/**
 * Tokens of a policy file, a temporal block or an event schema. As in the
 * reference grammars: only space, tab, CR and LF separate tokens, one leading
 * byte-order mark is dropped, a `//` comment ends at LF or CR, and a string
 * takes Rust string-literal escapes (a bare CR is refused; a backslash before
 * LF continues the string after the white space that follows).
 */
export function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  const word = /[A-Za-z_][A-Za-z0-9_]*/y;
  const num = /[0-9]+/y;
  const take = (re: RegExp, at: number): string | null => {
    re.lastIndex = at;
    const m = re.exec(src);
    return m ? m[0] : null;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (src.startsWith('//', i)) {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    const pos = i;
    if (c === '"') {
      i++;
      let s = '';
      const stars: number[] = [];
      for (;;) {
        if (i >= src.length) throw new DogwoodError(`unterminated string at ${pos}`);
        const d = src[i++]!;
        if (d === '"') break;
        if (d === '\r') throw new DogwoodError(`a bare carriage return in a string is not a valid escape (write \\r) at ${i - 1}`);
        if (d !== '\\') { s += d; continue; }
        const e = src[i++];
        if (e === '\n') { while (i < src.length && ' \t\n\r'.includes(src[i]!)) i++; continue; }
        const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '"': '"', "'": "'", '\\': '\\' };
        if (e === 'u') {
          const m = /\{([0-9a-fA-F_]+)\}/y;
          m.lastIndex = i;
          const r = m.exec(src);
          const hex = r?.[1]!.replace(/_/g, '') ?? '';
          const cp = parseInt(hex, 16);
          if (!r || r[1]!.startsWith('_') || hex.length < 1 || hex.length > 6 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new DogwoodError(`bad \\u escape at ${i}`);
          s += String.fromCodePoint(cp);
          i += r[0].length;
        } else if (e === 'x') {
          const hex = src.slice(i, i + 2);
          if (!/^[0-7][0-9a-fA-F]$/.test(hex)) throw new DogwoodError(`bad \\x escape at ${i}`);
          s += String.fromCharCode(parseInt(hex, 16));
          i += 2;
        } else if (e === '*') { stars.push(s.length); s += '*'; }
        else if (e !== undefined && Object.hasOwn(simple, e)) s += own(simple, e);
        else throw new DogwoodError(`bad escape at ${i}`);
      }
      out.push(stars.length ? { k: 'string', v: s, pos, stars } : { k: 'string', v: s, pos });
      continue;
    }
    if (c === '?' || c === '$' || c === '@') {
      const w = take(word, i + 1);
      // White space and comments may follow the `@` of an annotation: the parser reads its name.
      if (!w && c === '@') { out.push({ k: 'punct', v: c, pos }); i++; continue; }
      if (!w) throw new DogwoodError(`expected a name after ${c} at ${pos}`);
      out.push({ k: c === '?' ? 'param' : c === '$' ? 'binder' : 'annot', v: w, pos });
      i += 1 + w.length;
      continue;
    }
    const w = take(word, i);
    if (w) { out.push({ k: 'ident', v: w, pos }); i += w.length; continue; }
    const n = take(num, i);
    if (n) { out.push({ k: 'int', v: n, pos }); i += n.length; continue; }
    const p = PUNCT.find((x) => src.startsWith(x, i));
    if (!p) throw new DogwoodError(`unexpected character '${c}' at ${pos}`);
    out.push({ k: 'punct', v: p, pos });
    i += p.length;
  }
  out.push({ k: 'eof', v: '', pos: src.length });
  return out;
}

export class Cursor {
  i = 0;
  toks: Tok[];
  /** The text the tokens were read from, when the parser needs a stretch of it verbatim. */
  src: string;
  constructor(toks: Tok[], src = '') { this.toks = toks; this.src = src; }
  peek(o = 0): Tok { return this.toks[Math.min(this.i + o, this.toks.length - 1)]!; }
  next(): Tok { const t = this.peek(); this.i++; return t; }
  is(v: string, o = 0): boolean { const t = this.peek(o); return (t.k === 'punct' || t.k === 'ident') && t.v === v; }
  eat(v: string): boolean { if (this.is(v)) { this.i++; return true; } return false; }
  expect(v: string): Tok { if (!this.is(v)) this.fail(`expected '${v}'`); return this.next(); }
  ident(): string { if (this.peek().k !== 'ident') this.fail('expected a name'); return this.next().v; }
  fail(msg: string): never {
    const t = this.peek();
    throw new DogwoodError(`${msg}, found '${t.v || 'end of input'}' at offset ${t.pos}`);
  }
}
