# TypeScript migration inventory

This inventory records the `workspace_owner` pre-pilot requirement:
first-party pilot runtime, controller, runner, installer, client and remote
recovery helper code must be TypeScript with Python unavailable during pilot
qualification, while retaining the pinned first-party Rust certificate exporter
(`native/export`) and libveritas verifier (`regtest/verifier`) per explicit
`workspace_owner` direction. `ca28ea19ecd91333e0f515103590603ffa1f4f0a` remains
a behavioral reference because its pilot still depended on Python. This document
authorizes no deployment, wallet action, mainnet transaction or opening of
sales. Paid sales remain closed.

## All-TypeScript port status

- **Production case discovery and sandbox manifest (`487/487`)**: Both
  `node ts/tools/case-coverage.ts --check` and `python3 tools/case_coverage.py --check`
  report `499/499` fixed-price MVP cases and `487/487` applicable pilot
  production cases (`without production tests: 0`) across the 85-file
  Python-free manifest (`ts/test/python-free-manifest.json`).
- **Controller, attended runner and host lifecycle**: `ts/src/runner.ts` and
  `ts/src/controller/host-adapters.ts` wire the default production host
  controller (`BoundController` + `RecoveryHostController` + `HttpStorePeer` +
  upstream RPC/HTTP/checkpoint adapters) without test overrides. All first-party
  deployment, client, proxy, fence, recovery helper, VM fixture and replay
  modules (`deploy/native/*.ts`, `deploy/client/*.ts`, `deploy/recovery/*.ts`,
  `deploy/systemd-fixture/*.ts`, `deploy/replay/*.ts`) are TypeScript and
  checked under `ts/tsconfig.json`.
- **Retained references vs pilot qualification**: `.github/workflows/pilot-release.yml`
  runs without Python or first-party shell scripts, executing `ts/tools/build-native-export.ts`,
  `tsc`, the independent TypeScript model suite, the 85-file Python-free
  production manifest, `ts/tools/fetch-bitcoin.ts`, isolated Bitcoin Core 31.2
  regtest qualification (`ts/tools/run-core-regtest.ts --ci`) and
  `node ts/tools/case-coverage.ts --release pilot`. Python baseline suites
  (`tests/`) and non-manifest Python-comparison tests in `ts/test/production/`
  (such as `storage.test.ts` and `controller-cases.test.ts`) remain in
  `.github/workflows/model.yml` as behavioral comparisons per `AGENTS.md`.
- **Remaining external gates before opening sales (paid sales remain closed)**:
  1. Journal-host `O149` sync and 10,000-order replay measurement on the
     intended production recovery filesystem (`docs/RECOVERY-SYNC-MEASUREMENT.md`).
  2. Buyer-gate acceptance in Nacho on mainnet proving automatic certificate
     pickup through public relays, two-name independent control, signed
     records, transfer and clean recovery (`docs/BUYER-GATE.md`,
     `docs/NACHO-TEST.md`; manual file and QR import are dropped for v1).
  3. All four launch demonstrations (buyer control, service sale and refund,
     bounded attended space with ten-conversion review pause, and replacement-host
     recovery followed by issuance) bound to one signed release candidate.
  4. Reviewed commercial settings (`seller.ts` preview/apply plus host-profile
     `riskBudgetSats`, `refundPolicy` and issuance fee bounds) and separate
     `workspace_owner` authorization to open sales.

The target does not require rewriting upstream Bitcoin Core, `spaced`, `subs`,
`subs-prover`, the certificate relay or libveritas cryptography. Those are
external native services or libraries. Node is the TypeScript runtime, not a
first-party implementation language. The requirement covers source and tooling
owned by this repository, including Python, shell, JavaScript and Rust source,
and the commands CI, systemd and operator tooling invoke.

## Pilot readiness review, 2026-12-02

The first revised full run on the local PR25 review branch passed 804/808
TypeScript tests and 355/355 Python tests. The first full 78-file
Python-free run observed 380 of 447 required cases. The gate exited 1
with 67 missing plus the revision requirement. This local run earns
zero release credit. The [branch review](PILOT-BRANCH-REVIEW.md) records
the full-suite failures, seven assertion comparisons, the initial 69 gaps before correcting two test file mappings, and recovery results.

