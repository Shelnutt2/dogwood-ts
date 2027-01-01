/**
 * The key to loading a policy set without validation. It exists for the
 * conformance tests only: the reference's corpus harness replays some policy
 * sets its own validator rejects, and comparing verdicts on those needs the
 * same path.
 *
 * Nothing re-exports this module. The package's `exports` map names only the
 * entry point, so code that depends on the package cannot import the key, and
 * without the key an `Engine` always validates.
 */
export const UNVALIDATED: unique symbol = Symbol('dogwood-ts unvalidated load');
