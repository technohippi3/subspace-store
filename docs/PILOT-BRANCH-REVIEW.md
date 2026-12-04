# Pilot branch review, 2026-12-02

The first full run on the revised local candidate passed 804 of 808 TypeScript
tests on Node 24.14.0. The first Python run passed 355 of 355 in 212.663
seconds. The TypeScript check and 459-case development check passed. The
full suite and sandbox shared the development machine. O146, O148, O181
and O183 shared one SSH fixture read at offset 5,120 that timed out
after 5.006 s. The same SSH fixture passed its separate rerun in 32.759 s. O149 restored in 58.041 s. Its separate live guard took
21.694 s. The preceding
baseline commit passed 796 of 803 TypeScript tests here and 355 of 355
Python tests on its first run. In that baseline run the unnamed mined
shortfall test recorded a transaction lookup connection reset after 9 ms.
O146, O148, O181 and O183 shared a first-page SSH timeout at 5.006 s.
O147's separate helper pagination test hit its subprocess deadline of
30 s. The O149 restore took 61.204 s with a separate 18.267 s guard.

The first complete sandbox receipt covered 380 of 447 requirements in
924.386 s across 78 files. The receipt matches the manifest in
order and retains every previous case. New cases are A4, L6, L9, O10, O54, X2, Z7.
The first pilot gate listed 69 missing. Its case map assigned L6 and L9
to a different file. Pointing those two rows to the file that exercised
the shipped commands and rerunning the gate on the same receipt gave
67 missing. All 13 checker unit tests passed. The gate exited 1 and the local receipt reports
`uncommitted`. Release credit remains zero. The first focused command
run passed 7/7, including the A1 regression. The reference capture and
pinned Z7 replay each passed their first focused test.

The local branch `review/pilot-pr25` starts at PR25 (`ca28ea1`) and
retains the PR30 package-fixture dependency. Commit `d6f4322` preserves
the previous reviewable state. The available checkout could establish one
historical snapshot across the preceding rounds. The branch excludes the
41 unreviewed regtest evidence files and the deferred release document.
The original source branch remains at `a0bd72e`.

The round changed the issue CLI and configuration, controller preparation
and release adapters, fulfillment checks, test peers and existing regtest
callers, and the recovery measurement tool and procedure. The seven new
assertion comparisons appear below. The Z7 SQLite backup has SHA-256
`c0b29759da75833bb01c58125c8ddb8558370d99dfa41c7ea9ad8f605aac9a69`.
The release checker, sandbox manifest and runner, runtime page size,
helper and installed timeout retain their previous contents.

## Alternating page-size comparison on development storage

Ten trials qualified in alternating order. Each used a fresh recovery container,
the same pinned Node and helper, and one common encrypted starting history
for this series. The recorded production hashes were identical within each setting. Across settings only the page-limit source differed in the disposable copy.
A process monitor sampled for other test jobs during setup, restore and the
live guard. Each included trial had zero observed competing-test samples.
The observation rules and alternating order were applied without looking at
the restore time. Ordinary workstation background activity was possible.

| Pair | 2,048 total (s) | Longest page request (s) | 8,192 total (s) | Longest page request (s) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 66.978 | 3.640 | 47.630 | 7.252 |
| 2 | 65.769 | 10.196 | 52.570 | 12.149 |
| 3 | 69.583 | 11.533 | 48.489 | 7.104 |
| 4 | 53.765 | 2.774 | 61.443 | 19.431 |
| 5 | 66.439 | 7.248 | 47.120 | 7.094 |

Restore total ends at the acknowledged application receipt. The live guard
runs separately. Page requests include client startup, SSH, transfer and
decode. At 2,048, 1/5 met the one-minute target. At 8,192, 4/5 met
it. Across 23 attempts, 11 overlapped other tests and two quiet attempts occurred outside the required alternating order. The local trial ledger gives every total, longest
page request, SSH time and selection reason. Trial 17 at 2,048 hit the
180-second outer harness deadline under load. It produced no partial page
trace, so the failing operation is unknown. The earlier confirmed 30.020 s
journal-read timeout remains a separate observation. The runtime default is
8,192. Repeat the selected setting and the complete restore on the intended
journal host before treating either timing or durability as qualified.

### Access-time comparison on the development filesystem

Each order starts with a newly copied, flushed set of the original pinned
24,004 ciphertext files. Each mode has its own scratch copy. The probe
timed file and directory syncs separately. The table gives mean elapsed
milliseconds per file sync. Ordinary directory access applies in both modes.
The two accepted probes had no detected competing test workload.

| First mode in the run | File-open mode | First pass (ms/sync) | Warm pass (ms/sync) |
| --- | --- | ---: | ---: |
| normal-first | normal | 1.097 | 0.326 |
| normal-first | O_NOATIME | 0.319 | 0.316 |
| noatime-first | O_NOATIME | 0.318 | 0.317 |
| noatime-first | normal | 1.129 | 0.320 |

Scratch filesystem type was `ext4`, with mount options `rw,nosuid,nodev,relatime` and superblock options `rw,errors=remount-ro,stripe=<redacted>`. The raw receipts include per-page and directory sync timings. The probe scratch and the Docker data root have different filesystem device IDs on this machine. These figures cannot be substituted for the helper timings inside the restore container. On this ext4 mount ordinary first reads cost about 1.1 ms per file sync. Suppressing access-time updates brought first reads to about 0.32 ms in both orders. Warm reads also cost about 0.32 ms. Repeat this comparison on the journal host alongside the full restore before selecting a mount or durability change.

### Helper reads without access-time updates

The recovery helper now opens every object it owns with `O_NOATIME`. That
covers journal entries and heads, blobs, snapshots and the readback after
each write. It still syncs every object and, for journal pages, the
directory before it returns their bytes. Only the access-time update is
skipped, which was what made each first-read sync write metadata. An object
owned by another user falls back to an ordinary open and is refused by the
existing ownership check.

These are development results from eight interleaved O149 runs in the
restore container on Node 24.14.0, alternating the two helpers with no
other test workload. Totals exclude the separate live guard, which took
12.4–12.9 seconds in every run.

| Helper | Restore totals (s) | Under one minute | First full read, mean (s) |
| --- | --- | ---: | ---: |
| Ordinary open | 60.755, 62.970, 58.347, 57.461 | 2 of 4 | 33.0 |
| `O_NOATIME` | 40.427, 47.329, 53.667, 43.276 | 4 of 4 | 18.6 |

The second full read, run by the restore receipt's acknowledgment guard,
took 9.1–11.9 seconds in both groups. Local replay took about 11 seconds
and other SSH requests about 4.7 seconds. In two `O_NOATIME` runs the first
read still took 19.8 and 26.9 seconds, against about 9 seconds warm. That
remaining first-read cost is not yet explained. The one-minute restore and
the read-sync measurement still need the real journal host.

## Previous 373-case candidate

The first complete candidate TypeScript run passed 803 of 803 tests
on Node 24.14.0 in 632.553 seconds. It used the ordinary 8,192-entry
setting. O149 completed in 59.175 seconds against the 60-second limit,
with a separate live guard of 15.544 seconds. The first full Python run
passed 355 of 355 in 138.254 seconds. Only four of the fifteen dedicated
page-size trials met one minute. Recovery is the first operational gate.

The first full 78-file sandbox run passed in 750.432 seconds and matched
the manifest in order. Its 387 passing file/case pairs cover 373 distinct
requirements, up 21. The release gate exited 1 with 74 of 447 missing
and a separate requirement for the exact 40-digit commit. The receipt
says `uncommitted`. No case has release credit. The final development
check covered 459 of 459 fixed-price cases and the candidate type-check
passed.

The first focused issuance run passed 10 of 11 and exposed the X2
checkpoint refusal. Initial type-checking on the source tree also caught
an unsupported Promise helper and nullable refund transaction IDs. The
first checkpoint and delivery run passed 9 of 10. O45 expected a command
error for the wrong recipient. The controller returns a negative result
for each member, which the corrected test now checks alongside the
absence of callbacks and downloads. The three attended flag tests passed
on the second of two focused runs after correcting their expected refusal
wording and the receipt inspection that precedes broadcast. The first
development gate rejected 11 declarations written with unparenthesized
callback parameters. The tests now use its recognized unconditional
callback spelling.

At the end of that round the source checkout was at `a0bd72e` and the detached PR25 candidate was at `ca28ea1` with the PR30 fixture support. Both indexes were empty.
The local disposition covers all 235 paths across the two checkouts
(227 on the source tree). The local branch decision followed this round.

## Scope of the 373-case round

