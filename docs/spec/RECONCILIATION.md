# TypeScript application and controller reconciliation

This extends `APPLICATION-RESTORE.md` with an offline completion command for
known issuance histories. The independent lifecycle model is
`ts/model/recovery.ts`. Python's frozen store behavior is unchanged; its
controller remains the issuance adapter. `NETWORK-READINESS.md` now binds their explicit parent network, including the
main/mainnet mapping, without changing the supported history or no-send scope.

```text
node ts/src/main.ts reconcile <runtime-config.json> <runner-config.json>
```

Stop and fence the old installation first. Restore the application journal
into a fresh path, using the same financial configuration, then reconcile.
The two configurations must identify the same store database, journal and
Core endpoint/cookie. The parent holds exclusive store ownership throughout;
the shipped Python subprocess takes exclusive controller ownership. It uses
an offline inventory on stdin instead of an HTTP recovery listener. No buyer
or operator listener is opened. Recovery never allocates an address, signs,
sends, releases an entry, rolls back a tree or generates a new one-use arm.

## Evidence and supported histories

First normalize recovery and reread payment and every signed refund member
through the read-only adapters. Require live acknowledgment of the complete
store journal prefix. The inventory binds the store UUID, restore source
sequence, current sequence and coherent Core tip. It includes all orders'
identities, handles, recipients and states, every entry's immutable binding,
arm/closure/supersession and known transaction, and every listed space. It
contains no bearer links, cookies, refund destinations or signed bytes.

When the controller database is missing journaled batches, restore its
history and the coordinated subs snapshot using the existing resumable
restore procedure. Before copying anything, validate every manifest file,
the exact file set, absence of symlinks, the snapshot store UUID and journal
positions within the live histories. Subs must be stopped throughout the
copy. Its restart belongs to this procedure, with no competing supervisor.

Before the placement marker, accept only an empty destination or the exact
validated snapshot file set. Check again after excluding the writer.
Sync the staged tree, verify its bytes, rename it and sync the parent before
recording the selected snapshot. Sync the parent on an exact retry too.
After the marker, revalidate snapshot provenance. Restart a stopped service
only with an intact destination and a fresh paired stop. Do not copy again
or require the live database to match its bytes before startup. Registry
credentials and SQLite state can change on the first start. Normal network,
membership and proof checks still govern readiness.

Check all required batch and entry bindings and issuing order coverage
before attempting transaction adoption or updating any batch. A later
unbound commitment can leave the host quarantined even though an earlier
batch has positive spend evidence. A refusal for that missing binding must
leave the earlier batch and journal unchanged. This check grants no new
authority to create an entry, release a commitment or retry a send.

For each active unarmed entry, also exclude any send intent or attempt
and check every member against the expected native commitment root before
the first adoption or batch write. An older native tree may lack a later
commitment even when the store and controller journals agree on its ID.
Refuse without changing earlier batches if this evidence is missing.

Each active store entry must have exactly one controller batch with the
same root, space and ordered members. An armed entry requires a known,
consistent transaction identity, except that a journaled issuing batch with
broadcast intent and no recorded answer may be resolved only by positive
Core mempool or active-chain evidence whose transaction spends the exact
bound delegate input and carries the exact commitment root. Recovery adopts
that transaction identity, captures its raw bytes and unconfirmed ancestors,
and broadcasts nothing. An empty mempool or an unset local attempted flag
cannot establish that an armed entry was never sent. Missing bindings,
unbound issuing/ready/fulfilled orders, attempted open entries and unknown
armed transaction identities refuse completion, retaining quarantine.
Closed entries stay closed; a currently valid recorded supersession stays
superseded. No recovery read grants a send permission.

The operator wallet must be scanned to the current tip and know each active
original/conflict transaction. Inspect its complete paginated history, up to
100,000 transactions; a larger history requires a reviewed extension, not
truncation. For a known active original, require actual Core mempool or
active-chain evidence, a fresh bound commitment observation and Spaces root
acceptance if mined. The controller preserves intent/attempted history.
Every listed space must have the same subs/chain root or exactly one known
pending local commitment ahead of the chain. Check the local member
recipients. A restored mined tree missing its known transaction needs the
U1(b) attach route: journal that attachment before applying it and reread it.
An unavailable route refuses completion. This metadata attachment broadcasts
nothing. Missing unsent tree data and unfamiliar chain/tree states remain
manual recovery; the command does not reconstruct or discard them.

