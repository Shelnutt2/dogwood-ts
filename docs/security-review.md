# Independent security review (workstream G)

| | |
|---|---|
| Reviewed | First pass: `main` at `75e8ec80539dcf1c73d34f699db594c6fca88ae2`. Second pass: `main` at `352b2682a6ba82f5fadfbb196f274441c3fe0268` (#9, #11, #13, #14). Third pass: `main` at `1206a1b` (the fixes of the second pass: #15 to #25). Re-test of the third pass's findings: `main` at `6e59729` (#28 to #31). Each time with the live settings of the GitHub repository on the review date. |
| Reviewer | Independent review agents that wrote none of the code and none of the fixes. The third pass was begun by the reviewer of the first two and finished by another, who also did the re-test; its tables say who ran what. |
| Date | 2027-01-01 (first and second pass), 2027-01-02 (third pass and its re-test) |
| First pass | No critical finding. 1 high, 7 medium, 14 low, 3 informational (G-01 to G-25). |
| Second pass | 14 new findings in the fixes and around them (G-26 to G-39): 1 high, 3 medium, 8 low, 2 informational. |
| Third pass, as it stood at `1206a1b` | Of the 39: 30 fixed, 4 partly fixed (G-25, G-27, G-36, G-39), 4 as they are by the owner's decision or by design (G-05, G-06, G-17, G-33), 1 not fixed (G-18, the owner's to do). 8 new findings (G-40 to G-47): no critical, no high, 4 medium (G-40, G-41, G-42, G-47), 3 low (G-43, G-44, G-46), 1 informational (G-45). Two of the new ones end directly in a wrong allow (G-43, G-46), both low: one needs a hostile object inside the host process, the other a resource id of more than 16,777,216 characters. G-47 can end in one as G-28 did, through a process abort that loses the in-memory history. |
| Re-test at `6e59729` | G-39 is now fixed. Of the 8 new ones: 6 fixed (G-40, G-41, G-43, G-44, G-46, G-47), 1 partly fixed (G-42: the way back is there, the denial remains and is documented), 1 not fixed (G-45, informational, no fix assigned). |

No pass changed anything under `src/`, `scripts/`, `.github/`, `test/` or the
other docs, pushed anything, or made a write call to GitHub or npm.

**Names of scripts.** What the repository itself can run is named by its path
(`test/…`, `scripts/…`). Every other script named here (`engine/…`, `r2/…`,
`g3/…`, `new/…`, `incr/…`, `pg-poc/…`, `pg3/…`, `eng3/…`, `ci/…`, `ci2/…`, `ci3/…`,
`pkg/…`) is the reviewers' scratch and is **not in the repository**: the text
beside it says what it does, and the in-repo replay or test is given wherever
there is one. To see the fixed findings again, run
`node test/security/replay-findings.ts` (one line per finding; the store
findings need `DOGWOOD_PG_URL`, G-15 needs `npm run build`), `npm test` and
`npm run test:postgres`.

## Re-test of the third pass's findings at `6e59729`

