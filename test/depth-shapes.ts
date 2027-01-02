/**
 * Nesting shapes shared by test/depth-limits.test.ts and the script that
 * measured the reference (docs/testing.md, "Depth limits"). Data only.
 */
export const P = 'Ops::Action::"Pay"::request{}';
export const cedar = (body: string) => `permit (principal, action == Ops::Action::"Pay", resource) when { ${body} };`;
export const temporal = (body: string) => `permit (principal, action == Ops::Action::"Pay", resource) when temporal { ${body} };`;
export const nest = (open: string, middle: string, close: string, n: number) => open.repeat(n) + middle + close.repeat(n);

/** Each shape as a function of its depth, and the deepest the reference accepts. */
export const POLICY_SHAPES: [name: string, build: (n: number) => string, deepest: number][] = [
  ['cedar parentheses', (n) => cedar(nest('(', 'true', ')', n)), 31],
  ['cedar && chain', (n) => cedar(Array(n).fill('true').join(' && ')), 32],
  ['cedar || chain', (n) => cedar(Array(n).fill('true').join(' || ')), 32],
  ['cedar + chain', (n) => cedar(Array(n).fill('1').join(' + ') + ' > 0'), 31],
  ['cedar ! chain', (n) => cedar('!'.repeat(n) + 'true'), 31],
  ['cedar - chain', (n) => cedar('-'.repeat(n) + 'principal.level < 0'), 29],
  ['cedar nested if', (n) => cedar('if true then true else '.repeat(n) + 'true'), 31],
  ['cedar if in the condition', (n) => cedar(nest('if (', 'true', ') then true else false', n)), 15],
  ['cedar attribute chain', (n) => cedar('context' + '.a'.repeat(n) + ' == 1'), 30],
  ['cedar nested sets', (n) => cedar(nest('[', '1', ']', n) + ' == [1]'), 30],
  ['cedar nested records', (n) => cedar(nest('{ a: ', '1', ' }', n) + ' == { a: 1 }'), 30],
  ['cedar has with a long path', (n) => cedar('context has ' + Array(n).fill('a').join('.')), 30],
  ['cedar method chain', (n) => cedar('principal.tags' + '.contains("x")'.repeat(n)), 30],
  ['temporal parentheses', (n) => temporal(nest('(', P, ')', n)), 30],
  ['temporal && chain', (n) => temporal(Array(n).fill(P).join(' && ')), 31],
  ['temporal ! chain', (n) => temporal('!'.repeat(n) + P), 30],
  ['temporal nested formerly', (n) => temporal(nest('formerly within 1h (', P, ')', n)), 15],
  ['temporal nested previous', (n) => temporal(nest('previous within 1h (', P, ')', n)), 15],
  ['temporal nested since', (n) => temporal(nest(`${P} since within 1h (`, P, ')', n)), 15],
  ['temporal nested exists', (n) => temporal(Array.from({ length: n }, (_, i) => `exists (x${i}: String). (Ops::Action::"Pay"::request{ input.invoice: x${i} } && `).join('') + P + ')'.repeat(n)), 14],
];
