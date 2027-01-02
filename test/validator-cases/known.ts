/**
 * The hand-written cases on which this package knowingly gives another
 * verdict than the reference, each under the audit row that says why. That
 * row's status is `by design` or `open`; no other case may differ, and a case
 * listed here that no longer differs fails the test suite.
 */
export const KNOWN: Record<string, string> = {
  "cedar-schema: external: action, no policies": 'cedar-schema-073',
  "cedar-schema: external: entity, no policies": 'cedar-schema-073',
  "lowering: incomplete schema: external entity type and no policy": 'cedar-schema-073',
  "cedar-schema: limits: records 199 deep through common types": 'cedar-schema-116',
  "cedar-schema: limits: records 199 deep through common types, innermost declared first": 'cedar-schema-116',
  "cedar-schema: limits: sets 5000 deep through common types, innermost declared first": 'cedar-schema-116',
  "cedar-schema: limits: every group of a chain of 1450 actions named": 'cedar-schema-117',
  "event-schema: limits: 153722867280912930 minutes": 'event-schema-064',
  "event-schema: limits: amount of 2^53 seconds": 'event-schema-064',
  "event-schema: limits: amount of 2^63 - 1 seconds": 'event-schema-064',
  "event-schema: limits: horizon of 2^53 seconds": 'event-schema-064',
  "temporal-types: limits: largest max_window in days": 'event-schema-064',
  "providers: json: a method that is a positional array": 'providers-011',
  "providers: json: a provider that is a positional array": 'providers-011',
  "providers: json: an implementation that is a positional array": 'providers-011',
  "providers: json: a type that is a positional array with every member": 'providers-012',
  "providers: json: an entity type that is a positional array": 'providers-012',
  "providers: json: outputType is a positional array": 'providers-012',
  "providers: json: top-level array with the providers first": 'providers-013',
  "providers: json: top-level array, positional": 'providers-013',
  "providers: json: a field name twice": 'providers-034',
  "providers: json: a method name twice": 'providers-034',
  "providers: json: a provider name twice": 'providers-034',
  "providers: json: an annotation twice": 'providers-034',
  "providers: json: an unknown key in a provider, twice": 'providers-034',
  "providers: json: an unknown top-level key twice": 'providers-034',
  "lowering: provider calls: decimal literal argument Cedar refuses": 'providers-066',
  "lowering: provider calls: decimal literal argument with five digits": 'providers-066',
  "providers: calls: a decimal whose text Cedar does not accept": 'providers-066',
  "providers: calls: a decimal with five fraction digits": 'providers-066',
  "providers: calls: a decimal without a fraction": 'providers-066',
  "temporal-types: limits: largest window in days": 'temporal-types-053',
  "temporal-types: limits: window of 2^53 seconds": 'temporal-types-067',
};
