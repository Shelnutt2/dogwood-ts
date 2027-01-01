# Security policy

dogwood-ts is an authorizer. It decides whether a request is allowed, and it is
built to fail closed: anything it cannot evaluate is a deny with a reason. A
bug that makes it allow something it should deny is a vulnerability, and is
treated as one.

## Reporting a vulnerability

Report privately through GitHub:
**<https://github.com/Shelnutt2/dogwood-ts/security/advisories/new>**
(the repository's **Security** tab, then **Report a vulnerability**).

Please do not open a public issue or pull request for a suspected
vulnerability, and do not include exploit details in a commit message.

A useful report has:

- the policies, schema, event schema and the sequence of events (a trace is
  ideal), reduced as far as you can;
- what the engine decided and what you expected, with the reason: the Dogwood
  reference interpreter's verdict, or the language semantics;
- the dogwood-ts version or commit, and the Node version.

This project is maintained by one person, so there is no guaranteed response
time. A bug that allows what should be denied is fixed before any other work.
You will be credited in the advisory unless you ask not to be.

## Supported versions

Nothing has been published to npm yet. Once releases exist:

| Version | Security fixes |
|---|---|
| Latest release | Yes |
| Older releases | No. Upgrade to the latest release. |

Before 1.0.0 there are no maintained older lines. Supported Node versions are
the ones in `engines` in `package.json` (currently Node 22 and later, limited
to release lines that Node.js itself still supports).

## What counts as a vulnerability

**Wrong allows and dropped forbids.** Any input for which the engine returns
`allowed: true` when the policies, under the reference semantics, deny. That
includes a `forbid` that should fire and does not, a `permit` that fires
without its condition holding, and any disagreement with the Dogwood
reference interpreter that errs toward allowing.

**Failing open.** Any error, limit or unexpected input that results in an
allow, or in no decision that a caller could mistake for one. Examples: an
evaluation error that skips a `forbid`; a policy set that fails validation
and loads anyway outside the test-only path; a step budget, history limit or
depth limit that, when reached, allows instead of denying.

**History integrity.** Anything that lets the history a decision depends on
differ from the events the engine accepted: events silently dropped or
reordered, history leaking between partitions, an event accepted with a
timestamp that goes backwards, retention that forgets events a policy's
window still needs.

**Denial of service from untrusted input.** Events and traces are often
attacker-influenced. An event, trace, policy or schema that causes unbounded
time or memory, a stack overflow, or a pattern match that is not linear-time
is a vulnerability. Inputs only a policy author controls are lower severity,
but still in scope.

**The supply chain.** Anything that would let code reach a published package
without review, or expose a credential or the publishing identity: a workflow
pattern a pull request could exploit, a way around the release approval, a
published tarball that does not match its provenance, a file in the package
that should not be there.

### Not vulnerabilities

- **A wrong deny.** It is a bug and should be fixed; please open an ordinary
  issue. It becomes a security issue only if it can be triggered by an
  attacker to deny service to others.
- **A policy that allows more than its author meant.** The engine evaluates
  what was written.
- **Behaviour listed under "Deliberate differences from the reference" in
  README.md.** Those differences all err toward denying.
- **Running with the safety options turned off** (`onPolicyError: 'skip'`,
  `monotonicTime: false`). They exist for Cedar compatibility and for replaying
  recorded traces, and are documented as unsafe. Validation cannot be turned off.
- **Bugs in the Dogwood reference itself.** Report those to
  <https://github.com/dogwood-policy/dogwood>. If dogwood-ts reproduces the
  reference's behaviour and that behaviour is unsafe, report it here as well.

## Verifying a release

Releases are published from GitHub Actions by npm trusted publishing (OIDC).
There is no npm token and no signing key to steal. Every version carries an
npm provenance attestation that names this repository, the workflow
`.github/workflows/release.yml`, and the commit it was built from.

    npm install dogwood-ts
    npm audit signatures            # verifies registry signatures and provenance

    npm view dogwood-ts dist.attestations

A version of `dogwood-ts` without provenance, or with provenance naming a
different repository or workflow, did not come from this project's release
process. Please report it.

The package has no runtime dependencies and no install scripts.

## How this repository is protected

- `docs/repo-settings.md`: the GitHub settings the design relies on, and a
  command to verify each one.
- `docs/releasing.md`: the release procedure and the npm configuration.
- `scripts/check-workflows.mjs`: the workflow invariants CI enforces.
