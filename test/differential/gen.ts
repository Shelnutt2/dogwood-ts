/** Builds one differential case from a seed: schema, event schema, policies and a trace that exercises them. */
import type { Case } from './case.ts';
import { Pools } from './gen-model.ts';
import { genPolicies } from './gen-policy.ts';
import { genEventSchema, genSchema, renderSchema } from './gen-schema.ts';
import { genTrace } from './gen-trace.ts';
import { Rng } from './prng.ts';

/**
 * Now and then, add one declaration to the schema: usually one that Cedar's schema parser refuses (a
 * misspelt type, a name declared twice, a recursive type, an action that applies to nothing it can name),
 * sometimes a harmless one. Both sides must draw the same line. Text only: the rest of the case is unchanged.
 */
function schemaFault(rng: Rng, text: string, entity: string, features: Set<string>): string {
  if (!rng.chance(0.03)) return text;
  const applies = (rest: string) => `action "zz${rng.int(9)}" appliesTo { ${rest} };`;
  const both = `principal: [${entity}], resource: [${entity}]`;
  const [kind, line] = rng.pick<[string, string]>([
    ['invalid:schema-undeclared-type', `entity Zz { a: Nope };`],
    ['invalid:schema-undeclared-type', `entity Zz in [Nope];`],
    ['invalid:schema-undeclared-type', `type Zz = Set<Nope::X>;`],
    ['invalid:schema-undeclared-type', applies('principal: [Nope], resource: [Nope]')],
    ['invalid:schema-undeclared-type', applies(`${both}, context: { a: valueOf }`)],
    ['invalid:schema-undeclared-type', `type Zt = Long; entity Zz in [Zt];`],
    ['invalid:schema-duplicate', `entity ${entity};`],
    ['invalid:schema-duplicate', `type Zz = Long; type Zz = String;`],
    ['invalid:schema-duplicate', `action "zz"; action "zz";`],
    ['invalid:schema-reserved-type', `type ${rng.pick(['Bool', 'Boolean', 'Entity', 'Extension', 'Long', 'Record', 'Set', 'String'])} = { a: __cedar::String };`],
    ['invalid:schema-recursive-type', `type Zz = { next?: Zz };`],
    ['invalid:schema-recursive-type', `type Za = Zb; type Zb = Set<Za>;`],
    ['invalid:schema-applies-to', applies(`principal: [], resource: [${entity}]`)],
    ['invalid:schema-applies-to', applies(`resource: [${entity}]`)],
    ['invalid:schema-applies-to', applies(`principal: [${entity}]`)],
    ['invalid:schema-applies-to', applies(`${both}, principal: [${entity}]`)],
    ['invalid:schema-applies-to', applies(`${both}, context: Long`)],
    ['invalid:schema-applies-to', applies(`${both}, context: ${entity}`)],
    ['invalid:schema-action-hierarchy', `action "zz" in ["zz"];`],
    ['invalid:schema-action-hierarchy', `action "zz" in ["nope"];`],
    ['invalid:schema-action-hierarchy', `action "za" in ["zb"]; action "zb" in ["za"];`],
    ['invalid:schema-enum', `entity Zz enum [];`],
    ['schema:extra-declaration', `entity Zz in [${entity}] { a: Set<${entity}>, b?: Zt }; type Zt = { c: __cedar::Long };`],
    ['schema:extra-declaration', `type Zz = Long; entity Zz;`],
    ['schema:extra-declaration', `type ipaddr = String; entity Long;`],
    ['schema:extra-declaration', `type Z0 = { a: Long }; type Z1 = Z0; type Z2 = Z1; entity Zz { a: Z2 };`],
  ]);
  features.add(kind);
  const lines = text.split('\n');
  // Inside the namespace block when there is one: after its first line, before its last.
  const namespaced = lines[0]!.startsWith('namespace ');
  const at = namespaced ? rng.range(1, Math.max(1, lines.length - 2)) : rng.range(0, lines.length - 1);
  lines.splice(at, 0, (namespaced ? '  ' : '') + line);
  return lines.join('\n');
}

export function generateCase(seed: number | string, index: number): Case {
  const rng = new Rng(`${seed}:gen:${index}`);
  const features = new Set<string>();
  const pools = new Pools(rng.fork('pools'));
  const schema = genSchema(rng.fork('schema'), features);
  // The event schema may add context attributes (for context pins), so it comes before rendering.
  const es = genEventSchema(rng.fork('events'), schema, features);
  schema.text = renderSchema(schema, rng.fork('render'), features);
  const policies = genPolicies(rng.fork('policies'), schema, es, pools, features);
  const trace = genTrace(rng.fork('trace'), schema, es, pools, { windows: policies.windows, focus: policies.focus }, features);
  // TODO(providers): no provider declarations or provider-calling policies are generated. The reference runs
  // providers as Rhai scripts (`--providers`), and this engine as TypeScript functions, so a generated case
  // needs one provider written twice. The corpus's provider cases are compared by test/provider-corpus.test.ts
  // and test/provider-differential.ts; here they are counted as "not run" (docs/testing.md).
  const schemaText = schemaFault(rng.fork('schema-fault'), schema.text, schema.entities.find((e) => !e.enumIds)?.name ?? schema.entities[0]!.name, features);
  return {
    id: `gen-${seed}-${index}`,
    statements: policies.statements,
    schema: schemaText,
    ...(es.text !== undefined ? { eventSchema: es.text } : {}),
    ...(policies.macros !== undefined ? { macros: policies.macros } : {}),
    trace,
    features: [...features].sort(),
  };
}
