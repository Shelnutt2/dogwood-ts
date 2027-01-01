import type { Case, Diagnostic } from './types.ts';

const MINIMAL = 'entity U; action a appliesTo { principal: [U], resource: [U] };';

export const DIAGNOSTICS: Diagnostic[] = [
  { id: 'example-001', stage: 'parser', ref: 'dogwood-language/src/parser/mod.rs:1', meaning: 'a block comment is not a comment', message: 'unexpected token `{token}`, expected {expected}', status: 'match',
    reject: 'example: block comment', accept: 'example: line comment' },
];

export const CASES: Record<string, Case[]> = {
  'example': [
    ['block comment', MINIMAL, '/* x */ permit (principal, action, resource);', `expected a name, found '/'`],
    ['line comment', MINIMAL, '// x\npermit (principal, action, resource);', null],
  ],
};
