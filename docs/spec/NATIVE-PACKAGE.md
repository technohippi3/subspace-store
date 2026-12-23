# Native package contract

The first supported profile is existing native Ubuntu 24.04 amd64/systemd255.
Core31.2/spaced wallets already exist, match explicit network/descriptor
identities and finish scanning before installation. The package owns store,
subs and HTTPS units and one POSIX/SSH recovery backend. It never provisions
a VPS, creates wallet keys or chooses commercial settings.

| Case | Required behavior | Executable component evidence |
| --- | --- | --- |
| O140 | Independently trusted Ed25519 signer and exact manifest/archive/file digests; corruption and another signer refuse before use. | native/test_release.py |
| O141 | One native installer installs/idempotently reads the same artifact that Alchemy drives; separate stable data and release paths. Fresh installation also works with operator umask 077. | systemd-fixture/test_package.py with recorded application/node facts; native/test_release.py; native/test_profile.py |
| O142 | Update pauses, reports live blockers, preserves historical addresses and review count, and reconciles before paused readiness. | systemd-fixture/test_package.py; actual TS domain guards in application suite |
| O143 | Lifetime shared raw owners exclude exclusive maintenance; an interrupted update leaves a durable fail-paused latch. | runtime/controller installation-fence tests; systemd-fixture/test_package.py |
| O144 | Normal and update snapshots retain subs stop/restart ownership throughout copying and acknowledged remote upload. Competing restart refuses. | systemd-fixture/test_package.py actual Controller.snapshot; native/test_profile.py |
| O145 | Host retrieval validates exact Infisical project/environment/path/name; no stale fetched-value fallback. Attended source is explicit. | ts/test/production/native-secret-fetch.test.ts; native/test_secrets.py; actual per-start systemd retrieval in systemd-fixture/test_package.py |
| O146 | Pinned SSH host trust precedes connection; Alchemy stores references only; removing/destroying its resource preserves host and data. | client/test-ssh.mjs; actual pinned Alchemy engine in systemd-fixture/test_package.py |
| O147 | Both journals and encrypted snapshots/backups share one immutable bounded backend. Exact retries, chunks, fsync/readback and recovered-ack proofs fail closed. | recovery/test_helper.py; client/test-client.mjs; native/test_profile.py |
| O148 | Loss of the seller cannot be repaired from a local mirror. Restore requires fresh remote materialization and exact acknowledged prefixes. | client/test-ssh.mjs executes remote restore after deleting its fixture seller files; installed service recovery is a separate gate |
| O149 | A month of 4,320 tip advances plus 10,000 orders restores under one minute. | replay/replay.ts generates fresh encrypted records, times a cold restore and measures a separate live full-prefix guard |
| O150 | Failed startup remains paused; rollback requires matching compatibility epochs and an explicit signed whitelist. Ordinary update never restores a newly crossed review threshold. | native/test_release.py; native/test_profile.py; systemd-fixture/test_package.py |
| O184 | After an actual host reboot with an active hold and Infisical unavailable, restoring the ordinary source recreates private runtime storage without installer preparation or attended fallback; the address, review count and hold remain. | systemd-fixture/test_package.py actual guest reboot and per-start fetch units; complete signed application rehearsal additionally required |
| O204 | Keep native startup fenced through snapshot placement. Recover with the installed launcher, service credentials and a journaled batch after seller loss. | systemd-fixture/test-application.ts uses the shipped installer and service launcher with recorded node RPCs |
| O212 | Keep an exact prepared replacement paused before the first store entry. Block ordinary updates and early readiness. | Recovery model, installer evidence checks and the installed application VM through retry and later attended issue |
| O206 | Only attended replacement can keep the store running paused for exactly matched, mined issuance. Missing, stale or ambiguous evidence and every other blocker refuse this path. | TypeScript recovery model, production receipt tests and installed application VM |
| O218 | Limit stdout independently of the databases, WAL files and snapshots the command or its descendants write. Reject failed, oversized or timed-out replies. | CLI store restore and installed VM native snapshot restore above 4 MiB, plus real child output boundary tests |
| O225 | A completed but refused controller readiness command can outlast the 30 second store startup window. Allow one further full check. Keep all evidence requirements on the retry. | Actual command refusals, paused attempts and a deterministic elapsed clock |
| O224 | Only an exact replacement proof with a single pending job permits paused attended continuation. Keep readiness, planned update and admission blocked. | Model, controller report and installed evidence checks |
| O219 | Keep exclusive updater ownership through the offline worker. Stop the service and descendants on timeout or loss of its main process. Retain application ownership while controller work is still running after cancellation. | Installed systemd service expiry, parent loss, lock contention and delayed controller RPC tests |

New public installation and release directories have mode 0755 regardless of
the operator's umask. Generated nonsecret configuration and shared lifecycle
lock files have mode 0644. The installer does not widen existing private
ancestors, wallet data, checkpoints, credentials or secret directories. An
operator-provisioned parent must already allow the intended service traversal.
This closes the restrictive-umask extraction failure without relaxing native
cookie or secret-file requirements. A source regression does not replace a
complete signed-package installation acceptance run.