Before bound reconciliation and again before publishing the statement,
inspect the live controller journal. Require settled global preparation
ownership, a bound outcome for every local commitment intent and a batch
for every proof operation. Validate the complete legacy push history and
the controller submission, receipt and fulfillment history, including
retired parents. Unanswered work, missing receipt objects or incompatible
ownership refuses completion. Check applicable unsent native receipts
through the read-only [proof recovery path](CONTROLLER-PREPARATION.md).
These are observations. They may never submit, retrieve a provider receipt,
fulfill, roll back or clear a pending owner.

The ordinary controller journals a version-1 statement covering exactly the submitted
entries and spaces. Its SHA-256 uses recursively sorted object keys and
compact UTF-8 JSON. The digest detects inconsistent evidence; it is not a
signature against a compromised host or journal. The store checks exact
fields, inventory identity, coverage, immutable bindings and permitted modes.
It independently rereads the operator wallet, exact Core transaction/input/
root and active block/depth, Spaces commitment height, latest space roots
and subs pipelines. The controller owns the per-member subs binding check;
the store's root read alone does not independently verify every tree member.
Core and Spaces must still be at the inventory tip after these reads.

## Durable completion and crashes

Confirm the controller proof is the latest record of a contiguous live
journal, with its exact digest, and fsync the file and directory. A journal
outage, newer head or missing/changed proof refuses. Refresh store chain and
accounting again; if the sanitized inventory or tip changed, retry from fresh
evidence. Time advancing alone does not invalidate unchanged facts.

Persist fresh commitment observations and a version-2 application recovery
record containing `required: false`, source sequence, proof hash, controller
sequence and tip height/hash. Sales stay globally paused. First fulfillment,
reserves, cancellations and refund history remain; cached certificates stay
invalid until a new verification. The completion record does not resolve a
delivery incident by itself.

Confirm the controller before publication and again after the complete store
journal prefix is acknowledged. Only then clear the local restore latch.
Normal startup requires both that latch and the journaled recovery requirement
to be clear. Death after durable completion but before local clearing still
refuses startup; another offline reconciliation refreshes the facts and
completes it. A new journal-only restore always re-quarantines a previously
completed installation. Repeating reconcile after full completion refuses
because no local restore is pending; inspect normal status instead.

Require exactly the checked controller prefix followed by the expected
statement on durable readback before marking recovery rows ready. A
changed prefix, intervening event or fresh proof uncertainty keeps the
recovery latch. The attended runner rechecks proof readiness before
marking a pending controller recovery complete.

The completion receipt reports ready, acknowledged, sales_paused, waiting,
proof_hash and controller_sequence. Exit 2 and ready false mean the store
journal has not acknowledged completion. An acknowledged successful receipt
allows paused normal startup, not automatic sales admission. The normal
runner only adopts completion bound to its own controller journal and store
identity, and still requires its ordinary recovery-readiness checks.

## Qualification scope

Default tests use real processes, SQLite/journals and recording chain peers.
The separate Spaces-stack scenario restores application/controller/subs paths
after a fulfilled sale and settled cancellation refund, reverifies the
original certificate and issues again. Core and both wallets stay live in
that scenario. Wallet onboarding-backup restore and whole-host loss remain
separate acceptance work. No browser, buyer-client or public-network gate is
established by this command. Paid sales remain closed.
`HOST-RECOVERY.md` extends the qualification procedure to fresh seller-node
and wallet paths, with explicit replacement-credential configuration before
admission. It does not enlarge the supported uncertain-send histories.

## Observation before the store entry exists

Only installed host replacement with the protected recovery marker, the
encrypted backend, a configured verifier and one operated space may report
one prepared batch. Fence the previous host and its access to the journals,
wallet and native service first. The local lifecycle lock cannot establish
that an old machine is offline. Repeat all evidence checks when retrying
with a surviving controller database.

