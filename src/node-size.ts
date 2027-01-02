/**
 * Node counts of policy expressions, as Dogwood counts them for its node
 * budgets (`expr_size`, `condition_size` and `term_size` of the reference's
 * `dogwood-language/src/parser/mod.rs`): every Cedar expression, temporal
 * condition, term and aggregation is one node.
 *
 * Our tree is not the reference's, so a few nodes of ours stand for two of
 * its: a folded extension literal (`decimal("1.5")`) is a constructor over a
 * string, and an aggregation is a term holding an aggregation. The walks keep
 * their own stack, so a deep tree cannot overflow the call stack.
 */
import type { Cond, Expr, MacroArg, ProviderArgExpr, Term } from './ast.ts';
import { own } from './own.ts';

/** The budget Dogwood gives one policy set (`DEFAULT_MAX_NODES`). */
export const MAX_NODES = 1_000_000;

type Node =
  | { k: 'expr'; n: Expr }
  | { k: 'cond'; n: Cond }
  | { k: 'term'; n: Term }
  | { k: 'arg'; n: MacroArg }
  | { k: 'parg'; n: ProviderArgExpr };

/** The number of nodes in a Cedar expression, temporal blocks included. */
export function exprSize(e: Expr): number {
  return size({ k: 'expr', n: e });
}
/** The number of nodes in a temporal condition. */
export function conditionSize(c: Cond): number {
  return size({ k: 'cond', n: c });
}
/** The number of nodes in a temporal term. */
export function termSize(t: Term): number {
  return size({ k: 'term', n: t });
}

function size(root: Node): number {
  let total = 0;
  const stack: Node[] = [root];
  const exprs = (items: Expr[]) => { for (const n of items) stack.push({ k: 'expr', n }); };
  const terms = (items: Term[]) => { for (const n of items) stack.push({ k: 'term', n }); };
  const args = (items: MacroArg[]) => { for (const n of items) stack.push({ k: 'arg', n }); };
  const pargs = (items: ProviderArgExpr[]) => { for (const n of items) stack.push({ k: 'parg', n }); };
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node.k === 'arg') {
      // An argument is not a node of its own.
      const a = node.n;
      if (a.cond) stack.push({ k: 'cond', n: a.cond });
      else if (a.term) stack.push({ k: 'term', n: a.term });
      continue;
    }
    total++;
    if (node.k === 'expr') {
      const e = node.n;
      switch (e.t) {
        // A folded extension literal is the constructor and its string.
        case 'lit': if (own(e, 'ext')) total++; break;
        case 'var':
        case 'slot': break;
        case 'or':
        case 'and':
        case 'bin': exprs([e.l, e.r]); break;
        case 'not':
        case 'neg':
        case 'attr':
        case 'has':
        case 'like': exprs([e.e]); break;
        case 'is': exprs(e.in ? [e.e, e.in] : [e.e]); break;
        case 'if': exprs([e.c, e.a, e.b]); break;
        case 'set': exprs(e.items); break;
        case 'record': exprs(e.fields.map(([, v]) => v)); break;
        case 'method': stack.push({ k: 'expr', n: e.e }); exprs(e.args); break;
        case 'call':
        case 'ext':
        case 'pcall': exprs(e.args); break;
        // A resolved provider call: the call, then one node per output method.
        case 'provider':
          pargs(e.call.args);
          for (const m of e.call.methods) { total++; pargs(m.args); }
          break;
        case 'temporal': stack.push({ k: 'cond', n: e.cond }); break;
      }
    } else if (node.k === 'cond') {
      const c = node.n;
      switch (c.c) {
        case 'and': stack.push({ k: 'cond', n: c.l }, { k: 'cond', n: c.r }); break;
        case 'since': stack.push({ k: 'cond', n: c.left }, { k: 'cond', n: c.right }); break;
        case 'not': stack.push({ k: 'cond', n: c.e }); break;
        case 'formerly':
        case 'previous':
        case 'exists': stack.push({ k: 'cond', n: c.body }); break;
        case 'pred': terms(c.args.map((a) => a.value)); break;
        case 'cmp': terms([c.l, c.r]); break;
        case 'call': args(c.args); break;
        case 'refine': stack.push({ k: 'cond', n: c.base }); terms(c.args.map((a) => a.value)); break;
        case 'tp':
        case 'sigil': break;
      }
    } else if (node.k === 'term') {
      const t = node.n;
      switch (t.t) {
        case 'array': terms(t.items); break;
        case 'arith': terms([t.l, t.r]); break;
        // An aggregation is two nodes: the term and the aggregation it holds.
        case 'count':
        case 'sum': total++; stack.push({ k: 'cond', n: t.body }); break;
        case 'aggcall': total++; args(t.args); break;
        default: break;
      }
    } else {
      // A provider argument as it was written: a path is its root and one attribute access per segment.
      const a = node.n;
      if (a.a === 'path') total += a.path.length;
      else if (a.a === 'set') pargs(a.items);
    }
  }
  return total;
}