Run by the reviewer who finished the third pass, on a clean clone, after #28
(G-39, G-40, G-42, G-43, G-44, G-46, G-47), #29 (the type checker checks one
request environment of each class), #30 (G-41) and #31 (partition pins counted
in linear time at load). `main` moved to `7a3dc47` (#32) meanwhile, which
changes documents and the time limits of two tests only. "replay" is
`test/security/replay-findings.ts`: `43 replays: 42 show the fixed behaviour, 1
recorded as a difference by design, 0 not fixed, 0 not run`.

What the re-test found that is still open is reported to the owner and not
written here, because this file is public.

*Added by the orchestrator, not by the reviewer.* The re-test found one new
defect, since fixed in the pull request that adds this file; the reviewer has
not re-tested the fix. **G-48, low:** for a caller's own store that has no
`openGap`, or whose `openGap` throws, the engine keeps the gap itself. It was
dated by the next event on the key even when that was stamped before the lost
one, so it could clear while the lost event was still inside a window, and a
later request was allowed. It is now dated as `MemoryStore` dates it
(`gapDate`, `src/store.ts`). Guarded by `test/hardening.test.ts` "G-48: …"
(two). The reviewer also noted that `acknowledgeGaps({ cause: '' })` cleared
every gap; it is now refused.

| ID | Was | Verdict | What was run, and what it printed | Guarded in the repository by |
|---|---|---|---|---|
| G-39 | informational | fixed: `acknowledgeGap(key, seen)` and `acknowledgeGaps({ seen })` clear only what was seen. A gap cleared and opened again with the same count, cause and time is taken for the one seen; `docs/stores.md` says so, and it was reproduced | replay; `new/71` | `test/hardening.test.ts`, `test/postgres/hardening.pgtest.ts` "G-39: …" |
| G-40 | medium | fixed: a partition key is at most 4,096 characters; a longer one is refused and every request on it denied | replay; `pg3/41`: `0 of 2 trials left a store-wide gap in the database`; `g3/44`: 2,000 refused responses with 2,200,000-character ids, `a principal never seen   recorded=true ALLOW` | "G-40: …" (four) in both hardening files |
| G-41 | medium | fixed | replay; `g3/40`: the pinned id of the reproducer is now refused in 0.00 s; `new/81`, the same unpinned: 690,000 characters and 20,000 policies: `0.02 s -> recorded=true ALLOW` (48.1 s before); 17 further shapes over up to 20,000 policies each (long strings, sets, records, tags, parents, `like`): 0.13 s at most, then `step-budget` or the right verdict | `test/long-values.test.ts`, `test/budget.test.ts` "G-41: …" |
| G-42 | medium | partly fixed. Recovery is: one `acknowledgeGaps()` cleared 61,455 gaps in 17 ms and the store decided again; `storeFull`, `storeWideGap` and `lostKey` say what happened. The denial is not, and is documented: 714,983 refused responses of as many principals (33 s), or 61,455 with ids of 4,000 characters (2.2 s), still deny every new principal, and 10,001 during a database outage leave the store-wide gap | replay; `g3/41` cases 2, 6, 7; `new/80`; `pg3/40` case 5 | "G-42: …" (twelve) in both hardening files |
| G-43 | low | fixed | replay; `g3/45`: `proxy: Read response … recorded=false reason=not a value: a set whose items are an array whose length is not a length`; the Write is denied before and after the change; `g3/50`: no member of a caller's object read twice | `test/hardening.test.ts` "G-43: …" |
| G-44 | low | fixed: `maxPendingBytes`, 256 MiB by default | replay; `g3/46`: 200 waiting requests of 1.8 MB: `the heap grew 257 MiB`, `148 allowed, 52 queue-full`; +2 MiB once answered | `test/hardening.test.ts` "G-44: …" |
| G-45 | informational | not fixed; nobody was assigned. The cap is unchanged and the documents do not give the time | `eng3/01`: brackets opened and closed, 16,776,215 characters: 9.71 s, then refused | nothing |
| G-46 | low | fixed: each field is read by itself, and the loss is filed wherever the principal and the pinned field can be read. When `logged` itself cannot be read there is no gap, as documented | replay; `g3/60`, `pg3/43`: 16,777,217 characters, no `ns`, a resource id that is a number, an accessor or a class instance: `gap=opened`, then `DENY code=history-gap`, in memory and in Postgres | "G-46: …" (four), `test/lost-events.ts` |
| G-47 | medium | fixed | replay; `g3/63`: 400 reasons cut from 4,000,000 characters: heap +4.3 MiB (100 held 380 MiB before); a store without `openGap`, 60: +4.0 MiB; Postgres, 40: +3.8 MiB | `test/hardening.test.ts` "G-47: …" |

**Suites at `6e59729`.** `npm test` 373 of 373; `npm run test:postgres` 85 of
85; conformance: 0 wrong verdicts, 59,736 Cedar requests agree;
`test/postgres/conformance-pg.ts`: 0 differ; `npm run differential` on fresh
seeds, 6,000 generated and 4,000 mutated cases, and 3,000 more in assert mode:
0 disagreements; the validator generator, 3,000 cases against the reference: 0
disagreements; `npm run fuzz`: 0 findings; `npm run pack:check` passes.

**New attacks on the fixes that held.**

- *Losing a history event.* A model of "a lost event always denies" over the
  default store, small limits, `prune`, a store without gap methods and one
  whose `openGap` throws, with events stamped in order: 216,000 decisions, no
  allow on a key that had lost an event inside `max_horizon`. With stamps out
  of order, the default store allowed only where the lost event had no usable
  timestamp, which `docs/stores.md` says. History events behind full
  `processAsync` queues are recorded or leave a gap; so do those handed to a
  Postgres engine that is closing or closed.
- *The same in Postgres under failures.* Two engines, statements failing before
  or after they ran and connections cut, 8 runs without acknowledgements and 36
  with them: every lost event counted in a gap, in a cleared gap that was
  returned, or pending. An acknowledgement whose COMMIT is lost rejects with
  "commit outcome unknown" and may have cleared its gap.
- *Policies accepted because environments share a class.* 114,000 generated
  policy sets (84,000 of them from a generator aimed at it: few context shapes
  that differ in one flag, actions in groups across namespaces, `action` on
  either side of `==` and `in`), by class and in every environment: the same
  verdict and the same text each time.
- *Two values taken for one.* The same hierarchies, sets, tags and history with
  short ids and with ids of 16,382 to 24,700 characters that differ in one
  place, by both evaluators: 1,920 decisions, 0 differ. Provider arguments
  against an injective encoding: 36,000 pairs, 0 wrong.
- *Counting below the heap.* 200 random event shapes, in memory and decoded
  from the Postgres encoding: none above 1.00 real bytes per counted byte.

**Not tested in the re-test.** No workflow was executed and the CI findings were
not re-tested beyond the replay and the package check: #28 to #31 change no
workflow. Node 22.19 and PostgreSQL 16.13 only. Failures were injected at the `pg`
pool; there was no failover or network partition.

## Third pass: the 39 findings at `1206a1b`

Verdicts: **fixed**, **partly fixed**, **not fixed**, **by design** (the
behaviour is a stated choice of the owner; the residual is in the finding's
section). "Run by": **B** is the reviewer who finished this pass, **A** the
one who began it. "replay" is `test/security/replay-findings.ts`, which B ran
with a database and a build: `33 replays: 32 show the fixed behaviour, 1
recorded as a difference by design (G-33), 0 not fixed, 0 not run`.

| ID | Was | Verdict | What was run | Run by | Guarded in the repository by |
|---|---|---|---|---|---|
| G-01 | high | fixed; what the budget still does not see is G-41 | replay; the original sizes are now refused at the boundary or denied `step-budget` | B; A | `test/budget.test.ts` "reproducer 1" to "3" |
| G-02 | medium | fixed | replay; `pg-poc/01`: a's request denied, b's allowed, a's event stored | B | `test/postgres/hardening.pgtest.ts` "G-02: …" |
| G-03 | medium | fixed | replay | B | `test/hardening.test.ts` "G-03: …" (two) |
| G-04 | medium | fixed (a gap denies); what that costs is G-42 | replay; `g3/41-gaps.ts` | B | `test/hardening.test.ts`, `test/postgres/hardening.pgtest.ts` "G-04: …" |
| G-05 | medium | by design | live settings read back: reviewer `Shelnutt2`, `prevent_self_review: false`; the workflow only stages | B | `scripts/check-workflows.test.mjs`, `scripts/check-repo-settings.test.mjs` |
| G-06 | medium | by design | replay; `pg-poc/24`: 300 s, same policies, same providers, no gap | B | `test/postgres/hardening.pgtest.ts` "G-06: …" |
| G-07 | medium | fixed; filling the store with gaps is G-42 | replay | B | `test/hardening.test.ts` "G-07: …" |
| G-08 | medium | fixed | replay (in memory and Postgres) | B | "G-08: …" in both hardening files |
| G-09 | low | fixed | replay | B | `test/hardening.test.ts` "G-09: …" |
| G-10 | low | fixed | replay | B | `test/hardening.test.ts` "G-10: …" |
| G-11 | low | fixed for accessors; a Proxy with a lying length is G-43 | replay | B | `test/hardening.test.ts` "G-11: …" |
| G-12 | low | fixed in number; the bytes are G-44 | replay | B | `test/hardening.test.ts` "G-12: …" |
| G-13 | low | fixed | replay | B | `test/hardening.test.ts` "G-13: …" |
| G-14 | low | fixed | the sweeps listed under G-30 | B | `test/pollution.test.ts`, `test/own-reads.test.ts` |
| G-15 | low | fixed | fresh install of the tarball on Node 22.0.0, 22.19.0, 24.24.0 and 26.15.1, every shipped file imported by path: `routes that reached a switch: 0` each time | B | `scripts/pack-check.mjs`; replay |
| G-16 | low | fixed | replay; `pg-poc/04` | B | `test/postgres/hardening.pgtest.ts` "G-16: …" |
| G-17 | low | by design (signalled, not prevented) | replay; `pg-poc/05`: still an allow 696 h after the approval, `onClockSkew` called | B | `test/postgres/hardening.pgtest.ts` "G-17: …" |
| G-18 | low | not fixed (the owner's step A2) | `registry.npmjs.org/dogwood-ts` -> 404 | B | nothing can |
| G-19 | low | fixed | 25 overlays on a copy of the tree; 59 further attempts, all refused | B; A | `scripts/check-workflows.test.mjs` "review fixture …" |
| G-20 | low | fixed | the publish job's script against 15 hostile artifact directories: `exit 1` each; the real tarball `exit 0` | B | `scripts/check-workflows.test.mjs` |
| G-21 | low | fixed, at staging time too (G-38) | `npm run lint:workflows`; G-38's cases | B | `scripts/release-verify.test.mjs` |
| G-22 | low | fixed; the content check's own gap is G-36 | read; `npm run lint:workflows` | B | `scripts/release-verify.test.mjs` "tag: the toolchain must be the pinned one" |
| G-23 | informational | fixed | 100,000 levels of every construct: a `DogwoodError` each, 0 `RangeError`; 176 cases around the limits: 0 differ from the reference | B | `test/depth-limits.test.ts` |
| G-24 | informational | fixed | replay; `check:settings`: 22 groups match | B | `test/postgres/hardening.pgtest.ts` "G-24: …" |
| G-25 | informational | partly fixed; the rest is documented as the owner's choices | replay; `pg-poc/06`, `08`, `21` | B | see its section |
| G-26 | high | fixed; the cost of a line at the cap is G-45 | replay; 10,000 to 1,048,576 spaces: 0.00 to 0.04 s (was 32 s at 40,000) | B; A | `test/trace-linearity.test.ts` "G-26: …" (four) |
| G-27 | medium | partly fixed: closed for the engine that lost the event; another engine, or a restart, still allows (documented) | replay; `pg3/40-pending-gaps.ts` | B | `test/postgres/hardening.pgtest.ts` "G-27: …" (five) |
| G-28 | medium | fixed for stored events; two other holdings are G-44 and G-47 | replay; 620 random event shapes, none above 1.00 real bytes per counted byte; hand-built shapes, worst 1.03 | B; A | `test/heap-accounting.test.ts` "G-28: …" (three) |
| G-29 | medium | fixed for `in` and `like`; long ids are G-41 | replay; 20,000 policies against 15,000 parents: 0.05 s (was 33.7 s) | B; A | `test/budget.test.ts` "G-29: …" (six) |
| G-30 | low | fixed | 0 looser outcomes in 6,690 in-memory, 8,920 accessor and 1,053 Postgres runs; 3,708 names, no read answered by a prototype | B | `test/pollution.test.ts`, `test/own-reads.test.ts`, `test/postgres/security-round2.pgtest.ts` "G-30: …" |
| G-31 | low | fixed | replay | B | `test/postgres/hardening.pgtest.ts` "G-31: …" (two) |
| G-32 | low | fixed as written; what is left is G-40 and G-42 | replay; `g3/41-gaps.ts` | B | `test/hardening.test.ts`, `test/postgres/hardening.pgtest.ts` "G-32: …" |
| G-33 | low | by design, and in README.md; the owner has not decided otherwise | `incr/13`, `incr/15`: still ALLOW here, DENY in the reference; the in-order controls agree | B | replay (the difference is recorded); `test/reference-differential.ts` |
| G-34 | low | fixed | replay | B | `test/hardening.test.ts`, `test/incremental/incremental.test.ts` "G-34: …" |
| G-35 | low | fixed | the overlays with silenced linters, shadowed configuration, a foreign action commit, an edited `dependabot.yml`: all refused | B | `scripts/check-workflows.test.mjs` |
| G-36 | low | partly fixed; see its section | read, and run on local copies | B | `scripts/release-verify.test.mjs` "toolchain digests: …" (content only) |
| G-37 | low | fixed in the documents | `docs/releasing.md`, "Your npm session", read; nothing of npm's was exercised | B | nothing can |
| G-38 | informational | fixed | the staging-time step with stand-ins for `git` and `curl`: 2 controls pass, 16 hostile cases refused | B | `scripts/check-workflows.test.mjs` (the step is pinned) |
| G-39 | informational | partly fixed: 1, 3, 4 and 5 are; 2 (`acknowledgeGap` clears a gap the operator did not see) is unchanged | replay; `src/engine.ts:878` | B | `test/budget.test.ts`, `test/postgres/security-round2.pgtest.ts` "G-39: …" |

## Second pass: the 25 findings on `main` at `352b268`

Verdicts: **fixed**, **partly fixed**, **not fixed**, **changed by the
owner's decision** (the behaviour is now a stated choice; the residual is
given), **pending** (the fix is on a branch that has not merged). "`main`"
here is `352b268`. Every command was run by the reviewer on `main` unless the line says otherwise, and the text after the
arrow is what it printed. Each finding's own section below has the same in
more words.

| ID | First pass | On `main` | Command -> the line that shows it | Guarded in the repository by |
|---|---|---|---|---|
| G-01 | high | partly fixed | `node engine/poc-budget-bypass.ts 3 98000 1200` -> `Write decided in 0.1 s -> DENY errors=["policy 1: temporal evaluation budget exceeded"]` (was 466.6 s and no error). What is left is G-29: 33.7 s inside the budget | `test/budget.test.ts` "reproducer 1", "reproducer 2", "reproducer 3"; `test/security/replay-findings.ts` |
| G-02 | medium | fixed | `node pg-poc/01-mutate-after-call.ts` -> `a's request -> allowed=false   b's request -> allowed=true`; `stored principal=a, callerPrincipal=a` | `test/postgres/hardening.pgtest.ts` "G-02: the event is copied when process is called…"; `replay-findings.ts` |
| G-03 | medium | fixed | `node engine/poc-skip-budget.ts 3300 ref` -> `onPolicyError=skip … Write: DENY rules=[1]`, `reference, last decision: … DENY  [rules: 1]`; `poc-skip-data-error.ts 12000 ref` -> `skip; mallory is in "banned" and 12000 other groups: DENY rules=[1]` | `test/hardening.test.ts` "G-03: onPolicyError 'skip' skips a Cedar evaluation error and nothing else", "G-03: the hierarchy walk is iterative…"; `replay-findings.ts` |
| G-04 | medium | fixed, by the owner's decision to deny on a gap; residuals G-27, G-32 | `node engine/poc-timestamps.ts` -> `@9 history-only: recorded=false reason=timestamp went backwards`, `@11 (time point 1): DENY … the history of this partition key has a gap`; another principal's clock no longer matters (`@11 history-only: recorded=true`, `@13 … DENY  [rules: 1]`, as the reference) | `test/hardening.test.ts`, five tests named "G-04: …"; `test/postgres/hardening.pgtest.ts`, three named "G-04: …"; `replay-findings.ts` |
| G-05 | medium | changed by the owner's decision: the workflow only stages; approval 1 is as it was | `gh api repos/Shelnutt2/dogwood-ts/environments/npm-publish` -> reviewer `Shelnutt2`, `prevent_self_review: false`, `can_admins_bypass: false`; `release.yml:255` `npm stage publish` | `scripts/check-workflows.test.mjs` "this repository's release workflow is the one place with id-token: write, and it only stages"; `scripts/check-repo-settings.test.mjs` |
| G-06 | medium | changed by the owner's decision: a stored allow is replayed only under the same policies, for 300 s, on a key without a gap | `node pg-poc/24-replay-binding.ts` -> `3. replay at 301 s … allowed=false replayed=true code=stale-replay`; `7. other policies … code=stale-replay`; still `2. replay at exactly maxReplayAgeSeconds (300 s): … allowed=true replayed=true` while a fresh Pay is denied | `test/postgres/hardening.pgtest.ts` "G-06: a stored allow is replayed only under the same policies…"; `test/postgres/cache.pgtest.ts` "a replay is answered from the stored row, never from the cache…"; `replay-findings.ts` |
| G-07 | medium | fixed for one principal; the store-wide limits are G-28 | `node engine/poc-history-full.ts` -> `mallory sent 100,000 requests …`, `alice after, a day later: {"recorded":true,"decision":{"allowed":true…` | `test/hardening.test.ts` "G-07: with the default event schema one principal cannot fill the store for everyone"; `replay-findings.ts` |
| G-08 | medium | fixed at the original size; what the limit counts is G-31 | (Postgres pass) `node --max-old-space-size=1800 pg-poc/09-window-memory.ts 1000000 200` -> `refused: the event is larger than maxEventBytes (2000384 bytes encoded…)`, peak rss 118 MB; at `500000 200` -> `refused: history is full…`, 208 MB (was 1,277 MB) | `test/postgres/hardening.pgtest.ts` "G-08: an event and a key's window are bounded in bytes…"; `test/hardening.test.ts` "G-08: …"; `replay-findings.ts` |
| G-09 | low | fixed; two spellings still differ, both denied here | `node engine/poc-trace-parser.ts` -> all five `DENY` on both sides; `long(2n**200n)` throws; `probe-trace-syntax.ts` -> `2 differences` (`ts 2^53`, `ts 2^53+1`: ours DENY, reference ALLOW) | `test/hardening.test.ts` "G-09: unreadable text in a logged field refuses the event…"; `replay-findings.ts` |
| G-10 | low | fixed | `node engine/probe-js-hazards.ts` -> `2b. n = {k:'long', v: 5} … "not a value: a long holds a number, not a bigint"`; `3b. principal id 5 (a number): … not an entity uid` | `test/hardening.test.ts` "G-10: a value whose payload is not of its type is refused at the boundary, with a reason"; `replay-findings.ts` |
| G-11 | low | fixed | same script -> `1. ts getter (20, then NaN): … "the event: `ts` is an accessor property; an event must be plain data" … store.size 1 -> 1` | `test/hardening.test.ts` "G-11: every field of the caller's event is read once, and an accessor is refused", "G-02/G-11: …"; `replay-findings.ts` |
| G-12 | low | fixed | `node --expose-gc engine/probe-providers.ts` -> `d. 2000 processAsync calls queued … heap +9 MB` (was +343 MB); 1,000 wait, 1,000 are denied `queue-full` | `test/hardening.test.ts` "G-12: waiting processAsync decisions are bounded per key and in all, and share one copy…"; `replay-findings.ts` |
| G-13 | low | fixed | `node engine/poc-macro-blowup.ts 20` -> `refused after 0.1 s: macro expansion exceeds the node budget of 1000000` (24 the same) | `test/hardening.test.ts` "G-13: macro expansion is charged for what it would build, as the reference charges it"; `replay-findings.ts` |
| G-14 | low | partly fixed: options are own-property reads; the engine's own objects are not (G-30) | (Postgres pass, rerun) `node pg-poc/11-prototype-pollution.ts` -> all four gadgets inert; `node r2/30-proto-internal.ts` -> `Object.prototype.target = … Write -> ALLOW rules=[0]` | `test/hardening.test.ts` "G-14: no option is read through the prototype chain"; `test/postgres/hardening.pgtest.ts` "G-14: …"; `replay-findings.ts` (option names only) |
| G-15 | low | fixed | (Postgres pass) `cd pkg/app && node reach2.mjs` -> `routes that reached a switch: 0`; the old `reach.mjs` dies with `store.unsafeSetTestHooks is not a function` | `scripts/pack-check.mjs` (the stubs byte for byte; 48 attempts refused from the installed tarball); `replay-findings.ts` |
| G-16 | low | fixed | `node pg-poc/04-fingerprint-stale.ts` -> `old engine, queued before the re-bind: recorded = false \| reason = history store … was written under a different event schema or partition definition`; `the t0 approval (seq 1) is still there` | `test/postgres/hardening.pgtest.ts` "G-16: what the store is bound to is read with the key's lock held…"; `replay-findings.ts` |
| G-17 | low | changed by the owner's decision: signalled, not prevented | `node pg-poc/05-clock-excursion.ts` -> `key a, Pay 696h after the approval: allowed=true … clockAheadSeconds=86340`; `onClockSkew calls afterwards: 4` | `test/postgres/hardening.pgtest.ts` "G-17: a key stamped while the database clock was ahead keeps its time, and the excursion is signalled"; `replay-findings.ts` |
| G-18 | low | not fixed (the owner's step A2 in `docs/releasing.md`) | `curl -s -o /dev/null -w '%{http_code}' https://registry.npmjs.org/dogwood-ts` -> `404` | nothing can |
| G-19 | low | fixed; a new class is G-35 | (CI pass) all nineteen fixtures against the new checker -> `exit 1` each, for example `bypass-09b-publish-job-minimal … 68 [release-shape]` (`ci2/g19-rerun/summary.txt`) | `scripts/check-workflows.test.mjs` "all nineteen review fixtures are here", "review fixture <name> fails with <rules>" |
| G-20 | low | fixed | (CI pass) `release.yml:176-178` needs `build` and `rebuild`, `:212-220` compares both digests with the file; `ci2/publish-job/run-cases.sh` -> 16 hostile artifact directories `exit 1`, the real tarball `exit 0` | `scripts/check-workflows.test.mjs` "the rules for the publish job hold even against a regenerated shape file" and the BAD fixtures "the rebuild digest taken from the build job", "one changed character in a publish script" |
| G-21 | low | fixed in the build jobs; not repeated when staging (G-38) | (CI pass) `ci2/release-verify/probe.mjs` -> `release below latest ["1.0.1 is not greater than 1.5.0 …","… would move the dist-tag latest backwards …"]`; `release-verify.mjs:292` "is not the tip of main" | `scripts/release-verify.test.mjs` "tag: a commit that is no longer the tip of main is refused", "versions: what may be published next to what is there" |
| G-22 | low | fixed as written (exact versions); the binaries' content is G-36 | `release.yml:71`, `:152`, `:189`: `node-version: 24.24.0 / 22.0.0 / 24.24.0`; `:208-209` compare the version strings | `scripts/release-verify.test.mjs` "tag: the toolchain must be the pinned one"; `scripts/check-workflows.test.mjs` "the policy tables are consistent" |
| G-23 | informational | pending (workstream F's branch has not merged). On `main` the trace part is fixed and the policy part is not | `node engine/probe-depth.ts` -> `trace: 100000 nested [: … DogwoodError: logged value nested deeper than the limit of 128`; `policy: 1000 nested parens: … RangeError: Maximum call stack size exceeded` | `test/hardening.test.ts` "G-08: one event and one key's history are bounded in bytes" (nesting of values); nothing yet for policy text |
| G-24 | informational | fixed | `node engine/probe-null-event.ts` -> `process(null): returned {"recorded":false,"reason":"the event is not an object"…`; (CI pass) `node scripts/check-repo-settings.mjs` -> `22 groups of settings … match docs/repo-settings.md`; (Postgres pass) `10-never-rejects.ts` case 1 no longer rejects | `scripts/check-repo-settings.test.mjs`; `scripts/verify-published.test.mjs`; `test/postgres/hardening.pgtest.ts` "G-24: process does not reject…"; `replay-findings.ts` |
| G-25 | informational | partly fixed | fixed: lockfile sources (`node scripts/check-lockfile.mjs` -> `18 locked packages, all from https://registry.npmjs.org/ with sha512 integrity … no tracked .npmrc`); `release()` throwing after COMMIT (`10-never-rejects.ts` case 3 -> `recorded=true allowed=true`). As before, now documented: the rest (see G-25) | `scripts/check-lockfile.test.mjs`; `test/postgres/hardening.pgtest.ts` "G-24: … a confirmed commit stays confirmed" |

The repository's own replay of the findings agrees as far as it goes:
`DOGWOOD_PG_URL=… node test/security/replay-findings.ts` -> `19 replays: 19
show the fixed behaviour, 0 not fixed, 0 not run`. It replays what the first
pass measured, at the first pass's sizes, and so cannot see G-26 to G-39.

## Method

### Third pass

- **Re-testing.** As in the table at the top. A command the table gives to A
  was not rerun by B.
- **Suites, on `1206a1b` (B).** `npm test` with `DOGWOOD_REPO`: 338 of 338.
  `npm run test:postgres`: 74 of 74 (PostgreSQL 16.13). `npm run
  conformance`: 0 wrong verdicts on every corpus, 262 must-reject cases
  rejected, 59,736 Cedar requests agree; 3 cases differ under the default gap
  denial, all recorded as by design. `test/postgres/conformance-pg.ts`: 0
  differ. `npm run lint:workflows`: 706 of 706. `npm run build && npm run
  pack:check`: passes; A's and B's builds gave the same tarball (sha256
  `09034f0c…0c891`).
- **Packaging.** The tarball was installed into an empty project; two scripts
  imported every shipped file by path and tried to reach the test switches.
- **CI.** Hostile edits were laid over local copies of the tree and judged by
  what the required checks run. Steps of the publish job were extracted and
  run with stand-ins. Live settings were read with GET requests only.
- **Sizes.** A generator of random event shapes (strings that are slices,
  ropes, non-Latin or numeric; sets, nesting, entities, tags; one key or many;
  with and without indexes) compared measured heap with the store's count.
- **Pollution.** Every property name found in `src/` was put on
  `Object.prototype` with nine values, then as accessors that swallow writes,
  then as non-writable members; outcomes were compared with a clean run.
- **Differentials (B).** Incremental against rescanning: 2,000 new traces, 0
  differences. Against the reference: 111 traces, 1,668 decisions, 0
  differences. Three Postgres engines against memory: 2 seeds of 1,500
  events, 0 differences.


### Second pass

- **Re-testing.** Each first-pass reproducer was run again on `main`, at its
  original size; where a new bound now stops it earlier, also at a size that
  passes the bound (the set comparisons at 8,000 and 24,000 members instead
  of 32,000; the hierarchy at 12,000 and 15,000 parents instead of 200,000;
  the Postgres window at 500,000 bytes an event).
- **Reading the fixes.** In full: `src/engine.ts`, `store.ts`, `snapshot.ts`,
  `own.ts`, `errors.ts`, `budget.ts`, `temporal.ts`, `cedar.ts`, `values.ts`,
  `policy-index.ts`, `request-conformance.ts`, `keyed-queue.ts`,
  `internal/*.ts`, `scripts/dist-stubs.mjs`; by the passes that attacked them:
  `incremental.ts`, `history-index.ts`, `window-cache.ts`, `postgres.ts`,
  `postgres-store.ts`, `codec.ts`, every file in `.github/` and every script
  in `scripts/`. Read in part: `trace.ts`, `providers.ts`,
  `relativize-budget.ts`, `macros.ts`. Not read again: `parser.ts`,
  `lexer.ts`, `validate.ts`, `temporal-validity.ts`, `typecheck.ts`,
  `cedar-schema.ts`, `schema.ts`, `event-schema.ts` (#13's subject; workstream
  H audits load-time diagnostics).
- **Differentials.** The incremental evaluator against the rescanning one:
  270,000 generated traces, 7,749,580 decisions, 0 differences, with the
  reviewer's own generator (not the repository's seeds), plus 800 traces with
  four engines on one store, 1,900 with decisions waiting on a provider and
  32 of 20,000 events each. Against the reference CLI (`validate`, then
  `replay`, at most three at a time): 7,530 traces with timestamps in order,
  0 differences; 1,677 with `monotonicTime: false`, 2 differences (G-33).
  Three Postgres engines on one store against the in-memory engine: nine
  runs, about 6,300 decisions, 0 differences. Counts of what was generated,
  skipped and why are in `incr/README.txt` and `out/`.
- **Baseline on `main`.** `npm test`: 136 pass, 1 skipped (the provider
  corpus test without `DOGWOOD_REPO`). `DOGWOOD_REPO=… npm run conformance`:
  0 wrong verdicts on every corpus (temporal_only 579, mixed 24, macros 155,
  provider_only 90, examples 59; 262 must-reject cases rejected; Cedar corpus
  59,736 requests agree), run with `onHistoryGap: 'report'`, and under the
  default 3 cases deny a request the reference allows after a refused history
  event, all recorded as by design. `npm run test:postgres`: 63 of 63
  (PostgreSQL 16.13). `npm run build && npm run pack:check`: passes.
  `npm run lint:workflows`: passes (475 self-tests). zizmor 1.33.1 and 1.34.0
  (`--pedantic`, `--persona auditor`, offline), actionlint 1.7.12 and
  shellcheck 0.12.0 report nothing on the real tree.
- **Settings.** Read back again with read-only `gh api` calls
  (`ci2/gh-readback/`): no permission, ruleset or environment field
  differs from the first pass. `node scripts/check-repo-settings.mjs` (GETs
  only) agrees.
- **Reproducers.** `r2/` (engine), `pg-poc/` (Postgres; numbers 20 and up are
  new), `incr/` (incremental evaluator), `ci2/` (CI), `pkg/` (the packed
  tarball and the scripts that try to reach the test switches).

### First pass

- **Reading.** Every file in `.github/`, `scripts/check-workflows.mjs`,
  `scripts/pack-check.mjs`, `scripts/build.mjs`, `scripts/pg-test-cluster.sh`,
  `package.json`, `package-lock.json`, and in `src/`: `engine.ts`, `store.ts`,
  `temporal.ts`, `cedar.ts`, `values.ts`, `trace.ts`, `lexer.ts`,
  `request-conformance.ts`, `schema.ts`, `providers.ts`, `macros.ts`,
  `keyed-queue.ts`, `postgres.ts`, `postgres-store.ts`, `codec.ts`. Read in
  part: `parser.ts`, `validate.ts`.
- **Running.** Every engine finding has a reproducer that was run on Node
  22.19.0 (Linux 6.17, 12 cores) against the sources at the reviewed commit.
  Where a verdict is said to differ from the reference, both were run: the
  reference is the CLI built from source at the pinned commit `51a1647`
  (`dogwood replay`, `dogwood validate`). Postgres reproducers ran against a
  throwaway PostgreSQL 16.13 cluster with `pg` 8.23.1.
- **Settings.** Repository settings were read back with read-only `gh api`
  calls and compared with `docs/repo-settings.md` and BRIEF.md.
- **Tools.** zizmor 1.33.1 and 1.34.0 (`--pedantic`, `--persona auditor`),
  actionlint 1.7.12, shellcheck 0.12.0. They report nothing on the real
  workflows; they were then used to judge each checker bypass.
- **Baseline.** At the reviewed commit `npm test` gives 95 pass, 1 skipped
  (the provider corpus test, which says it needs `DOGWOOD_REPO`);
  `DOGWOOD_REPO=… npm run conformance` gives 0 wrong verdicts on every corpus;
  `npm run test:postgres` gives 39 of 39; `npm run pack:check` passes.

Engine reproducers run as `node <path>` with Node 22.18 or later. Postgres
reproducers, like `npm run test:postgres`, need a throwaway cluster
(`scripts/pg-test-cluster.sh start`, and `stop`, which removes it).

## Not reviewed, or not testable

### Third pass

- **No workflow was executed, a third time.** `release.yml` has still never
  run. The OIDC exchange, staging, provenance, the environment's pause and
  npm's side (second factor, session, trusted publisher, two staged versions)
  are unexercised.
- **The fixes for G-40 to G-47** came later: see the re-test.
- **Postgres:** no failover, network partition, pooler or standby, no version
  other than 16.13; engines in one process, except one killed child. The
  window cache's heap was measured on decoded events (the same codec), not
  through a running engine at its global limits.
- **Pollution:** numeric accessor setters on `Array.prototype`; names that
  only the `pg` driver reads, beyond the one in "Tried and held".
- **A provider's total output** was read, not run.
- **Load-time rules and temporal semantics** were not read line by line in any
  pass; the evidence is the corpora and the differentials.
- **Node 24 and 26** ran the packaging checks only.


### Second pass

- **No workflow was executed, again.** `release.yml` has still never run (0
  runs, 0 tags): `actions/setup-node`'s download, the artifact hand-off, the
  job outputs, the environment's pause, whether a re-run asks for approval
  again, the OIDC exchange, staging, and provenance on a staged version are
  unexercised. GitHub's own YAML parser was not compared with the checker's.
- **zizmor's online audits** (`impostor-commit`, `ref-version-mismatch`,
  `known-vulnerable-actions`) were not run: no token was handed to the tool.
  G-35's statement about them rests on zizmor's documentation and on the
  same mechanism shown with two offline rules.
- **npmjs.com:** the account's 2FA, whether a trusted publisher exists,
  "disallow tokens", what the five-minute 2FA skip covers (G-37), and
  whether rejecting a staged version frees its number.
- **One experiment was refused by the session's permission check and was not
  retried:** a lockfile with an extra, real registry package added under its
  own name, then `npm ci`. From reading only, `scripts/check-lockfile.mjs`
  checks each entry's shape and source but not that the dependency graph is
  the one `package.json` implies; such a package could run only where
  something resolves it by name or through `.bin`. Unverified.
- **Heap exhaustion under Node's default heap** (G-28) is extrapolated from
  2,705 MiB observed with three keys; the abort itself was observed under
  `--max-old-space-size=1024` and `1900`. The machine is shared.
- **A 1 MiB run of white space** (G-26) was not run; the largest measured is
  40,000 characters (32 s).
- **Postgres:** no real failover, network partition or synchronous standby;
  no PgBouncer; no version other than 16.13; no `synchronous_commit = off`;
  every multi-engine test is several engines and pools in one Node process,
  not several processes; the window cache at its default global limits
  (200,000 events, 5,000 keys); G-27 was not tried on the in-memory engine
  (its `openGap` cannot fail that way).
- **Prototype pollution** (G-30): 1,010 names over one trace and one policy
  set. The 22 names that matter only while an engine is being built were
  tried on that one trace only.
- **Incremental evaluation:** experimental arithmetic has no oracle (the
  reference CLI refuses it) and was compared with the rescanning evaluator
  only; windows above about 150 live events and traces above 20,000 events
  were not fuzzed; a custom store that hands back its own index, and a
  provider that calls `process` again during a decision, were read, not run;
  `monotonicTime: false` with the other pin layouts was not compared with
  the reference (G-33 expects more of the same there).
- **#13, the validator audit,** was looked at for one run-time change only
  (a field whose declared type is neither built in nor an entity type admits
  any value): 90 cases against the reference. Its load-time rules were not
  reviewed; that is workstream H's subject.
- **G-23** is pending on another branch and was measured on `main` only.
  The benchmark suite and the differential and fuzz harnesses, also on
  branches, were not reviewed.
- **`scripts/repro-check.mjs` and `scripts/verify-published.mjs`** were
  read; neither can run to its end before a first release exists.
- **Node 24 and 26** were not run (Node 22.19.0 only).

### First pass

- **No workflow was executed.** `release.yml` has never run: the artifact
  hand-off, the OIDC exchange, provenance, the environment gate, and whether
  `refs/remotes/origin/main` exists after a tag checkout are unexercised.
  GitHub's own YAML parser and runner were not available; two checker bypasses
  (case-insensitive names, U+0085) rest on documented runner behaviour and on
  PyYAML, libyaml and go-yaml.
- **The npm account is not visible:** 2FA method, existing tokens, whether a
  trusted publisher exists, package settings. `docs/releasing.md` was reviewed
  as written and checked against npm's public documentation.
- **GitHub:** installed GitHub Apps are not visible with the available token
  (`/installation` returns 401). The owner's account 2FA and sessions are not
  visible. G-05 was not demonstrated, because it needs write calls.
- **Load-time diagnostics.** `typecheck.ts`, `cedar-schema.ts`,
  `temporal-validity.ts`, `provider-validate.ts` and `provider-typecheck.ts`
  were not read line by line (workstream H audits them). They were exercised
  only for denial of service.
- **Temporal semantics** were not audited line by line against the
  reference's `eval.rs`. The review relied on the corpora and on targeted
  differential cases for what the engine adds (recording, time, stores).
- **The Rhai test interpreter** under `test/` and the `@aws/dogwood-wasm`
  build were not reviewed.
- **Postgres:** no PgBouncer or other pooler, no real failover, replication,
  network partition or clock step (G-17 is simulated with the test clock), no
  PostgreSQL version other than 16.13, no hot standby. A window of 100,000
  events of 10 kB was extrapolated, not run.
- **`scripts/pack-check.mjs`** was read, not attacked with crafted tarballs.
- **Node 24 and 26** were not run.

---

## Findings of the third pass (G-40 to G-47)

Found at `1206a1b`, most severe first. Descriptions and line numbers are of
that commit; the status is of the re-test, at `6e59729`. The scripts named are scratch (see the
top); each reproducer's text says how to build it.

### G-40. One refused history event with a very long principal id leaves a store-wide gap: every request on every engine is denied

**Severity: medium.** Denial of service of every principal, by one event,
with a healthy database, under default options. It fails closed. The sender
needs to be able to choose a principal id of over a million characters (a
host that lets the identity come from outside), or any pinned value.

**Affected.** `src/postgres-store.ts:919` and `:1034` (the gap is first put
among the pending ones, whatever the state of the database), `:669`, `:924`,
`:982-993` (the store-wide gap is written by the next transaction), `:1297`
(a key has no length limit); `src/engine.ts:468-490`; in memory,
`src/held-gaps.ts:58`.

**What happens.** A history event that is too large is refused and its gap
kept under its key. Pending gaps may hold 8,388,608 characters of keys; a key
longer than that on its own goes store-wide at once. One non-Latin character
of an id is six in the key, so 1,400,000 of them are enough. Any ordinary
decision running at that moment writes the store-wide gap to the database.

**Reproducer.** Two engines on one store; ordinary decisions run on engine A
while it refuses one `response` whose principal id is 1,400,000 non-Latin
characters:

    node --max-old-space-size=1800 pg3/41-store-wide-from-one-event.ts 2
    trial 2: the hostile response: recorded=false … gap=open reason=the event is larger than maxEventBytes … (its own gap key is 8400030 characters)
             store-wide gap in the database afterwards: {"key":"*", … "count":8,"storeWide":true}
             bob on engine B before: recorded=true allowed=true
             bob on engine B after : recorded=true allowed=false code=history-gap the history store has a store-wide gap …
    2 of 2 trials left a store-wide gap in the database (max_horizon 2h)

It ends at `max_horizon` or with `acknowledgeGap('*')`. In memory, a store
without `openGap` does the same with one such event; the default store needs
121 events with ids of 2,200,000 characters (2.2 s), and then denies only
principals it holds no key for.

**Fix.** Bound the length of a partition key (or hash the long ones) at the
boundary, for every store.

**Status (re-test): fixed (#28).** A partition key is at most 4,096 characters
(`MAX_KEY_LENGTH`), for every store; an event past that is refused without a
gap, and so is every request on such a key. Replay and guards: "G-40: …".

### G-41. Reading an entity with a long id is charged one to three steps whatever the id's length

**Severity: medium.** One request holds the process for seconds inside the
default budget; the rest of G-29. It needs a long id and a policy set in the
thousands: with 200 policies it is 0.3 s.

**Affected.** `src/values.ts:22` (`uid` builds `Type::"<JSON of the id>"`
anew); `src/cedar.ts:152`, `:159`, `:187`, `:211`, `:213` (attribute read,
`has`, tag read, `in`: each builds it and looks it up, hashing it from
scratch). `docs/incremental.md:383` says a step costs 2 to 340 ns; here it
costs about 1 ms.

**Reproducer.** N `forbid`s `when { principal.level == <n> }`, principal id of
300,000 characters:

    node g3/40-budget-uid.ts attr
    attr: 200 forbids, … principal id of 100 characters: 0.01 s -> ALLOW …
    attr: 200 forbids, … principal id of 300000 characters: 0.28 s -> ALLOW …
    attr: 1000 forbids, … principal id of 300000 characters: 1.31 s -> ALLOW …
    attr: 5000 forbids, … principal id of 300000 characters: 6.62 s -> ALLOW …

With 690,000 characters, near the most `maxEventBytes` admits, and 20,000
policies: 48.1 s, then ALLOW (reviewer A's run).

**Fix.** Work out an entity's uid once a decision, or charge its length each
time it is built.

**Status (re-test): fixed (#30).** An entity's uid is built once a decision for
each object that names it, and long keys and texts are charged by their
length. Guarded by `test/long-values.test.ts` and `test/budget.test.ts`.

### G-42. Gaps of many principals deny everyone, and the operator cannot get back without losing something

**Severity: medium.** Denial of service by someone who can have history events
refused under many principals. It fails closed. An outage of the database
produces it without an attacker.

**Affected.** `src/store.ts:739-760` and `src/held-gaps.ts:50-64` (the bounds
and the store-wide gap), `src/postgres-store.ts:669`, `:919-993`; no call
acknowledges more than one key.

1. **Default in-memory store.** Without `max_horizon` a gap never ages out.
   714,983 refused responses, one per principal (10 to 27 s), fill `maxBytes`
   with gaps alone. From then on every event is refused:

       node --expose-gc --max-old-space-size=1900 g3/41-gaps.ts 7
       714983 refused responses, one per principal, in 26.8 s before the store-wide gap; heap +307 MiB; store bytes 536870352
       victim Read (a key the store held) recorded=false DENY reason=the history store is full …
       prune(10^9, dropEmptyKeys)         {"events":0,"keys":0} | gaps 714985
       acknowledgeGap('*')                … | new principal Read recorded=false DENY reason=the history store is full …

   Recovery is 714,985 calls of `acknowledgeGap`, or a restart, which loses
   the history.
2. **Postgres, during an outage.** 10,001 refused responses of as many
   principals (1.4 s of traffic) exceed `maxPendingGaps`, and a durable
   store-wide gap follows when the database is back: `B: Pay by bob (lost
   nothing) … allowed=false code=history-gap` (`pg3/40-pending-gaps.ts`, case
   5). `acknowledgeGap('*')` clears it, and with it the one loss it stood
   for: `u10000 (whose response was lost …): allowed=true`.
3. **An event schema without pins.** One refused call of any kind, even
   `process(null)`, denies everyone until acknowledged (`g3/41-gaps.ts`, case
   2). That is documented.

**Fix.** Count gaps against a bound of their own so that they cannot take the
room of events; offer a bulk acknowledgement that lists what it clears; say
in `docs/stores.md` what an outage of more than `maxPendingGaps` keys does.

**Status (re-test): partly fixed (#28).** `acknowledgeGaps()` clears everything in
one call, or by cause, or only what was listed; outcomes carry `storeFull`,
`storeWideGap` and `lostKey`; `prune` reports the gaps. Enough refused events of
enough principals still deny everyone until somebody acknowledges:
`docs/stores.md` gives the bounds and says to alert.

### G-47. The reason kept with a gap holds on to the whole refused text, uncounted

**Severity: medium.** Under default options a few hundred refused events abort
a process with a 1 GiB heap, which loses the in-memory history and with it
the `forbid`s that depended on it. Narrower than G-28 was: the events must
come from trace text (`parseTrace`, `parseTraceLine`), a logged field must be
declared `decimal`, `datetime`, `duration` or `ipaddr`, and each event needs a
partition key of its own.

**Affected.** `src/store.ts:740` and `src/held-gaps.ts:53`:
`cause.slice(0, MAX_GAP_CAUSE_LENGTH)` followed by `...` is, in V8, a rope
over a slice of the original string, and keeps all of it. The short branch of
`store.ts:740` calls `detach`; the cut branch does not, nor does either in
`held-gaps.ts`. The long text is the value quoted whole in the message from
`src/snapshot.ts` ("the text `…` is not a `decimal` Cedar accepts"). The
Postgres store's own cut is not affected (measured: 40 reasons, +3.8 MiB).

**Reproducer.** A `response` whose logged decimal is 4,000,000 characters of
text that is no decimal, one principal each:

    node --expose-gc --max-old-space-size=1024 g3/63-gap-cause-retains.ts 100 4000000
    hostile: recorded=false reason of 4000052 characters, gap reason of 203
    100 gaps: heap +379.9 MiB; the store counts +107 KiB
    after every gap's reason was read once (V8 flattens it): heap +-1.5 MiB

With 400 in place of 100: `FATAL ERROR: Reached heap limit`, exit 134. With a
store that has no `openGap`, 60 gaps hold 232.9 MiB and count nothing.

**Fix.** `detach` the cut reason in both places, and quote no more than a few
dozen characters of a value in an error message.
`test/heap-accounting.test.ts` counts gaps, but with short reasons.

**Status (re-test): fixed (#28).** The cut reason is detached in every place, and
messages quote at most 64 characters of a caller's text.

### G-46. A lost history event that is refused while its top level is read leaves no gap, although its kind and principal are readable

**Severity: low.** A wrong allow, in memory and by the same code in Postgres.
It needs a `response` whose resource id (or principal id) is longer than
16,777,216 characters to reach the engine, or a host bug.

**Affected.** `src/engine.ts:504-508`: with partition pins, whatever
`readEvent` throws is refused as an event of unknown key. README.md:178-179
says an event that cannot be read opens no gap. But the same event one step
smaller opens one, and CLAUDE.md states the rule as "a lost history event
always leaves a gap that denies".

**Reproducer.** `forbid Write when formerly` a `Read` response; alice's Read
response with a long resource id, then her Write:

    node --max-old-space-size=1900 g3/60-unread-event.ts
    alice's Read response, resource id of 16700000 characters: recorded=false reason=event strings total more than the limit of 16777216 characters gap=opened
       alice's Write afterwards: recorded=true DENY code=history-gap rules=[] …
    alice's Read response, resource id of 16777217 characters: recorded=false DENY rules=[] reason=event strings total more than the limit of 16777216 characters gap=-
       alice's Write afterwards: recorded=true ALLOW rules=[0] gap=-   gaps 0

The same follows from a response without `ns`, or whose resource id is a
number or an accessor. Through `PostgresEngine` the two lengths behave alike:
a gap, and none (`pg3/43-unread-event-pg.ts`).

**Fix.** When reading fails, read `kind` and the pinned uids on their own; if
they are well formed and the kind is not a decision event, attribute the gap.

**Status (re-test): fixed (#28).** Each top-level field is read by itself. What is
left: when `logged`, the principal or a pinned field cannot be read, the event
does not say whose it is and only the report remains (`test/lost-events.ts`).

### G-43. An array with a lying length puts the caller's own live object into history

**Severity: low.** A stored fact can be changed afterwards, and a `forbid`
stops firing. Only code in the host process can build the object; no parser
produces it.

**Affected.** `src/snapshot.ts:317-322`: `items.length` is read once but not
checked to be a number. A Proxy array whose `length` is an object with
`valueOf() -> 0` makes `new Array(n)` a list holding that object, and the copy
loop runs no turn. `:352-356` reads `parents.length` three times.

**Reproducer.**

    node g3/45-proxy-length.ts
    control: Write, after the caller changed its object: recorded=true DENY rules=[1]
    proxy: Write                       : recorded=true DENY rules=[1]
    proxy: Write, after the caller changed its object: recorded=true ALLOW rules=[0] (want DENY still)

**Fix.** Read each length once, and refuse one that is not a non-negative safe
integer.

**Status (re-test): fixed (#28).** Every length is read once and must be a length.

### G-44. Events held for decisions that wait on a provider are outside every byte limit

**Severity: low.** Memory use, bounded by the number of waiting decisions
(1,000 a key, `queue-full` beyond), not by bytes. It needs a provider that
hangs and events that age out of the window meanwhile.

**Affected.** `src/engine.ts:682-706`: the copy shared by waiting decisions
keeps events the store has evicted.

**Reproducer.** 200 requests of one principal, 1.8 MB each, 3,601 s apart,
while the provider does not answer:

    node --expose-gc --max-old-space-size=1900 g3/46-waiting-bytes.ts
    the store counts 1802992 bytes (1.7 MiB) on 1 key; maxWindowBytes is 64 MiB a key
    the heap grew 345 MiB: 200 times what the store counts

It is released when the provider answers.

**Fix.** Count what waiting decisions hold, and deny `queue-full` by bytes too.

**Status (re-test): fixed (#28).** `maxPendingBytes` (256 MiB) bounds what waiting
decisions hold; past it a decision is denied `queue-full`.

### G-45. One trace line at the length cap takes about ten seconds to read

**Severity: informational.** Linear, and the reference needs 5.5 to 5.8 s for
the same nested lines; but the cap of 16,777,216 characters
(`src/trace.ts:51`) admits a line that holds the process that long.

128 nested sets around white space: 9.7 s (reviewer A), 15.8 s on a busier
machine (reviewer B); brackets opened and closed: 9.4 and 10.8 s; a set of
8,400,000 small longs: 5.2 and 6.4 s with about 700 MiB of heap, where the
reference takes 1.2 s (`eng3/01-trace-cap.ts all`). Most other shapes at the
cap take under 1.3 s.

**Fix.** A lower default cap, or an option; or document the time beside it.

**Status (re-test): open.** `src/trace.ts:51` is unchanged, 9.7 s again, and no fix is
assigned.


---

## Findings of the second pass (G-26 to G-39)

Found on `main` at `352b268`, in the fixes and around them; most severe
first. The description and line numbers are of that commit; the status is of
the third pass, at `1206a1b`.

### G-26. The trace reader takes time quadratic in a run of white space

**Severity: high** where trace text can come from outside (a document name or
a tool output is enough); none where events are built as objects. A 78 kB
line that the reader accepts holds the process for 32 s, and the time grows
with the square of the run.

**Affected.** `src/trace.ts:40` (`TRIM = /^[WS]+|[WS]+$/g`), `:42`
(`TRIM_END = /[WS]+$/`), `:44` (`trim`), and every call of it on text an
event carries (`:202`, `:229`, `:236`, `:244`, `:262`, `:286`, `:289`,
`:307`, `:311`, `:313`, `:320`, `:326`, `:348` to `:397`, `:409`).
`parseTrace` and `parseTraceLine` are exported from the package entry point
(`src/index.ts:4`) and are how README.md builds events.

**What an attacker does.** Puts a run of spaces (or tabs, or any character
of the class) inside any part of a trace line: between two tokens, or inside
a quoted string such as a document name. The second alternative of `TRIM`,
`[WS]+$`, is tried at every position of the run, runs to the end of the run,
fails at `$` and backtracks, so one `trim` of a string with a run of n such
characters that is not at its end costs n²; `trim` is called on the line and
again on each part that contains the run. The line is valid: the reader
returns the event. The reference reads the same line in 0.02 s.

**Reproducer.** Run:

    node r2/33-trace-spaces-ref.ts 10000,20000,40000
    a document name with 10000 spaces in it (20 kB line): dogwood-ts parseTrace 2.18 s (1 event); reference replay, whole run, 0.02 s -> @5 (time point 0): ALLOW  [rules: 0]
    a document name with 20000 spaces in it (39 kB line): dogwood-ts parseTrace 8.28 s (1 event); reference replay, whole run, 0.01 s -> @5 (time point 0): ALLOW  [rules: 0]
    a document name with 40000 spaces in it (78 kB line): dogwood-ts parseTrace 32.11 s (1 event); reference replay, whole run, 0.02 s -> @5 (time point 0): ALLOW  [rules: 0]

    node r2/32-trace-spaces.ts value 5000,10000,20000,40000
    value: 5000 characters of white space (5 kB line): 0.28 s -> 1 event(s)
    value: 10000 characters of white space (10 kB line): 0.90 s -> 1 event(s)
    value: 20000 characters of white space (20 kB line): 3.83 s -> 1 event(s)
    value: 40000 characters of white space (39 kB line): 16.14 s -> 1 event(s)

Doubling the run multiplies the time by four. By that rule a 1 MiB run takes
hours; that size was not run. A CPU profile of the 20,000 case has 4,024 of
4,200 ms in the one regular expression. The same script with `after-ts` and
`between-fields` shows the run in two other positions (4.1 s and 13.8 s at
40,000); at the very start or end of the line it costs nothing. Twenty-five
other hostile shapes (`r2/31-trace-perf.ts`: brackets, escapes, digits,
quotes, separators, 240,000 and 960,000 characters) are linear.

**Fix.** Trim with two index loops over a table of the white-space code
points (or `^[WS]+` for the start and a backwards loop for the end); no
pattern that ends in `+$` without a left anchor may run on event text. Add a
test that reads a line with a 1 MiB run in well under a second.

**Status (third pass): fixed (#24).** The same lines are read in 0.00 s, and
1,048,576 spaces at six positions in 0.02 to 0.04 s. Replay:
`test/security/replay-findings.ts` G-26; guarded by
`test/trace-linearity.test.ts`. What a line at the cap costs is G-45.

### G-27. Postgres engine: a lost history event leaves no gap when its key is busy or the pool is saturated, and the next request is allowed

**Severity: medium.** A wrong allow against the in-memory engine on the
same events, reached by ordinary traffic with no database outage, under
settings the documents recommend. It is signalled by `gapError` and
`onRefused` only, and documented as a residual case; the in-repo test
asserts it.

**Affected.** `src/postgres.ts:296-301` (`refused` calls `openGap` once: no
retry, no local deny); `src/postgres-store.ts:765-789` (`openGap`) through
`:411-415` (`lock`, under the same `lock_timeout` as a decision);
`docs/stores.md:231-237` and `:772-777`.

**What happens.** The gap is written by a second transaction that needs the
same pooled connection and the same key lock the event just failed to get.

- A. With `lockTimeoutMs` set (as `docs/stores.md:368` and `:940`
  recommend), a decision on the key holds the lock for longer than that: a
  provider awaited inside the lock. A `response` that arrives meanwhile
  gives up in the local queue, and then `openGap` meets the same lock
  timeout.
- B. With `pg.Pool({ connectionTimeoutMillis })`, slow decisions on other
  keys hold every connection. The response's `connect()` times out, and so
  does `openGap`'s.

The fact that should forbid the next request is absent, and the key is not
denying. The party whose request is slow is the party who gains.

**Reproducer.** No test hook, a real `pg.Pool`, the database's clock (rerun
by the assembling reviewer, same output). Start the throwaway cluster as in
Method, then:

    node pg-poc/23-gap-not-recorded.ts
    oracle (in-memory engine): response recorded=true; Pay after it: allowed=false   <- the right answer is a deny
    A. lockTimeoutMs = 200, provider takes 600 ms (inside the key lock)
       response arriving while the key is busy   recorded=false allowed=- gap=- gapError="canceling statement due to lock timeout" reason=gave up after waiting 200 ms for earlier calls on the same key
       Pay afterwards (same invoice)             recorded=true allowed=true gap=- gapError=-
       open gaps: []; rows on the key: request:true, request:true
    B. no lockTimeoutMs; pg.Pool { max: 4, connectionTimeoutMillis: 200 }, four slow decisions on other keys
       response for key a while the pool is busy recorded=false allowed=- gap=- gapError="timeout exceeded when trying to connect" reason=timeout exceeded when trying to connect
       Pay on key a afterwards (same invoice)    recorded=true allowed=true gap=- gapError=-
       open gaps: []

**Fix.** Do not apply the bounds on a caller's latency to the safety
record. Take the key lock in `openGap` without `lockTimeoutMs`, and retry
with backoff until the gap is recorded. Until it is, deny that key in this
process: a partial, local deny is strictly safer than none. Consider writing
a pending gap in the next transaction this process gets on the key.
`test/postgres/hardening.pgtest.ts:375` ("G-04: when the gap itself cannot
be recorded, the outcome and onRefused say so") asserts today's behaviour
and would change with it.

**Status (third pass): partly fixed (#24).** The engine that lost the event
now denies the key until the gap is written, retries, and gives the gap a
longer lock wait than a decision (`test/postgres/hardening.pgtest.ts` "G-27:
…", five tests; replay G-27). What is left is stated in `docs/stores.md` and
SECURITY.md and was reproduced: while engine A cannot reach the database,
engine B allows (`B: Pay afterwards … allowed=true`), until A's retry lands,
3.2 s after the database returned; and if A is killed first, B allows for
good (`child ended by SIGKILL; gaps in the database: []`). Closing that needs
a record outside the process.

### G-28. The in-memory store's limits count a fraction of what events cost in heap, and the default limits admit more than V8's heap

**Severity: medium.** Under default options a few principals (two in a
1 GiB heap, about five in the 4 GiB this machine's Node defaults to) abort
the process with events that every limit accepts, and an in-memory store
that restarts has no history: the `forbid`s that depended on it no longer
fire.

**Affected.** `src/snapshot.ts:284` and `src/store.ts:312-339` (the
estimate: one byte per string character, 16 per value); `src/store.ts:90-94`
and `:428-429` (defaults: 100,000 events and 64 MiB a key, 1,000,000 events
and 1 GiB in all); `docs/stores.md:287-288` and `README.md:149` ("a guard on
the process's memory").

**What an attacker does.** Sends events whose values are cheap in the
estimate and dear in the heap. An empty record counts 16 bytes and costs
about 240 (an object and a `Map`); a `Long` counts 16 and costs about 75; a
non-Latin string costs two bytes a character and counts one; an ordinary
small request counts 591 bytes and costs 2,583. The store's counters stay
far below its limits while the heap fills.

**Reproducer.** What the estimate is worth:

    node --expose-gc --max-old-space-size=1900 r2/28b-store-bytes.ts
    small requests, 50 principals: 100000 of 100000 recorded; the store counts 59060000 bytes (591 per event); the heap grew 246 MiB (2583 per event): 4.4 real bytes per counted byte
        -> the default caps (maxEvents 1,000,000; maxBytes 1 GiB) admit about 2.4 GiB of heap for events like these; one key (historyLimit 100,000; maxWindowBytes 64 MiB) about 246 MiB
    responses with a set of 20,000 longs: … 4.9 real bytes per counted byte
    responses with a set of 20,000 empty records: 100 of 100 recorded; the store counts 32060860 bytes (320609 per event); the heap grew 453 MiB (4748500 per event): 14.8 real bytes per counted byte
        -> the default caps (maxEvents 1,000,000; maxBytes 1 GiB) admit about 14.8 GiB of heap for events like these; one key (historyLimit 100,000; maxWindowBytes 64 MiB) about 948 MiB
    responses with a 900,000-character non-Latin string: … 2.0 real bytes per counted byte

The abort, with two principals and a 1 GiB heap (about what Node gives
itself in a 2 GB container), every option at its default:

    node --max-old-space-size=1024 r2/28d-oom-keys.ts 2
    round 100: the store counts 31 MiB on each of 2 key(s) (limit 64 MiB each, 1024 MiB in all); heapUsed 910 MiB
    FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory

With one principal the key fills first (`refused at round 209: history is
full`, at 950 MiB of heap). With no flag at all (`heap_size_limit` 4144 MiB
here) three principals reached 2,705 MiB of heap at 184 MiB counted, each
key still under its limit (`r2/28c-oom-default.ts`); the run was stopped
there because the machine is shared, so the abort under the 4 GiB default is
an extrapolation (five keys at 950 MiB each), not an observation. Ten
principals sending 100,000 small denied requests each abort a 1,900 MiB heap
before `maxEvents` is reached (`r2/28-store-full.ts`, observed).

**Fix.** Count what the stored objects cost: per-kind constants measured on
V8 (a record, a set, a `Long`, an entity reference, a `Map` entry, two bytes
a character unless the string is known Latin-1), with a test that fills a
store to `maxBytes` under a fixed `--max-old-space-size` and stays inside
it. Until then lower the defaults so that `maxBytes` times the worst ratio
fits the smallest heap the package supports, and say in `docs/stores.md`
that the limit is in counted bytes and what a counted byte costs.

**Status (third pass): fixed for what the store records (#24).** 540 random
event shapes in memory and 80 more as the Postgres codec decodes them: no
shape holds more heap than is counted (worst 0.998, median about 0.76);
reviewer A's hand-built shapes reach 1.03, within the noise of the measurement.
Guarded by `test/heap-accounting.test.ts`; replay G-28. Memory the count does
not see: G-44 and G-47.

### G-29. Two kinds of work are charged far less than they cost: `in` on an entity with many parents, and `like`

**Severity: medium.** With 1,000 policies one request holds the process for
1.8 s and with 20,000 for 34 s, inside the default step budget; the part of
G-01 that is not fixed.

**Affected.** `src/engine.ts:777` (`parents` builds the uid text of every
parent of an entity each time it is asked); `src/cedar.ts:61-77` (`isIn`
charges a step for each edge it looks at and returns at the first match, so
a match on the first of 15,000 parents costs 15,000 uids and one step);
`src/engine.ts:959-963` (one such walk per policy scope);
`src/values.ts:209-224` (`like`: one step per 256 turns, about 16 ns a turn
because `isStar` searches `literalStars` each time);
`docs/incremental.md:285-287` ("500,000 steps end in roughly 0.1 to 0.5
seconds").

**What an attacker does.** Supplies, with one request, an entity for its
principal that lists 15,000 parents (an event of about 1 MiB, inside
`maxEventBytes`), the first of which is a group the policies name. Every
policy whose scope or condition says `principal in` that group costs 15,000
string constructions and is charged two steps. For `like`, sends a string of
100,000 characters to a policy whose pattern has a star followed by a long
literal: the budget runs out, as it should, but only after 2.0 s.

**Reproducer.**

    node r2/26-budget-worst.ts in
    in: 100 policies with scope `principal in Group::"g0"`, principal with 15000 parents (g0 first): 0.23 s -> DENY recorded=true code=- errors=[]
    in: 1000 policies with scope `principal in Group::"g0"`, principal with 15000 parents (g0 first): 1.80 s -> DENY recorded=true code=- errors=[]
    in: 5000 policies with scope `principal in Group::"g0"`, principal with 15000 parents (g0 first): 8.77 s -> DENY recorded=true code=- errors=[]
    in: 20000 policies with scope `principal in Group::"g0"`, principal with 15000 parents (g0 first): 33.72 s -> DENY recorded=true code=- errors=[]

(`DENY` with no error and no code: the decision ran to its end, no permit
applied, and the budget was never reached.)

    node r2/26-budget-worst.ts like
    like: pattern *a^300b, input a^100000: 0.44 s -> ALLOW recorded=true code=- errors=[]
    like: pattern *a^300b, input a^500000: 1.96 s -> DENY recorded=true code=step-budget errors=["policy 1: temporal evaluation budget exceeded"]
    like: pattern *a^2000b, input a^100000: 2.01 s -> DENY recorded=true code=step-budget errors=["policy 1: temporal evaluation budget exceeded"]

A decision that waits for providers is evaluated again with a fresh budget
each time a result arrives (`docs/incremental.md`, "Each evaluation gets a
fresh budget"), so these times multiply by the number of provider calls it
reaches one after another under `evaluation: 'reached'`.

**Fix.** Build each entity's parent uids once per decision and charge
`parents.length` when the list is built, not only the edges looked at. For
`like`, keep the literal stars in a set or a bitmap and charge a step for
every 16 or 32 turns. Then measure the time a decision built to exhaust the
budget takes, for each row of the charge table, and put the worst in
`docs/incremental.md`.

**Status (third pass): fixed for both paths (#25).** 20,000 policies against
15,000 parents take 0.05 s; every `like` case 0.00 s. Guarded by
`test/budget.test.ts` "G-29: …"; replay G-29. The same kind of undercharge
remains for long entity ids (G-41).

### G-30. The engine's own plain objects are still read through `Object.prototype`: three inherited names turn denies into allows

**Severity: low.** As G-14: it needs a prototype-pollution fault elsewhere
in the host process. It works on engines built before the pollution, in
memory and in Postgres.

**Affected.** `src/engine.ts:749` (`(window as Kept).indexAt`, on a window
object that has no own `indexAt`); `src/history-index.ts:207`, `:233`
(`spec.sum`, an optional field of an index spec); `src/engine.ts:961-963`
(`c.target`, an optional field of a policy's scope: with a target inherited,
every policy whose principal or resource scope is unconstrained stops
matching, which is most `forbid`s). Two of the three came in with #14.

**Reproducer.** Each line pollutes one name after the engines are built:

    node r2/30-proto-internal.ts
    Object.prototype.(nothing polluted), incremental=true: Write -> DENY rules=[1,2] errors=[]
    Object.prototype.target = {"type":"X","id":"y"}, incremental=true: Write -> ALLOW rules=[0] errors=[]
    Object.prototype.target = {"type":"X","id":"y"}, incremental=false: Write -> ALLOW rules=[0] errors=[]

    node pg-poc/28-pollution-indexAt.ts     # needs the cluster
    control (nothing polluted)        Engine: ALLOW deny  deny  | Engine incremental:false: ALLOW deny  deny  | PostgresEngine: ALLOW deny  deny  | PostgresEngine cache:false: ALLOW deny  deny
    Object.prototype.indexAt = "x"    Engine: deny  ALLOW ALLOW | Engine incremental:false: ALLOW deny  deny  | PostgresEngine: deny  ALLOW ALLOW | PostgresEngine cache:false: ALLOW deny  deny
    Object.prototype.sum = true       Engine: ALLOW ALLOW ALLOW | Engine incremental:false: ALLOW deny  deny  | PostgresEngine: ALLOW ALLOW ALLOW | PostgresEngine cache:false: ALLOW deny  deny

(The policy of the second is "at most one Pay per key per hour"; three Pays
in a row.) `pg-poc/27-pollution-sweep-core.ts` puts each of 1,010 property
names found in `src/` on `Object.prototype` and compares verdicts over one
trace: at run time eight names change a verdict (`sum`, `indexAt`, `fields`,
`is`, `target`, `decision`, `gap`, `refused`); in that trace the others were
stricter, and they were not analysed under other policies. The options
themselves hold: `pg-poc/11-prototype-pollution.ts` shows the four round-1
gadgets inert.

**Fix.** Give windows, index specs, plans and the policy tree no prototype
(or freeze them with every optional field present), or read their optional
fields with `own`. Add `indexAt`, `sum` and `target` to the G-14 tests,
which pollute option names only.

**Status (third pass): fixed (#25).** No name on `Object.prototype` or
`Array.prototype` gives a looser decision: see "Tried and held". Guarded by
`test/pollution.test.ts`, `test/own-reads.test.ts` and
`test/postgres/security-round2.pgtest.ts`; replay G-30.

### G-31. Postgres store: the byte limits count encoded text and ignore the size estimate they are handed

**Severity: low.** A large but bounded cost for schemas that admit big sets
of small values, and the two stores refuse different events.

**Affected.** `src/postgres-store.ts:516-522` (sizes on `encoded.length`,
never reads `request.bytes`, which `src/postgres.ts:270` passes);
`src/store.ts:458-460` (the in-memory store uses the estimate);
`docs/stores.md:177-179` (says Postgres checks the encoded size "as well").

**Reproducer.** The two stores on one event (rerun by the assembling
reviewer, same output):

    node pg-poc/25c-bytes-two-meanings.ts
    49,900 longs   encoded (Postgres counts this):   998357 bytes | estimateBytes (memory counts this):  1597398 | Engine: recorded=false (the event is larger than maxEventBytes …) | PostgresEngine: recorded=true allowed=true

What one full key then costs, defaults, a `Set<Long>` context field:

    node --max-old-space-size=1800 --expose-gc pg-poc/25-window-memory-decoded.ts 80 49900
    67 events … recorded on one key (then refused: history is full…); cache holds 67 events, 64 MB of stored text
    after filling (window cached in A): heapUsed 474 MB, rss 830 MB   -> decoded/encoded = 7.4x
    decisions on the big key, replicas alternating (every one re-reads the window): 3739, 3850, 3824, 4088 ms
    event loop while the big key's window loads: longest stall 3267 ms …; CPU used by this process for that one decision: 4.9 s
    both engines now hold the window: heapUsed 933 MB …; peak rss 1494–1498 MB

With events that are strings only, the same re-read takes 471 ms and stalls
the loop for 101 ms (`pg-poc/25b-window-reread-strings.ts`). A window is
read again when two replicas share a key's traffic, with `cache: false`, or
after eviction. None of that work is charged to the step budget
(`docs/incremental.md` says so). The cache's own limit (`cache.maxBytes`,
128 MiB) is in the same encoded bytes, so G-28's ratio applies to it too.
The last two runs are the Postgres pass's; the assembling reviewer reran the
first only.

**Fix.** Enforce the estimate in the Postgres store as well, so that both
stores refuse the same events; size the defaults by decoded cost; decode a
window in slices that yield to the event loop.

**Status (third pass): fixed (#24).** Both stores refuse the 49,900 longs.
Guarded by `test/postgres/hardening.pgtest.ts` "G-31: …"; replay G-31.

### G-32. History gaps: what is outside the limits, and what the text says that the code does not do

**Severity: low.** Nothing here turns a deny into an allow that the store's
own timestamps would not already permit; it is unbounded state and two
statements a reader would rely on.

**Affected.** `src/store.ts:575-584` (`openGap` creates the key), `:619-632`
(`prune` keeps a key that has a gap), `:472-475` (the limits count events
only); `src/engine.ts:440-462` (`attribute`), `:475-477` (a refusal before
the kind is known); `docs/stores.md:214-216` and `src/store.ts:51-57` ("a
timestamp no earlier than the lost event").

1. **Gap state is outside every limit.** A refused history event for a key
   that holds nothing creates the key and its gap. Neither `maxEvents` nor
   `maxBytes` counts it, and without `max_horizon` neither time nor
   `prune(now, { dropEmptyKeys: true })` removes it.

       node --expose-gc r2/27-gaps.ts    # case 7
       300000 refused responses (non-integer timestamp), one per principal, in 5.0 s: store.size=0 events, keyCount=0, gaps=300000, heap +129 MB; prune(dropEmptyKeys) -> {"events":0,"keys":0} gaps=300000

   It takes someone who can name new principals in history events.
2. **A gap is dated at the key's clock, which can be earlier than the lost
   event.** When the refused event's own timestamp is behind the key's clock
   or unusable, `at` is the key's clock, so on a key that was idle the gap
   is over before the lost fact would have left the window (case 5: a
   response that arrives 4,000 s after its request, stamped 0, opens a gap
   that `clearsAt` 3701; the Write at 4101 is allowed; had the response been
   recorded at 4100 the Write is denied). A writer who chooses timestamps
   can get the same by stamping the event at the key's clock, which is
   accepted, so this is no new capability; but the documented property does
   not hold, and a clock that is merely wrong gets the same result.
3. **With one global key, a malformed history event still opens no gap.**
   An event refused before its kind or action is known (not a plain object,
   an accessor, an undeclared action, a pin that does not mirror the
   request) opens nothing (case 3, six shapes, each followed by a Write that
   is allowed). That is documented and right when keys differ. Under an
   event schema with no shared pins there is only the key `[]`, so nothing
   is ambiguous, and the fact is still lost with only `recorded: false`.

**Fix.** Count a key that holds only a gap against a limit (`maxKeys`, or
as one event). Date a gap whose event had no usable timestamp "until
acknowledged", or say in the documents that `at` is the key's clock. With no
partition pins, attribute every refused history event to `[]`.

**Status (third pass): fixed (#24).** Gaps count against `maxBytes`, an
unusable timestamp leaves the gap undated until the next event, and with no
pins every refused event opens the gap on `[]`. Guarded by "G-32: …" in
`test/hardening.test.ts` and `test/postgres/hardening.pgtest.ts`; replay
G-32. The new bounds have costs of their own: G-40 and G-42.

### G-33. With `monotonicTime: false` and a partitioned history, `previous` and the general `since` differ from the reference's `replay` when a key's timestamps go backwards: ours ALLOW, reference DENY

**Severity: low.** A wrong allow against the reference, but only under
`monotonicTime: false`, which README.md and SECURITY.md call unsafe and "for
replaying recorded traces". Under the defaults the backwards event is
refused, and `PostgresEngine` has no such option.

**Affected.** `src/temporal.ts:215`, `:252` (`previous` reads `i - 1`) and
`:260` (`since` checks every step after the anchor);
`src/incremental.ts:800`, `:871`, `:893` (the same, from the index); the
option at `src/engine.ts:49`, `:238`; the refusal it turns off at
`src/store.ts:455`. Both evaluators behave alike: it is the engine's
semantics, not an index fault.

**Cause.** Under a universal pin (the default event schema) the reference
rewrites `previous within W φ` to "the most recent position of this key
inside the window satisfies φ", and the general `L since within W A` to a
count over the key's positions inside the window
(`dogwood-language/src/event_schema/relativize.rs:48-75`, `rewrite_previous`
at `:509`). Ours takes the key's adjacent event, and every step after the
anchor. The two are the same thing while a key's timestamps never go
backwards.

**What an attacker does.** Where the operator has set `monotonicTime: false`
and the attacker can influence one timestamp on its own key: one event
stamped outside the window, placed between the witness and the request,
stops `forbid … previous within W X` or `forbid … (L since within W A)` from
firing. The other way round, `permit … when !previous within W X` allows
where the reference denies.

**Reproducer.** Policy `forbid Write when previous within 5s Read::request{}`
after a blanket permit, `monotonicTime: false` (rerun by the assembling
reviewer, same output):

    node incr/13-previous-unsorted-pinned.ts
    === V1. pinned: Read @36, Pay @41, Write @40: DIFFER
    --- ours (incremental)
    @40 (time point 2): ALLOW  [rules: 0] recorded=true
    --- ours (rescan): identical
    --- reference
    @40 (time point 2): DENY  [rules: 1]

V3 (`Pay @1000`) and V4 (`Pay @0`) differ the same way; V2 (the same trace,
no pins) and V5 (in order) agree; V6 (default options) refuses the `@40`
event, "timestamp went backwards", and denies. For `since`:

    node incr/15-since-unsorted-pinned.ts
    S1. pinned: Read @36, Pay @1000, Write @40
    ours       @40 (time point 2): ALLOW  [rules: 0]
    reference  @40 (time point 2): DENY  [rules: 1]

`incr/14-unsorted-pinned-others.ts`: nested `previous` and `!previous` differ
too; `formerly`, `count_within` and the negated `since` idiom agree. Found by
`node incr/run-ref.ts 30600 33600 --unsorted` (seeds 33095 and 32248).

**Fix.** With `monotonicTime` off and a partitioned key, evaluate `previous`
as the key's most recent event inside the window and the general `since`
over the positions inside the window, as the reference's key-local form
does; or deny a decision whose window has a backwards step when a policy
uses `previous` or `since`. At the least list it among the differences in
README.md and add the case to `test/reference-differential.ts`.

**Status (third pass): by design.** Unchanged, and now listed in README.md's
differences and in the replay as one. Rerun: still ALLOW here and DENY in the
reference; the in-order controls agree.

### G-34. `MemoryStore.events(key)` hands out the stored event objects; changing one leaves the key's index stale and the incremental verdict silently wrong

**Severity: low** (arguably informational). It takes the operator's own code
to change what the accessor returns. But the comment says "(a copy)", only
the array is copied, and the result is a `forbid` that stops firing with no
error.

**Affected.** `src/store.ts:443-447`. The statement in
`src/incremental.ts:23-24` and `docs/incremental.md:164` that an index which
disagrees with history is an error and a deny does not cover a value changed
in place.

**Reproducer.** Records a Read of `"public"`, changes the stored event's
`input.doc` to `"secret"` through `store.events(key)[0]`, then asks for a
Write of `"secret"` under `forbid Write when formerly within 1h
Read::request{ input.doc: context.input.doc }`:

    node incr/17-store-events-alias.ts
    incremental: true: Write of "secret" after the stored Read was changed to "secret": ALLOW [0]
    incremental: false: Write of "secret" after the stored Read was changed to "secret": DENY [1]

**Fix.** Return `cloneEvent` copies (or deep-frozen events) from `events()`,
and freeze stored events so that an index cannot go stale.

**Status (third pass): fixed (#24).** Guarded by "G-34: …" in
`test/hardening.test.ts` and `test/incremental/incremental.test.ts`; replay
G-34.

### G-35. zizmor and actionlint can be switched off from a pull request without touching a pinned job, and nothing else checks an action's commit or `dependabot.yml`

**Severity: low.** It needs a merged pull request, but it defeats the design
the new checker states ("something new is a finding until it is added
here") for the things only zizmor and actionlint guard.

**Affected.** `.github/workflows/workflow-lint.yml:89` (`zizmor --pedantic
--no-progress .github/`) and `:117-118` (actionlint): neither turns
configuration off. `scripts/check-workflows.mjs:1078-1090`: the checker
looks at `.github/workflows/*` and `.github/actions` only; `:680-692` and
`:185-186`: the digest of a pinned job leaves the action's commit out on
purpose, "zizmor checks that each belongs to its repository"; `:962`: any
40 hex digits pass as a commit. `.github/dependabot.yml` is checked by
nothing.

**What an attacker does.** Adds, in the pull request, one of:
`.github/zizmor.yml` (or a root `zizmor.yml`) with `rules.<id>.disable:
true`; inline `# zizmor: ignore[<rule>]` comments (the checker reads no
comment but the one after `uses:`); `.github/actionlint.yaml` with
`paths.**.ignore: [.*]`. None of these changes the digest of the lint job,
the checker, or `scripts/release-shape.json`. zizmor's online audits
(`impostor-commit`, `ref-version-mismatch`, `known-vulnerable-actions`) are
the only check that a pinned SHA is a commit of the action it names. With
them off, a commit from a fork of the action can be put in any job,
including the pinned `codeql.yml#analyze` and `scorecard.yml#upload`
(`security-events: write`) with no digest change, and in the publish job
with a two-line change to `release-shape.json`. `dependabot.yml` can gain
`insecure-external-code-execution: allow`, and a pull request title can
reach a shell unquoted, with every required check green.

**Reproducer.** `ci2/run-new.sh` copies the tree of `main`, lays one
overlay over it and runs what the required checks run (rerun by the
assembling reviewer, same output):

    bash ci2/run-new.sh
    new-01-lint-config/overlay-0-unsilenced       checker=exit 0 lint:workflows=exit 0 zizmor=exit 14 zizmor(no-config,no-ignores)=exit 14 actionlint=exit 1
    new-01-lint-config/overlay-a-config-files     checker=exit 0 lint:workflows=exit 0 zizmor=exit 0 zizmor(no-config,no-ignores)=exit 14 actionlint=exit 0
    new-01-lint-config/overlay-b-inline-comments  checker=exit 0 lint:workflows=exit 0 zizmor=exit 0 zizmor(no-config,no-ignores)=exit 14 actionlint=exit 1

`overlay-0` carries four edits: `actions/checkout@00000000000000000000000000000000deadbeef # v7.0.1`,
an `if:` that is always true, `npm test -- $DOGWOOD_TITLE` fed from
`github.event.pull_request.title`, and Dependabot code execution. Unsilenced,
zizmor reports `dependabot-execution` and `unsound-condition` and actionlint
reports SC2086; the checker and its 475 self-tests pass in every variant.
What was not run: zizmor ran `--offline` (no token was given to the tool),
so the three online rules were not seen firing or being silenced. The
`rules.<id>.disable` mechanism was shown on two offline rules, and zizmor
accepts the three names in its configuration. No workflow ran on GitHub.

**Fix.** Run `zizmor --no-config --no-ignores` (shown above to restore exit
14) and actionlint with an explicit empty `-config-file`, and update the
pinned digest. Make the checker refuse `zizmor.y*ml`,
`.github/zizmor.y*ml`, `.github/actionlint.y*ml`, `.shellcheckrc` and any
comment that contains `zizmor:` under `.github/`. Put `dependabot.yml`
under an allowlist. Consider pinning action commits in the pinned jobs too.

**Status (third pass): fixed (#17).** zizmor runs with `--no-config
--no-ignores`, actionlint with an empty configuration; the checker refuses
linter configuration files, suppression comments, action commits outside its
table, any change to `dependabot.yml` and stray files under `.github/`. Each
overlay above is refused. Guarded by `scripts/check-workflows.test.mjs`. A
pull request that edits the checker's own table beside the workflow still
passes; only a human reading the diff catches that.

### G-36. The Node and npm that run with the OIDC token are pinned by version string, not by content

**Severity: low.** It needs GitHub-hosted release assets to be compromised,
but it is the one piece of code in the publish job that no digest covers.

**Affected.** `.github/workflows/release.yml:186-191` and `:208-209`;
`docs/releasing.md:449-450` says as much.

**Detail.** `actions/setup-node` at the pinned commit resolves 24.24.0
through a manifest on the default branch of `actions/node-versions`,
downloads the archive and checks only the version it reports; there is no
checksum in either of its distribution sources. That binary then runs `npm
stage publish` with `id-token: write`. The `build` job uses the same asset;
`rebuild` uses another (22.0.0). Whoever controls the asset can stage any
tarball and mint OIDC tokens for any audience.

**Reproducer.** Not reproduced: no workflow was executed. Established by
reading the action's source at the pinned commit through the GitHub API.

**Fix.** In the pinned verification step, compare `sha256sum "$(command -v
node)"` and a digest of npm's tree with values written in `release.yml`; the
shape file then pins them.

**Status (third pass): partly fixed (#17).** Every job that runs `npm` now
compares the SHA-256 of the node binary and of npm's directory with pinned
values. The check relies on parts of the toolchain it checks. It takes the same
attacker as before, a compromised Node archive; staging and the owner's second
factor still stand behind it. A fix is in review (#27), and the detail returns
here when it has merged.

### G-37. The release procedure has the owner log in to npm on the development machine, and npm offers to skip 2FA for five minutes

**Severity: low.** Procedure; not reproduced (it needs an npm account).

**Affected.** `docs/releasing.md:164-169` (A2), `:227-233` (A4, by CLI),
`:288-289` (B2), `:344-348` (B6), and the claim at `:45-47` that "no program
on a development machine holds" the second factor.

**Detail.** While the owner is logged in, a session token is in `~/.npmrc`,
readable by anything that runs as the user; `docs/repo-settings.md:214-220`
says agent sessions and dev dependencies run there. That token can `npm
stage publish` without 2FA (npm 11.21.3's own `npm stage` page, in
`ci2/npm-evidence/`). The same npm's `npm trust` page describes an option
"to skip two-factor authentication for the next 5 minutes" for later `npm
trust` commands. If the owner takes it during A4 or B2, a local process can
revoke the trusted publisher and create one for another repository: the
package is taken over with no further factor. Whether the skip also covers
`npm stage approve` is not documented.

**Fix.** Do A3, A4, the readback in B2 and B6 on npmjs.com, or on a machine
or OS user where no agent session runs. Say "never tick the 2FA skip". After
each `npm logout`, check the account's tokens and sessions on the website.

**Status (third pass): fixed in the documents (#17).** `docs/releasing.md`,
"Your npm session": never log in where agent sessions run, decline the
five-minute skip, approve on the website. Not exercised.

### G-38. The publish job does not repeat what the build jobs checked, and can be re-run for 30 days

**Severity: informational.** It still needs both approvals.

"Tip of main" and "greater than everything published" run only in `build`
and `rebuild` (`release.yml:78`, `:159`). GitHub re-runs one job with the
earlier jobs' outputs kept, for up to 30 days; the artifact is kept 30 days
(`release.yml:129`); and the explicit `--tag latest` turns off npm's own
"a higher version is already published" guard (it applies only to the
default tag: `ci2/npm-evidence/npm-11.21.3-lib-commands-publish.js:126`,
`:185`). So a version whose staging failed or was rejected can be staged
again later under `latest`, after a newer version is public. Not reproduced:
no workflow was executed.

**Fix.** Repeat the registry ordering check in the publish job (one HTTPS
GET and a comparison; no repository code), or shorten the artifact's
retention.

**Status (third pass): fixed (#17).** The publish job refuses a second
attempt, a moved `main`, another commit and a version that is not ahead, just
before staging. The step was extracted from `release.yml` and run with
stand-ins for `git` and `curl`: 2 controls pass, 16 hostile cases refused (one
of them, a path in the package name, without a message). Left: versions
staged and waiting are invisible to a registry check, so approving two of
them out of order could move `latest` backwards; from reading, not exercised.
Approve in order, and reject what is not wanted.

### G-39. Observations on the fixes: the default step budget denies ordinary workloads, and four smaller points

**Severity: informational.** Each fails closed or is bounded; they are here
because an operator will meet them, and the first pushes operators toward a
setting that makes G-29 worse.

1. **Workloads the default budget of 500,000 steps denies.** One step is
   charged per policy considered, per expression node and per hierarchy edge
   looked at, for the whole decision (`docs/incremental.md`, "The step
   budget").

       node r2/35-rbac-budget.ts
       5000 `principal in` policies, principal in 20 groups (100000 edges to look at): 0.04 s -> ALLOW code=- []
       5000 `principal in` policies, principal in 100 groups (500000 edges to look at): 0.15 s -> DENY code=step-budget ["policy 4950: temporal evaluation budget exceeded",…
       10000 `principal in` policies, principal in 50 groups (500000 edges to look at): 0.14 s -> DENY code=step-budget …
       2000 `principal in` policies, principal in 250 groups (500000 edges to look at): 0.15 s -> DENY code=step-budget …

   So does a rule that compares a set-valued field with every event of the
   window: `node engine/poc-dos-sets-temporal.ts 1000 300` and `200 1500`
   are denied with the budget error (`1000 200` and `200 1000` are allowed).
   `docs/incremental.md:323-327` gives two more: four rescanned rules run
   out at about 89,600 events on a key, a partial plan at about 58,800, both
   under the default `historyLimit` of 100,000. Every one of these is a deny
   with `code: 'step-budget'`, so nothing is allowed wrongly; but the deny
   arrives in 0.15 s, which is the time the budget is sized for, while the
   same budget lets G-29's request run for 34 s. An operator who raises
   `stepBudget` to admit the first raises the second in proportion. The
   budget's unit is not time, and the document's "roughly 0.1 to 0.5 seconds"
   (`:287`) holds for some rows of the charge table only. Of the reference's
   example policy sets that the harness could load (41 of 59), all 33
   temporal conditions compile to `indexed` plans and none comes near the
   budget (`r2/34-plans.ts`).
2. **`acknowledgeGap(key)` clears whatever gap is there.** A second loss
   between the operator's look and the acknowledgement is cleared unseen
   (Postgres pass: `pg-poc/31-gap-behaviour.ts` case 3, "operator saw count
   1 …; acknowledgeGap cleared count 2"). There is no form that
   acknowledges "the gap I saw" (a count or an `at` to compare).
3. **The policy hash that binds a replay does not cover provider
   implementations or their data** (`pg-poc/24-replay-binding.ts` case 15: a
   fresh call is denied, the replay is `allowed=true`). Bounded by
   `maxReplayAgeSeconds`.
4. **`maxReplayAgeSeconds: Infinity` is accepted** and replays an allow past
   `max_horizon` while the row is unpruned (same script, cases 5 and 6).
   Refuse a value above `max_horizon`, or say so.
5. **The core reads `process.env.DOGWOOD_ASSERT_INCREMENTAL` when it is
   imported** (`src/engine.ts:840`; `docs/incremental.md:557`). It can only
   add denies and doubles the cost of a decision; it is the one thing in the
   core that the environment can switch, and whoever controls the
   environment of the process controls more than this.

**Fix.** For 1: document the charge per row with a measured time per step,
and consider separate budgets (or weights) so that one number does not have
to be both small enough for `like` and hierarchy walks and large enough for
policy count. For 2: `acknowledgeGap(key, { count })` or `{ at }`. For 3 and
4: documentation, and an upper bound on the option.

**Status (third pass): partly fixed (#24, #25).** 1: the six workloads are
allowed in 0.02 s or less; a set-valued rule over 1,000 events still ends in
`step-budget`, as documented. 3: a replay is bound to the providers' names
and versions; swapping the code under the same version is documented. 4:
`Infinity` and 0 are refused. 5: the engine reads no environment variable. 2
is unchanged: `acknowledgeGap(key)` (`src/engine.ts:878`) clears whatever is
there, a loss the operator has not seen included. Guarded by
`test/budget.test.ts` and `test/postgres/security-round2.pgtest.ts` "G-39: …".

**Status (re-test): fixed (#28).** 2: `acknowledgeGap(key, seen)` clears nothing if
another event has been lost on the key since.

---

## Findings of the first pass (G-01 to G-25), with their status on `main`

Each section is as written at `75e8ec8`: the description, the line numbers
and the measurements are the first pass's and describe that commit. The
paragraph that closes each section, "Status on `main` (second pass)", is
new. Most severe first.

### G-01. The step budget does not bound a decision's work

**Severity: high.** With default options, one principal's own requests make a
single later decision take minutes of CPU in the process's only thread, with
no budget error. Every other principal waits. BRIEF.md requires that worst
cases stay bounded.

**Affected:** `src/temporal.ts:55-60` (`tick`, `inWindow`), `:145`, `:182`,
`:188` (the `formerly` and `since` loops walk the key's whole log and tick
only for events inside the window); `src/values.ts:96` (set equality compares
element by element); `src/cedar.ts:132-137` (`contains`, `containsAll`,
`containsAny`).

**What an attacker does.** Two independent ways to do work the budget does not
count:

1. *Events outside the window.* Each evaluation of `formerly` or `since` scans
   every event on the key. Events outside the window cost a comparison and no
   tick. A rule with nested windows therefore costs (evaluations of the inner
   operator) × (events on the key), and the budget sees only the first factor.
   The attacker sends requests; denied requests are recorded too. Without
   `max_horizon` (the default event schema declares none) old events stay.
2. *Large sets.* `==` on two sets of n elements does up to n² comparisons, and
   temporal matching does it once per history event at one tick each.

**Reproducer 1** (`engine/poc-budget-bypass.ts <nesting> <old events> <events in window>`;
defaults otherwise: `stepBudget` 5,000,000, `historyLimit` 100,000):

    $ node engine/poc-budget-bypass.ts 3 0 400
    levels=3 old=0 inWindow=400: Write decided in 0.2 s -> ALLOW errors=[] …
    $ node engine/poc-budget-bypass.ts 3 50000 400
    levels=3 old=50000 inWindow=400: Write decided in 16.6 s -> ALLOW errors=[] …
    $ node engine/poc-budget-bypass.ts 3 98000 1200
    levels=3 old=98000 inWindow=1200: Write decided in 466.6 s -> ALLOW errors=[] (no "budget exceeded": the budget was not reached)
    $ node engine/poc-budget-bypass.ts 2 95000 3000
    levels=2 old=95000 inWindow=3000: Write decided in 0.8 s -> ALLOW errors=[] …

The rule is `exists d. formerly within 1h (Ping{d} && formerly within 1h (Ping{d} && formerly within 1s Read{d}))`.

**Reproducer 2** (`engine/poc-dos-sets.ts`, `engine/poc-dos-sets-temporal.ts <events> <set size>`):

    a == b: two sets of 8000 strings (246 kB event): decided in 1.13 s -> DENY []
    a == b: two sets of 32000 strings (1082 kB event): decided in 12.66 s -> DENY []
    a.containsAll(b): two sets of 32000 strings (1082 kB event): decided in 5.65 s -> DENY []
    400 Read events on the key, each with a set of 4000 strings (history built in 2.4 s): the Check took 35.5 s, about 402 budget ticks -> ALLOW []

**Fix.** Count every event a temporal loop visits, or stop visiting events
outside the window: with `monotonicTime` on, the log is ordered, so find the
window's first index by binary search and never look before it. Charge
comparisons to the budget by size, or compare sets through a canonical key
(`canonical` in `src/store.ts` already builds one) so equality is
O(n log n). Add a per-event size limit. Workstream E's incremental evaluation
removes the rescans but not the set cost.

**Status on `main` (second pass): partly fixed (#14).** Both paths described
above are closed. `node engine/poc-budget-bypass.ts 3 98000 1200` now ends
in 0.1 s with `DENY errors=["policy 1: temporal evaluation budget exceeded"]`
(it was 466.6 s with no error); `3 50000 400` and `2 95000 3000` are allowed
in 0.1 s and 0.0 s. Set comparison goes through member keys:
`poc-dos-sets.ts` decides `==` on two sets of 8,000 strings in 0.02 s (it was
1.13 s); 32,000 strings are now refused before evaluation ("event has more
than the limit of 100000 values"), and 24,000, which pass that bound, take
0.02 s. `poc-dos-sets-temporal.ts 400 4000` ends in 0.0 s with the budget
error (it was 35.5 s). What remains is other work that the one budget
undercharges, G-29, and ordinary workloads that the new default denies,
G-39. Guarded by `test/budget.test.ts` ("reproducer 1: events outside the
window cost nothing per loop…", "reproducer 2: comparing two large sets is
linear…", "reproducer 3: a large set compared with every event in the
window…") and `test/security/replay-findings.ts`.

**Third pass (`1206a1b`): fixed (#25).** What was left, G-29, is closed; a cost the budget does not see remains in long entity ids (G-41).

### G-02. `PostgresEngine.process` checks the event at call time, then stores and decides whatever the object holds later

**Severity: medium.** It produces a wrong allow and files an event under
another principal's key. It needs a caller that reuses or changes an event
object before the promise settles, which `Engine.processAsync` is documented
to tolerate.

**Affected:** `src/postgres.ts:159-168`, `src/postgres-store.ts:429`,
`src/keyed-queue.ts:27`. `admit` runs the conformance check and computes the
partition key synchronously. `encodeEvent(request.event)` runs inside `work`,
which `KeyedQueue.run` starts from `previous.then(…)`: one microtask later on
an idle key, arbitrarily later on a busy one. The verdict is computed on the
later contents and the row is filed under the earlier key.
`docs/stores.md:313-316` says the decision is computed over the stored form of
the event; that form is not what was admitted.

**Reproducer** (`pg-poc/01-mutate-after-call.ts`; the policy permits only
principal `b`; one event object is sent as a's request, changed to b, and sent
again without awaiting):

    Engine.processAsync (memory): a's request -> allowed=false   b's request -> allowed=true
    PostgresEngine.process     : a's request -> allowed=true   b's request -> allowed=true
    key [{"entity":["Ops::Agent","a"]}] holds 1 event(s); stored principal=b, callerPrincipal=b, stored decision allowed=true
    PostgresEngine, queueLocally:false: a's request -> allowed=false   b's request -> allowed=true

Key `a` now holds a row the admission check would refuse, and a's own attempt
is not recorded, so a later `forbid … formerly …` on it cannot fire.

**Fix.** Snapshot first: in `process`, encode (or `cloneEvent`) the event
synchronously, admit the copy, and hand the store that copy. Add the Postgres
twin of `store-async.test.ts`'s "changing the event after the call changes
nothing", with `queueLocally` on and off.

**Status on `main` (second pass): fixed (#11).** The event is copied once
when `process` is called. `node pg-poc/01-mutate-after-call.ts`:
`a's request -> allowed=false   b's request -> allowed=true`, and the row is
`stored principal=a, callerPrincipal=a, stored decision allowed=false`, with
and without `queueLocally`. Guarded by `test/postgres/hardening.pgtest.ts`
"G-02: the event is copied when process is called; what the caller does to
its object afterwards reaches nothing" and `replay-findings.ts`.

### G-03. `onPolicyError: 'skip'` also skips a `forbid` when the engine's own limits or internal errors stop it

**Severity: medium.** A wrong allow where the reference denies, reachable by
an attacker through history or entity data. It needs the non-default option,
which the docs describe as "Cedar's behaviour" and as unsafe; they do not say
that it turns the engine's resource limits into allows.

**Affected:** `src/engine.ts:477-482` (every exception but `ProviderSuspend`
is a skippable policy error), `:390`; `src/temporal.ts:55`;
`src/cedar.ts:43` (`todo.push(...parents(x))` throws `RangeError` past the
engine's argument limit: measured between 120,000 and 130,000 parents on Node
22.19); `src/providers.ts:858-859` and
`:850-854` (a provider failure that is not wrapped as `ProviderFailure`).
Claims contradicted: `SECURITY.md:53-54` ("a step budget … that, when reached,
allows instead of denying" is a vulnerability), `README.md:95`, and the
comment at `src/engine.ts:391`.

**What an attacker does.**

1. *Budget.* Pads their own history until a `forbid`'s temporal condition
   runs out of budget. In the reference a temporal condition that cannot be
   evaluated fails the decision closed; here, under `skip`, the `forbid` is
   dropped.
2. *Entity data.* Supplies (or simply has) more parents than the spread in
   `isIn` can take. Cedar and the reference evaluate the request and deny it.
3. *Provider edge cases,* with `providers.evaluation: 'reached'`: a provider
   that throws a value `String()` cannot convert, returns a Proxy, or returns
   an object whose `then` getter throws.

**Reproducers.**

    $ node engine/poc-skip-budget.ts 3300 ref
    onPolicyError=deny, default stepBudget, 3300 Ping requests between the Read and the Write -> Write: DENY rules=[] errors=["policy 1: temporal evaluation budget exceeded"]
    onPolicyError=skip, default stepBudget, 3300 Ping requests between the Read and the Write -> Write: ALLOW rules=[0] errors=["policy 1: temporal evaluation budget exceeded"]
    onPolicyError=skip, 1 padding Ping (budget not reached) -> Write: DENY rules=[1]
    reference, last decision: @3302 (time point 3302): DENY  [rules: 1]

    $ node engine/poc-skip-data-error.ts 200000 ref
    onPolicyError=deny; mallory is in "banned" and 200000 other groups: DENY rules=[] errors=["policy 1: Maximum call stack size exceeded"]
    onPolicyError=skip; mallory is in "banned" and 200000 other groups: ALLOW rules=[0] errors=["policy 1: Maximum call stack size exceeded"]
    reference: @1 (time point 0): DENY  [rules: 1]

    $ node --expose-gc engine/probe-providers.ts | grep 'reached/skip' | grep ALLOW   (forbid when the provider says so)
    b. … throws null-proto object synchronously; reached/skip: processAsync=ALLOW ["policy 1: Cannot convert object to primitive value"]; process=ALLOW
    b. … thenable whose then getter throws; reached/skip: processAsync=ALLOW ["policy 1: getter"]; process=ALLOW
    b. … returns a Proxy; reached/skip: processAsync=ALLOW ["policy 1: trap"]; process=ALLOW

(The first two lines of the second run also show a wrong deny in the default
mode: a principal with that many parents cannot be evaluated at all.)

**Fix.** Under `skip`, skip only what Cedar itself defines as an evaluation
error (a `DogwoodError` raised by `cedar.ts` for a type error, overflow,
missing attribute or entity). Treat everything else as a deny whatever the
option says: budget exhaustion, any error out of temporal evaluation,
`RangeError` and every other non-`DogwoodError`, and every exception raised
under `ProviderRun`. Replace the spread in `isIn` with a loop. Say in the
README what `skip` does and does not skip.

**Status on `main` (second pass): fixed (#11).** `skip` now skips a
`CedarEvaluationError` and nothing else (`src/errors.ts`; `authorize` in
`src/engine.ts`). `node engine/poc-skip-budget.ts 3300 ref`: `skip` and
`deny` both give `DENY rules=[1]`, as the reference does.
`poc-skip-data-error.ts 12000 ref`: `DENY rules=[1]` in both modes (200,000
parents are now refused by the 100,000-value bound, also a deny). The three
provider cases (a thrown object without a prototype, a `then` getter that
throws, a Proxy) deny under `reached` and `skip`. Guarded by
`test/hardening.test.ts` "G-03: onPolicyError 'skip' skips a Cedar
evaluation error and nothing else" and "G-03: the hierarchy walk is
iterative, ends on a cycle, and has a budget"; `replay-findings.ts`.

### G-04. A refused history-only event is only a return value, and time is global: a clock step or one event stamped ahead drops other principals' facts

**Severity: medium.** A later `forbid` does not fire where the reference's
replay fires it. Default options. It needs timestamps that are not strictly
ordered across all principals (a wall-clock step backwards, two ingesters, or
any client influence on timestamps) and a caller that does not check
`recorded` on history-only events, which the README's example does not.

**Affected:** `src/store.ts:259` (one `last` for all keys), `src/engine.ts:258-264`
(the refusal is `{ recorded: false, reason }`), `README.md:63-69` (the usage
example acts only on `decision`), `README.md:120-121` with `SECURITY.md:81-82`
("Each one fails closed", "all err toward denying"). For a history-only event
there is nothing to deny: refusing it forgets a fact, which errs toward
allowing. The reference's live authorizer applies the same ordering rule but
raises an error the caller cannot overlook (`dogwood-ops/src/live.rs`); its
replay records the event.

**Reproducer** (`engine/poc-timestamps.ts`; rule 1 forbids a Write within an
hour of a Read response):

    === a history-only event whose timestamp is one second behind the newest event
    --- ours
    @10 (time point 0): ALLOW  [rules: 0] recorded=true
    @9 history-only: recorded=false reason=timestamp went backwards
    @11 (time point 1): ALLOW  [rules: 0] recorded=true
    --- reference
    @10 (time point 0): ALLOW  [rules: 0]
    @11 (time point 1): DENY  [rules: 1]

    === another principal's event stamped 2 s ahead makes alice's response "backwards"
    --- ours
    @10 (time point 0): ALLOW  [rules: 0] recorded=true
    @12 (time point 1): ALLOW  [rules: 0] recorded=true
    @11 history-only: recorded=false reason=timestamp went backwards
    @13 (time point 2): ALLOW  [rules: 0] recorded=true
    --- reference
    …
    @13 (time point 2): DENY  [rules: 1]

The same script shows the other end: one event stamped a year ahead makes the
in-memory store refuse every later event of every principal until restart
(requests denied, facts dropped).

**Fix.** Make losing a fact impossible to miss: throw for a refused
history-only event, or return a result type the caller has to branch on, and
show the check in the README. Offer the Postgres store's rule for the
in-memory store as well (stamp `max(last, ts)`), or keep the order check per
partition key. Refuse timestamps implausibly far ahead of the store's clock.
Correct the two sentences in README.md and SECURITY.md.

**Status on `main` (second pass): fixed (#11), by the owner's decision to
deny on a gap.** Time is per key, and a refused history event that can be
attributed to a key opens a gap there: decisions on that key are denied
(`code: 'history-gap'`) until the gap is older than `max_horizon` or
`acknowledgeGap` is called. `node engine/poc-timestamps.ts`: the response
stamped 9 after 10 is refused and the Write at 11 is `DENY … the history of
this partition key has a gap` (reference: `DENY [rules: 1]`); another
principal's event stamped ahead no longer refuses anything (`recorded=true`,
then `DENY [rules: 1]`, as the reference). What this leaves: a key that
accepted an event stamped far ahead denies until time catches up (there is
no reset); an event that cannot be attributed opens no gap (documented);
in Postgres the gap can fail to be written (G-27); gap state is outside the
store's limits and two statements about it do not hold (G-32); and the
owner's decision itself has a cost, under "Owner's decisions". Guarded by
five tests named "G-04: …" in `test/hardening.test.ts`, three in
`test/postgres/hardening.pgtest.ts`, and `replay-findings.ts`.

### G-05. The release approval can be given by the same GitHub token that agent sessions hold

**Severity: medium.** One stolen or misused credential can push the tag,
approve the publish and rewrite the protections. Not exploitable until the
npm trusted publisher exists.

**Affected:** environment `npm-publish` (`ci/gh-readback/env-npm-publish.json`:
reviewer `Shelnutt2`, `prevent_self_review: false`); ruleset 31053634 (the
admin role may create `refs/tags/v*`); `.github/workflows/release.yml:201`
(direct `npm publish`); `docs/releasing.md:180-200` (staged publishing left as
an open choice); `docs/repo-settings.md:211-213`.

**What an attacker does.** The `gh` credential on the development machine is
the owner's OAuth token (`gh auth status`: scopes `repo`, `workflow`, …;
`ci/gh-readback/collaborators.json`: the owner is the only collaborator,
role admin). Anything that can read it (an agent session, a dev dependency run
by a local `npm test`, test code on a branch under verification) can, with no
human and no second factor: push a `v*` tag on any commit, including one whose
`release.yml` is altered; approve the waiting deployment through
`POST /repos/{owner}/{repo}/actions/runs/{run_id}/pending_deployments`, which
GitHub documents as usable by a required reviewer with a `repo`-scoped token;
and edit the rulesets and the environment. Once the trusted publisher is
configured, that is an unattended publish of arbitrary content with valid
provenance.

**Reproducer:** not reproduced. The steps are write calls this review was told
not to make. The evidence is the scope readback, `prevent_self_review: false`
and GitHub's REST documentation.

**Fix.** In order of value: (1) publish with npm staged publishing
(`npm stage publish`, trusted publisher allowed to stage only), so the final
approval needs npm 2FA that no GitHub credential can supply; this is STATUS
"Decisions for Seth" item 3. (2) Give agent sessions a fine-grained token
limited to Contents and Pull requests on this repository, with no
Administration, Environments, Deployments or Actions write. (3) Say in
`docs/repo-settings.md` that the approval is only as strong as every place
the owner's token is stored.

**Status on `main` (second pass): changed by the owner's decision (#9).**
The credential is as it was: `gh api
repos/Shelnutt2/dogwood-ts/environments/npm-publish` still reads reviewer
`Shelnutt2`, `prevent_self_review: false`, `can_admins_bypass: false`, policy
`tag:v*`, so the token that agent sessions hold can push a `v*` tag and
approve the job. What changed is what the job can do: it only stages
(`release.yml:255`, `npm stage publish`), and a staged version becomes
public only with the owner's npm second factor. Not covered by staging: the
same token can make the publish job mint OIDC tokens for any audience (a
signing identity), and can stage versions that each need a rejection with
2FA. The compensating control is on npmjs.com and could not be exercised or
seen from here; G-37 is about keeping it out of reach of the same machine.
Guarded by `scripts/check-workflows.test.mjs` "this repository's release
workflow is the one place with id-token: write, and it only stages" and
`scripts/check-repo-settings.test.mjs` "the documented settings pass, and
every endpoint is read".

### G-06. An idempotency-key replay returns `allowed: true` for a request a fresh decision denies

**Severity: medium if a client can choose the key, low otherwise.** The
natural usage (`idempotencyKey: requestId`, then act on
`decision.allowed === true`) turns one allow into a replayable grant.
`docs/stores.md:514-517` documents part of it.

**Affected:** `src/postgres-store.ts:441-455`, `src/postgres.ts:170`. The
replay runs before retention and before any evaluation; records nothing, so
repeats leave no trace and count in no rate limit; survives later
forbid-triggering events, a policy deploy (policies are not in the store
fingerprint) and a full key; and has no age bound other than deletion of the
row (never, without `max_horizon`).

**Reproducer** (`pg-poc/07-idempotency.ts`):

    1. first call, idem k1                                             recorded=true allowed=true replayed=false
    2. second Pay on the key, no idem (policy allows one)              recorded=true allowed=false replayed=false
    3. k1 again, same event: the stored allow, though a fresh decision denies recorded=true allowed=true replayed=true
    9. after a deploy to "forbid everything": fresh call               recorded=true allowed=false replayed=false
    9. after a deploy to "forbid everything": k1 replay                recorded=true allowed=true replayed=true
    10. key full (historyLimit 1): k1 replay                           recorded=true allowed=true replayed=true

**Fix.** Do not put a replayed grant where a fresh one goes: return the stored
verdict under another name, or force `decision.allowed` false unless the
caller opts in, or bound replay to a short recovery window. State in README,
`docs/stores.md` and the `ProcessOptions` comment that the key must be
generated by the gateway, never taken from a client, and that a caller must
not act on `replayed: true` unless it knows the first call's action was not
carried out.

**Status on `main` (second pass): changed by the owner's decision (#11).** A
stored allow is replayed only under the same policy hash, for
`maxReplayAgeSeconds` (300 by default), on a key without a gap; anything
else is a deny with `code: 'stale-replay'`. `node
pg-poc/24-replay-binding.ts` (21 cases): `3. replay at 301 s …
allowed=false replayed=true code=stale-replay`; `7. other policies
(threshold 2) … code=stale-replay`; other key, other kind, other event,
other definition, `skip`, another `stepBudget`: refused or stale. By design
still: `2. replay at exactly maxReplayAgeSeconds (300 s): still the stored
allow … allowed=true replayed=true`, while `a fresh Pay now` is denied; for
five minutes a retry gets the answer its first attempt got. Two smaller
points are in G-39. Guarded by `test/postgres/hardening.pgtest.ts` "G-06: a
stored allow is replayed only under the same policies, while it is fresh,
and on a key without a gap", `test/postgres/cache.pgtest.ts` "a replay is
answered from the stored row, never from the cache: a stale allow is denied
whatever window is held", and `replay-findings.ts`.

### G-07. One principal fills the in-memory history for everyone, for good

**Severity: medium.** Denial of service across all principals with default
options and about 100,000 requests. It is the documented fail-closed
behaviour of `historyLimit`; what is not stated is that the count is global,
that denied requests count, and that the default event schema never frees a
slot.

**Affected:** `src/store.ts:262` (`count` over all keys), `src/engine.ts:95`
(default 100,000), `src/schema.ts:149-164` (the default event schema has no
`max_horizon`). Recovery is a restart, which for `MemoryStore` forgets the
history that `forbid … formerly …` rules depend on.

**Reproducer** (`engine/poc-history-full.ts`; mallory is permitted nothing):

    alice before: {"recorded":true,"decision":{"allowed":true,"rules":[0],"errors":[]}}
    mallory sent 100,000 requests in 4.6 s; 100000 were denied (and recorded)
    alice after, a day later: {"recorded":false,"reason":"history is full","decision":{"allowed":false,"rules":[],"errors":["history is full"]}}
    alice's response event: {"recorded":false,"reason":"history is full"}

**Fix.** Count per partition key (as the Postgres store does), with a separate
global cap. Derive a default horizon from the longest window the loaded
policies use, so events no policy can see are dropped. Put the behaviour in
README "Before relying on it".

**Status on `main` (second pass): fixed for one principal (#11).**
`historyLimit` and the byte limit are per key. `node
engine/poc-history-full.ts`: mallory's 100,000 requests are recorded in
2.9 s, then `alice after, a day later: {"recorded":true,"decision":{"allowed":true…`
and her response is recorded. The store-wide limits that remain
(`maxEvents`, `maxBytes`) count much less than the heap holds: G-28.
Guarded by `test/hardening.test.ts` "G-07: with the default event schema one
principal cannot fill the store for everyone" and `replay-findings.ts`.

### G-08. Postgres store: one principal can exhaust the process heap

**Severity: medium.** An authenticated principal, with conforming requests on
its own key and default options, crashes the process. The linear cost per
decision is documented; the crash and the missing byte bound are not.

**Affected:** `src/postgres-store.ts:487-496` (every decision reads and
decodes the key's whole window), `src/engine.ts:95` (`historyLimit` 100,000,
per key in Postgres). Nothing limits an event's size: a 1,000,000-character
entity id was recorded (`pg-poc/06-keys-and-codec.ts`).

**Reproducer** (`node --max-old-space-size=1500 pg-poc/09-window-memory.ts 1000000 200`,
1 MB of input per request):

    request     1:    257 ms for this decision; peak rss so far   203 MB
    request   100:    700 ms for this decision; peak rss so far   833 MB
    request   200:   1813 ms for this decision; peak rss so far  1277 MB

With `--max-old-space-size=400 … 1000000 400` the process dies between
request 100 and 200 (`FATAL ERROR: Reached heap limit`, exit 134). That is
about 6 MB of RSS per 1 MB event in the window. Extrapolated, not run: the
100,000-event default reaches the same point with events of about 10 kB.

**Fix.** A byte budget next to the count: refuse an event over
`maxEventBytes`, keep a per-key byte counter, refuse when `maxWindowBytes`
would be exceeded. Lower the Postgres default `historyLimit`. Document both in
`docs/stores.md` "Limits".

**Status on `main` (second pass): fixed at the sizes above (#11).**
`maxEventBytes` (1 MiB) and `maxWindowBytes` (64 MiB a key) are enforced, the
second in the database. From the Postgres pass: `node
--max-old-space-size=1800 pg-poc/09-window-memory.ts 1000000 200`
-> `refused: the event is larger than maxEventBytes (2000384 bytes encoded;
the limit is 1048576)`, peak rss 118 MB; `500000 200` -> `refused: history
is full: the key's events would take more than maxWindowBytes (67108864
bytes)`, peak rss 208 MB (it was 1,277 MB). The limit counts encoded text,
which for sets of small values is a seventh of the heap they take: G-31.
Guarded by `test/postgres/hardening.pgtest.ts` "G-08: an event and a key's
window are bounded in bytes, and the bound on what a decision loads is
enforced in the database", `test/hardening.test.ts` "G-08: one event and one
key's history are bounded in bytes", and `replay-findings.ts`.

### G-09. The trace reader and the conformance check accept values the reference refuses

**Severity: low.** Each case is a reference DENY and a dogwood-ts ALLOW, which
SECURITY.md defines as a vulnerability, but each needs a malformed value and
the engine then evaluates it sensibly.

**Affected:** `src/trace.ts:26-35` (`-` applies recursively and across white
space; an integer is not range-checked; `1 . 5` is a decimal),
`src/lexer.ts:20` (U+FEFF is white space anywhere),
`src/request-conformance.ts:80` and `src/schema.ts:115` (a Long is any value
tagged `long`, whatever its magnitude).

**Reproducer** (`engine/poc-trace-parser.ts`; permit when `context.input.n > 5`):

    === Long 2^63 (outside i64)
    --- ours
    @5 (time point 0): ALLOW  [rules: 0] recorded=true
    --- reference
    @5 (time point 0): DENY
        error: nonconforming decision event: `App::Action::"Read"::request` logs the field `input.n`, which is a String, but its declared type is `Long`

The same output shape for `n: --7`, `d: 1 . 5`, `d: --1.5` and a BOM inside
the line. Through the typed API, with no trace text:

    API, context.input.n = long(2n ** 200n): {"recorded":true,"decision":{"allowed":true,"rules":[0],"errors":[]}}

`engine/probe-trace-syntax.ts` compares 58 spellings: 29 differ. The other
direction (the reference reads the line, `parseTraceLine` throws or the engine
refuses it) covers `"\u0041"`, `"\101"`, `'A'`, `"\*"`, `"\a"`, `"\xff"`,
`+7`, `[,5]`, trailing text, `@+5`, a timestamp of 2^53, and a bare integer
outside i64 in a String field (the reference reads an unparseable scalar as a
String). A host that replays reference-format logs and continues past a line
that throws loses that event.

**Fix.** Range-check Long, decimal, datetime and duration payloads in
`conforms` and `checkValue` (and in `long()`). Port the reference's trace
grammar (`log_parse.rs`) for scalars and escapes, and add the 58 cases to
`test/reference-differential.ts`.

**Status on `main` (second pass): fixed (#11).** The trace reader is now a
port of the reference's `log_parse.rs`. `node engine/poc-trace-parser.ts`:
2^63, `--7`, `1 . 5`, `--1.5` and a leading BOM are each `DENY` on both
sides, and `long(2n**200n)` throws. `probe-trace-syntax.ts` finds 2
differences in its list, timestamps of 2^53 and 2^53+1, where this engine
denies and the reference allows: the safe direction. The new reader has a
fault of its own: G-26. Guarded by `test/hardening.test.ts` "G-09: unreadable
text in a logged field refuses the event; in the context or in entity data it
denies the request, which is recorded" and `replay-findings.ts`.

### G-10. Conformance checks read a value's tag, not its payload, and do not check that entity ids are strings

**Severity: low.** A wrong allow for callers that build values in plain
JavaScript; TypeScript's types rule it out for typed callers.

**Affected:** `src/values.ts:13` (`long` does not check its argument),
`src/request-conformance.ts:78-81`, `src/schema.ts:109-125`,
`src/engine.ts:192-194`, `src/values.ts:99` (`a.v === b.v` is false for `5`
and `5n`), `src/values.ts:17` (`uid` of a non-string id).

**What goes wrong.** `long(5)` from JavaScript, or `{ k: 'long', v: 5 }`,
passes every check and orders correctly against bigints, but equals no Long:
a `forbid … when { context.input.n == 5 }` does not fire. A principal whose
`id` is the number `5` is not `User::"5"`; under an event schema with no
principal pin it is admitted and a `forbid (principal == User::"5", …)` does
not fire. (Under the default event schema the partition key refuses it.)

**Reproducer** (`engine/probe-js-hazards.ts`):

    2a. n = long(5n): {"allowed":false,"rules":[2],"errors":[]}
    2b. n = {k:'long', v: 5} (a number, not a bigint): {"recorded":true,"decision":{"allowed":true,"rules":[0],"errors":[]}}
    3a. principal id "5": {"allowed":false,"rules":[1],"errors":[]}
    3b. principal id 5 (a number): {"recorded":true,"decision":{"allowed":true,"rules":[0],"errors":[]}}
    3d. default event schema, principal id 5 and callerPrincipal id 5 (numbers): {"recorded":false,"reason":"not a value", …}

**Fix.** One strict "is this a well-formed `Value`" check (payload type and
range; `items` an array; `fields` a `Map` with string keys) applied to
`logged`, `context` and entity data in `admit`, and a check that `principal`
and `resource` have string `type` and `id`. `canonical` in `src/store.ts`
already does most of it. Make `long()` throw on a non-bigint.

**Status on `main` (second pass): fixed (#11).** `node
engine/probe-js-hazards.ts`: `{k:'long', v: 5}` is refused ("not a value:
a long holds a number, not a bigint") and so is a principal id that is a
number ("not an entity uid"). Guarded by `test/hardening.test.ts` "G-10: a
value whose payload is not of its type is refused at the boundary, with a
reason" and `replay-findings.ts`.

### G-11. The in-memory path reads the caller's event object more than once

**Severity: low.** It needs an event object with an accessor or a Proxy,
which a host would have to construct; JSON input cannot.

**Affected:** `src/engine.ts:182` reads `ev.ts` for the check;
`src/store.ts:259`, `:261`, `:264`, `:270` read it again; `:272` hands
`decide` the caller's object, not the stored copy. A `ts` that reads `NaN` the
second time passes `ev.ts < this.last`, and `evict(NaN)` then drops the whole
history, because `ts >= NaN` is never true (`src/store.ts:280`).

**Reproducer** (`engine/probe-js-hazards.ts`, with `max_horizon = 2h`):

    1. ts getter (20, then NaN): outcome={"recorded":true,"decision":{"allowed":true,…}} store.size 1 -> 1; alice's Write now: {"allowed":true,"rules":[0],"errors":[]}

Alice's response event, which forbids her Write, was evicted by bob's request.

**Fix.** Take one deep copy of the event at the top of `process` and
`processAsync` (G-02 is the same fix for Postgres), and check, store and
decide on that copy. In `evict`, refuse a cutoff that is not a safe integer.

**Status on `main` (second pass): fixed (#11).** The event is read once into
a snapshot (`src/snapshot.ts`), and an accessor is refused. Same script: `ts
getter (20, then NaN): … "the event: `ts` is an accessor property; an event
must be plain data"`, store size unchanged; a Proxy is asked once; changing
the object after `process` changes nothing. Guarded by
`test/hardening.test.ts` "G-11: every field of the caller's event is read
once, and an accessor is refused", "G-02/G-11: what is checked is what is
stored and decided, whatever the caller does with its object afterwards", and
`replay-findings.ts`.

### G-12. `processAsync`: the per-key queue is unbounded and each waiting decision holds a copy of the key's event list

**Severity: low.** Memory exhaustion by one principal when a provider is
slow; a crash loses the in-memory history.

**Affected:** `src/engine.ts:300-301`, `:307` (`kept()` copies the key's
array for every decision that waits), `:316` (`queue.run` without a limit;
`KeyedQueue.run` accepts `maxWaitMs` and the Postgres engine passes one).

**Reproducer** (`node --expose-gc engine/probe-providers.ts`, last lines):

    d. 2000 processAsync calls queued behind a 50 ms provider on a key with 20000 events: heap +343 MB while they wait; they would take 100 s to drain (not awaited)

**Fix.** Bound the queue per key (length and wait time; deny beyond it). Keep
the index range of the window instead of a copy, which needs the store to
keep evicted prefixes alive while a decision refers to them, or copy once per
key and share.

**Status on `main` (second pass): fixed (#11).** The queue is bounded
(`maxPendingPerKey` 1,000, `maxPending` 10,000) and waiting decisions share
one copy of their key's window. `node --expose-gc
engine/probe-providers.ts`: 2,000 queued calls grow the heap by 9 MB (it
was 343 MB); 1,000 wait and 1,000 are denied at once; no unhandled rejection.
Guarded by `test/hardening.test.ts` "G-12: waiting processAsync decisions are
bounded per key and in all, and share one copy of their key's history",
`test/postgres/hardening.pgtest.ts` "G-12: calls waiting for a key in this
process are bounded", and `replay-findings.ts`.

### G-13. Macro expansion is not bounded by `MAX_NODES`; a 188-byte policy takes seconds to load and the reference refuses it

**Severity: low.** Controlled by the policy author only. It is also a load
verdict that differs from the reference's.

**Affected:** `src/macros.ts:11`, `:69-75`, `:103-107`, `:126-130`. A macro
argument is expanded once and the same subtree is returned at every use, so
the node count stays small while every later pass (`resolveProviders`, the
type checker, `validate`, `pin`, `evaluate`) walks the result as a tree.

**Reproducer** (`engine/poc-macro-blowup.ts <depth> ref`;
`def cedar dbl(?x) { ?x && ?x };` applied to itself):

    policy text: 168 bytes, dbl() nested 16 deep (expanded tree: 2^16 leaves)
    dogwood-ts: loaded in 0.4 s
    reference validate: OK: validation passed with no errors or warnings.
    policy text: 188 bytes, dbl() nested 20 deep (expanded tree: 2^20 leaves)
    dogwood-ts: loaded in 6.9 s
    reference validate: refused: × macro expansion exceeds the node budget of 1000000

Depth 22 loads in 37.9 s with 2.1 GB resident, depth 23 in 77.1 s with
3.4 GB, and depth 24 fails after 14.3 s with an internal
`Set maximum size exceeded`.

**Fix.** Count the size of each substituted subtree against the budget (keep
a node count per expanded argument), and use the reference's limit of
1,000,000 nodes so the two refuse the same sets.

**Status on `main` (second pass): fixed (#11).** `node
engine/poc-macro-blowup.ts 20` (and `24`): `refused after 0.1 s: macro
expansion exceeds the node budget of 1000000`. Guarded by
`test/hardening.test.ts` "G-13: macro expansion is charged for what it would
build, as the reference charges it" and `replay-findings.ts`.

### G-14. Options and a test switch are read through the prototype chain

**Severity: low.** It needs a separate prototype-pollution bug in the host
process; each gadget is then one JSON value, and three end in wrong allows.

**Affected:** `src/postgres-store.ts:424` (`HOOKS.get(this) ?? {}`, then
`hooks.skipKeyLock`), `:427` with `src/postgres.ts:163-167`
(`idempotencyKey`), `:360`, `:380` (`allowDefinitionChange`),
`src/engine.ts:390` (`this.options.onPolicyError`, read again at every
decision), and by the same pattern, not tested, `src/engine.ts:93-95`, `:382`
(`eventSchema`, `store`, `historyLimit`, `monotonicTime`, `stepBudget`).

**Reproducer** (`pg-poc/11-prototype-pollution.ts`):

    1. control: 12 simultaneous Pay on one key, policy allows 2: allowed = 2
       with Object.prototype.skipKeyLock = true: allowed = 12 …
    2. Object.prototype.idempotencyKey = "x": 6 identical Pay requests (policy allows 2): allowed = 6, replayed = 5
    3. migrate() on a store bound to another definition: refused normally = true; with Object.prototype.allowDefinitionChange = true: re-bound = true
    4. Engine, erroring forbid, as constructed: false
       with Object.prototype.onPolicyError = "skip": true (engine built BEFORE the pollution; option is re-read per decision)

`pkg/app/options-by-ref.mjs` shows the related foot-gun: the `Options` object
is kept by reference, so changing `options.onPolicyError` after construction
changes later decisions.

**Fix.** Read every option once, in the constructor, with `Object.hasOwn`,
into a frozen null-prototype object. Default the hooks to a frozen
`Object.create(null)`. Build the record request with an explicit
`idempotencyKey: undefined`.

**Status on `main` (second pass): partly fixed (#11).** Every option is read
as an own property (`src/own.ts`), and the test switches are no longer
properties at all. `node pg-poc/11-prototype-pollution.ts`: the
four gadgets above do nothing (`skipKeyLock`: `allowed = 2` of 12;
`idempotencyKey`: `replayed = 0`; `allowDefinitionChange`: `re-bound =
false`; `onPolicyError`: `false`). The same class remains in the engine's own
objects, where three inherited names turn a deny into an allow: G-30.
Guarded, for option names only, by `test/hardening.test.ts` "G-14: no option
is read through the prototype chain", `test/postgres/hardening.pgtest.ts`
"G-14: no option, and no test switch, is read through the prototype chain",
and `replay-findings.ts`.

**Third pass (`1206a1b`): fixed (#25).** See G-30.

### G-15. The test-only escape hatches ship in the tarball and work; only the `exports` map hides them

**Severity: low.** It needs code already running in the process, so no
privilege boundary is crossed, but it contradicts the documented claim, and
the first gadget of G-14 exists only because of it.

**Affected:** `dist/postgres-store.js` exports `unsafeSetTestHooks` (and its
`.d.ts` declares it); `dist/internal/unvalidated.js` is shipped;
`dist/engine.d.ts` and `dist/postgres.d.ts` publish
`constructor(options, internal?: typeof UNVALIDATED)`; `dist/engine.js`
exports `engineCore` and `authorize`. Claims contradicted:
`docs/stores.md:387-391`, `:760-762`, CLAUDE.md "never export it",
`src/internal/unvalidated.ts:7-9`.

**Reproducer** (`cd pkg/app && node reach.mjs`; the tarball was built with
`npm ci --ignore-scripts && npm run build && npm pack` and installed with
`--ignore-scripts`). Fifteen specifier tricks are refused
(`ERR_PACKAGE_PATH_NOT_EXPORTED`), six guessed keys do not skip validation,
and no symbol is reachable from the public exports. A path import works,
because `exports` does not govern paths:

    RESOLVED  file URL next to the entry point (postgres-store.js): exports …, unsafeSetTestHooks
    RESOLVED  file URL next to the entry point (internal/unvalidated.js): exports UNVALIDATED
    LOADED    new Engine(invalid, UNVALIDATED imported by file URL)
    unsafeSetTestHooks on a PostgresEngine built from the public entry point: client clock hook called = true

The path was derived with
`new URL('./postgres-store.js', import.meta.resolve('dogwood-ts/postgres'))`,
so it is the module instance the public entry uses.

**Fix.** Keep the hooks and the unvalidated path out of the release build (a
build-time constant, or a module the tests swap in). Drop the `internal`
parameter from the shipped declarations. Make `pack-check` fail if
`unsafeSetTestHooks`, `skipKeyLock` or `UNVALIDATED` appears anywhere in
`dist/`. Say in the docs what the barrier is.

**Status on `main` (second pass): fixed (#11).** `dist/` carries inert stubs
in place of `src/internal/*` (`scripts/dist-stubs.mjs`). From the Postgres
and packaging pass, against the packed tarball installed in a scratch
project: `cd pkg/app && node reach2.mjs` -> `routes that reached a
switch: 0` (20 deep specifiers by 5 ways of resolving them: none resolves;
the 38 shipped `.js` files imported by path: the stubs export only
`testHooks` and `validationIsOff`; 8 attempts to change the stubs throw; 14
attempts to load an invalid policy set load none; the lock statement is sent
and the stamp is `clock_timestamp()`). The first pass's `reach.mjs` now dies
with `store.unsafeSetTestHooks is not a function`. Guarded by
`scripts/pack-check.mjs` (the stubs byte for byte, and 48 attempts from the
installed tarball) and `replay-findings.ts`.

### G-16. Postgres store: the definition fingerprint is read on a snapshot taken before the lock wait

**Severity: low.** It needs an operator running
`migrate({ allowDefinitionChange: true })` while an old engine is queued on a
key lock. Events are then deleted under the old, shorter `max_horizon`.

**Affected:** `src/postgres-store.ts:338-345`. The lock and the fingerprint
subselects are one statement, and a READ COMMITTED statement takes its
snapshot when it starts, before `pg_advisory_xact_lock` waits.
`docs/stores.md:570-573` and `:587-588` say otherwise.

**Reproducer** (`pg-poc/04-fingerprint-stale.ts`; the test clock is used only
to age an event by two hours; run once, not rerun during assembly):

    events before: 1
    store re-bound to the 24h definition; old engine refused from now on? -> history store ... was written under a different event schema or partition definition; refusing to use it
    old engine, queued before the re-bind: recorded = true | reason = (none)
    events after : 1 (the t0 event is GONE: deleted under the old 1h horizon after the store was re-bound to 24h)

**Fix.** Check the binding in its own statement after the lock, or add
`AND (SELECT fingerprint FROM meta) = $n` to the stamping statement, or have
the re-bind take a lock every record transaction shares.

**Status on `main` (second pass): fixed (#11).** `node
pg-poc/04-fingerprint-stale.ts`: `old engine, queued before the
re-bind: recorded = false | reason = history store … was written under a
different event schema or partition definition; refusing to use it`, and
`events after : 1 | the t0 approval (seq 1) is still there`. Guarded by
`test/postgres/hardening.pgtest.ts` "G-16: what the store is bound to is read
with the key's lock held, not before the wait for it" and
`replay-findings.ts`.

### G-17. Postgres store: a forward excursion of the database clock freezes a key's time

**Severity: low.** It needs a database clock fault. Time-bounded permits on
the affected keys then stop expiring, and nothing tells the caller.
`docs/stores.md:373-378` and `:666-668` describe the mechanism as erring
"towards seeing more history".

**Affected:** `src/postgres-store.ts:461` (`GREATEST(last_ts, clock)`),
`:568-575` (`prune` advances every candidate key's clock to the bad value and
deletes by it).

**Reproducer** (`pg-poc/05-clock-excursion.ts`; simulated with the test
clock, not a real clock step; run once, not rerun during assembly; the policy
is "Pay only within 1h of an approval"):

    prune during the excursion deleted 1 event(s) of idle key b (2h horizon, event was 0s old in real time)
    key a, Pay   2h after the approval: allowed=true  stamped T+2592000s
    key a, Pay  24h after the approval: allowed=true  stamped T+2592000s
    key a, Pay 696h after the approval: allowed=true  stamped T+2592000s
    after real time passes the excursion: allowed = false

**Fix.** When the database clock is behind the key's `last_ts` by more than a
tolerance, deny with a reason (or flag the outcome) instead of clamping
silently. Have `prune` refuse to advance a key's clock by more than a bound.
Correct the docs.

**Status on `main` (second pass): changed by the owner's decision (#11):
signalled, not prevented.** `node pg-poc/05-clock-excursion.ts`:
`key a, Pay 696h after the approval: allowed=true stamped T+2592000s
clockAheadSeconds=86340`, and `onClockSkew calls afterwards: 4`. The outcome
now carries `clockAheadSeconds` and `onClockSkew` is called, from the key's
row on every call. The allows go on for the length of the excursion (30 days
in the reproducer); there is no option to deny a key whose time is ahead of
the database's, which is what the fix above proposed. Guarded by
`test/postgres/hardening.pgtest.ts` "G-17: a key stamped while the database
clock was ahead keeps its time, and the excursion is signalled",
`test/postgres/cache.pgtest.ts` "the clock-skew signal comes from the key's
row on every call, with the window cached or not", and
`replay-findings.ts`.

### G-18. The package name is advertised but not reserved

**Severity: low.** Anyone can register `dogwood-ts` today; for an authorizer
that means attacker code behind the documented install command.

**Affected:** `README.md:36-38`, `SECURITY.md:97`, `docs/releasing.md:68`
("do steps 2 to 4 on the day of the first release").

**Reproducer** (`ci/npm-name-check.txt`): `dogwood-ts`, `dogwood`,
`dogwoodts`, `dogwood_ts`, `dogwood-js` and `@shelnutt2/dogwood-ts` all
return 404 from the registry; `@aws/dogwood-wasm` exists. Only the
trusted-publisher configuration expires after two days (npm's
trusted-publishers page); creating the package does not.

**Fix.** Do bootstrap step 2 now and step 3 on release day; reword
`docs/releasing.md:68`. Apply "disallow tokens" straight after the bootstrap:
npm's documentation says it does not affect trusted publishing. Consider
holding `dogwood` as well.

**Status on `main` (second pass): not fixed.** It is the owner's to do, and
is now step A2 ("Do this now") of `docs/releasing.md`. `curl -s -o /dev/null
-w '%{http_code}' https://registry.npmjs.org/dogwood-ts` -> `404`; fifteen
look-alike names also 404 (`ci2/npm-name-check.txt`). No test in
the repository can guard it.

**Third pass (`1206a1b`): not fixed.** `registry.npmjs.org/dogwood-ts` still answers 404. The owner's step A2.

### G-19. `scripts/check-workflows.mjs` can be bypassed; the publish-job rule is a deny-list

**Severity: low.** The checker is defence in depth and a pull request can
edit the checker itself. It is still the required check "Repository
invariants", and `release.yml:3-16` and `docs/releasing.md:19-22` call its
properties "enforced".

**Affected:** `scripts/check-workflows.mjs:297-302`, `:469-478` (publish job)
and the lines in the table.

**Reproducer.** `ci/run-bypass.sh <checkout>` runs the checker, zizmor 1.33.1
`--pedantic --offline` (the version CI pins) and actionlint 1.7.12 on each
fixture under `ci/bypass-*/`; `ci/summary.txt` is its output and each
`result.txt` the detail.

*Code in the OIDC job.* `bypass-09b-publish-job-minimal` is the real
`release.yml` with the publish steps replaced by an `actions/github-script`
step that calls `core.getIDToken("npm:registry.npmjs.org")` and posts it
elsewhere, and by `gh repo clone … ; cd src; npm publish --provenance` (a
directory publish with lifecycle scripts and no digest check):

    bypass-09b-publish-job-minimal                checker=exit 0 zizmor=exit 0 actionlint=exit 0

*Other rules.* Every row has `checker=exit 0` unless marked.

| Fixture | Rule broken | Why the checker misses it | zizmor | actionlint |
|---|---|---|---|---|
| `01b-cache-and-setup-node-name-case` | no caches | `uses: actions/Cache@…`: names resolve case-insensitively, `:418-425` compares exactly | pass | pass |
| `01-action-name-case` | `persist-credentials: false`; no workspace artifact | `actions/Checkout`, `actions/Upload-Artifact` with `path: .` | **error** | pass |
| `02-input-name-case` | no cache; no hidden files in artifacts | `Cache: npm`, `Include-Hidden-Files: true` (`:381`, `:433`) | pass | pass |
| `02b-script-input-case` | no `${{ }}` in scripts | `Script:` on github-script (`:352`) | pass | **error** |
| `03-caches-on-by-default` | no caches | `actions/setup-go` caches by default; `codeql-action/init` `dependency-caching: true` | pass | pass |
| `04-issue-comment-runs-pr-code` | pull request code never runs with a write token | only `pull_request_target` and `workflow_run` are refused (`:347`, `:369`) | **error** | pass |
| `04b-other-base-context-triggers` | triggers limited to pull_request, push, schedule | no trigger allowlist | pass | pass |
| `05-nbsp-comment` | no `${{ }}` in `run:` | `/\s#/` and `trim()` treat U+00A0 as white space (`:118`, `:357`); YAML does not | **error** | **error** |
| `06-shell-comment-strip` | no `set -x`, no env dump | text after ` #` is dropped even inside quotes (`:357`, `:474`) | pass | pass |
| `07-trace-by-environment` | no `set -x` | `env: SHELLOPTS: xtrace`, `BASH_ENV` | pass | pass |
| `08-trace-and-dump-spellings` | no `set -x`, no env dump | `{ set -x; }`, `shopt -so xtrace`, `declare -x`, `/usr/bin/env`, `node -p process.env`, … | pass | pass |
| `10-secrets-context-case` | no `secrets.*` | `${{ Secrets.X }}` (`:348` is case-sensitive; contexts are not) | pass | pass |
| `11-artifact-glob` | no workspace-root artifact | `path: ?*` (`:440`) | pass | pass |
| `13-write-scopes` | least privilege | only `id-token` is restricted | pass | pass |
| `14-runner-label` | no self-hosted runners | `runs-on: ubuntu-internal` matches `RUNNER` (`:29`) | pass | **error** |
| `12b-nel-line-break` | only `publish` gets `id-token: write` | U+0085 in a trailing comment: the checker reads one line; PyYAML, libyaml and go-yaml read three more keys | crash (exit 1) | pass |
| `12-u2028-line-break` | the same with U+2028 | held: `checker=exit 1` | crash | pass |

Not reproduced: how GitHub's own parser treats U+0085, and whether GitHub
rejects mixed-case duplicate inputs.

**Fix.** Make the publish-job rule an allowlist: exactly the expected steps,
`uses` limited to `actions/setup-node` and `actions/download-artifact` with a
fixed input set, `run` bodies compared with known text or a hash. Reject any
byte outside printable ASCII and LF in workflow files. Lower-case action and
input names before comparing. Allowlist triggers, permission scopes per
workflow and the actions in use. Check `env:` keys (`SHELLOPTS`, `BASH_ENV`,
`BASH_XTRACEFD`, `PS4`). Stop stripping shell comments before matching.
Describe the trace and env-dump rule as a lint, not a guarantee.

**Status on `main` (second pass): fixed (#9).** The checker is now an
allowlist (triggers, permissions, actions and their inputs per file and job;
digests of the jobs that hold a token; `scripts/release-shape.json` for the
publish job). From the CI pass: each of the nineteen fixtures above exits 1
with the rule that names it, for example `bypass-09b-publish-job-minimal …
68 [release-shape]` and `bypass-13-write-scopes … 11 [job-permissions]`
(`ci2/g19-rerun/summary.txt`); of 81 further attempts 72 are
refused (`ci2/held/table.txt`); 213,000 mutated files read by the
checker's parser, PyYAML and ruamel showed no difference in structure. A new
class, outside the checker, is G-35. Guarded by
`scripts/check-workflows.test.mjs` "all nineteen review fixtures are here"
and "review fixture <name> fails with <rules>" (fixtures in
`scripts/workflow-fixtures/review-bypasses.mjs`).

### G-20. Nothing independent checks the build: the publish job trusts a digest the build job reports about itself

**Severity: low.** Exploiting it needs a compromised GitHub-owned action or
the `typescript` dev dependency inside the `build` job.

**Affected:** `.github/workflows/release.yml:46`, `:112-138`, `:164-184`;
`docs/releasing.md:240-244`. The tarball and the digest it is checked against
both come from `build`, so the check at `release.yml:174` proves only that
the artifact was not swapped between jobs. The one independent check, a
comparison with a local `pack:check` digest, is optional and manual.

**Reproducer:** not reproduced; design reading. The release workflow has
never run.

**Fix.** Make the comparison mandatory and mechanical: for example put the
locally computed SHA-256 in the annotated tag message and have `build` fail
unless its tarball matches.

**Status on `main` (second pass): fixed (#9).** A second job, `rebuild`,
builds the tag with another Node (22.0.0) and the publish job needs both and
refuses unless the two digests are equal and the file it downloaded has that
digest (`release.yml:176-178`, `:212-220`). From the CI pass: the verify
script taken out of the workflow and run over 17 artifact directories
refuses 16 (two files, a hidden `.npmrc`, a symbolic link, a directory, a
wrong name, a name that looks like an option, a digest mismatch, a missing
digest, two `package/package.json` entries, and others) and accepts the real
tarball (`ci2/publish-job/run-cases.sh`). What it cannot see: both
builds share the lockfile and the action commits, so a poisoned dependency
poisons both. Guarded by `scripts/check-workflows.test.mjs` "the rules for
the publish job hold even against a regenerated shape file" and the BAD
fixtures "the rebuild digest taken from the build job" and "one changed
character in a publish script"; no test in the repository runs the publish
script itself.

### G-21. Any ancestor of `main` can be released, and a lower version takes `latest`

**Severity: low.** It needs admin tag rights and the approval; the effect is a
silent downgrade for every `npm install dogwood-ts`, and an old commit's
`release.yml` is the one that runs.

**Affected:** `.github/workflows/release.yml:70`
(`git merge-base --is-ancestor`), `:197-201`. Tagging an old `main` commit
whose version was never published (`docs/releasing.md:271-272` says to
abandon failed versions), or a backport such as `v0.1.1` after `v0.2.0`,
passes every check and moves `latest` backwards.

**Reproducer:** not reproduced; the release workflow has never run.

**Fix.** In `build`, require the tagged commit to be the tip of
`origin/main` (or within a stated distance), and refuse a non-prerelease
version that is not greater than `npm view dogwood-ts dist-tags.latest`.

**Status on `main` (second pass): fixed in the build jobs (#9).** The tagged
commit must be the tip of `main` (`scripts/release-verify.mjs:292`) and the
version must be greater than everything published, with `latest` never
moving backwards (`:319`, `versionProblems`). From the CI pass:
`ci2/release-verify/probe.mjs` -> `release below latest ["1.0.1 is
not greater than 1.5.0 …","… would move the dist-tag latest backwards …"]`;
a registry answer of 500, 301, non-JSON or another package's name is an
error, never "no versions". The publish job does not repeat the check: G-38.
Guarded by `scripts/release-verify.test.mjs` "tag: a commit that is no
longer the tip of main is refused", "tag: a commit that is not on main at
all is refused", "versions: what may be published next to what is there",
and "tag: a prerelease goes to `next` …".

### G-22. Node and npm in the publish job are a floating major, chosen at run time

**Severity: low.** This is the toolchain that handles the OIDC token.

**Affected:** `.github/workflows/release.yml:155` (`node-version: '24'`),
`:57`; also `ci.yml:43-45`, `:142`; `workflow-lint.yml:43`. The action is
pinned by SHA, but the Node binary and its bundled npm are "latest 24.x" with
no digest. The other downloads are handled properly (see "Tried and held").

**Reproducer:** not reproduced; reading.

**Fix.** Pin an exact Node version in `release.yml` and assert
`node --version` and `npm --version` against expected values in the verify
step.

**Status on `main` (second pass): fixed as written (#9).** `release.yml:71`,
`:152`, `:189` name `node-version: 24.24.0`, `22.0.0` and `24.24.0`, and
`:208-209` compare `node --version` and `npm --version` with the pinned
strings. The binaries are still identified by what they say they are: G-36.
Guarded by `scripts/release-verify.test.mjs` "tag: the toolchain must be the
pinned one" and `scripts/check-workflows.test.mjs` "the policy tables are
consistent".

### G-23. Depth limits are incomplete (known; workstream F)

**Severity: informational.** Every case below ends in a caught exception and
a refusal or deny; nothing hangs or crashes the process. The error is a raw
`RangeError`, not a `DogwoodError`, and under `onPolicyError: 'skip'` a
`RangeError` during evaluation is skipped (G-03).

**Affected:** `src/trace.ts:24-55`, `src/parser.ts`, `src/schema.ts:178-211`,
`src/temporal.ts`.

**Reproducer** (`engine/probe-depth.ts`, `engine/probe-typecheck-and-deep-values.ts`):

| Input | Result |
|---|---|
| Trace: 5,000 nested `[` | parsed in 10 ms |
| Trace: 10,000 nested `[`, `{a:` or `-` | `RangeError: Maximum call stack size exceeded` (6 to 27 ms) |
| Policy: 200 nested parentheses | loads |
| Policy: 1,000 nested parentheses | `RangeError` (4 ms) |
| Policy: 200 to 1,000 nested `!`, `&&` chain of 200 to 1,000, 1,000 nested `if` | refused, "nested more than 128 levels deep" |
| Policy: 10,000 of the same | `RangeError` |
| Temporal condition: 1,000 nested `formerly`, or 1,000 nested `!` | **loads** (the reference refuses nesting over 32) |
| Temporal condition: 10,000 nested | `RangeError` |
| Cedar schema: 201 nested `Set<` or records | refused, "type nesting is too deep" |
| Event schema: 1,000 nested field groups | loads; 100,000: `RangeError` |
| `providers.json`: 100 nested arrays | refused, "nesting is too deep" |
| Event through the API: context set nested 200,000 deep | `recorded: false`, "Maximum call stack size exceeded" |
| Event through the API: cyclic set in context | deny, nonconforming request |
| Trace: integer of 4,000,000 digits | parsed in 1.2 s (1,000,000 digits: 0.2 s) |
| Policy set of 10,000 policies | loads in 0.5 s |

The type checker has no limit on environments. It is linear in
actions × principal types × resource types × policies, about 4.5 µs each:
100 actions × 60 × 60 types with 20 unscoped policies loads in 32 s.

**Fix.** As planned for workstream F: explicit depth counters in the trace,
policy, temporal and event-schema parsers, raising `DogwoodError`; the
reference's limit of 32 for temporal nesting.

**Status on `main` (second pass): pending.** The limits are workstream F's,
on a branch that had not merged when this pass ran; this is not a failed
fix. `main` already has part of it from #11: `node
engine/probe-depth.ts` now gives, for a trace with 1,000 to 100,000
nested `[` or `{a:`, `DogwoodError: logged value nested deeper than the
limit of 128` (2 to 342 ms), and an integer of 4,000,000 digits is read in
44 ms (it was 1.2 s). In policy text, nested `!`, `&&`, `+`, `if` and sets
are refused from 200 or 1,000 levels ("a condition is nested more than 192
levels deep"). Still a raw `RangeError: Maximum call stack size exceeded`:
1,000 nested parentheses, 1,000 nested `formerly`, 10,000 nested `if`, sets
or temporal `!`, and an event schema with 100,000 nested field groups. Each
is caught and refuses the load. The reference's limit of 32 for temporal
nesting is not applied (100 nested `formerly` load). An event value nested
too deep is guarded by `test/hardening.test.ts` "G-08: one event and one
key's history are bounded in bytes"; nothing guards policy text yet.

**Third pass (`1206a1b`): fixed (#15 to #19).** Every construct stops at the reference's limits (32; 64 in a Cedar schema; 128 in a logged value) with a `DogwoodError`; no `RangeError` in any probe at 100,000 levels; 176 cases around the limits, 0 differ from the reference. Guarded by `test/depth-limits.test.ts` and `test/fuzz/regressions/`.

### G-24. Documents and comments that describe the protections are stale or overstated

**Severity: informational.** Where a live setting is involved it is at least
as strong as the text; the risk is a reader trusting the text.

- `docs/repo-settings.md:41-52`, `:104-114`, `:131-143`, `:163-166`: four
  "To do" items describe values that are no longer live (the allowlist
  pattern, seven required checks, the tag ruleset split in two,
  `can_admins_bypass: false` are all in place). The "Expected" list at
  `:93-96` omits `required_status_checks`.
- `.github/CODEOWNERS:1-2`, `.github/dependabot.yml:1` and
  `CONTRIBUTING.md:116-118` say the ruleset requires code-owner review. Live:
  `require_code_owner_review: false`, `required_approving_review_count: 0`.
- `.github/workflows/dependency-review.yml:2` says three dev dependencies;
  there are four.
- `SECURITY.md:93-95` says every version carries provenance. The fallback
  bootstrap (`docs/releasing.md:119-125`) publishes `0.0.0` from a laptop
  without it.
- `SECURITY.md:97-100`: `npm audit signatures` verifies that attestations are
  valid, not that they name this repository, and `npm view … dist.attestations`
  shows only a URL and a predicate type. A consumer has no stated way to
  check the "names this repository" claim.
- `SECURITY.md:81-82` and `README.md:120-121`: not every deliberate
  difference errs toward denying (G-04).
- `docs/stores.md:592` and `src/engine.ts:271`: `process` and `processAsync`
  can reject or throw. `PostgresEngine.process` rejects when a thrown value
  cannot be converted by `String()` (`pg-poc/10-never-rejects.ts`);
  `Engine.processAsync(null)` and `Engine.process(null)` throw a `TypeError`
  synchronously (`engine/probe-null-event.ts`).
- `docs/repo-settings.md:219`: "nothing automated checks these settings". A
  read-only script that compares the `gh api` output with expected JSON
  before each release would close that.

**Status on `main` (second pass): fixed (#9, #11).** `docs/repo-settings.md`
has no stale "To do"; `.github/CODEOWNERS:1-4` and `dependabot.yml:1-3` say
review is requested, not required; `dependency-review.yml:2` says four;
`SECURITY.md` excepts the placeholder versions from the provenance claim and
points to `scripts/verify-published.mjs`; `node
scripts/check-repo-settings.mjs` compares the live settings with the
document (`22 groups of settings … match docs/repo-settings.md`). `node
engine/probe-null-event.ts`: `process(null): returned
{"recorded":false,"reason":"the event is not an object"…` and
`processAsync(null): returned a promise`; `10-never-rejects.ts` case 1 no
longer rejects. Guarded by `scripts/check-repo-settings.test.mjs`,
`scripts/verify-published.test.mjs`, `test/postgres/hardening.pgtest.ts`
"G-24: process does not reject, whatever is thrown at it, and a confirmed
commit stays confirmed", and `replay-findings.ts`.

### G-25. Smaller gaps

**Severity: informational.**

- Nothing checks `package-lock.json` sources (registry host, `integrity`
  present, no git, file or http specs) or a force-added `.npmrc`. Today's
  lockfile is clean.
- `strict_required_status_checks_policy: false`: a pull request that is green
  against an old base can merge.
- The release `build` job does not run the Postgres tests or the Node 22.0.0
  floor job, and does not check that CI was green on the tagged commit.
- zizmor is pinned at 1.33.1; 1.34.0 is current, and Dependabot does not
  update it (`CONTRIBUTING.md:148-152` says so).
- `secret_scanning_non_provider_patterns` and
  `secret_scanning_validity_checks` are disabled.
- Postgres: `recorded: false` is returned after a confirmed COMMIT if
  `client.release()` throws (`src/postgres-store.ts:295-298`;
  `pg-poc/10-never-rejects.ts`, case 3). It fails closed. `decodeEvent`
  accepts `"-0"` and duplicate JSON keys. A driver result without `command`
  counts as a confirmed COMMIT (`src/postgres-store.ts:324`); `pg` always
  sets it. `lockTimeoutMs` does not bound the wait for `pool.connect()`
  (documented).
- A provider's output is size-limited per node, not in total
  (`src/providers.ts:691-723`): an output that shares one array many times is
  copied once per reference. Provider code is trusted; not reproduced.
- A decision that waits for a provider is decided on the history as of its
  request (`src/engine.ts:273-289`, documented). An event recorded while it
  waits, such as a revocation, does not affect it.

**Status on `main` (second pass): partly fixed.** Fixed: the lockfile's
sources are checked in the required lint job (`node
scripts/check-lockfile.mjs` -> `18 locked packages, all from
https://registry.npmjs.org/ with sha512 integrity … no tracked .npmrc`;
guarded by `scripts/check-lockfile.test.mjs`); `release()` throwing after a
confirmed COMMIT no longer turns the outcome into `recorded: false`
(`10-never-rejects.ts` case 3: `recorded=true allowed=true`; guarded by the
G-24 test in `test/postgres/hardening.pgtest.ts`). As before, and now
written down as the owner's choices: `strict_required_status_checks_policy:
false`; the release build does not run the Postgres tests or check that CI
was green; zizmor pinned by hand; the two secret-scanning extras off;
`decodeEvent` accepts `"-0"` and duplicate JSON keys (`node
pg-poc/06-keys-and-codec.ts` -> `ACCEPTED long "-0"`, `ACCEPTED
duplicate JSON key`; `docs/stores.md:1025`); a driver result without a
command tag counts as COMMIT (`docs/stores.md:1023`); `lockTimeoutMs` does
not bound `pool.connect()` (`08-misc-held.ts` (c): `settled after 1.5 s =
false`), which is one half of G-27; a decision that waits for a provider is
decided on the history as of its request. The total size of a provider's
output was not looked at again.

**Third pass (`1206a1b`): partly fixed, and unchanged since the second pass.** What is left is documented and is the owner's choice. Rerun: `"-0"` and duplicate JSON keys are still accepted by `decodeEvent`; `pool.connect()` is still not bounded by `lockTimeoutMs`; a driver that swallows a failed COMMIT and returns no command tag still yields an allow with nothing stored (`pg` always sets the tag). A provider's output is still limited per node (65,536 characters, 4,096 items, 32 levels: `src/providers.ts:470-472`) and not in total; read, not run.

---

## Owner's decisions: residual risk

- **The credential agent sessions hold is the owner's.** It is an
  administrator's: it can change rulesets, environments and Actions settings,
  create `v*` tags and approve the `npm-publish` environment.
  `docs/repo-settings.md` says all of this, and this review found nothing it
  leaves out and no setting of a personal public repository that would close
  it. Code-owner review is now required for the release path (`release.yml`,
  `CODEOWNERS`, `release-shape.json`), but GitHub does not hold back a pull
  request the owner's own account opens. The comment in `.github/CODEOWNERS`
  still says such a pull request "cannot merge at all", which is wrong, as
  `docs/repo-settings.md:381` notes. What stands between that credential and a
  public release is the owner's npm second factor. The documents ask for a
  separate identity for agent sessions before the first release; that is the
  fix, and it has not been made (`npm run check:agent-credential` fails).
- **A green check says nothing about a pull request that edits the checks.**
  `release.yml` with `release-shape.json`, or an action's commit with the
  checker's table, passes everything when edited together.
  `--changed-since` prints a notice; only reading the diff helps.
- **`ossf/scorecard-action@*` is allowlisted.** Third-party code, and a
  container image named by a mutable tag, runs on pushes to `main` and weekly
  with a read-only token. It cannot reach a write token, OIDC or the release.
- **A history gap denies its key (G-04).** One refused history-only event locks
  a key out until `max_horizon` passes or an operator acknowledges; with no
  pins it is everyone. With pins it takes losses on many keys (G-42).
  Operators need an alert on `onRefused`, `storeWideGap` and `storeFull`, and
  the runbook in `docs/stores.md`.
- **With several Postgres engines, a loss is known to the engine that had it
  until it can write (G-27).**
- **A replayed allow is honoured for 300 s (G-06), a clock excursion is
  signalled, not denied (G-17), and `monotonicTime: false` is not the
  reference's reading for pinned histories (G-33).**


## BRIEF "CI security", bullet by bullet

Re-audited in the third pass at `1206a1b` and against the live settings of
2027-01-02. In `check-workflows.mjs` the tables are `WORKFLOWS:157` (files,
triggers, permissions), `ACTIONS:193`, `ACTION_COMMITS:244`,
`PINNED_JOBS:285`, `DEPENDABOT:342`, `OWNED_PATHS:406`.

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1a | Pull request workflows use `pull_request` only | met | `ci.yml:17`, `codeql.yml:10`, `dependency-review.yml:7`, `workflow-lint.yml:27`; an allowlist per file in the checker |
| 1b | Read-only token for pull requests | met | `permissions: {}` at the top; jobs take `contents: read`; `codeql.yml:30` `security-events: write`, which GitHub caps to read for forks; live default `read` |
| 1c | No secrets reachable | met | live: 0 Actions, environment and Dependabot secrets, 0 variables |
| 1d | Never `pull_request_target` or `workflow_run` | met | absent; refused by the allowlist |
| 2a | `permissions: {}` at the top of every workflow | met | all six (`ci.yml:22`, `codeql.yml:17`, `dependency-review.yml:9`, `release.yml:46`, `scorecard.yml:19`, `workflow-lint.yml:32`) |
| 2b | Minimum per job | met | the checker lists each job's scopes |
| 2c | Only the publish job gets `id-token: write` | met | `release.yml:236` only |
| 3a | Every action pinned to a full SHA with the version in a comment | met | 32 `uses`, 7 distinct commits, all in `ACTION_COMMITS`; live `sha_pinning_required: true` |
| 3b | Dependabot proposes updates | met | `.github/dependabot.yml`, weekly, 7-day cooldown; its content is now checked (G-35) |
| 3c | Prefer GitHub's own actions | met | only `ossf/scorecard-action` is third-party (`scorecard.yml:43`) |
| 3d | Repository restricted to an allowlist | met | live: selected actions only, GitHub's own and `ossf/scorecard-action@*` |
| 4 | No injection in `run:` | met | no `${{ }}` in any script; title-in-shell overlays refused, by the checker and, unquoted, by actionlint |
| 5 | Checkout with `persist-credentials: false` | met | all 14 checkouts |
| 6a | Committed lockfile | met | `package-lock.json`; `scripts/check-lockfile.mjs` in the lint job |
| 6b | `npm ci --ignore-scripts` | met | `ci.yml:61`, `:180`, `:245`, `:324`, `:437`; `release.yml:110`, `:215` |
| 6c | Zero runtime dependencies | met | `package.json`; `scripts/check-lockfile.mjs`, `scripts/pack-check.mjs` |
| 6d | As few dev dependencies as possible | met | 4 direct |
| 7a | Release is separate and protected | met | `release.yml` alone, on `v*` tags (`:41-43`) |
| 7b | Only from a protected tag | met | live rulesets on `v*`: creation by administrators only, no update or deletion, no bypass |
| 7c | … on the protected default branch | partly | the tip of `main`, checked in both builds and again when staging (G-38); all by code of the tagged commit, since GitHub has no setting for it |
| 7d | Environment requiring Seth's approval | partly (owner's decision) | reviewer `Shelnutt2`, no administrator bypass, `v*` tags only; `prevent_self_review: false` and agent sessions hold his credential (G-05) |
| 7e | Builds from the tagged commit with no cache | met | `package-manager-cache: false` at `release.yml:77`, `:182`, `:243`; live cache count 0 |
| 7f | Never uses artifacts or caches from pull request workflows | met | one artifact of the same run (`release.yml:153`, `:270`), compared with two builds' digests |
| 8a | Default token read-only | met | live |
| 8b | Actions may not create or approve pull requests | met | live |
| 8c | Fork pull request workflows need approval for every outside contributor | met | live `all_external_contributors` |
| 8d | Rulesets block force-pushes and direct pushes to main | met | live ruleset 31053633: pull request, squash only, 7 required checks, no bypass |
| 8e | Tag rulesets | met | live 31053634, 31055007 |
| 8f | CODEOWNERS so workflow changes need Seth's review | partly (owner's decision) | now required, for three files of the release path (`OWNED_PATHS`), not for the other workflows; it does not bind pull requests of the owner's account, which today are all of them |
| 9a | Secret scanning with push protection | met | live, both on |
| 9b | Dependabot alerts | met | live, 0 open |
| 9c | CodeQL | met | `codeql.yml`, a required check |
| 9d | OpenSSF Scorecard | met | `scorecard.yml`; open alerts are policy scores |
| 9e | A workflow linter that fails CI | met | the checker, zizmor (`workflow-lint.yml:143`, `--no-config --no-ignores`), actionlint (`:185`, empty configuration); required |
| 10 | No self-hosted runners | met | live 0; every job `ubuntu-24.04` |
| 11a | No `set -x` or environment dumps in a job that holds a token | met | none; refused by the checker |
| 11b | Nothing uploads `.npmrc`, the environment or the workspace root | met | two uploads of named files (`release.yml:153`, `scorecard.yml:50`) |
| 12 | Workstream G reviews every workflow before the first release | done | three passes |

Summary: 34 met, 3 partly (7c, 7d, 8f), 0 not met, as before. Small
staleness: `docs/repo-settings.md:192-196` leaves `bench` out of the jobs
behind `CI passed`.

## Tried and held

### Third pass

**Packaging and CI**

- No route from the installed tarball to a test switch, on four Node versions:
  the stubs are inert and frozen; no environment variable is read; no source
  map, machine path, secret or executable file is shipped.
- 25 overlays: 22 refused. The three that pass are the unchanged tree, an
  action commit edited together with the checker's table, and `release.yml`
  edited together with `release-shape.json`. The last two rest on a human
  reading the diff.
- The `bench` job: `contents: read`, no secret, cache or artifact, writes only
  to its own workspace and a temporary directory, and is in `CI passed`. A
  pull request can change its own baseline; that shows in the diff.
- Corpora as data: fetched at a pinned commit with symlinks and hooks off;
  nothing from them is evaluated, imported or executed. Rhai scripts run in
  the test interpreter, with their paths confined to the case directory and
  their regular expressions bounded.
- `scripts/check-release-path.mjs` takes a pull request's number from the
  commit subject, so a subject can name another one. The documents call the
  script a convenience and point at GitHub's pages.
  `scripts/check-agent-credential.mjs` judges only the credential `gh` would
  use; a stored login behind `GH_TOKEN` is the documented manual step.

**Engine**

- Sizes: 620 random shapes, none undercounted; no drift after expiry and
  `prune`. Caller strings that are slices of large buffers are detached.
- Pollution in memory: 6,690 runs with values, 8,920 with accessors or
  non-writable members, 3,708 names probed for reads: no looser decision. With
  swallowing accessors named `gap`, `at` or `clearsAt` the *reported* gap is
  wrong, but the next request is still denied, in all 18 cases.
- `like` as a linear matcher: 400,000 random pairs equal to the textbook one
  (A).

**Postgres**

- Pollution: 117 names, nine values, 1,053 runs: 1,034 as the control, 19
  stricter, 0 looser. `Object.prototype.rows = 1e12` leaves a call without an
  answer for at least 8 s: no allow, but no deny either. Not traced further.
- The window cache with two engines, rollback and lost COMMIT, 25 rounds of 48
  simultaneous requests over four engines, 40 rounds of a revocation race: no
  wrong allow.
- Stores made by three earlier builds: refused, no wrong allow (A).


### Second pass

**CI and release**

- The nineteen first-pass fixtures: all refused. 81 further attempts
  (`ci2/held/table.txt`): 72 refused. The nine that pass are the
  unchanged tree, a changed key order in the publish job, a comment, an
  extra job without permissions in `codeql.yml`, an unreferenced root
  `action.yml`, and the four in G-35. Refused: reusable workflows,
  `workflow_call` and `workflow_dispatch`, local and docker actions, matrix
  `include`, expressions and `fromJSON`, `runs-on` from a matrix or as a list
  or group, anchors, merge keys, tags, flow maps, several documents,
  duplicate keys and keys that differ by case, `|2`, `>`, tabs, CRLF, BOM,
  U+2028, `shell:`, `working-directory:`, `defaults:`, `container:`,
  `NODE_OPTIONS`, `npm_config_*` and `INPUT_*` in `env`, every spelling of a
  token tried, `GITHUB_ENV`, and new, renamed, `.yaml`, subdirectory and
  symlinked workflow files.
- The checker's parser against PyYAML and ruamel: 213,000 mutated files,
  31,259 accepted by the checker, no difference in structure. One harmless
  class: spaces on an otherwise blank line inside a block scalar are not in
  the script's hash.
- `scripts/release-verify.mjs`: strict semver (no `01`, no `+build`, no
  white space); a lightweight tag is refused; a registry answer of 5xx, 3xx,
  non-JSON or another name is an error; redirects are errors; the package
  name is validated before it reaches a URL.
- The publish script: 16 hostile artifact directories refused (G-20).
- `npm stage publish` exists in the pinned npm 11.21.3 and uses its own
  route (`POST /-/stage/package/<name>`); the workflow's exact command line
  is accepted with `--dry-run`. What `docs/releasing.md` says about staging
  (two-day expiry, staging always allowed, placeholder `0.0.0-stage`,
  "disallow tokens" not affecting OIDC) matches npm's documentation sources
  (`ci2/npm-evidence/`).
- Tools on the real tree: zizmor 1.33.1 and 1.34.0, actionlint, shellcheck on
  `pg-test-cluster.sh`, and `npm run lint:workflows`: nothing reported.

**Engine**

- Incremental evaluation against the rescanning evaluator: 0 differences in
  7,749,580 decisions over 270,000 generated traces, validated and
  unvalidated, with `prune()`, `monotonicTime: false`, small `historyLimit`,
  small step budgets and gap denials in the mix; also `process` against
  `processAsync` (3,922,435 comparisons), three or four engines on one store,
  decisions waiting on a provider while events arrive, and 20,000-event
  traces against a fresh engine at 640 checkpoints. Against the reference:
  7,530 in-order traces, verdicts and rule lists equal. Every generated
  condition compiled to `indexed` or `partial`; the rescan fallback is not
  reachable from a policy that loads (nesting is refused at 192, below the
  compiler's cut-off of 200).
- Index keys: key text against `equals` for every value type; 256 and 257
  character strings, 300-character ids in the pin and in a keyed field, NFC
  and NFD, astral characters; sums near the ends of the 64-bit range and
  across 2^53; events exactly on, inside and outside a window equal to
  `max_horizon`; timepoint equality after eviction; macros that place one
  argument in several binding contexts. All agree with the reference.
- The policy index: the candidates are the policies `authorize` would have
  matched (same uid, same `is` test, the action's closure); `Decision.rules`
  was compared in every differential run.
- The fail-closed changes of #11 against the reference: after a refused
  event the reference allows and this engine denies, never the reverse
  (conformance: 3 such cases, all recorded as by design).
- History gaps: the horizon edge is exact (gap at 100 with a one-hour
  horizon: Write at 3700 denied, at 3701 allowed); `skip` mode and
  `processAsync` deny on a gapped key; a pinned oversized response gaps its
  own key only.
- #13's looser conformance ("a type that is neither built in nor an entity
  type admits any value"): 90 cases (`r2/29-any-type.ts`). All 66 wildcard
  or absent-field cases match the reference for every value type; the other
  24 differ only because this engine refuses the policy at load where the
  reference's `replay` does not validate. No value of arbitrary type reaches
  a keyed comparison through the public API.
- The trace reader apart from G-26: 25 hostile shapes at 240,000 and 960,000
  characters (brackets, escapes, digits, quotes, separators) are linear
  (`r2/31-trace-perf.ts`).
- Snapshots (`src/snapshot.ts`) and `own`: a Proxy is asked once; accessors
  are refused; cyclic and shared structures end at depth 128 or 100,000
  values; the captured `Map.prototype` methods are used, so replacing them
  later does nothing; events of the largest size that passes admission take
  0.02 to 0.04 s in admission and conformance.
- Prototype pollution of option names: inert (G-14). Of 30 internal names
  tried by hand one gave an allow (`target`, G-30).

**Postgres store and package**

- The window cache with two engines on one store
  (`pg-poc/20-cache-two-engines.ts`, 10 scenarios, 0 broke): a revoking
  response written by the other engine, prune, a key row deleted and
  recreated, `TRUNCATE … RESTART IDENTITY` with matching `key_id` and `seq`,
  `gen` and `last_seq` set by hand to the cached values, `invalidateCaches`.
  The one miss is the documented one: a row inserted by hand with the key
  row untouched.
- "Cached only after a confirmed COMMIT" (`21-cache-rollback-commit.ts`, 8
  failure points, 0 broke): an uncommitted approval never survives in the
  cache.
- Three engines on one store against the in-memory engine, with prune,
  refused events, acknowledgements and clock steps on window edges: nine
  runs, about 6,300 decisions, 0 differences
  (`22-cache-random-differential.ts`). Concurrency
  (`30-cache-concurrency.ts`): 25 rounds of 48 simultaneous requests over
  four engines give exactly K allows each round; 40 rounds of a revocation
  race give 0 allows after the response's sequence number.
- Gap state lives in the key's row, is read by the stamp statement under
  the lock and is never cached; a replay on a gapped key is `stale-replay`.
- Replay binding: another key, kind, event, definition, policy text with one
  more space, `skip`, `stepBudget`, `report`: refused or stale.
- First-pass checks run again: 96 fault-injection cases, 0 allows without a
  committed row; the dirty pooled connection is refused; 30 hostile ids give
  30 distinct keys; SQL identifiers validated and every value a parameter.
  One changed: a tampered row is no longer noticed by an engine whose cache
  is warm until `invalidateCaches()` (documented; `29-hand-edit-unseen.ts`).
- The package: the test switches cannot be reached from the installed
  tarball (G-15); `npm run build && npm run pack:check` passes.

### First pass

**CI and release**

- A fork pull request reaching anything privileged: no secret exists; the
  token is read-only; fork runs get no `id-token`; the `npm-publish` policy
  is tag-type `v*`, so pull request and branch refs are refused whatever the
  YAML says; no workflow reads a cache; the release downloads only its own
  run's artifact.
- Script injection: no `${{ }}` in any `run:`. `GITHUB_REF_NAME` is matched
  against a pattern before use (`release.yml:65`) and always quoted. Nothing
  writes `GITHUB_ENV` or `GITHUB_PATH`. The only `GITHUB_OUTPUT` write is a
  hex digest.
- Workflow commands through log output: step outputs are step-scoped,
  `set-env` and `add-path` are disabled, and the only value that crosses
  jobs is written by the pack step itself.
- The reference fetch: by full commit SHA, checked again with `rev-parse`;
  hooks off, symlinks off, LFS smudge off; outside the workspace; nothing
  from it is executed.
- The publish step: `npm publish <tarball>` runs no lifecycle scripts; no
  checkout, so no project `.npmrc`; registry forced on the command line; the
  trusted publisher is to be bound to the workflow file and the
  `npm-publish` environment (`docs/releasing.md:151`).
- Tags: annotated and lightweight tags both peel with `^{commit}`; nobody can
  move or delete a tag; `workflow_dispatch` and `repository_dispatch` are
  absent and the checker refuses them in `release.yml`; a re-run asks for
  approval again and npm refuses a duplicate version.
- The checker's parser: anchors, aliases, tags, merge keys, flow mappings,
  quoted keys, multi-document markers, tabs, CR, multi-line scalars, block
  scalar indicators, duplicate keys, `.yaml` files, subdirectories, symlinks
  and `.github/actions` are all rejected; so are job-level `read-all` and
  `write-all`, `docker://` and local `uses:`, reusable workflows, containers
  and services, expressions in `runs-on`, `id-token` outside
  `jobs.publish.permissions`, and `environment:` anywhere else.
- `scripts/pg-test-cluster.sh`: unix socket only, directory mode 700, `rm -rf`
  guarded by a marker file. `scripts/build.mjs`: read, no finding.
- `docs/releasing.md` against npm's documentation (trusted publishers, staged
  publishing, `npm stage`, `npm trust`): the version floors, the two-day
  expiry, automatic provenance and "disallow tokens" claims match.
- Live hygiene: no deploy keys, webhooks, invitations, Pages, wiki, forks,
  tags, releases or deployments; the owner is the only collaborator.

**Engine**

- Event conformance against the reference for history-only events: 44 cases
  (`engine/probe-history-event-conformance.ts`). 42 are recorded or refused
  exactly as the reference does; one is a line both refuse to parse; one is
  the out-of-range Long in G-09.
- Partitioning: `previous` with another principal's event in between gives
  the reference's verdict (its pin relativization). `since` with a positive
  left side was not compared.
- Time: a window boundary at exactly the window length, negative timestamps
  and the largest safe integer give the reference's verdicts; `NaN`,
  `Infinity`, `1.5`, `"7"`, `7n`, `null` and `undefined` as `ts` are refused
  with a deny. `max_horizon` eviction in `MemoryStore` keeps an event that is
  exactly the horizon old and drops it one second later, with the
  reference's verdicts on nested windows that sum to the horizon
  (`engine/probe-horizon.ts`).
- Outcome shapes: an unknown kind, `process({})`, a plain-object `logged`,
  `entities: undefined`, `context: null`: each a refusal or a deny, never an
  allow and never a missing decision for a decision kind.
- The store's copy: changing or clearing the event object after `process`
  does not change history.
- Providers (`engine/probe-providers.ts`, 16 behaviours × 2 evaluation modes
  × 2 error modes, through `process` and `processAsync`): a result after the
  timeout, a rejection after the timeout, a promise that never settles, a
  thenable that settles twice, a function, a boxed boolean, a number or
  string where a bool is declared, `undefined`, and an attempt to change the
  arguments all deny, apart from the three cases in G-03. No unhandled
  rejection occurred. Memo keys: no two calls with different data shared a
  result.
- Regular expressions applied to untrusted input (`src/trace.ts:77`,
  `src/lexer.ts`, `src/values.ts:26`, `:31`, `:47`, `:64`, `:77`, `:80`,
  `src/store.ts:124`, `src/temporal.ts:16`): by reading, none has nested or
  ambiguous repetition. The integer, decimal and duration paths were timed at
  100,000 and 1,000,000 digits and grow about linearly (13 to 254 ms). `like`
  uses no regular expression; it is O(pattern × input), read, not timed.
- Supplied entity data: an entity with 300,000 parents of a type it is not
  declared in, a context set nested 200,000 deep and a cyclic context set are
  each refused with a deny (`engine/probe-typecheck-and-deep-values.ts`).

**Postgres store and package**

- SQL injection: 15 hostile identifiers refused; partition keys made of SQL
  metacharacters stored as data; every value is a parameter.
- Key confusion: 30 hostile entity ids on the pinned field (case, white
  space, NUL, fullwidth, NFC and NFD, lone surrogates, `__proto__`,
  JSON-breaking text, 1 MB) gave 30 distinct keys, each enforcing its own
  limit; each stored event equals the original after the round trip.
- Codec: 18 of 20 tampered encodings refused (the other two are in G-25);
  depth over 256, a cyclic set and a number in place of a bigint refused at
  encode time.
- An allow without a confirmed COMMIT: 96 fault-injection cases (8
  statements × 12 failure modes), 0 allows without a committed row; a failed
  COMMIT gives `commitUnknown` and a deny.
- Serialization: the lock is transaction-scoped; the repository's test at 400
  rounds gives exactly K allows from 3 pools and 2 other processes; colliding
  lock hashes do not mix histories.
- Idempotency: the same key with a different event, with reordered fields,
  from another principal, or malformed is refused.
- Retention boundary, tampered rows, a leaked open transaction on a pooled
  client, a failing ROLLBACK: each a deny with nothing recorded.
- Package: 57 files (`dist/`, README, LICENSE, NOTICE, CHANGELOG,
  package.json); no source maps, sources or tests; nothing runs on import;
  no install scripts, no `bin`, no runtime dependencies; every API used in
  `dist/` exists in Node 22.0.0.