Reconcile the complete acknowledged histories. The newest batch must have
progressed through frozen, staged, committed locally and proved in order.
A proved batch has no key. A checkpointed batch may have no key or one
immutable key already acknowledged before the lost store request. Refuse
any earlier intent to send, attempt, answer, transaction evidence, delegate,
rollback, abort, release, pause, conflicting key or conflicting preparation.
Require a settled local commitment intent, released registry ownership and
complete proof history. Check every member and recompute the digest from
the store's canonical handles, recipients and order IDs. A converted or
cancelled member may be observed only if that order has no unresolved
recovery incident. A fresh supersession can retire the last live entry
without resolving an earlier reversal. Require the complete sorted set of
order IDs with open incidents from the store, separately from the version-1
bridge and the statement. Check membership before appending the statement,
again during store verification and at installed readiness. A missing list
or an unresolved member keeps recovery blocked. Affected orders require
attended resolution, which is unavailable while the store is quarantined.
Observation does not make a member eligible to send.

Read every entry and standalone closure, including retired ones. An actual
entry with the journaled key follows the existing bound recovery rules.
No entry or closure may claim the prepared root or key. Require exact
controller counterparts for older entries and closures. A closure without
an entry requires a rebuilt predecessor. A batch retired before it ever
committed can have neither a key nor a closure. Allow disjoint final history
only with fulfilled members, matching mined and accepted transactions
and certificate coverage. An open incident must satisfy the restored
delivery rule below. Refuse holds, uncertain refunds or other unfinished
issuance before recording this observation.

Verify the selected coordinated snapshot files and both exact remote
prefixes. Its controller row must already contain this proved commitment
or a later matching checkpoint. Check the saved native database even at
index zero. Require the latest root, previous root, index, no transaction
and the exact unparked members at that index. Independently exhaust the
live committed and staged pages, inspect each handle and reread the pipeline.
Require the pending local tree, zero outstanding proof work and no native
prover. Verify every required receipt against both the saved and live
databases and the corresponding controller histories.

The controller and store each require the prior root on chain, absence
of the prepared root in Spaces, no evidence for it or for a delegate spend
in any inspected operator wallet transaction, no mempool spend of the live
delegate via `gettxspendingprevout` (`mempool_only: true`), and the live
delegate unspent including mempool spends. Require the pinned Spaces `getnum` result to
say `spent: false` explicitly and Core to return that exact output from
`gettxout` with the mempool included. Missing or null spend flags or an
unavailable prevout lookup refuse.
Use a coherent tip and the installed synced
transaction index. Read operator wallet transactions in independent bounded
groups in each pass as specified in [CORE-SPEC.md](CORE-SPEC.md).
Unavailable operator-wallet transactions or malformed evidence refuse.
Unrelated public mempool size or churn must not be scanned with
`getrawmempool` and does not block recovery. Chain absence alone cannot
prove a batch unsent.

Keep the exact version-1 inventory fields for the offline compatibility
bridge. Supply closures, pending ownership and work blockers separately
to the TypeScript controller. The store compares the full evidence again
before accepting a statement.

Use statement version 2 only for this observation. It binds the sorted
closure set and one prepared record with batch, phase, space, root, prior
root, members, digest, retained key or null, native index, snapshot name,
manifest digest, both snapshot positions and the exact controller prefix
before the statement. The space has a null ahead entry and no transaction.
Require a fresh inventory comparison and both acknowledgments before
marking controller replay complete and clearing the store latch. Preserve
the batch, its key and all predecessors unchanged. Never create an entry,
arm, promote a proved batch, discard work or broadcast during this procedure.
The [installer](NATIVE-PACKAGE.md) reports prepared-pending and keeps sales
paused. A missing or older snapshot and a locally committed batch without
the proof evidence below still require a separate attended disposition.

## Observation during native proving