Every secret-fetch unit lets systemd create its validated relative runtime
directory under /run with mode 0700 and the secrets service identity. The
shared parent survives role oneshot completion so dependent services can load
their credentials; it disappears on reboot. Each new service start still
retrieves fresh values, and failure does not use an old role directory. No
ordinary restart or source restoration requires the installer to create /run
paths again.

O151 verifies protected systemd255 credential files with the actual Node helper.
O152 closes unknown old payment prompts and journals pause before observation.
O153 provides ordinary same-database maintenance proof without host-loss
recovery markers or certificate invalidation. O180 excludes ordinary raw
writers throughout installed recovery, allowing only fixed read-only paths
from the marker's exact applicationPath. Those product contracts live in
RUNTIME.md and their production tests.

Compatibility epoch2 includes installation/seller/capability application
semantics and rebuild_guard/restore-provenance controller semantics. These
are RC compatibility labels, not stored record version numbers. A rollback
target that ignores them is unsupported regardless of matching SQLite DDL.

Application epoch 3 covers pending receipts. Controller journal epoch 4
adds proof fulfillment to the abort framing introduced in epoch 3.
Follow the one-way bootstrap transition in `CONTROLLER-PROTOCOL.md`.

The helper and client allow up to 8,192 entries and 8 MiB of encrypted
objects per page, 12 MiB of transport output, 16 MiB per decoded record or
page, 24 MiB per CLI message and 512 MiB per replay. Both adapters still
check every live prefix. Native command responses are limited to 4 MiB
by default. A journal read can return up to 24 MiB. These limits apply
to stdout only. Never impose them on files written during recovery. A
reply at the configured ceiling is valid. Any excess, failed command or
timeout discards the entire response. A helper limited to 1,024 entries refuses the new requests; the
first profile pins the complete pair atomically and never falls back.

The installed bootstrap and application must be upgraded together before
using this recovery protocol. The installer holds the exclusive updater
lock. It passes that same open file description to the reconciliation
wrapper as descriptor 3. Refuse a missing, unsafe or competing descriptor
before fetching maintenance credentials. The wrapper passes the lock as
standard input through `systemd-run --pipe` to a fixed per-installation
transient service. These workers take arguments and read no standard input.

Systemd enforces the offline worker deadline. Kill the service control
group on timeout or loss of its main process. Losing the caller must not
permit another update or recovery while a worker is live. Allow 300 seconds
for restore. Reconciliation and maintenance allow an additional 300 for
snapshot retrieval, two 40 second native control operations and 120 for
native readiness. Allow 15 seconds for collecting the result. The outer
installer command also budgets 35 seconds for secret retrieval and 35 for
setup and cleanup. The Alchemy apply transport allows 40 minutes for the
entire update including preflight, checkpoint and readiness. None of these
limits changes the restore performance requirement or permits admission.

Apply and replacement keep a 30 second local store startup window. A
controller readiness command can take up to 300 seconds while replaying
authenticated history. If that command completes unsuccessfully after
the startup window, allow one more attempt with a fresh maintenance
report and controller command. A controller exit of 2 or a negative
readiness result signals refusal. Exit 3 reports a changed preparation
binding. A changed tip or unbound replacement requires a new recovery
run. Do not extend the window on a command timeout, evidence mismatch,
malformed reply or a missing store. Check the paused store before the
command and compare a fresh maintenance report after it. Allow for
roughly 630 seconds of startup and command time plus operator API and
process overhead within the transport budget. The HTTPS check is separate.

The worker receives the system manager's environment and the selected
release working directory. Use absolute executable and configuration paths.
After a refused operation, persist the failure latch and request a stop of
the transient unit before stopping ordinary services. Close the temporary
maintenance view on a worker refusal. During ordinary
cancellation retain the installation and database locks until any pending
controller operation or independent verification has settled. An interrupted
offline CLI command without a result exits unsuccessfully. A retry
must inspect durable state again. Checkpoint uploads made by the updater
outside these workers retain their separate command limits.

When the sole outstanding controller condition is the specific waiting
proof in a freshly acknowledged version 3 replacement statement, verify
that proof, both positions and the exact store blockers before reporting
`proving-pending`. Allow only the same verified restored deliveries as
for a prepared replacement. Keep both readiness flags false, admission
paused and review required. Any other waiting or paused work refuses.
Once attended continuation changes the journal, the old statement cannot
authorize another completion. Ordinary preparation still blocks updates.

The fixture retains a month of legacy empty tip writes even when the
current store would coalesce them. Measure that workload and a newly
created history on intended storage before selecting admission limits. Use a
one-second target per live guard as specified in `RECOVERY-BACKEND.md`.
Allow for two separate proofs and other work within a 15-second request. Measure
whole HTTP requests separately. A successful local replay alone does not
establish serving latency or replacement-host acceptance.