Fourteen source, test and documentation paths changed in the working
trees. The manifest adds two test files. Three existing case files add
or strengthen assertions. Three new fixture modules provide the local
sale, a controller subprocess and deterministic stops at real effect
boundaries. The native HTTP test peer records the delegate at broadcast,
can wait at a request, and applies fixture responses before translating
missing roots and transactions into HTTP 404. The remaining paths are
the TypeScript filesystem probe, its operator procedure and the two
review documents. The recovery helper, pilot runtime, release checker
and sandbox runner retained their preceding-round contents. Local
receipts and the ciphertext transfer archive are under ignored evidence.

## Smaller journal pages on development storage

In the preceding round trials 1–8 fell in the mixed-load development
window. Trials 9–15 followed the sandbox run. Among those later trials,
2,048 completed in 57.944, 56.730 and 59.169 seconds, all below one
minute. At 8,192 the two results were 59.944 and 62.953 seconds. At
1,024 both exceeded 70 seconds. The 78.532-second result at 2,048
belongs to the earlier window. Neither window provided an independently
monitored idle host. The best 2,048 margin was 3.270 seconds.

Each row is a fresh app database and recovery container on development
storage. The starting history has 24,002 records for 10,000 orders. A
restore reads the history, appends its recovery record, then reads it back.
The harness changed the page constant only in a disposable source copy.
The recorded runtime hashes differ only at that file. All trials used the
same helper, 8 MiB byte cap, 30-second operation timeout and live guard.
Times below are local log creation to completion, including fixture setup
and guard. The focused boundary log spans 17:00:31–17:01:03, Python spans
17:13:30–17:15:49 and the sandbox spans 17:13:30–17:26:00. The sync probe
spans 17:18:16–17:19:37. The windows identify recorded overlap, with no
per-second competing-workload telemetry for that round.
The full candidate suite began after all fifteen measured restores.
A diagnostic driver was interrupted after trial 3 had written its receipt.
The driver resumed at trial 4 with the same initial history and fixture key.

The client clock includes process and response handling. The SSH clock
covers the subprocess carrying the page. The offset belongs to the
slowest client read. On several smaller-page trials the append took longer
than any read. Restore wall time excludes setup and the subsequent live
guard. All durations are in seconds.

### Earlier mixed-load window

| Trial | Local fixture interval | Page entries | Longest client request (s) | Slowest client read (s) | Read offset | Longest answered SSH page (s) | Restore wall (s) | Outcome |
| ---: | --- | ---: | --- | ---: | ---: | ---: | ---: | --- |
| 1 | 16:55:01–16:58:24 | 1,024 | journal-read 5.243 | 5.243 | 0 | 5.107 | 71.115 | completed over 60 s |
| 2 | 16:58:24–17:01:10 | 2,048 | journal-read 9.486 | 9.486 | 0 | 9.233 | 69.849 | completed over 60 s |
| 3 | 17:01:10–17:03:30 | 8,192 | journal-read 27.606 | 27.606 | 0 | 27.171 | 69.124 | completed over 60 s |
| 4 | 17:11:46–17:14:33 | 2,048 | journal-read 10.332 | 10.332 | 20,480 | 10.151 | 78.532 | completed over 60 s |
| 5 | 17:14:34–17:17:20 | 8,192 | journal-read 20.947 | 20.947 | 16,177 | 19.985 | 75.045 | completed over 60 s |
| 6 | 17:17:20–17:20:22 | 1,024 | journal-read 5.386 | 5.386 | 1,024 | 5.211 | 86.045 | completed over 60 s |
| 7 | 17:20:22–17:22:55 | 8,192 | journal-read 16.036 | 16.036 | 16,177 | 15.069 | 77.658 | completed over 60 s |
| 8 | 17:22:55–17:26:03 | 1,024 | journal-append 3.611 | 2.524 | 23,552 | 1.440 | 69.163 | completed over 60 s |

### After the preceding sandbox run

| Trial | Local fixture interval | Page entries | Longest client request (s) | Slowest client read (s) | Read offset | Longest answered SSH page (s) | Restore wall (s) | Outcome |
| ---: | --- | ---: | --- | ---: | ---: | ---: | ---: | --- |
| 9 | 17:26:03–17:28:33 | 2,048 | journal-append 3.630 | 2.999 | 22,528 | 1.972 | 57.944 | completed within 60 s |
| 10 | 17:28:33–17:30:43 | 8,192 | journal-read 14.809 | 14.809 | 16,177 | 13.949 | 59.944 | completed within 60 s |
| 11 | 17:30:43–17:33:10 | 2,048 | journal-append 3.597 | 2.896 | 22,528 | 2.082 | 56.730 | completed within 60 s |
| 12 | 17:33:10–17:36:01 | 1,024 | journal-append 3.758 | 2.539 | 23,552 | 1.201 | 70.897 | completed over 60 s |
| 13 | 17:36:01–17:38:31 | 2,048 | journal-append 3.706 | 3.097 | 22,528 | 2.165 | 59.169 | completed within 60 s |
| 14 | 17:38:31–17:41:20 | 1,024 | journal-read 5.996 | 5.996 | 17,408 | 5.854 | 79.869 | completed over 60 s |
| 15 | 17:41:20–17:43:47 | 8,192 | journal-read 20.282 | 20.282 | 7,985 | 19.844 | 62.953 | completed over 60 s |

Measure 2,048 alongside the installed 8,192 on the intended recovery
filesystem first. The smaller setting reduced the worst observed request
while retaining a chance of meeting the wall-time target. All five
1,024-entry runs exceeded a minute. Use the host measurements and a
complete installed replay before choosing a runtime setting. The read
durability design and production constant remain under review.

The no-network TypeScript probe stages and replays only the checksummed
synthetic ciphertext in fresh scratch. A development smoke test at
1,024 during the sandbox run recorded 26.982 s of file sync on the first pass and 7.550 s on
the second. It read all 24,002 files in each pass. Overlapping input
and scratch and a truncated fixture were refused. Intended host
measurements belong to the operator and remain outstanding.
[Filesystem procedure](RECOVERY-SYNC-MEASUREMENT.md) ·
[Probe](../deploy/replay/measure-read-sync.mts)

## Previous full-suite and receipt runs

In the preceding 76-file round, the first full TypeScript run passed
774 of 780 tests in 693.940 seconds on Node 24.14.0. All four new tests
passed. The full Python suite passed 355 of 355 in 232.825 seconds on its
first run. The suites shared the development machine with the restore
loop and sandbox qualification. O146 and O148 reported the same five-second
OpenSSH fixture timeout after offset 5,120. O147, O181 and O183 reported
the same 30-second helper-test timeout reading the first 8,192 entries.
O149 completed in 74.799 seconds and missed the 60-second bound. These
are three recorded failure outcomes across six named tests. The older
75-file round had run neither full suite.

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

## Earlier candidate runs

The first complete detached-candidate run passed 773 of 776 tests. The
10,000-order restore (O149) took 61.992 seconds against a limit of less
than 60. A committed-root readback test reported that the recording
native service was unavailable. N12 reported that the registry was
unavailable. Both HTTP tests passed on a focused repeat. The complete suite
passed on the second of two runs, 776 of 776. O149 took 59.210 seconds,
a margin of 0.790 seconds. An earlier diagnostic-load run on the
incomplete overlay passed 765 of 766 and also missed O149. The 48.947-second
reference measurement was from a full-suite run on the dirty `a0bd72e`
tree. Test counts differ because the full tree includes deferred tests.

On the instrumented candidate the full suite ran once under deliberate
fixture load. It passed 772 of 776 in 553.226 seconds. O149 and both
HTTP tests passed. The shared OpenSSH run read five pages and timed out
on page six, failing O146, O148, O181 and O183 together.

The coverage checker's own unit test also failed during the work. The first
candidate Python run passed 354 of 355. A gate rule under development
rejected a genuinely TypeScript test because of its filename. After the
rule and regression test were corrected, all 355 passed. These were
different versions of the checker.

The previous 75-file sandbox receipt covered 348 of 447 cases. Correcting N12
first left 294, then 54 TypeScript-only cases were enrolled. The branch
decision still belongs to the workspace_owner and paid sales stay closed.