The remaining work includes H12 cross-process ownership, A6 and A10
host and network identity, the attended supersede and rebroadcast paths,
and installed-package and replacement-host qualification. On development storage four of five monitored 8,192-entry restores finished in a minute, compared with one of five at 2,048. Across two probe orders the first ordinary read averaged 1.097–1.129 ms per file sync and `O_NOATIME` averaged 0.318–0.319 ms. The probe and the development containers used different filesystems. Run the
[operator measurement](RECOVERY-SYNC-MEASUREMENT.md) on the journal
host and demonstrate the one-minute restore there before paid sales.

### Previous 373-case receipt

On its first complete run the detached candidate passed 803 of 803
TypeScript tests on Node 24.14.0 in 632.553 seconds. O149 took 59.175
seconds with a separate 15.544-second live guard. Python passed 355 of
355 in 138.254 seconds on its first run. The focused development
failures and corrections are recorded in the branch review.

The 78-file Python-free receipt passed on its first full run in 750.432
seconds. Its 387 file/case pairs cover 373 distinct requirements. All 352
from the previous receipt remain. The development check covers 459 of
459 fixed-price cases. The release gate lists 74 of 447 without eligible
tests and requires the exact commit. The candidate receipt says
`uncommitted`, so release credit is zero.

At that point three earlier peer comparisons remained in priority one (H12, O10, Z7).
Five remained in the attended-sale group (A4, A6, A10, X2, O54). N12 joins
the 43 recovery, supersession and public-network cases. The remaining 22
belong to package and replacement-host qualification. Of the 20
previously classified as test work, 18 now have eligible assertions.
The other two exposed production gaps when cancellation interrupts proving
and when a relay certificate refers to a later root. Exact confirmation by
argument also gave A1, A2 and A5 eligible tests. Each case and its installed
limits are recorded in the [assertion review](PILOT-BRANCH-REVIEW.md#attended-confirmation-and-assertion-review).

The earlier page-size experiment mixed two time windows. Trials 1–8
overlapped other work. Of the seven later trials, 1,024 met one minute
in zero of two, 2,048 in three of three and 8,192 in one of two. An
overlapping run produced the 78.532-second result at 2,048. The operator's next measurement compares filesystem sync
on the intended storage using the identical starting ciphertext. The
candidate still requests 8,192 entries and the installed operation timeout
is 30 seconds. [Every trial](PILOT-BRANCH-REVIEW.md#smaller-journal-pages-on-development-storage) ·
[Operator procedure](RECOVERY-SYNC-MEASUREMENT.md)

### Earlier receipts

In the preceding 76-file round, the first full TypeScript run passed
774 of 780 tests in 693.940 seconds on Node 24.14.0. All four new tests
passed. The full Python suite passed 355 of 355 in 232.825 seconds on its
first run. The suites shared the development machine with the restore
loop and sandbox qualification. O149 took 74.799 seconds.
Two component timeouts accounted for the other five failed names.

On the second full run 779 of 780 TypeScript tests passed in 587.663
seconds. The SSH and helper components passed. O149 again missed the
one-minute bound, completing in 64.855 seconds. The diagnostic restore
loop had ended before this run. The Python repeat passed 355 of 355 in
141.213 seconds. Between full runs, the post-failure diagnostic count
was hardened to use the actual fixture directory after a restore append
and to retain the original error if the count probe itself fails.
The exercised store and backend code was identical in both runs.

The 76-file sandbox run passed on its first attempt in 792.461 seconds.
The manifest and receipt match file for file. Its 366 file/case pairs
contain 352 distinct required cases. The release gate exited 1, listing
95 of 447 without eligible tests and requiring an exact 40-digit commit
revision. The receipt says `uncommitted`, so release credit remains zero.
The development gate covered 459 of 459 fixed-price cases.

In an earlier round the first complete detached candidate passed 773 of 776 tests. The full
suite passed on the second of two runs. O149 took 61.992 seconds and
59.210 seconds respectively against the one-minute limit. The first
candidate Python run failed a regression in the gate itself before the
checker was corrected. Under deliberate load, a later full run passed
772 of 776, with one SSH paging timeout shared by four cases. Both
working trees met O149 in three of five isolated trials. The branch comparison, fixture diagnostics,
ten-case assertion review and porting order are in the
[branch review](PILOT-BRANCH-REVIEW.md).

Paid sales remain closed. The next engineering milestone is an installed
TypeScript package that can issue a second commitment, process an attended
refund and recover on a replacement host with Python unavailable to project
commands. Client compatibility work can proceed alongside the port.

1. Choose the source to review. At audit time the working tree had 86
   modified tracked files and 104 untracked files on `a0bd72e`, 75 commits
   ahead of `main`. Of 11 open pull requests, PR26 was a side branch.
   The historical review deferred PR27–34 from the runtime, including two
   diagnostics changes tracked separately. Select the pilot changes and their
   dependencies before choosing a review branch. PR25, `ca28ea1`, is the
   base under test. The detached
   candidate uses PR30 as test infrastructure. Removing its progress module
   produced TS2307 in the package fixture. PR33 is omitted. Review the 41 untracked
   regtest evidence files for private operational details, personal names and
   credentials before publishing. [Review boundary](RELEASE-UNDER-REVIEW.md)
2. Finish the installed path and its external contracts. Port the
   installer, release signing, checkpointing, recovery helpers, coverage
   checker and remaining qualification tooling. Replace first-party
   JavaScript and shell wrappers used in the pilot payload and qualification path, while retaining pinned Rust `native/export` and `regtest/verifier` per `workspace_owner` direction. Review the pinned U1(b) `subs` patch or
   an equivalent recovery procedure. The upstream submission is an unsent
   draft. The pinned prover lacks duplicate suppression. Qualify how the
   deployed adapter records an ambiguous submission, prevents a repeat and
   verifies a recovered receipt. The supported host also needs ready Core
   and Spaces wallets, explicit prover and relay endpoints and a separate
   off-host recovery store. [U1(b) draft](../regtest/upstream/U1B-SUBMISSION.md)
   · [Prover contract](PROVER-RECOVERY-TASK.md)
3. Obtain a committed CI receipt. The green November 14 CI run covered
   the committed gate. The audit used a modified coverage checker and
   untracked case map, Python-free manifest, execution tool and native
   profile generator. Close the coverage gaps below and run the revised
   workflow from the reviewed commit. Diagnose the intermittent SSH fixture
   failure before relying on repeatable CI receipts. [November 14 CI](https://github.com/technohippi3/subspace-store/actions/runs/43593107482)
4. Qualify one signed package and complete the four launch demonstrations.
   Bind the installed-host, native-package regtest sale/refund and recovery,
   and browser receipts to the same signed inventory. The four demonstrations
   are buyer control with Nacho, a complete service sale and refund, operation
   of one bounded attended space, and fresh-host recovery followed by issuance.
   Exercise the buyer gate's QR and Downloads paths on an identified build.
   Mainnet steps M1–M11 require a concrete plan and separate workspace_owner
   authorization. Check fresh-host recovery from off-host material against
   both adopted timing targets. The workspace_owner sets prices, risk budget
   and fee limits, then separately authorizes opening sales. New quotes pause
   when the tenth distinct order converts. [Candidate acceptance](../deploy/NATIVE-PACKAGE.md#candidate-acceptance-evidence)
   · [Four demonstrations](spec/PAYMENT-SPEC.md#acceptance-gates)
   · [Buyer plan](BUYER-GATE.md) · [Client status](NACHO-COMPATIBILITY-REPORT.md#compatibility-decision)

### Rehearsal and suite evidence

The two-sale regtest exercised a real proof on the second commitment and
verified buyer and relay certificates. After restart and retry, Core recorded
one refund broadcast and mempool acceptance. Refund confirmation still needs
evidence on the candidate. The source manifest describes an uncommitted run.
Eleven of its 140 recorded source-file hashes differed from the audited tree
(the uncommitted local two-sale report and source manifest under
`regtest/evidence/typescript-milestone-011/` were not retained in the
repository).

The operator regtest also used working-tree sources. It restored known
history, reconciled a lost broadcast, preserved a pending refund and
issued another batch. It measured 810.13 seconds on its test history.
Its report records source hashes without a commit revision. Nine of 170
differed from the audited tree. The pilot
targets are under one minute for representative 10,000-order replay and
under four hours from replacement-host setup through chain catch-up and
safe resumption of issuance and refunds (the uncommitted local rehearsal report
under `regtest/evidence/typescript-operator-recovery/report.json` was not
retained in the repository). [Adopted targets](spec/PAYMENT-SPEC.md)

The five completed O149 phase profiles used development container storage.
Page-read file syncs consumed 26.7–42.2 seconds of each restore. All other
work together took 22.4–25.9 seconds. The intended recovery host has no
corresponding measurement. As a proposed operator-gate step, use a separate
fixture installation on the intended host's actual recovery filesystem with
the candidate package, SSH client, helper and service identity. Load a fresh
representative encrypted 10,000-order history. Record the filesystem and mount
options, foreground load, page offsets and counts, file and directory sync
latency, whole-restore time and the separate guard time. Repeat idle and with
ordinary operator workload. Retain partial timings on failure. Report every
trial against the adopted one-minute bound and retain the separate four-hour
host-recovery demonstration. A local operator probe and a checksummed
copy of the exact encrypted development fixture are prepared. Its two
passes time the filesystem component. The operator's host measurement
and the installed end-to-end exercise remain pending.
[Operator procedure](RECOVERY-SYNC-MEASUREMENT.md)
[Read-path proposal and measured phases](PILOT-BRANCH-REVIEW.md#deferred-proposal-for-journal-page-durability)

The Python suite passed 355 tests, development discovery covered 459 of 459
fixed-price cases, and TypeScript type-checking passed. On Node 24.14.0 the
first full suite passed 830 of 834. O146, O148, O181 and O183 shared one SSH
fixture failure. The full log places `transport-unavailable` in a paged
journal read. The fixture passed alone in 24.4 seconds. The same-tree full
rerun passed 834 of 834 in 446.6 seconds. O146 took 35.1 seconds in the
failing run and 25.0 seconds in the rerun. Six more instrumented fixture
runs overlapped a full suite on the detached candidate. Four failed during a
paged journal read. The SSH child returned exit status 255 and `ETIMEDOUT`
after 5.005–5.008 seconds. Two failed on the first page and two on the
second. The two other runs passed. A later diagnostic using a 30-second
page timeout completed a stalled first page in 7.425 seconds, with 7.095
seconds in the remote helper's fsync calls. The original fixture still
uses five seconds. The underlying storage condition and CI failure rate
remain unknown.

O149 passed in both original full runs. Its first measured 10,000-order
restore took 48.947 seconds. The detached candidate exceeded the one-minute
requirement in the diagnostic-load run. On the complete candidate, a
subsequent run without the extra fixture loop measured 61.992 seconds.
That suite passed 773 of 776 tests. A committed-root readback test and N12
reported unavailable HTTP responses and both passed on a focused repeat.
A further full run on the same candidate passed 776 of 776 in 511.9 seconds.
O149 measured 59.210 seconds, 0.790 seconds inside the limit.
The O149 test file includes Python and lacks release credit.

## Behavioral reference

The mixed-language tree at `ca28ea1` remains the reference for sales,
issuance, cancellation, refund, controller and recovery behavior. Its CI result
is evidence for that reference only. It is not a candidate payload. Any future
release freeze must name a successor TypeScript revision and collect fresh
same-payload receipts against it.

## First-party Python runtime

The Python controller in `controller/` is the largest active dependency. It
implements host configuration, `subs` and wallet RPC access, preparation,
proving, checkpointing, entry binding, first send, uncertainty handling,
rebuilds, supersession, publication, certificate tracking, bounded recovery and
journal continuity. The TypeScript controller and attended runner have
regtest evidence for proof, checkpoint, issuance, fulfillment, refund and
known-history recovery as described above. Installed readiness and
reconciliation still select Python components.

The Python attended runner in `runner/` builds the controller, checks network
identity, drives issuance and refunds, delivers certificates, reports recovery
status and provides the operator CLI. The TypeScript runner still needs
qualification through the generated host profile and the signed package.

The Python service in `service/` is the older owner-only storefront. It is not
the selected public-pilot storefront, but it remains first-party runtime source
and a legacy systemd unit still starts `/usr/bin/python3 -m service`.

The Python modules in `deploy/recovery/` implement recovery storage helpers.
They must have TypeScript replacements before Python can be unavailable to
project commands.

## Python installation and host tooling

The native installer and host lifecycle still have active Python source under
`deploy/native/` for assembly, release signing/checks, installation, updates,
controller readiness, `subs` fencing, checkpoint handling,
reconciliation and recovery. Generated systemd units are rendered by
`native/units.ts` and use the pinned Node executable and
`native/service-launch.ts` for service launch. Generated profiles
use `native/subs-start.ts` for `subs` startup but still invoke Python for `subs`
fencing, installer commands and reconciliation. Secret fetching uses
`native/fetch-secrets.ts`, profile generation uses `native/profile.ts`, host
preflight uses `native/host-preflight.ts`, and the installed seller command
wrapper uses `native/seller.ts` with fresh maintenance-role credential
references. The Python profile generator remains as
a differential reference for the migration evidence.

These are runtime dependencies, not merely development conveniences. A system
with Python absent or unavailable must still install, start, recover and operate
the pilot. Porting only the controller and runner therefore cannot satisfy the
requirement.

## Python test, model and fixture tooling

The Python reference model in `model/`, Python tests in `tests/`, case coverage
in `tools/case_coverage.py`, request checking, ledger vectors, private preflight
and timing replay are project tooling. The regtest harness and scenario runners
are also Python and are invoked by shell scripts under `regtest/`.

The migration may temporarily run Python and TypeScript checks side by side to
preserve the behavioral reference. Final pilot qualification must not depend on
those Python commands. Equivalent TypeScript tests, models, vectors, fixtures
and coverage discovery must exist first. CI must invoke the TypeScript versions;
the current workflows invoke Python unittest and Python coverage commands.

## First-party JavaScript and shell tooling

First-party deployment, client, proxy, fence and replay JavaScript modules
(`deploy/native/*.ts`, `deploy/client/*.ts`, `deploy/replay/*.ts`) and their
tests are now TypeScript and type-checked under `ts/tsconfig.json`.

The shell scripts under `regtest/` remain only as local compatibility launchers;
TypeScript entrypoints (`ts/tools/fetch-bitcoin.ts` and
`ts/tools/run-core-regtest.ts`) own Bitcoin Core binary verification, network
namespace isolation and test execution for `npm run test:core`,
`npm run test:core:ci` and `.github/workflows/pilot-release.yml`.

## Project-owned Rust

`native/export/src/main.rs` is project-owned Rust exporter source wrapping
pinned `libveritas` 0.4.4, `spaces_nums` 0.4.2 and `qrcode` 0.14.1 per
`docs/spec/NATIVE-EXPORT.md` (which forbids custom JavaScript Borsh or proof
reconstruction). `regtest/verifier/src/lib.rs`, `regtest/verifier/src/main.rs`
and `regtest/verifier/src/bin/records.rs` are project-owned verifier tooling
over the same pinned `libveritas` crates.

Per explicit `workspace_owner` direction, both pinned Rust crates are retained,
and `ts/tools/build-native-export.ts` builds `native/export` offline against the
SHA-256-pinned `Cargo.lock` with Rust 1.94.1.

## External dependencies retained

Bitcoin Core, `spaced`, `subs`, `subs-prover`, the relay and upstream
libveritas remain external dependencies. The patched `subs` U1(b) capability
is still a release-review dependency. SQLite, systemd, OpenSSH, TLS, QEMU and
CI hosted tools are platform or test infrastructure dependencies. Pinning and
reviewing them remains necessary, but they are not first-party code to rewrite.

## Python-comparison TypeScript evidence

The December 2 audit covered 447 required cases. Its 21-file receipt was
uncommitted. The per-file probe then exercised 46 omitted files. This
table accounts for every required case at that point, before the fixture
and manifest changes.

| Required cases | Evidence at the time of the probe |
| ---: | --- |
| 49 | Passed in the original 21-file receipt. |
| 219 | Passed in 43 individually probed files. |
| 17 | Certificate export cases needed pinned regtest inputs inside the sandbox. |
| 162 | Lacked eligible TypeScript production evidence, including ten indirect Python comparisons. |

Of the original 152 known production gaps, 32 had no named TypeScript
production test (A1, A2, A4–A18 and A47–A61). Another 32 occurred only
in the Python controller driver (B1–B4, B7, J3, J4, J6–J10, L1–L9
and X1–X11). The other 88 had named tests across 16 files invoking Python
or importing its comparison fixture. The probe identified ten more cases
behind two scenario helpers. Together these made 162.

Adding the 43 passing files produced one successful 64-file receipt.
At that point the gate listed exactly 27 eligible cases absent from the
receipt. They were J1, J2, J5, N7–N13, O160–O174, O178 and O179. The checker
had counted the first ten because discovery missed the indirect Python
invocation. It now recognizes those comparison drivers. Their original
tests remain in the full suite. Separate TypeScript tests retain nine
case IDs. The tenth exercises the store's supersession refusal and runs
without the N12 label until it drives the attended supersede command.

The certificate suite now includes SHA-256-pinned initial and later
regtest messages under `ts/test`, with the corresponding anchors and
verification records. The runner copies the built exporter and its
artifact manifest into the scratch directory using the existing bubblewrap
mounts; per `workspace_owner` direction, the pinned Rust exporter is retained.

The 67-file manifest passed in one run on the detached PR25 candidate with
PR30 test infrastructure. Its uncommitted receipt contains 295 distinct
case IDs. The repeat with pinned O141 inputs passed in 411.682 seconds
with the same 295 cases. After withdrawing the N12 label, the 67-file
receipt passed in 378.511 seconds with 294 cases. The gate reported 447
required, 153 without an eligible production test and no reviewed revision.
The first 75-file run stopped at C10’s external fixture path. After using
the identical pinned message, the 75-file manifest passed on the second
of two runs, in 422.122 seconds. It contains 348 distinct cases and
leaves 99 required cases without eligible tests. H12, O10 and Z7 retain
the Python peer comparisons. The receipt remains uncommitted and earns
zero release credit.

A release receipt must cover the required file and case pairs on the
reviewed 40-hex-digit revision. The pilot workflow supplies and checks
`GITHUB_SHA` in CI. [Case map](spec/TYPESCRIPT-CASE-MAP.md) ·
[Manifest](../ts/test/python-free-manifest.json) ·
[Readiness workflow](../.github/workflows/pilot-release.yml)

The helper rule matches three known import names. The sandbox run and
observed file/case pairs enforce Python-free execution for the paths
exercised. The earlier December 2 receipt had one host-side Python
preparation step for O141. The updated O141 test reads pinned reference
bytes, runs the TypeScript generator and checks the outputs inside the
namespace. The host still stages the native exporter and its build manifest.

The runner uses a bubblewrap tmpfs root, an invalid `PATH` and explicit
executable mounts. Its `--share-net` flag shares the host network namespace.
CI retains the JSON receipt containing the revision, file list, observed
passing case IDs, exit status, duration and execution boundary.

## First porting task

The first implementation task is the TypeScript controller and attended-runner
send/recovery core, not the installer. Its boundary is the behavior currently
split across `controller/issuance.py`, `controller/core.py`,
`controller/rebuild.py`, `controller/bound_recovery.py`,
`runner/cli.py` and their journal/store adapters.

The task passes only when all of the following are true:

1. The TypeScript controller can freeze, stage, prove, checkpoint, issue,
   watch, rebuild and reconcile a batch through the same store and native
   service boundaries as the Python reference.
2. A lost entry-arm response, a lost post-arm acknowledgment, a restart before
   broadcast, a broadcast timeout, an HTTP error without a transaction id and
   an answer without a transaction id can never cause a second `/broadcast`.
3. The post-arm acknowledgment distinction is explicit: an immediate uncertain
   record and an `issuing` batch held until reopen or reconciliation are both
   represented, and neither is treated as no-effect evidence.
4. Prover submission has durable ownership semantics. A lost push response or
   restart cannot silently repeat or strand provider work without an operator
   visible uncertain state and reconciliation path.
5. The TypeScript attended runner exposes the operator commands needed for
   status, issuance, refund, certificate delivery, pause/resume and recovery
   without importing or executing Python.
6. Parity vectors derived from the frozen Python reference pass for unchanged
   behavior, and every intentional safety difference is named in the
   specification with its own production test.
7. The production tests execute with Python unavailable to the test command.
   The isolated regtest sale demonstrates one send only across injected
   acknowledgment loss and process restart.

This first task does not port the installer, coverage tooling, fixtures,
certificate exporter or verifier. Those remain blocking migration tasks before
any release freeze. Prover recovery is a separate blocking task defined in
[PROVER-RECOVERY-TASK.md](PROVER-RECOVERY-TASK.md); the send/recovery core must
not absorb or hide that provider-ownership work.

## Migration gate

A new release freeze may be proposed only after installation, sale, refund and
replacement-host recovery pass on isolated regtest with Python unavailable to
project commands. Apart from the retained pinned Rust `native/export` and
`regtest/verifier` wrappers authorized by the `workspace_owner`, every
first-party implementation and tool used to build, install, operate or qualify
the pilot must use TypeScript. For any retained historical reference, document how the release and qualification paths
exclude it. The signed artifact must be produced from that successor revision. Receipts from
`ca28ea1`, `c63e96b` or the later dormant-journal research head do not carry
forward.