For a separate retained-history diagnostic, run
`node deploy/replay/replay.ts --source-root . --paid-history`. It keeps
10,000 orders, 8,000 invoices and ten conversions at the review pause.
It advances all ten payment depths over 180 days at 144 blocks per day.
The generated history assumes a stable chain without refunds. Measure
mined refund history and reorgs separately. The `paid-180d` report uses
the same timing thresholds and cannot replace the default O149 receipt.

An installation may complete as paused bootstrap with no listings and
explicit_limits=false. It reports waitingSellerSetup and productionReady=false.
The existing preview/apply seller CLI receives explicit operator inputs.
Public readiness and every send retain the complete application/runner gate.

Installed recovery persistently masks service units and uses a protected
recovery marker bound to the selected application code root. Ordinary raw
entrypoints refuse it. Normal shared read-only restore/reconcile runs only
after exclusive ownership is released, preventing lock deadlock. Marker
removal follows exact remote prefix proof and bounded ownership adoption,
immediately before normal paused startup. Every failure reinstates the marker,
maintenance latch and masks. Core/spaced wallets are never ownership-adopted.

During installed recovery, keep the persistent native service mask until
the offline controller has read the acknowledged history. This applies when
the store database survived as well as after a store restore. Starting the
service early writes its lock and configuration into the destination. Never
remove or ignore those files to satisfy the snapshot check.

Use the ordinary paired stop and start under one owner, including on first
boot, store-only recovery and retries after a completed placement. Only
the installed offline reconciliation or maintenance process with the active
protected recovery marker for this release can remove the persistent mask
through that pair. Adopt the private tree under exclusive writer ownership.
Start through the service manager so the launcher rotates the registry
credential and checks the single submitter rules. The ordinary checkpoint
path can remove only its runtime mask.

A planned update still requires zero maintenance blockers. An installed
replacement may instead finish with delivery pending when every blocker is
an armed entry or one of its issuing orders. Require the exact current
acknowledged reconciliation, unchanged chain tip, preserved review count,
paused store and a controller with no waiting or paused batches. Check the
store identity and its recovery completion marker against the acknowledged
controller journal. A fresh restore requires the current marker. A retry
on an ordinary database runs a fresh maintenance proof and rechecks any
existing recovery marker.

Bind each entry and all its members to the recorded controller batch,
delegate, recipient, root and exact transaction. Require positive mining
and Spaces acceptance at the same height in the current independently
verified statement and the saved store commitment. Reject a missing or
extra order, open incident, closure, unarmed entry, unresolved or absent
send, active hold, missing acknowledgment or any unknown blocker. The restored delivery rule below is the only
exception for an open incident. Preserve
the normal certificate coverage and delivery requirements.

This outcome reports recovered, paused, issuance-pending and review required.
Both readiness flags remain false. It permits attended progress on the
running store without granting admission, issuance or payment authority.
It cannot satisfy the ordinary maintenance or update checks.

If the tip changes or the controller journal advances before the final
check, recovery must obtain a fresh statement on retry. Ordinary status
still reports a paused store with armed entries as unready when the
optional issuance evidence is stale. A failed database or journal read
still fails the readiness check.

With [restored deliveries](RECONCILIATION.md#restored-delivery), recheck each
armed entry against the live store records, all members and their incidents,
a closed final controller batch, the statement and the current recovery
digest. Require the exact set of blockers. A delivered entry can coexist
with separate mined issuance awaiting delivery or a prepared successor.
An interrupted delivery can also have incident-free issuing members of the
same entry. Require every one of their issuing-order blockers under the
mined issuance rule. No issuing order may coexist with a prepared successor.
Report delivery-review for restored deliveries alone. Keep the other outcome
when both apply. Keep both readiness flags false, review required, sales
paused and all incidents open. Require attended verification and resolution.
Verify each affected delivery on the running paused store and record its
resolution before starting another recovery or an update. A certificate
already reverified while its incident remains open cannot use this
exception on a maintenance retry. Maintenance, admission and update checks
receive no exception.

A [prepared observation](RECONCILIATION.md) allows no live store blockers
apart from those exact restored deliveries. Require a fresh acknowledged
version-2 statement at the journal head,
the same store, controller batch, members, tip and review floor, and an
exact store marker after a restore. A maintenance retry checks any prior
marker and obtains a new statement. A block arriving during these checks
requires a retry. Report prepared-pending, paused and review required
with both readiness flags false. Neither ordinary maintenance nor a planned
update can use this outcome. A live local commitment awaiting entry must
also block a planned update when the store alone reports no blockers.

The unconditional production wrapper ts/test/production/native-package.test.ts
executes the component fixtures above. Shared workers execute once per test
process; no stored receipt can satisfy a case. Its systemd worker uses actual
installer, SSH, TLS, credentials, Alchemy and product snapshot code with
recorded upstream/application facts. This component coverage does not claim
financial qualification. Final actual-v2 application composition, installed
service recovery and independent native-chain recovery must additionally use
the same complete signed inventory and source commit before RC acceptance.
