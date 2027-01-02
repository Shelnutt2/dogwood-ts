/**
 * Nesting limits, at the reference's numbers (dogwood 1.3.0). Every parser
 * here is recursive descent and every later pass walks the tree it is given,
 * so without a bound a deeply nested policy or schema overflows the
 * JavaScript stack: a `RangeError` where a `DogwoodError` is owed. Each check
 * below is one loop over the text, or a walk with its own stack, and runs
 * before anything recurses over what it bounds.
 *
 * | what                                            | limit | reference                                        |
 * | ----------------------------------------------- | ----- | ------------------------------------------------ |
 * | policy text: brackets and `if`s open at once    | 32    | `dogwood-syntax/src/lib.rs` `nesting_depth_error` |
 * | temporal block: brackets and operand keywords   | 32    | `extension/temporal/parse.rs` `parse_rule`        |
 * | expression tree of a condition, scope operand or macro body, and again after macro expansion | 32 | `parser/mod.rs` `check_depth`, `macros/mod.rs` `check_expanded_depth` |
 * | event schema: brackets open at once             | 32    | `event_schema/parse.rs`                           |
 * | Cedar schema: brackets open at once, `<` included | 64  | `policy_schema.rs` `ACTION_SCHEMA_NESTING`        |
 */
import type { Cond, Expr, MacroArg, ProviderArgExpr, Term } from './ast.ts';
import { DogwoodError } from './lexer.ts';
import { own } from './own.ts';

/** `dogwood_syntax::DEFAULT_MAX_DEPTH`. */
export const MAX_DEPTH = 32;
/** `ACTION_SCHEMA_NESTING`: twice the default, since a `Set<{ ... }>` level is two brackets. */
export const MAX_SCHEMA_NESTING = 2 * MAX_DEPTH;

/** Words that open a level in policy text until the bracket around them closes (`POLICY_NESTING_KEYWORDS`). */
export const POLICY_KEYWORDS: ReadonlySet<string> = new Set(['if']);
/** The same, inside a `temporal { ... }` block or a `def temporal` body (`NESTING_KEYWORDS`). */
export const TEMPORAL_KEYWORDS: ReadonlySet<string> = new Set(['exists', 'where', 'formerly', 'previous', 'since', 'count', 'sum', 'for']);
const NO_KEYWORDS: ReadonlySet<string> = new Set();

const QUOTE = 34, BACKSLASH = 92, SLASH = 47, LF = 10, CR = 13;
const isWordCode = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/**
 * The reference's `nesting_scan`: the offset of the first bracket or keyword
 * that takes the text more than `max` levels deep, or -1. A level is an open
 * `(`, `[` or `{`, or one of `keywords` wherever it stands as a whole word;
 * only a closing bracket subtracts, and it closes its own level with every
 * keyword counted inside it, so sibling keywords in one bracket add up.
 * Brackets and words in a string literal or a `//` comment do not count; a
 * `"` that is never closed starts no string.
 */
export function nestingViolation(source: string, keywords: ReadonlySet<string>, max: number): number {
  // One entry per open bracket, plus the outermost level: the keywords counted at that level.
  const openKeywords = [0];
  let depth = 0;
  // Once one quote has no partner, none after it has: do not look again (or the scan is quadratic).
  let unclosed = false;
  for (let i = 0; i < source.length;) {
    const c = source.charCodeAt(i);
    if (c === QUOTE && !unclosed) {
      let j = i + 1;
      for (; j < source.length; j++) {
        const d = source.charCodeAt(j);
        if (d === BACKSLASH) j++;
        else if (d === QUOTE) break;
      }
      if (j < source.length) { i = j + 1; continue; }
      unclosed = true;
    } else if (c === SLASH && source.charCodeAt(i + 1) === SLASH) {
      while (i < source.length && source.charCodeAt(i) !== LF && source.charCodeAt(i) !== CR) i++;
      continue;
    } else if (c === 40 || c === 91 || c === 123) {
      if (++depth > max) return i;
      openKeywords.push(0);
    } else if (c === 41 || c === 93 || c === 125) {
      if (openKeywords.length > 1) depth -= openKeywords.pop()! + 1;
    } else if (isWordCode(c)) {
      let j = i + 1;
      while (j < source.length && isWordCode(source.charCodeAt(j))) j++;
      if (keywords.size && keywords.has(source.slice(i, j))) {
        if (++depth > max) return i;
        openKeywords[openKeywords.length - 1]!++;
      }
      i = j;
      continue;
    }
    i++;
  }
  return -1;
}

/** Refuse text nested deeper than the limit, as the reference does before it parses. */
export function checkNesting(source: string, keywords: ReadonlySet<string> = NO_KEYWORDS, at = 0): void {
  const offset = nestingViolation(source, keywords, MAX_DEPTH);
  if (offset >= 0) throw new DogwoodError(`nesting exceeds the maximum depth of ${MAX_DEPTH} at offset ${at + offset}`);
}

/**
 * The reference's scan of Cedar schema text (`policy_schema.rs` `check_nesting`):
 * the offset of the bracket that makes more than 64 of `(`, `[`, `{` and `<`
 * open at once, or -1. Strings and `//` comments are skipped; brackets that
 * do not balance are left to the schema parser.
 */
export function schemaNestingViolation(source: string): number {
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (c === QUOTE) {
      for (i++; i < source.length && source.charCodeAt(i) !== QUOTE; i++) if (source.charCodeAt(i) === BACKSLASH) i++;
    } else if (c === SLASH && source.charCodeAt(i + 1) === SLASH) {
      while (i < source.length && source.charCodeAt(i) !== LF && source.charCodeAt(i) !== CR) i++;
      i--;
    } else if (c === 40 || c === 91 || c === 123 || c === 60) {
      if (++depth > MAX_SCHEMA_NESTING) return i;
    } else if (c === 41 || c === 93 || c === 125 || c === 62) {
      if (depth > 0) depth--;
    }
  }
  return -1;
}