A replacement may instead record a version 3 statement for one keyless
`committed_local` batch with a non-initial commitment. Apply every version 2
guard except for the proved transition and the completion of the current
and later proofs. Keep all other batches under the ordinary complete proof
rules. Require the latest coordinated snapshot to have the exact same
batch at that phase. Its name must bind the full digest of the next
request through the `prove-<input SHA-256>` label. The controller and
store independently read the next native request and pending pipeline.
Require no configured native prover and no active native job. Require
the pinned `in_progress` proving step. The store checks the request
digest, commitment index, native ID, tag, counts and ownership flags.
The controller authenticates the operation, provider job and saved
receipt history. These assertions grant no authority to the store.

The statement adds a proving record to the preparation. Bind proof kind,
native commitment ID, input digest, complete operation digest including
billing and endpoint, previous step receipt digest if any, accepted job ID
if any and current receipt digest if saved. For a pending step the saved and
live native databases both have no receipt for this commitment. For a
pending fold both have only the same verified step, applied and acknowledged
before the snapshot and also embedded in the fold request. Verify the
accumulator, member scripts, native index, IDs and both roots. A step is
first. A fold is second and requires index two or higher.

After this snapshot allow only the exact current job history in order and
previous reconciliation statements for this snapshot and the exact
journal and job prefix at each earlier position. No dispatch, one digest-addressed
acceptance or a complete, verified and size-bounded encrypted receipt are
the only permitted outcomes. A recorded operation alone has no dispatch.
An unanswered submission, consuming read, fulfillment intent, later
fulfillment, missing blob or changed proof input refuses. A receipt must
never be applied a second time. A loss after native fulfillment but before
the next coordinated copy can therefore still require manual disposition.

Observation invokes no provider, writes no native proof and leaves the
batch and all existing store permissions unchanged. Confirm the entire
controller prefix, statement and store as for version 2. The controller
continues to report a waiting job. Only an attended continuation of this
batch may submit a job with no dispatch, poll its acknowledged job or use
a saved receipt. Missing or failed jobs do not permit another submission.
The final checkpoint and fresh send fences remain mandatory. Continuing
a job with no dispatch takes a fresh coordinated copy. The first journal
advance ends the replacement diagnostic. If attendance stops, investigate
the current batch on the paused host and retry only the same guarded
continuation. An unanswered effect still needs manual reconciliation.
Do not recreate the installation marker on a running host.

## Restored delivery

A whole-store restore invalidates certificates and opens incidents on
delivered orders. Only an attended replacement can keep an armed entry
available for review while these incidents are open. Require the original
armed entry, no closure or supersession history, the saved commitment
final and covered, and at least one open incident. Each delivered member
must have its first fulfillment on this entry. Every open member incident
must belong to that delivery, have only the application_restored reason,
and have a certificate invalidated through the incident revision. Only
incident-free issuing members without a fulfillment can remain in flight,
and only without a prepared successor.

Both controller and store require the same mined transaction, accepted
root and original batch height. Check each distinct later relay root
against Spaces at its original relay height. Require final depth of at
least 150 and anchor depth of at least 144 for all these commitments at
the common tip. Preserve the first fulfillment, including the tip recorded
at delivery. A change to that historical tip alone does not invalidate
the buried commitments. Missing or conflicting coverage refuses review.
Pass the sorted entries with their first delivery, certificate and incident
digests separately from the version 1 inventory and journal statements.
Compare the complete inventory again before publishing. Bind the digest
of these facts and the current statement hash to the installed result.
An incident on a prepared member still vetoes that preparation.

## Cases

