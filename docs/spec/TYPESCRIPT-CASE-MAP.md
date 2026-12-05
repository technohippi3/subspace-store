# TypeScript controller and runner case map

This map is part of the migration plan. It does not change any named case or
claim that the replacement tests already exist. The Python controller and
attended runner tests remain comparison evidence while the port proceeds, but
they cannot satisfy the final all-TypeScript pilot production gate.

Each replacement must be an unconditional TypeScript production test named
`test("<case>: <description>", ...)`. It must execute the production component
boundary required by the case with Python unavailable to the test command. A
runner case must enter through the TypeScript operator-runner process. A
controller case must exercise the TypeScript controller against the applicable
production store, journal and native boundaries. When a case's `when` step says
that the controller stops or restarts, merely closing and reopening an object in
one operating-system process is not enough; the replacement must cross a real
process boundary. Existing partial TypeScript controller tests remain valid
component evidence, but they replace the Python-covered case only when they
exercise the same production boundary and pass under that condition.

| Case | Required TypeScript production test file | Replacement rule |
| --- | --- | --- |
| `A1` | `ts/test/production/runner-attended-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A2` | `ts/test/production/runner-attended-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A3` | `ts/test/production/controller-certificate-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A4` | `ts/test/production/runner-attended-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A5` | `ts/test/production/runner-attended-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A6` | `ts/test/production/runner-attended-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A7` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A8` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A9` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A10` | `ts/test/production/runner-attended-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A11` | `ts/test/production/runner-attended-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A12` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A13` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A14` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A15` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A16` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A17` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A18` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A19` | `ts/test/production/controller-certificate-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A20` | `ts/test/production/controller-send-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A21` | `ts/test/production/controller-send-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A22` | `ts/test/production/controller-send-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A23` | `ts/test/production/controller-process-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A24` | `ts/test/production/controller-entry-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A25` | `ts/test/production/controller-entry-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A26` | `ts/test/production/controller-entry-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A27` | `ts/test/production/controller-release-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A28` | `ts/test/production/controller-release-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A29` | `ts/test/production/controller-release-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A30` | `ts/test/production/controller-release-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A31` | `ts/test/production/controller-release-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A32` | `ts/test/production/controller-release-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A33` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A34` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A35` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A36` | `ts/test/production/controller-certificate-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A37` | `ts/test/production/controller-certificate-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A38` | `ts/test/production/controller-certificate-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A39` | `ts/test/production/controller-certificate-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A40` | `ts/test/production/controller-fulfillment-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A41` | `ts/test/production/controller-fulfillment-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A42` | `ts/test/production/controller-fulfillment-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A43` | `ts/test/production/controller-fulfillment-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A44` | `ts/test/production/runner-refund-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A45` | `ts/test/production/runner-refund-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A46` | `ts/test/production/runner-refund-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A47` | `ts/test/production/controller-supersession-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A48` | `ts/test/production/controller-supersession-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A49` | `ts/test/production/controller-supersession-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A50` | `ts/test/production/controller-supersession-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A51` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A52` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A53` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A54` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A55` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A56` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A57` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A58` | `ts/test/production/runner-network-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A59` | `ts/test/production/runner-network-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A60` | `ts/test/production/runner-network-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `A61` | `ts/test/production/runner-network-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `B1` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `B2` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `B3` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `B4` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `B5` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `B6` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `B7` | `ts/test/production/controller-preparation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `J3` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `J4` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `J6` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `J7` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `J8` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `J9` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `J10` | `ts/test/production/controller-recovery-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L1` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L2` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L3` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L4` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L5` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L6` | `ts/test/production/controller-delivery-port.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L7` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L8` | `ts/test/production/controller-observation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `L9` | `ts/test/production/controller-delivery-port.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X1` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X2` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X3` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X4` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X5` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X6` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X7` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X8` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X9` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X10` | `ts/test/production/controller-cancellation-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |
| `X11` | `ts/test/production/controller-send-cases.test.ts` | Python comparison retired only after the TypeScript test executes without Python |

## Reconciliation of pre-existing TypeScript occurrences

Fourteen tests now receive mapped coverage credit in their mapped files: `A20`
through `A22` in `controller-send-cases.test.ts`, `A24` through `A26` in
`controller-entry-cases.test.ts`, `A27` through `A31` in
`controller-release-cases.test.ts`, `A23` in `controller-process-cases.test.ts`,
and `B5` and `B6` in `controller-preparation-cases.test.ts`. They exercise the TypeScript controller
and applicable production collaborators without invoking Python. `B5` already
uses separate Node child processes for its guard-crash steps. `A20` includes a
genuinely truncated HTTP transport and uncertain-readback evidence, `A22`
checks per-batch alerts, resume refusal and the no-restore precondition, and
`A29` exercises the legacy rollback guard. `A25` is not reuse: it runs through
separate Python-free attended-runner processes, retains the acknowledged entry
identity across controller-journal loss, a lost accepted entry reply and
restart, and confirms one upstream creation and one recorded send after another
reopen. `A28` and `A31` cross real controller process boundaries: A28 resumes
twice after a lost rollback reply before corrupting the successor digest, and
A31 first inspects the restarted union state before a separate resume process.
`A23` holds a fixture broadcast answer open while a separate process runs status,
refusing as controller busy without state, journal or alert mutation; it then
proves ownership release after normal close and startup failure, kills a process
waiting for that answer, and settles the interrupted attempt uncertain exactly
once across two reopenings. `A21` combines separate Python-free controller processes that stop after the
loopback broadcast, inside the SQLite startup transaction and before the journal
append; journal-down reopening, one alert, one acknowledged uncertainty record,
resume refusal, readback and one total send; and a stale-database restore that
replays a missing batch, restores the acknowledged txid and signed bytes, and
reconciles an outstanding intent without another send. This does not complete
the controller or runner port.

No occurrence may be copied into a mapped file until its missing boundary is
implemented or the case specification is deliberately amended with its model
and executable replacement. A file that invokes Python cannot supply release
evidence even when one test inside it otherwise matches the case.

The file grouping is a review boundary, not permission to weaken a case. A
replacement may move a case to another TypeScript production file only when the
specification, coverage discovery and test name move in the same commit.

## Python-free execution boundary

The mapped controller evidence and the explicit operator-runner send tests are
listed in `ts/test/python-free-manifest.json`. `npm run test:python-free`
executes them in a bubblewrap namespace with a tmpfs root, invalid `PATH` and
no Python executable bind, and writes a JSON artifact recording the exact commit,
files, named cases, outcome and accurate host-network boundary. The commit
is read from the checkout, which must be clean before and after the run; a
CI-provided `GITHUB_SHA` must match it. Otherwise the artifact records
`uncommitted`. Regular CI retains that artifact. Pilot-readiness CI passes it to the coverage checker,
which rejects missing, failing, uncommitted, empty, mismatched or
Python-invoking evidence and requires every structurally credited case to be in
the executed file/case receipt. The manifest must grow as additional mapped
controller cases are implemented; a case is not release-qualified merely
because it is listed, since the executed artifact must belong to the exact
revision under review.