type Node =
  | { k: 'expr'; n: Expr }
  | { k: 'cond'; n: Cond }
  | { k: 'term'; n: Term }
  | { k: 'parg'; n: ProviderArgExpr };

/**
 * The depth of an expression, condition or term as the reference measures
 * its own tree (`parser::tree_measure`): 1 for the root and one more for each
 * node below. Our tree is not the reference's, so, as in `node-size.ts`:
 *
 * - `e has a.b.c` counts as the chain of tests it is lowered to: `e` sits
 *   k + 1 levels down for a path of k > 1 names, one level down for one name;
 * - an aggregation (`count`, `sum`, or a macro call used as a value) is a
 *   term holding an aggregation, so its body sits two levels down;
 * - a folded extension literal (`ip("...")`) is a constructor over a string.
 *
 * The walk keeps its own stack, so a tree of any depth is safe to measure (a
 * chain of 100,000 `&&` was built by a loop and is 100,000 deep), and it
 * stops at the first node beyond `max`. A macro argument may be kept both as
 * a condition and as a value that share their subtrees: a node is walked
 * again only at a greater depth than before, or n nested calls would cost 2^n.
 */
export function treeDepth(root: Expr | Cond | Term, kind: 'expr' | 'cond' | 'term', max = Infinity): number {
  let deepest = 0;
  const todo: { at: Node; depth: number }[] = [{ at: { k: kind, n: root } as Node, depth: 1 }];
  const seen = new Map<object, number>();
  for (let next = todo.pop(); next; next = todo.pop()) {
    const { at, depth } = next;
    const before = seen.get(at.n);
    if (before !== undefined && before >= depth) continue;
    seen.set(at.n, depth);
    if (depth > deepest) deepest = depth;
    if (deepest > max) return deepest;
    const leaf = (d: number) => { if (d > deepest) deepest = d; };
    const expr = (n: Expr, by = 1) => todo.push({ at: { k: 'expr', n }, depth: depth + by });
    const cond = (n: Cond, by = 1) => todo.push({ at: { k: 'cond', n }, depth: depth + by });
    const term = (n: Term, by = 1) => todo.push({ at: { k: 'term', n }, depth: depth + by });
    const parg = (n: ProviderArgExpr, by = 1) => todo.push({ at: { k: 'parg', n }, depth: depth + by });
    const args = (list: MacroArg[], by: number) => { for (const a of list) { if (a.cond) cond(a.cond, by); else if (a.term) term(a.term, by); } };
    if (at.k === 'expr') {
      const e = at.n;
      switch (e.t) {
        case 'lit': if (own(e, 'ext')) leaf(depth + 1); break;
        case 'var':
        case 'slot': break;
        case 'or':
        case 'and':
        case 'bin': expr(e.l); expr(e.r); break;
        case 'not':
        case 'neg':
        case 'attr':
        case 'like': expr(e.e); break;
        case 'has': expr(e.e, Math.max(1, e.path.length + (e.path.length > 1 ? 1 : 0))); break;
        case 'is': expr(e.e); if (e.in) expr(e.in); break;
        case 'if': expr(e.c); expr(e.a); expr(e.b); break;
        case 'set': for (const x of e.items) expr(x); break;
        case 'record': for (const [, x] of e.fields) expr(x); break;
        case 'method': expr(e.e); for (const x of e.args) expr(x); break;
        case 'call':
        case 'ext':
        case 'pcall': for (const x of e.args) expr(x); break;
        // A resolved provider call: the output methods are a chain over the call, as they were written.
        case 'provider': {
          const methods = e.call.methods.length;
          leaf(depth + methods);
          for (const a of e.call.args) parg(a, methods + 1);
          e.call.methods.forEach((m, i) => { for (const a of m.args) parg(a, methods - i); });
          break;
        }
        case 'temporal': cond(e.cond); break;
      }
    } else if (at.k === 'cond') {
      const c = at.n;
      switch (c.c) {
        case 'and': cond(c.l); cond(c.r); break;
        case 'since': cond(c.left); cond(c.right); break;
        case 'not': cond(c.e); break;
        case 'formerly':
        case 'previous':
        case 'exists': cond(c.body); break;
        case 'pred': for (const a of c.args) term(a.value); break;
        case 'cmp': term(c.l); term(c.r); break;
        case 'call': args(c.args, 1); break;
        case 'refine': cond(c.base); for (const a of c.args) term(a.value); break;
        case 'tp':
        case 'sigil': break;
      }
    } else if (at.k === 'term') {
      const t = at.n;
      switch (t.t) {
        case 'array': for (const x of t.items) term(x); break;
        case 'arith': term(t.l); term(t.r); break;
        case 'count':
        case 'sum': leaf(depth + 1); cond(t.body, 2); break;
        case 'aggcall': leaf(depth + 1); args(t.args, 2); break;
        default: break;
      }
    } else {
      // A provider argument as it was written: a path is its root under one attribute access per segment.
      const a = at.n;
      if (a.a === 'path') leaf(depth + a.path.length);
      else if (a.a === 'set') for (const x of a.items) parg(x);
    }
  }
  return deepest;
}

/** Refuse a tree deeper than the limit. `what` names the stage, as the reference's messages do. */
export function checkTreeDepth(root: Expr | Cond | Term, kind: 'expr' | 'cond' | 'term', what = 'expression'): void {
  if (treeDepth(root, kind, MAX_DEPTH) > MAX_DEPTH) throw new DogwoodError(`${what} nested deeper than the limit of ${MAX_DEPTH}`);
}