The workspace_owner confirmed on 2026-12-02 that all first-party pilot
runtime and tools must use TypeScript. The original adoption date is
unknown. The source branch and opening of paid sales are separate decisions.
[Decision history](spec/PAYMENT-SPEC.md#subsequent-pilot-implementation-decision)

## O149 alone on the two working trees

Each entry is the restore wall time in seconds from a fresh replay receipt.
The limit remains strictly under 60 seconds. Node 24.14.0 ran the single
named package test ten times in sequence on the same host. Pair order
alternated. Each invocation used a fresh store and encrypted SSH history.
The figures exclude packaging, history generation and the post-restore
guard. During these ten measurements no other audit suite or stress loop
ran. Across a three-second sample before each invocation, the host CPU
reported 87.1–98.4% idle plus I/O wait. This was a shared machine.

| Pair | First tree | Detached candidate at `ca28ea1` | Full tree at `a0bd72e` | Candidate minus full |
| ---: | --- | ---: | ---: | ---: |
| 1 | Candidate | 53.719 | 54.155 | −0.436 |
| 2 | Full | 60.087 | 60.011 | +0.076 |
| 3 | Candidate | 59.860 | 56.889 | +2.971 |
| 4 | Full | 61.673 | 61.063 | +0.610 |
| 5 | Candidate | 47.013 | 47.688 | −0.675 |

Each tree met the target three times and missed on pairs 2 and 4. The
candidate mean was 56.470 seconds and the full-tree mean was 55.961.
Their medians were 59.860 and 56.889. Comparing within each pair, the
median difference was 0.076 seconds and the mean difference was 0.509.
The sign changed between pairs and both trees moved together by about
14 seconds from pair 4 to pair 5. This sample does not establish a
repeatable regression attributable to a deferred commit.

The read-only source comparison found identical replay scripts, dependency
lock, application fixture, recovery client and remote helper. All common
TS runtime files were byte-identical. The full tree also contains five
journal-envelope modules. PR33 changes the package VM transport, while
O149's ReplayHost overrides native startup and uses the OpenSSH container.
The separate five-second SSH component test never supplies O149's replay
client. O149 sets its own operation timeout to 30 seconds.

A separate full-tree replay traced the first-party Node modules actually
loaded by the restore process and its SSH client children. All 48 distinct
modules matched both working trees byte for byte. Eight supporting files
also matched, including the Python replay and recovery helper, Dockerfile,
host fixture and dependency lock. None of the seven deferred commits
touches any of these 56 paths. The instrumented restore took 48.424
seconds while a sandbox job also ran. It is recorded separately from
the ten isolated timing samples.

## O149 restore phase measurements

The candidate ran the replay entry point on Node 24.14.0. Each attempt had
a fresh database, freshly generated 24,002-entry history, encrypted SSH
transport, and the original under-60-second acceptance check. The
sandbox receipt and SSH diagnostic loop finished before these sequential
trials started. As in the paired comparison, this was a shared host.

In this profiling round the replay harness recorded the synchronous SSH subprocess time for each
journal page, other SSH requests, client-side authenticated decryption,
journal and application decoding and validation, and SQLite statement
writes and transaction or checkpoint calls. SQL preparation, queries,
process startup, encoding and other unmeasured work remain in the residual.
The totals stop at the first restore receipt. The later guard is separate.
For these diagnostic runs a private copy of the real remote helper also
timed its lock, directory scan, object reads and file syncs. Its results
sit inside the SSH time. The package helper and durability calls were
left intact. The O149 harness pre-syncs every copied journal object
before starting the clock. The smaller SSH component fixture starts
reading immediately after copying and changing ownership.

All times in the table are seconds. Page fsync is a subset of SSH pages.
Residual is wall time minus the five independently measured columns.

| Attempt | Restore wall | SSH pages | Other SSH | Decrypt | Validate | SQLite writes | Residual | Page fsync |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 55.726 | 38.094 | 5.250 | 0.365 | 7.553 | 0.503 | 3.960 | 33.309 |
| 2 | 52.599 | 32.922 | 5.400 | 0.396 | 8.634 | 0.601 | 4.644 | 26.678 |
| 3 | 74.617 to error | — | — | — | — | — | — | — |
| 4 | 67.026 | 47.347 | 5.509 | 0.433 | 8.247 | 0.605 | 4.885 | 42.230 |
| 5 | 63.347 | 44.358 | 5.239 | 0.416 | 8.028 | 0.753 | 4.553 | 38.777 |
| 6, replacement | 58.647 | 40.224 | 5.103 | 0.353 | 7.577 | 1.478 | 3.911 | 33.025 |

Two of the original five attempts met the target. Attempt 3 stopped
during a journal read in storage open, before it produced a restore
receipt. Its failure record retained no offset or phase totals, so its
cause is open. For subsequent attempts the harness retained completed
phase totals and the failed command’s offset and elapsed time on a caught
restore error. The replacement supplied the fifth complete profile.

The slowest and fastest completed restores differed by 14.427 seconds.
SSH page time differed by 14.424 seconds. Remote fsync across all pages
increased by 15.552 seconds, partly offset by other work. In attempt 4,
the first 7,985-entry page spent 21.720 of its 22.801 seconds in helper
fsync. On that same page in attempt 2, those figures were 5.904 and
7.427 seconds. Attempt 5 was slow on its second 8,192-entry page, with
18.671 of 19.556 seconds in fsync. Both slow completions show the same
kind of wait as the small SSH fixture. The bulk copy's first read is
one place it occurs. It also occurs on later reads. Decryption and
database writes accounted for 0.037 and 0.004 seconds respectively
of the slowest-minus-fastest difference.

The older ten paired trials have no phase timings. Their spread cannot
be attributed retrospectively. Neither tree has demonstrated repeatable
one-minute restoration on this machine.

## What changed in the measuring tools last round

| File | Changes and purpose |
| --- | --- |
| `tools/case_coverage.py` | Added a pattern for a static `from` import of `./controller-case-scenarios.mjs`, `./issuance-deficit-scenarios.mjs` or `./controller-case-fixture.mjs`. Discovery classifies such named cases as Python-controller evidence. Receipt validation rejects a listed test importing one of these drivers or one of the explicit Python-controller test files. The existing direct-Python checks remain. This fixes the ten cases the original discovery misclassified. The rule recognizes these names in source text and does not traverse an import graph. |
| `tests/test_case_coverage.py` | Extended the existing Python-comparison test with an otherwise valid receipt containing a named J1 wrapper that imports a scenario driver. It checks both the missing-production-case and Python-invoking-file diagnostics. The existing positive control gives a TypeScript-only J1 test the same filename as the real refund wrapper. The first implementation classified that filename itself as Python and returned exit 1 where the control expected 0. The corrected rule inspects the import. |
| `ts/tools/run-python-free-tests.ts` | For the certificate export test, copy the host-built `release/subspace-certificate-tools` and `native-artifact.json` into the scratch directory before sandbox entry. Added the filesystem copy operation, conditional staging and a setup disclosure in the receipt. The test validates the executable against its build manifest. The existing mounts and networking configuration were retained. The separate host-side Python reference rendering for O141 predated this change. |
| `ts/test/python-free-manifest.json` | Retained the original 21 entries in order, appended the 43 individually passing files, then appended `certificate-export.test.ts`, `refund-journal-port.test.ts` and `issuance-deficit-port.test.ts` after unblocking their tests. No entries were removed. The first combined receipt had 268 distinct required IDs. The 67-file receipt had 295, with all eligible file/case pairs present. At that point 152 of 447 lacked eligible tests. Neither receipt names a reviewed commit. |

The 43 additions are named below in their manifest order. Each basename is
under `ts/test/production/` and has the suffix `.test.ts`.

`certificate-export-host`, `checkout-refunds`, `checkout`, `controller-port-issuance`,
`controller-port-restart`, `controller-preparation-pending`,
`controller-rebuild-release`, `core`, `entry-recovery`, `entry-release`,
`excess-deadlines`, `excess-fee`, `funding-cases`, `maintenance-reconcile`,
`maintenance`, `network-runtime`, `obligations`, `operator-http`, `payment-cases`,
`pilot-history-cases`, `reconciliation-crash`, `reconciliation`, `recovery-cases`,
`recovery-process`, `recovery-twin`, `recovery`, `refund-core`, `refund-estimate`,
`refund-exclusivity-core`, `refund-families`, `refund-sender-core`, `refund-sending`,
`refunds`, `registry-entry`, `restore-stage`, `sales-safety`, `sales`,
`seller-http-cli`, `seller-launcher`, `seller`, `startup-pause`, `supersession-core`,
`systemd-credential`.

The preceding round’s local file-disposition index covered all 204 modified or untracked
source and evidence paths reported by Git in the original working tree.
It identifies 12 paths changed in candidate preparation, six in that
diagnostic round, six in both rounds and 180 inherited from the opening
checkout. The historical snapshot of 190 paths and the original ten-row
supplement are also retained. Ignored local execution logs are inventoried
by checksum separately.

The last round also extended `controller-preparation-native.ts` for the
new deficit tests. The recording publish endpoint marks requested committed
handles final after issuance and reports the published and remaining counts.
A recording relay lookup returns the published handle's script, sovereign
zone, root, fixture height and synthetic proof digest. The existing
readback test exercises commit and handle enumeration. Its historical stack
ends at the helper's generic error mapping. There is no historical path,
status or per-request duration in that log. N12's 8.503 seconds and the
readback test's 21.967 seconds are whole-test durations.

## Two intermittent HTTP failures

Both tests passed on their first instrumented repetition and on all 59
subsequent repetitions, each wholly inside a run of the full candidate
suite. Both also passed within that suite. Request time was measured from
Undici request creation to body completion or transport error.

| Case | Requests in 60 repetitions | Longest observed request | Result |
| --- | ---: | --- | --- |
| Full committed-root readback | 9,540 | `POST /operator/pending`, 617 ms. The longest `/spaces/` request was `POST /spaces/@space/commit`, 125 ms. | 9,180 HTTP 200 and 360 expected absent-handle 404 responses |
| N12 | 7,260 | `POST /operator/issuance-entries/lookup`, 4,229 ms | 7,140 HTTP 200 and 120 expected absent-handle 404 responses |

None of the 16,800 measured requests had a transport error or HTTP 5xx.
The failing native assertion originally expected the committed-member
validation error and got the helper's generic `unavailable` instead.
That helper used to collapse unsuccessful responses, transport failures
and decoding failures into one message. It now carries method, path,
time, HTTP status if received and error class while preserving the same
10-second timeout. Both tests have optional per-request tracing.

The historical N12 message came from the registry transport's generic
catch. An ordinary non-200 registry response has a different message.
The entire failed test took less than the default 30-second request
timeout. The original logs therefore cannot identify a failed endpoint
or its elapsed time in either case. The successful slow requests above
are measurements of the repeats. Neither historical cause is established.

## OpenSSH component fixture

The fixture has a five-second per-operation timeout. The installed profile
uses 30 seconds. The first isolated attempt completed ten pages, the
second timed out and the third completed all ten. All six attempts during
the candidate suite failed. Five timed out on the first generated page.
Attempt 3 stopped earlier, in the Python comparison client's journal read
while exercising the concurrent append. That attempt has no generated-page
timing or low-level SSH error in its log.

| Condition and attempt | Page durations in order (milliseconds) |
| --- | --- |
| Isolated 1 | 1155, 1147, 1101, 1135, 1158, 1158, 1139, 1143, 1137, 902 |
| Isolated 2 | 5006, timed out on page 1 |
| Isolated 3 | 1148, 1151, 1138, 1141, 1151, 1710, 1112, 1150, 1137, 958 |
| Loaded 1 | 5005, timed out on page 1 |
| Loaded 2 | 5008, timed out on page 1 |
| Loaded 3 | Stopped before generated paging |
| Loaded 4 | 5011, timed out on page 1 |
| Loaded 5 | 5008, timed out on page 1 |
| Loaded 6 | 5006, timed out on page 1 |
| Within the full suite | 1192, 1229, 1177, 1190, 1278, then 5007 on page 6 (timed out) |

Pages 1–9 each hold 1,024 entries and page 10 holds 784. In all seven
page timeouts, the SSH child exited 255 with `ETIMEDOUT`, with no signal
reported. Its only stderr was a warning about the fixture account's home
directory. The isolated timeout shows that competing tests are not
required. The logs identify which deadline expired. They do not isolate
the slower operation inside the remote helper. The earlier loaded
sample timed out in four of six attempts.

The earlier proposal to increase the fixture timeout is withdrawn. The
checked-in component fixture still sets five seconds. A disposable copy
used 30 seconds only for its generated page reads, allowing a stalled read
to complete. The installed setting and both one-minute acceptance bounds
are unchanged.

### First page after bulk copy

Only the diagnostic copy of the generated-page client used a 30-second
timeout. It measured each real OpenSSH request and wrapped the existing
helper calls inside the container. The ordinary 67-file sandbox job ran
during these attempts. The first four copies completed the first 1,024
entries in 1.283, 1.303, 1.451 and 1.319 seconds. On the fifth attempt,
page one took 7.425 seconds and the fixture went on to pass. There were
also intermediate delays. In attempt 2, pages five and six took 4.777
and 4.388 seconds, including 4.393 and 4.027 seconds of helper fsync.

| First page on attempt 5 | Milliseconds |
| --- | ---: |
| End to end, including client-side decoding | 7,425 |
| SSH child | 7,405 |
| Helper, including flushing the response | 7,192 |
| Lock acquisition | 0.006 |
| Directory scan, ordering and sequence checks | 14.4 |
| Reading the ciphertext objects, including their file syncs | 7,093 |
| All helper file and directory fsync calls combined | 7,095 |
| Local authenticated decryption | 7.5 |

The measurements nest. The file-sync total includes work inside object
reads, the installation marker and the directory sync. On the first four
pages at offset zero, helper fsync totaled 922, 1,007, 1,091 and 987 ms.
The extra wait on attempt 5 was in the durability calls. The helper
receives ciphertext. The fixture encrypted the 9,999 additional records
locally before copying them, taking 177.1 ms of encryption time on the
stalled trial. The remote helper performs no application-level encryption on a read.
OpenSSH transport encryption is included in the SSH wall time.
These measurements do not identify the kernel, filesystem or device
condition that made fsync slower.

## O141 and the receipt boundary

In the earlier 67-file receipt the host ran `render-profile-fixture.py`
before bubblewrap started. Python generated the expected values for O141.
The new test reads a pinned copy of those reference bytes, runs the
TypeScript generator in the namespace and checks filenames, bytes, modes,
refusal outputs and exit status. The fixture includes 19 inputs, 35 output
files across five successful profiles, and the reference outcomes of all
14 invalid inputs. The SHA-256 of the complete fixture is
`fc325deb832f3b13e91551af852cecf491aec1badd7d6a16a0c69942bbd653d4`.
The reference renderer remains available for deliberate offline regeneration.

The revised candidate type-check passed, all 13 coverage-tool unit tests
passed, and the development gate found 459 of 459 fixed-price cases.
O141 passed on its first sandbox run. The full 67-file sandbox receipt
then passed on its first run in 411.682 seconds. Its 308 file/case pairs
cover 295 distinct cases, identical to the earlier receipt. The release
gate exited 1 with the same output as before. Of 447 required production
cases, 152 lack an eligible test. The receipt revision is `uncommitted`,
and the gate requires the exact 40-digit commit revision. No eligible case
was absent from the receipt. Release credit remains zero.

The executable-file check for the three known comparison helpers is an
early diagnostic. For the exercised code paths, enforcement comes from
running the named tests in bubblewrap with no Python executable available
and checking successful file/case pairs in the receipt. All files in a run
share scratch storage. Each file gets a fresh namespace, with host networking.
The host still supplies the built native exporter for the certificate tests.
That Rust implementation is a separate first-party port.

## Assertion review for the ten ported cases

The reference scenarios are JavaScript assertions around the TypeScript
store and, where called, a Python controller or runner. J1 performs the
store restore directly. Its reference file also runs J2 and J5 through
the Python runner. The ports use real store and controller code with local
recording wallet, chain, native and relay peers.

| Case | Reference assertion | TypeScript port assertion | Difference to review |
| --- | --- | --- | --- |
| J1 | Fresh database restored from the journal. Recovery is unready, reports one built family, retains ID, signed txid and 10,000-sat reservation, observes that txid and sends nothing. | Checks each of those properties after reopening against a new database. | Same store-recovery boundary. Both use a recording sender. |
| J2 | Journal outage leaves an unacknowledged reservation with zero builds. Runner refuses broadcast. Restoring acknowledgment permits one send and returns no raw transaction or PSBT. | Checks phase, acknowledgment, build and send counts. Both the runner transport and seller process refuse. On retry, the same family ID returns the reviewed txid, with no raw or PSBT fields. | The initial refusal is specifically a non-current reviewed txid in the TS transport. The CLI reports a generic refusal. |
| J5 | Journal goes down after signing. The unacknowledged built family cannot send through the runner or direct store call. After recovery there is one build and one send. | Injects the same post-build outage and exercises the transport, seller process and store directly. Verifies the counts. | No reference assertion omitted. |
| N7 | Lost broadcast answer and removed payment leave the order issuing, the batch uncertain, a 10,000-sat deficit and reserve, and one send. Cancellation, both refund kinds, another quote, resume and rollback are refused. | Uses a lost reply after the native broadcast, checks the on-disk native txid and all the above refusals, reserve and states. Also counts commits, rollbacks and batches. | The port reads controller state from the local database. The reference uses its status command. |
| N8 | Dropping payment to two confirmations while mined raises the full deficit, blocks cancellation/refunds, preserves the original mined root and both members, with one batch, one commit, one send and zero rollbacks. | Drives a mined observation through the controller before and after the payment change and checks each invariant. | The rollback count comes from the recording release adapter. |
| N9 | A fulfilled order loses payment. Delivery and reserve survive, the full deficit is reported, cancellation and refunds fail, and the native commitment is never rolled back. | Publishes and confirms both members, compares the actual fulfillment record before and after the loss, checks the reserve, refusals and effect counts. | Both use recorded certificate and relay facts. Neither is phone ownership evidence. |
| N10 | A returned payment at two confirmations leaves the deficit. At three it clears, the order stays fulfilled and retains 10,000 sats. | Removes and restores the same payment, checks the alert and reserve, then verifies the three-confirmation transition. | No reference assertion omitted. |
| N11 | Recording the full merchant loss clears the reason. Loss of 10,000 is visible both immediately and after reopening, with fulfillment preserved. | Checks the operator-reported amount and the cleared reason before closing. Checks amount, fulfillment and reason again after reopening. | The previous port omitted the immediate amount assertion. This audit restored it. |
| N12 | After a mined shortfall the controller refuses rollback, freeze and the attended runner's supersede command. The order stays issuing, the sole batch stays mined, with one commit, one send and zero rollbacks. | Checks the controller rollback/freeze refusals and the same state and counts. Calls the store supersession API directly with a claimed conflict and checks that the current mined observation rejects it. | The port bypasses the attended supersede command and its proof construction. The store assertions run as an unnamed regression. Restore the N12 label only when it exercises the TypeScript attended command and its proof construction. |
| N13 | After an 8,000-sat loss, two later tips add no duplicate alerts. Losing the other 2,000 raises only the new deficit, keeps fulfillment and reserve, and retains the booked 8,000 loss. | Checks the split, both alert amounts, newest alert kind, suppression over two tips, recorded loss, status and reserve. | The port introduces split coins before first observation. The reference replaces the original coin before issuance. |

[Reference refund scenarios](../ts/test/production/controller-case-scenarios.mjs)
· [Reference deficit scenarios](../ts/test/production/issuance-deficit-scenarios.mjs)
· [Refund port](../ts/test/production/refund-journal-port.test.ts)
· [Deficit port](../ts/test/production/issuance-deficit-port.test.ts)

## Original implementation order for the 152 missing cases

The original gate listed 32 controller/attended cases without named TS production
tests, 32 driven only by `controller-cases.test.ts`, and 88 in 16 other
files that invoke Python or use its comparison fixture. The counts below
are unique required case IDs. They leave the existing comparisons in place.

| Priority and boundary | No named TS test (32) | Python controller only (32) | Other Python-invoking files (88) | Total |
| --- | --- | --- | --- | ---: |
| 1. Establish the store, browser, storage and refund baseline | — | — | C1–C12, H12, Z1–Z9, O9–O11, O28–O33, O36–O43, O46–O52, O55–O65 | 57 |
| 2. Qualify the ordinary attended sale and the pre-send boundary | A1, A2, A4–A8, A10 | B1–B4, B7, X1–X6, X8, X9, X11 | O15, O17, O34, O35, O44, O45, O53, O54 | 30 |
| 3. Close recovery, supersession and public-network authority | A9, A11–A18, A47–A61 | J3, J4, J6–J10, L1–L9, X7, X10 | O76 | 43 |
| 4. Qualify the installed package and replacement host | — | — | O127, O128, O140, O142–O144, O146–O150, O154–O159, O180–O184 | 22 |

1. Start with the TS store and browser routes, ledger, registry and refund
   handlers. Extract the successful TS assertions into Python-free files.
   Preserve reference and model comparisons in the ordinary suite. Exercise
   the actual seller command for attended refunds and the real storage engine
   for journal cases. The existing named definitions are a starting point.
2. Exercise the shipped issue/refund commands, checkpoint stop/start,
   native commitment readback, publication and the cancel/issue race. Use
   two real processes where restart or exclusivity is the subject. The TS
   controller already has freeze, preparation, issue, known-unsent release,
   watch, certification, publish and fulfillment paths. Finish the selected
   operator configuration and cross-peer network checks wherever the
   command does not yet enforce the spec. A real peer mismatch must
   prevent the operation before a send can occur.
3. Production work is needed on the attended confirmed-conflict supersession
   and reversal path (A47–A50, X7/X10, L4/L5 and O76), and on attended
   rebroadcast of the exact journaled bytes and ancestors (A11/A15, L7/L8).
   The store's supersession method and the recovery reader for already
   superseded entries do not provide those commands. Test the existing TS
   journal restore, bounded native attach, reconciliation and maintenance
   logic for A9, A12–A18 and A51–A57, including interrupted recovery and
   unknown ownership. Finish the network-bound attended/offline command
   configuration for A58–A61. Missing upstream attach capability and
   ambiguous prover submissions must continue to withhold progress.
4. Port first-party helpers still on the installed and qualification path,
   including release signing and verification, install/update/fence and
   rollback, encrypted recovery helper/client, checkpoint and replay
   tooling, and the current Rust exporter. O154–O159 span store and remote
   recovery and can start with priority 3. Verify O149 on the actual
   10,000-order path and exercise the complete replacement-host target.
   A signed package and independent off-host material are needed for
   operational acceptance. The Python coverage checker itself also needs
   a TS replacement before an all-TypeScript qualification pipeline.

[Controller case map](spec/TYPESCRIPT-CASE-MAP.md) ·
[Recovery contract](spec/RECONCILIATION.md) ·
[Network guards](spec/NETWORK-READINESS.md) ·
[Supersession](spec/SUPERSESSION.md)

## N12 correction

The 295-case figure above describes the earlier receipts. After the
attended-command review, the 67-file sandbox rerun passed in 378.511
seconds and observed 294 distinct cases. The gate exited 1, identified
153 of 447 as missing eligible tests, including N12, and required the
exact commit revision. The store-level supersession assertions still ran.
N12 belongs with the attended supersession work in priority 3.

## Priority-one assertion classification

The 57 IDs were reviewed before enrollment. Fifty-four have complete
TypeScript assertions and setup. Three depend on a live Python peer.
This counts whole case IDs, including all definitions of a repeated ID.

| IDs | Count | Source of observations and expected results |
| --- | ---: | --- |
| C1–C12 | 12 | HTTP requests to the TypeScript buyer service, literal redirects, headers, amounts and expected HTML, and TypeScript store, chain and recovery fixtures. All C11 and C12 definitions use these peers. |
| O9, O11 | 2 | TypeScript registry, operator and buyer routes, literal status and response shapes, and deliberate SQLite record corruption. |
| O28–O33 | 6 | The TypeScript store arms the entry. The fixture supplies explicit heights, roots, revisions and hashes. Tests observe refusals, idempotence and restart state. |
| O36–O43 | 8 | The TypeScript certificate fixture supplies local message bytes and chain observations. Assertions compare cache contents, permissions, readiness and HTTP responses, including both definitions each of O36 and O37. |
| O46–O52 | 7 | The same TypeScript binding and certificate fixtures drive delivery, incident, restart and refusal assertions. |
| O55–O60 | 6 | TypeScript runtime configuration, recording Core RPC responses, actual HTTP listeners and a Node child process. The expected statuses and RPC effects are set locally. |
| O61–O65 | 5 | TypeScript HTTP routes, fault proxy and recording refund sender. Assertions use build/send counts, actual transaction identity and explicit amounts. O66 is a separate Python comparison. |
| Z1–Z6, Z8, Z9 | 8 | Real SQLite and file journal, literal state, injected filesystem failures and Node child-process crashes. All three Z2 definitions use these boundaries. |
| O10 | 1 | The Python runner/controller supplies the inspection and send results. It must refuse both journal outages. |
| Z7 | 1 | Python opens the live store, verifies its journal position and uses SQLite backup. The subsequent TypeScript recovery compares the restored record and head. |
| H12 | 1 | The ownership test requires Python and TypeScript to contend for the same lock in both directions. The second TypeScript-only interruption test remains with it until the full case is represented. |

All 66 definitions initially matched their original bodies after separation.
In the first combined 75-file run C10 then failed because its regtest
evidence path was outside the sandbox. Its browser suite, the 68th file,
passed 16 of 17 tests and the runner stopped. The corrected C10 uses
the existing in-sandbox copy of the same 226,511 bytes and asserts its
SHA-256. Its prior assertions remain. The other 65 definitions retain
byte-identical bodies. Five files now import their shared TypeScript
credential directly. Three mixed files had their independent assertions
separated. The three peer-dependent cases retain their original assertions and IDs in
the ordinary suite. O10 and H12 need an executable peer for behavior that
depends on live sequencing or lock ownership. A pinned snapshot can
represent the Z7 data boundary if its provenance and values are verified.

The eight enrolled files passed their focused run. They contributed 54
new required IDs and also exercised K10, which was already represented.
The 75-file sandbox manifest passed on the second of two runs, in 422.122
seconds. Its 362 file/case pairs contain 348 distinct cases. The gate
exited 1 with 99 of 447 missing eligible tests and the uncommitted
revision complaint. Every eligible case appeared in the receipt. Release
credit remains zero. The 99 consist of the three peer-dependent cases,
30 in priority 2, 44 in priority 3 including N12, and 22 in priority 4.

All seven tests in the three retained comparison files passed in the
ordinary Node environment. The first expanded type-check rejected the
aggregate tracing subscription type. Subscribing directly to its start
and end events passed the type-check. The failure-retention regression
passed, and a controlled missing configuration retained the failed
operation, offset and elapsed time. The ordinary package entry point
also emitted the phase receipt with its original remote helper. That
restore took 63.959 seconds during sandbox qualification and failed the
one-minute target. It is separate from the isolated diagnostic series.

## Changes since the 75-file receipt

The previous round added diagnostic-channel tracing around the production
decode functions in `ts/src/application/records.ts` and
`ts/src/storage/codec.ts`. Both paths belong to pilot runtime. The corrected
local index records that classification. Removing the wrappers restored both
files byte for byte to their respective HEAD versions in both checkouts.
The replay harness still times SSH requests, authenticated decryption and
SQLite writes. Current receipts include decoding and validation in the
remaining wall time. The five historical validation profiles remain available.

The 75-file round ran the type-check, development gate, sandbox and focused
peer tests. It did not run the ordinary full TypeScript or Python suite.
This round adds four named tests, exposes the existing buyer tokens in the
preparation fixture, and adds the cancellation file to the sandbox manifest.
The first focused run passed all four tests. The initial type-check
caught a store error type escaping the recording broadcast adapter. After
the test treated failed observation as a fixture failure, type-checking
passed. The gate checker and sandbox runner are unchanged. On a failed journal read
the replay harness retains the requested limit, offset and elapsed time.
For a failed response it can reconstruct the expected remote page count from
the fixture files' actual lengths and the helper's byte cap. No response was
delivered in that case. The reconstruction measures neither helper progress
nor individual syscalls before the failure.

### Journal-read reproduction

The loop stopped at its first failed journal read. Each launch used the
detached candidate, a fresh development recovery container, the packaged
helper and a 30-second operation timeout. Suite and sandbox work overlapped
the later attempts. The replay and SSH deadlines were unchanged.

| Attempt | Restore outcome |
| ---: | --- |
| 1 | Completed in 71.918 s and missed the 60 s target. |
| 2 | The fixture's separate 30 s Docker copy timed out during setup. The restore never started. |
| 3 | Completed in 49.002 s. |
| 4 | Storage open failed after 62.505 s with `operation=journal-read code=unavailable`. |

On attempt 4, the first two remote pages returned 7,985 entries in 11.549 s
and 8,192 entries in 19.212 s of SSH time. The third request had offset
16,177 and limit 8,192. The unchanged fixture contained the remaining
7,825 entries for that page. The parent command failed after 30.020 s.
The store received no entries from the third request. The receipt establishes the
failed operation and its elapsed time at the deadline. It cannot identify
the syscall in progress, or establish that the earlier attempt 3 in the
phase table failed on the same page. This mixed-workload loop measures no
field failure rate.

## Sync budget from the five completed phase profiles

The following counts are derived from the helper implementation and observed requests on a fresh fixture without retries. At 8,192, the two full scans returned 24,002 and 24,003 records. An
append readback returned one more. Each scan also read and synced one
lookahead object before applying the byte cap. That makes 48,008 file
syncs across eight journal-read calls, each of which also syncs its
directory. That accounts for 48,016 journal object and directory syncs.
The helper also calls its durable publication routine for its installation ID on every request. The
fresh container's first marker publication syncs three times, and seven
exact retries sync four times each. The timed page phase therefore
contains 48,047 syncs. Four blob gets (six each) and one new append
(seven) bring the remote helper total to 48,078 before the live guard.
Those additional 31 syncs are in the measured remainder. At 2,048, barring byte-cap lookahead, the 48,006
returned files still need a sync each. Smaller pages change round trips
and directory syncs while preserving that work.

Subtracting page-sync time from each restore wall gave remainders of
22.417, 25.921, 24.796, 24.570 and 25.622 seconds. Holding those costs
fixed leaves 34.079–37.583 seconds for page sync. Dividing by 48,047
gives a strict mean below 0.709–0.782 ms per page-path sync, depending
on the run. About 0.71 ms is the tightest measured budget. File and
directory syncs have different costs, and this budget is conditional on
the observed non-sync work.

## Deferred proposal for journal page durability

When this proposal is reopened, compare the durable-marker scheme with
the auditor’s unreviewed suggestion of one filesystem-wide sync per page.
Assess whether it flushes the relevant objects and namespace, how delayed
write errors are attributed, effects on unrelated writers on the same
filesystem, and whether partial writes, gaps and unacknowledged appends
still fail closed after a crash. A filesystem-wide flush can change the
cost of each operation. Neither alternative has acceptance evidence.
Measure smaller pages and sync on the intended filesystem before considering a durability change.

In the five completed O149 profiles on development container storage, file
syncs during page reads took 26.7–42.2 seconds per restore, or 51–63% of wall
time. Subtracting that time leaves 22.4–25.9 seconds for everything else,
including validation and database writes. This accounts for the observed
spread on this machine. Attempt 3 has no page-level evidence. Its error
and attempt 4's 22.8-second page make a read deadline plausible for attempt 3.
The intended recovery host has yet to be measured.

O147 requires immutable retries, fsync, readback and fail-closed recovery
of a lost acknowledgment. The backend contract explicitly requires durable
remote publication for a read, head or exact retry acknowledgment. A read
can be the first successful acknowledgment of a file whose link became
visible before the parent directory sync succeeded. The protocol lock
serializes access but cannot prove that an earlier request finished.
[O147](spec/NATIVE-PACKAGE.md) · [Recovery backend contract](spec/RECOVERY-BACKEND.md)

The writer syncs temporary bytes before linking, removes the temporary
name, syncs the directory and rereads the exact bytes. An existing-name
retry must compare the bytes. A page reader scans for a contiguous stream,
opens each object without following links, checks owner, mode, link count,
type and size, reads and syncs the file, then syncs the stream directory.
It may read one extra object to find the page's byte limit. Installation
binding has its own publication and readback. Repeated reads therefore pay
for the same inodes even after a successfully acknowledged append.
[Journal operations](../deploy/recovery/helper.py) · [Object storage](../deploy/recovery/storage.py)

A proposed rule would permit an ordinary page read to omit per-object
syncs for an immutable prefix whose durable publication is independently
provable after restart. One possible design records a per-installation,
per-stream committed position and prefix digest under the existing lock.
Publish that record durably only after all covered files and namespace
changes have synced and their bytes have been read back. Specify atomic
replacement, parent-directory sync, provenance and crash recovery of the
record itself. A visible new record after a failed directory sync needs
its own durability proof. Each page reports the head as well as its entries.
Even for a certified page, the helper must establish durability of the
reported head or refuse the operation.

For a missing, stale, interrupted or untrusted marker, including imported
history, retain the current sync-and-readback path or refuse. Verify live
bytes, digests, lineage, stable head, identity, permissions and page bounds
on every read. Retain fail-closed behavior for an inaccessible remote,
and keep exact retry, first append, chunks and snapshot publication on
their existing durability path. Only a separately established durable
namespace can justify omitting a directory sync. A seller-side cache or
a directory listing cannot establish this. This proposal requires review
of the specification and custody assumptions before any implementation.

The governing regressions include the helper's failed-fsync retry,
post-link failure at read/head, gaps and conflicts, unsafe objects,
8,192-entry boundary and unsynced snapshot descriptor tests. The client
suite covers lost acknowledgment, ciphertext authentication and chunk
descriptor ordering. Add crash tests before and after each commit-marker
sync, including visible but unacknowledged markers, forged/foreign markers,
uncertified tails, exact retries and imported history. Drive O147 and O148
on the packaged host and repeat O149 including its separate live guard.
A shorter restore alone cannot qualify a durability change.
[Helper tests](../deploy/recovery/test_helper.py) · [Client tests](../deploy/client/test-client.mjs)

## Earlier priority-two case disposition

This classification is for the named production scenarios. As in their
reference tests, native RPCs, chain facts and verifier responses can be
recorded. The controller, store, journal, operator process when required,
and the effects the scenario attributes to them must be real. A restart
crosses an operating-system process boundary. Installed live adapters and
the signed-package demonstration are additional launch work.
[Case boundaries](spec/TYPESCRIPT-CASE-MAP.md) · [Pilot equivalents](spec/PILOT-SPEC.md)

| Cases | Work for the named scenario |
| --- | --- |
| A7, A8 | Tests. Drive the configured checkpoint via a real controller process. Exercise live, HTTP 503 and nonresponsive subs, failed restart, and stop/copy/start ordering with exact manifest contents. The local checkpoint port implements these steps. |
| B1, B2, B4 | Tests. Change payment or binding after checkpoint and exercise the existing known-unsent release, surviving successor and retained reserve. For B2 test the pilot's explicit rejection of unsupported proof inputs. For B4 reopen in a fresh process before the new checks. |
| B3, B7 | Tests. Observe both journaled members at first send. For B7 supply a settled delegate change after freeze and match the new outpoint in the intent and commitment. The prerequisite is an observed change of delegate. |
| X1, X2, X3 | Tests. Cancel before freeze, during proving and in competition with entry. X1 covers batch exclusion. X2 adds the actual cancellation refund and paid successor. X3 covers both serialized outcomes and their race. |
| X4, X5, X6, X11 | Tests. Exercise a lost answer, days of negative readback, a mined reorg, and death on both sides of dispatch. Assert cancellation refusal and send counts. X11 additionally needs journaled uncertainty, refused resume and adoption only on positive readback. The controller exposes readback and restart behavior for recorded native facts. |
| X8, X9 | Tests. Complete real store fulfillment before attempting cancellation. For excess, broadcast through the refund flow and verify the original price reserve and cancellation lock. |
| O15, O17 | Tests. For O15 lose replies before and after forwarding and restart the process. For O17 drive closure, rollback and the paid successor, and exercise the whole-host reconciliation refusal. |
| O34, O35 | Tests. Drive controller watch and the real store client across mining, finality, root loss, reorg, reply loss and process death. Check revisions, alerts, locks and the sole send. |
| O44, O45 | Tests. Drive certificate verification through the controller and listener with recorded verifier facts. Cover lost replies, process death, later roots, changed chain, dependent status and wrong recipient. |
| O53, O54 | Tests. Drive publication and confirmation through the shipped publisher/client on fresh processes. Check the actual fulfilled orders, one publication and one send on retry, and each specified waiting/refusal outcome. |
| A1, A2, A4, A5 | Earlier assessment, superseded below. Production work for full interactive reference parity. Exact flag refusal and confirmation exist. The reference also supplies a response at the interactive prompt, both wrong and correct. The TypeScript parsers handle arguments only. The shipped controller issue command also lacks the explicit fee input accepted by the development runner seam. Keep the concrete reviewed transaction requirement for refunds. Drive both input paths before retiring the comparisons. |
| A6, A10 | Production work. Complete the attended host configuration and capability/wallet/relay binding. Bind both financial commands to fresh identity checks across Core, spaced, store and both subs endpoints before effects. The profile renderer, startup preflight and recovery-only network checks cover parts of this contract. |

The previous review classified 24 of the 30 cases as test work at the recording
boundary and six as operator-facing work. Four of the 24 gained
tests in that round. B3 observes the journaled states inside the first native
broadcast call. X1 freezes after a real cancellation. X4 attempts both
cancellation and resume after a lost answer. O15 checks the intermediate
store state on both sides of reply loss and restarts twice. The Python
comparisons are retained.

At the 373-case review the normal controller composition omitted both the live
release/rollback ports and ordinary uncertain-broadcast readback. The next
round wired the native release and rollback ports. Installed uncertain-send
readback and recovery still need separate qualification.
[Controller composition](../ts/src/controller.ts) · [Controller kernel](../ts/src/controller/issuance.ts)
· [Host recovery](../ts/src/runtime/controller-recovery.ts)

## Attended confirmation and assertion review

The specification says “For a commitment that is the batch id, and for a
refund the refund group id, typed at the prompt or given as `--confirm`.”
It allows either input. On 2026-12-02 the workspace_owner answered the question about which
interface to use with “as you see fit idk”, delegating the choice. The pilot uses the exact ID as an explicit argument. A1, A2 and A5
therefore exercise the shipped parsers, including the reviewed refund
transaction. Their Python prompt transcripts are outside the chosen pilot
interface. A4 now requires an explicit bounded fee on the shipped issue
command. A6 and A10 retain the host and network binding work. [Attended commands](spec/PAYMENT-SPEC.md#checkout-and-the-attended-runner)

Draft pilot-specification text for review: “For an attended pilot send,
the operator must supply the exact object ID as `--confirm`. Missing or
inexact confirmation refuses before the effect. The command does not
prompt for input.” This draft has not been applied. A11 explicitly names
the prompt for resume and rebroadcast. Review its pilot equivalent before
crediting A11. [Attended reference cases](spec/PAYMENT-SPEC.md#checkout-and-the-attended-runner)

The table compares executable assertions. Real store below means a local
TypeScript store, its durable state and, where called, its HTTP listener.
The native service, chain, verifier, relay and refund sender use recording
peers. The local filesystem journal does not qualify the installed SSH
journal. New enrollment requires an assertion row and an installed
boundary for each case. Existing Python comparisons are retained.

| Case | Reference assertion | TypeScript assertion | Installed wiring or behavior still open |
| --- | --- | --- | --- |
| B3 | Two paid members enter issuing, the intent names the delegate and one send is attempted. | At the first broadcast callback, both store records and their journaled states are issuing. The acknowledged intent names the expected delegate. The controller records one attempt and one send. | In-process native send. The signed package must spend the real delegate. |
| X1 | Both the Python model and the Python-backed freeze scenario select only the other buyer after cancellation. The latter checks zero sends. Neither asserts a refund. | Cancels the first buyer through the store, freezes, checks the remaining ID, cancelled state and zero sends. | In-process freeze. The refund belongs to X2. |
| X4 | A lost commitment answer leaves uncertainty, rejects cancel and resume, and sends once. The model also rejects local rollback. | Checks the uncertain batch in the database after losing the answer. Cancel, resume and rollback refuse. Exactly one send reaches the recording port. | In-process controller, recorded broadcast and file journal. |
| O15 | A lost entry answer on either side of store commit preserves the same entry key across two restarts. One create and one send succeed. | Drops each answer, checks converted or issuing at the fault, a journaled key, two new controller processes, the same key, one creation and one send. | Test runner composition with a seeded checkpoint and recording native send. |
| A7 | Healthy, HTTP 503 and silent subs after stop forbid copying. An absent service that never restarts permits the copy, then refuses acknowledgment. All leave the batch proved. | Runs the shipped continuation, probes a real listener or refused connection, inspects copied files and control calls, and checks the database in all four cases. | Configured local control processes exercise sequencing. Actual unit stop, process ownership and restart require installation. |
| A8 | Stop, copy, start and checkpoint in this order. The copy includes subs state, and subs answers afterwards. | At start-command entry, reads the published manifest, verifies the state-file hash and observes the still-proved database. Checks copied bytes, stop/start, healthy HTTP and checkpoint acknowledgment. | Local control commands and recording subs data. Requires a snapshot of installed subs data and its units. |
| B1 | Depth loss after checkpoint rebuilds without the affected buyer, retaining the price and issuance reason. The paid child sends once. | Drops one depth to two, verifies release, reserve, exclusions and zero parent sends, then prepares and issues the surviving child in fresh processes. | Known-unsent release and native rollback use a recording port. |
| B2 | The pilot equivalent rejects unsupported quota configuration, reused recipient and proof fields, then rechecks the cancelled binding and keeps only the survivor. | Checks all three refusals, unaltered order count, the paid successor and no parent send. | Release uses the test composition. A real native rollback and package admission remain. |
| B4 | Reopening a checkpoint before a payment loses depth triggers a fresh check, survivor and retained reserve. | Exits the preparation process, changes funding, reopens for issue and checks rebuilt state, child membership, reserve and no send. | Fixture supplies release. The separate host reconstruction in the model remains a recovery-gate exercise. |
| B7 | The settled delegate changes after freeze. The reference records the new delegate in both the broadcast and journaled intent. | Changes the native peer's delegate after checkpoint. Its broadcast records the consumed outpoint. Checks it against the database and journal. | No native transaction is constructed or mined by this peer. |
| X2 | A cancellation while proving rebuilds the known-unsent parent around the other paid buyer, leaves the original refundable and sends nothing. | Cancels while the proof request is blocked. Shipped continuation checkpoints the frozen binding. Issue rechecks eligibility, rolls back once and journals a successor containing only the paid buyer. The cancellation refund broadcasts once. No commitment is sent. | The controller uses its native HTTP adapter. Native rollback, refund wallet and proof completion have recording peers. Requires installed native services and a mined refund. |
| X3 | Cancel-first excludes the cancelled buyer. Issue-first locks them. A concurrent attempt ends in one of these two consistent states. | Runs both serial orders and the concurrent race through the real store, checks the buyer state, send count and survivor when cancellation wins. | Recorded release and native send. |
| X5 | Days of absent mempool evidence fail to adopt. The uncertain batch remains locked and cannot be cancelled. | Advances the recorded clock and tip, supplies negative readback and checks refusal, uncertain state and one original send. | Ordinary CLI readback and live mempool/wallet observations remain open. |
| X6 | A mined transaction is reorged out. Watch returns to broadcast and cancellation stays locked. | Reopens watch against mined then absent chain facts, verifies both phases, cancel refusal and one send. | Production watch method uses a recording chain in a test command. |
| X8 | Publish and confirm a verified delivery before refusing buyer cancellation. Publish only once. | The shipped issue, certify, publish and per-order fulfillment commands reach fulfilled for both buyers. Cancel refuses. Checks one publication and one send. | Verifier, signer and relay are recorded. Buyer device acceptance remains open. |
| X9 | An issuing buyer can refund 3,000 excess on a 13,000 payment without releasing the 10,000 price or allowing cancellation. | Prepares and broadcasts the excess through the store and asserts exact charge, one refund send, retained reserve, cancel refusal and one issuance send. | Recorded refund wallet. The attended seller command is separately exercised by A5. |
| X11 | Death before or after network dispatch produces journaled uncertainty. Refuse cancel and resume. Only positive bound readback adopts, with zero or one original sends. | Terminates the shipped issue process on both sides of the native callback. Fresh processes check local/journal state, refusals, send counts and adoption. | Readback uses a test-composed native port. A real wallet and delegate lookup remain open. |
| O17 | Payment loss after a lost entry reply closes and rolls back once, retains reserve, rebuilds the paid child and refuses whole-host restore through the ordinary controller. | Checks real store closure, one recorded rollback, the excluded order, price, surviving child and one child send. Running-store ownership refuses offline reconciliation. | The refusal exercises store ownership. The Python controller's host-restore entry point has no direct TS equivalent. Live rollback and offline package recovery remain. |
| O34 | Five observations cross mining, finality, anchor/root loss and reorg. Alert twice, keep both orders issuing, send once. | Fresh watch processes check all five phases against the store, two finality-loss alerts and both buyer locks. | Test command calls production watch. Core, spaced and anchor reads are recorded. |
| O35 | Drop an observation reply before/after commit, or die after acknowledgment. A fresh observation returns final with one send. | Faults the HTTP report or exits the child. Two subsequent observations converge, with the same original transaction and one send. | Test-composed watch, recorded chain. |
| O44 | Drop either certificate reply, die after acknowledgment, or verify a later covered root. On retry both certificates are verified, delivered and available. | Real certify subprocesses exercise all four cases. Checks both result IDs and verdicts, ready orders, downloadable bytes and one send. | The native message, verifier and root inclusion service are recording peers. |
| O45 | Chain change during verification, wrong recipient, dependent zone, verifier exit and malformed boolean must leave both downloads unavailable. | Supplies each fact through the native listener. Checks command refusal or per-member rejection, zero certificate callbacks, neither download and one send. | Actual verifier process, certificate bytes and chain continuity need installed qualification. |
| O53 | Recover lost fulfillment replies and process death on either side of local delivery recording. No outstanding orders and exactly one publish and send. | Uses shipped publish and fulfill in new processes. Retries all four faults, checks both real store orders fulfilled and an empty outstanding list. | Recording publication and relay lookup. The installed relay and buyer wallet remain open. |
| O54 | Temporary publication, a later immature root, invalid verifier evidence or chain change cannot fulfill. | Drives the shipped fulfill command for temporary publication, an included immature root, absent or wrong-height inclusion, wrong recipient, dependent zone, verifier error, malformed verdict and a changed tip. No callback occurs. Both orders stay ready. Only the included immature root reports waiting. | Local HTTP peers supply chain inclusion and verifier facts. Installed verifier, real relay and chain continuity remain to demonstrate. |
| A1 | Missing/inexact confirmation and a batch still at proved are refused without effects. | Shipped issue rejects missing, wrong, empty and whitespace-prefixed flags as well as an explicitly confirmed proved batch. No entry or send. | File-defined configuration and recording peers. Prompt transcript outside the selected interface. |
| A2 | Missing or wrong group confirmation gives zero store calls. | Shipped seller rejects missing, wrong and case-changed group flags with the correct reviewed txid. Checks zero HTTP requests and zero sends. | Fixture runtime and token. Installed launcher and credential provisioning remain. |
| A5 | Exact group confirmation calls broadcast once. | Shipped seller reads the reviewed receipt, posts one broadcast for that group and returns the exact reviewed txid. Checks one wallet send. | Recording wallet, runtime and token. The package demonstration still needs a refund confirmed by Core. |
| A4 | The exact confirmed checkpointed batch issues once at the operator's explicit fee. | The shipped command rejects missing, duplicated, malformed, fractional and out-of-range inputs, wrong confirmation, bad bounds and cross-space operation before entry or send. A valid request records 3 sat/vB in the batch and reaches native broadcast once at 3. | Recording native wallet. Generated installed configuration and fee selection on an actual transaction need package qualification. |
| L6 | Original commitment at final depth with only 138 blocks of anchor coverage holds readiness, publication and fulfillment without pausing. At 144 readiness succeeds. | Drives shipped certify, publish and fulfill against the same bound order. Reads the issuing state, pause and alerts, zero publications, rejected fulfillment and final ready state after advancing the anchor. | Recording chain and verifier. Requires real anchor and installed certificate verification. |
| L9 | A later relay root at depth 149 waits. At 150, inadequate anchor coverage still waits. Once final, covered and sovereign, delivery completes without a pause. | Holds coverage, depth and sovereignty in turn, checking the ready order and zero callbacks each time. The mature sovereign result fulfills once, with one publication and one commitment send. | The actual relay, native verifier and chain index need package and device qualification. |
| O10 | Python inspects the store, refuses a send with either journal down, retains the issuing status and sends once after recovery. | Reads the converted binding, loses an entry reply and observes journaled issuing. Disables the controller and store journals independently. The shipped issue command makes zero attempts in either outage, then sends once for the same entry key. | File controller journal, real store and HTTP. Installed off-host SSH failures and wallet effects remain. |
| Z7 | A live Python SQLite backup preserves the first acknowledged price. Recovery reads the later journal entry and restores the newer price. | Opens the exact reference backup, checks its SHA-256, acknowledged first entry and original price. Appends a second acknowledged price using the TypeScript store. Restoring the pinned backup yields the newer price, sequence two and exactly two journal entries. | Uses saved Python output and the production SQLite/file journal. The ordinary cross-language test retains the live backup operation. An installed host restore is separate. |

The 20 previously described as test-only yielded 18 named tests and two
unnamed regressions for production gaps. The confirmation choice adds
three named tests. Alongside the four previous cases this accounts for 25
of the original 30 at that review. This round adds A4, X2 and O54. A6 and A10 still need production host and network binding.
[Python controller scenarios](../ts/test/production/controller-case-scenarios.mjs) ·
[Attended reference](../tests/test_runner.py) · [Checkpoint reference](../tests/test_controller_host.py) ·
[Issuance model scenarios](../tests/test_issuance.py) · [Fulfillment requirements](spec/FULFILLMENT.md)

## Branch and launch priorities

1. Use the local `review/pilot-pr25` branch from PR25 for review. PR30 supplies
   the package fixture progress module. Removing it produced TS2307. The
   package suite passed on the second of two runs with PR33 omitted, and
   neither tree reliably met O149 in isolation. The timing evidence gives
   no reason to pull a later journal or VM commit into the candidate.
   Measure the long remote file-sync waits on the supported recovery
   storage while keeping the existing durability and time requirements.
   The workspace_owner authorized local branches and commits. Public release requires a separate decision.
2. Close the remaining test gaps, including N12's attended
   command, and qualify the installed all-TypeScript toolchain. Produce
   one CI receipt on the selected commit after reviewing the public
   disposition. Keep raw diagnostic logs local. Review the 41 untracked
   regtest evidence files before selecting any for publication.
3. In parallel, retest Android Downloads and a QR link to the SCRT v1
   binary on an identified build. Build 18 rejected both. Relay pickup
   worked for a device already controlling the recipient key. Test the
   transferred-key association too. At checkout, the buyer pastes the
   requested handle and public recipient script from Nacho so the store
   knows where to issue it. The certificate is delivered after issuance.
   The expected Android fix has no verified build number in the report.
   [Device observations](NACHO-COMPATIBILITY-REPORT.md#compatibility-decision)
4. Demonstrate buyer control, a complete service sale and refund, operation
   of one bounded attended space, and fresh-host recovery followed by
   issuance, against the same signed package. Recovery still depends on
   the reviewed upstream attach behavior and handling ambiguous prover
   submissions. Earlier regtest evidence reached refund mempool acceptance.
   The buyer's mainnet exercise and opening paid sales each require
   separate owner authorization. [Acceptance gates](spec/PAYMENT-SPEC.md#acceptance-gates)

Proposed wording for the stale sentence in the repository instructions
is “The pilot gate requires an eligible passing TypeScript production test
for every applicable case in a Python-free execution receipt tied to the
reviewed commit.” The proposal is recorded here for review.