| Case | Given | When | Then |
| --- | --- | --- | --- |
| O88 | complete known bound histories | reconcile with coherent chain and live journals | permit paused startup; preserve arms, financial obligations and first delivery; require fresh certificates |
| O89 | missing, duplicate, foreign or changed statement bindings | validate completion | refuse with issuance ownership and quarantine retained |
| O90 | unknown evidence or either journal unavailable | complete, fail and retry | never clear local startup latch prematurely; retry from fresh acknowledged evidence |
| O91 | an already completed installation's journal | restore into another fresh path | re-quarantine and pause; old completion cannot authorize startup |
| O92 | chain or inventory changes during controller inspection | reread before publication | require a fresh proof, without clearing recovery |
| O93 | shipped offline CLI and runner configuration | reconcile then start normally | one controller proof, paused startup, no listener during recovery or wallet mutation |
| O94 | completion journaled but local latch still set | kill process then retry | normal startup refuses; fresh reconciliation clears the latch without a duplicate address or send |
| O95 | changed Core transaction, stale/missing wallet history or Spaces/subs mismatch | independently verify evidence | refuse all mismatches without wallet mutation |
| O96 | controller proof followed by a newer write, truncation, corruption or outage | confirm current journal | exact latest contiguous proof and digest required before completion |
| O222 | a coordinated copy for a pending step or fold with no dispatch, an accepted job or a saved receipt | replace the host | bind exact native and journal evidence, contact no provider and keep the batch keyless |
| O223 | a missing predecessor receipt, wrong request, interrupted effect, changed snapshot, legacy ownership or unexpected event | inspect a proving batch | retain quarantine without a retry or another submission |
| O202 | unfinished preparation or unmatched or uncertain proof work, including a retired parent | reconcile offline | refuse the statement and retain any pending controller recovery without another native or provider request |
| O205 | process death before and after placement and its database marker, followed by a lost start reply | retry native recovery | preserve the snapshot, establish a new stop before restart, rotate the registry credential and perform no send |
| O207 | a final predecessor and a later committed batch without its required entry | reconcile against the older snapshot | refuse before transaction adoption and preserve both batch states and the controller journal |
| O208 | an unarmed entry is present but a member is absent from its native root | reconcile with a final predecessor | retain quarantine and preserve the entire controller journal and both batch states |
| O209 | proved or checkpointed preparation saved before entry creation | observe the exact remote snapshot on replacement and retry | preserve the batch and optional checkpoint key without any new permission |
| O210 | ambiguous preparation, changed membership, stale snapshot or prior send evidence | attempt prepared recovery | refuse completion and preserve quarantine |
| O211 | a pending local root and a synced wallet | check the native pipeline, chain, operator wallet, targeted delegate mempool spend and live delegate UTXO | require complete proofs and refuse any contradictory spend or unavailable evidence without failing on unrelated mempool churn |
| O213 | a closure exists without an entry | inspect prepared recovery history | require its exact rebuilt predecessor and exclude any overlap with the prepared key or root |
| O214 | a prepared observation crosses the store and controller completion boundary | inject tip drift, a missing completion handler or lost acknowledgments | keep startup quarantined and all orders intact until a fresh statement and both final confirmations pass |
| O215 | a reversal incident survives release of a replacement entry and a fresh supersession | recover a prepared batch containing that order | refuse before the statement and retain quarantine even with no live entry blockers |
| O98 | commitment broadcast reached Core or mempool while its reply was lost | reconcile the journaled issuing batch | adopt the exact delegate/root transaction, capture its bytes and ancestors, and rebroadcast nothing |
| A51 | matching armed store/controller history | reconcile known original transaction | retain intent/attempted state and fresh observation; no send or new permission |
| A52 | unknown or conflicting armed identity, or controller journal outage | reconcile | refuse, retaining entry ownership |
| A53 | missing entry/batch bindings or an attempted open entry | reconcile | refuse rather than declare an uncertain send unsent |
| A54 | unavailable/stale wallet, mismatched root/recipient, unknown RPC or missing attachment capability | build controller proof | refuse completion; no rollback or release |
| A55 | normal runner with a completion marker | adopt readiness | require its own acknowledged journal proof, matching store UUID/source and ordinary readiness |
| A56 | coordinated recovery snapshot | validate before copy | check exact bytes, paths, store identity and journal bounds; refuse a forged or incomplete set |
| A57 | fresh or concurrently rewritten Spaces root-anchor file | request root anchors | retry only known open/read file errors within the finite limit; unrelated errors and exhaustion refuse without releasing ownership |
| O216 | a delivered entry lost its certificates in a whole-store restore | verify both journals, chain and original relay commitments | allow only paused review, including alongside a separate mined issuance or prepared successor, preserving every incident and first delivery |
| O217 | a missing or changed delivery, missing relay root, conflicting history, other incident, or stale proof | attempt paused replacement | refuse the delivery exception without weakening maintenance or update checks |
