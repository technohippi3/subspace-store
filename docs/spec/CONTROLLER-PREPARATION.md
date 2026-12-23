# Bounded controller preparation

The TypeScript controller freezes, stages, commits locally, verifies proof
completion and checkpoints a batch. The installed runner owns proof work.
These are controller lifecycle rules. The Python reference retains its
historical provider interface. Payment and eligibility rules are unchanged.

After [observing a saved preparation](RECONCILIATION.md) the installed runner
still needs `continue` to checkpoint a proved batch. A checkpointed batch
needs the ordinary attended `issue` checks, including cancellation and
known-unsent release. Recovery supplies no arm.

The [mandatory protocol amendment](CONTROLLER-PROTOCOL.md) excludes older
JSON-only controller builds after abort activation and defines native proof
that a surviving paid member can complete a fresh batch after abort.

## Frozen identity and admission

Freeze observes current converted orders and live batchability, excludes IDs
already in an open batch, and permits only one open batch per space. B5 gates
freeze, stage and local commit. Membership is sorted, unique and immutable.
The digest remains SHA-256 of Python's default spaced, ASCII JSON encoding
of sorted `(full handle, recipient script, order ID)` tuples. A new batch
and its prior chain root are saved and acknowledged before pending or native
mutations. The database lock and command semaphore serialize the TypeScript
library; neither is a distributed native service lock.

The internal TypeScript API accepts at most 1,000 requested order IDs. An
explicit invalid, unavailable, duplicate or partly ineligible request refuses
as a whole. This conservative admission is stricter than Python's existing
selection, which filters an explicit set against eligible candidates. Python
selection has not been silently changed. Every subsequent preparation step
reconstructs the frozen tuples from fresh bindings, requires distinct full
handles, converted status and current batchability, and compares the digest.

## Concrete native facts

The preparation ports expose the pinned public pipeline, handle, page, sync,
parking and commit response shapes. A chain RPC failure is not an absent
root; only a successful explicit null means no chain commitment. Required
nullable fields must be present. Numeric counts, booleans, names, scripts,
statuses, roots and commitment indices are validated before use. Handle
facts containing private-key fields refuse.

Before preparation mutation the fresh chain root must equal the batch's
prior root, and the native pipeline must have that root, no pending pipeline
and, for a nonnull prior root, a transaction ID. This bounded implementation
requires an already loaded, inspectable native space and either an initial
empty head or a finalized prior pipeline. At pinned subs `4dcc923`,
`has_pending = !is_done && current_step != "published"`, so a finalized
commitment awaiting publication reports false and preparation is permitted.
Publication is downstream distribution, not a preparation precondition.
Native setup or transport errors never
manufacture an empty initial head.

Readback exhausts stable pages of 100 rows, with a bound of 10,000 staged
or committed handles. Missing rows, duplicate names, changed counts or
inconsistent pagination refuse. The committed count plus new membership
must fit this bound before the commit intent is recorded. Expected members
must be absent or have their exact script and null root before staging.
Committed handles are never parked or unparked by preparation.

Staging acknowledges the exact pending set before requesting sync. Aggregate
sync counts are not proof of the target space's staging: pinned sync visits
multiple spaces and can report their errors. The controller parks unparked
staged strays, unparks only expected staged members, then rereads the complete
unparked staged set and each member's exact script and null root. It clears
pending only afterward, and requires an exact live acknowledgment before
recording `staged`. Preexisting exact staged members need no sync.

## Global ownership and unanswered requests

Runtime amendment, 2026-11-13: both implementations journal a version 1
`preparation_pending` owner before pending/native staging mutations. Its
binding is the batch ID, space, sorted members and digest; its phases are
`owned` and `cleared`. Each pending set, sync, park, unpark and pending clear
has a `preparation_effect` intent and confirmed record with that binding,
operation and exact sorted labels. A completed pending receipt additionally
records its explicit acknowledgment boolean. Known records and transitions
are validated; overlapping owners/effects, unsupported versions and clearing
without confirmed acknowledged pending clear refuse.

The intent is acknowledged and freshly read back immediately before its
one same-invocation request. A missing or malformed response, crash after
intent, or completion absent from acknowledged live history retains the
global owner and unresolved operation. A confirmed record that survived
reply loss can establish completion on later live journal readback.
Native operations and legacy untagged pending writes have no recovery
receipt. A delayed original request can arrive after a plausible readback.
Neither apparent native state nor a matching or empty pending list clears
that ambiguity. There is no force-clear operation.

The TypeScript controller binds pending set and clear to the existing
acknowledged effect intent. Its identifier is the decimal journal sequence,
a dot and the SHA-256 of the UTF-8 JSON array of sequence, batch ID, space,
ordered members, frozen digest and operation. The operator POST carries
`oids` followed by `intent`. The store atomically saves the intent and orders
as version 2 of `registry_pending/global`, including on clear. Once adopted,
only a higher sequence may write. A stale, repeated or untagged mutation
refuses. Legacy version 1 remains readable and cannot prove an intent.
Deploy both controllers and store together. Older stores refuse version 2.

Only explicit `continue <bid> --confirm <bid>` may complete an interrupted
staging request from `POST /operator/pending/receipt`. This lookup takes
the same request and changes no pending state. It must match the current
record and a freshly confirmed durable copy. A missing intent is invalid
and returns HTTP 400. The controller checks the
echoed intent, exact unresolved owner and intent again before journaling
completion. An acknowledged set resumes with fresh member and head checks.
An acknowledged clear releases the owner before exact staged readback.
An absent request, unavailable journal or other ambiguous effect stays
blocked. Continuation never submits the unresolved write again. It ends
at the coordinated checkpoint or checks the existing checkpoint without
issuing, signing or broadcasting.

If a set never reached the store, neither continuation nor abort may
assume absence or issue a later clear to fence it. The separate
[abort rule](CONTROLLER-AVAILABILITY.md) covers only a clear owned by
an already recorded abort. With no recovery in progress, runner status
reports preparation readiness for frozen, staged, committed local and
proved batches.

An exact completed `{acknowledged:false}` pending reply differs from no
reply: it records completion, retains ownership and withholds sync or staged
completion. The same owner may later make a new acknowledged request. The
bound Python `TypeScriptStore` now returns this explicit boolean; the legacy
Python store protocol remains unchanged.

A retained owner prevents another batch from replacing global pending. An
unresolved operation prevents further staging, commit, unsent release, issue
or send, including after process restart. The active Python controller also
fences direct proving, checkpoint, readback, recovery, snapshot and new
supersession decisions. The [availability amendment](CONTROLLER-AVAILABILITY.md)
permits acknowledged already-sent work through an unrelated owner and defines
a completed-owner abort. Read-only diagnostics can still report
the retained owner. A completed stage clears ownership only after acknowledged
pending clear; a crash before the final `staged` row can finish by exact
readback without repeating pending/native effects.
Conservative startup recording of local uncertainty or adoption of existing
acknowledged safety evidence remains possible. It neither permits external
work nor clears preparation ownership.

These events retain the Python JSONL envelope and remote stream protocol.
That format compatibility does not qualify alternating old and new controller
writers mid-stage: an older implementation ignores the new ownership rules.
Existing histories are retained. There is no general live-controller cutover
or arbitrary-history migration claim.

## One local commitment opportunity

Runtime amendment, 2026-11-13: the existing Python-shaped
`commit_local_intent` consumes one batch's sole local commit opportunity.
Before the first request, the controller rechecks the native head, exact
unparked staged set, every null member root, immutable bindings and readback
capacity. It acknowledges the intent and confirms its exact live history
before the one call. Any preexisting intent with a staged/rootless batch
requires reconciliation, even if native readback appears unchanged. Lost
before-forwarding replies are also ambiguous; they never justify retry.

The commit response must bind the exact space, previous root, new root,
member count and initial/noninitial flag. Fresh readback verifies every
member's script/root, absence from staged rows, the complete new-root
committed membership, and a local pending pipeline with no transaction ID.
Only then is `committed_local` saved and acknowledged. A known committed
row can be checked read-only; it cannot call commit again. If the final row
and old rootless journal disagree, conservative refusal is allowed and is
not reported as successful resume. There is no automatic root adoption,
rollback, recommit or invented proof recovery.

Local commit ambiguity is per batch and space. Global ownership fences the
pending/sync/parking requests that can affect other spaces. One open batch
per space prevents a successor local commit there. These distinct barriers
do not claim control over an unrelated external native writer.

Restoring both controller copies before intent cannot justify preparation
against an advanced native head or committed members. The rootless first
retirement path now makes the same native head and absent-or-exact-script,
null-root checks before creating a successor. It also refuses any retained
local or same-batch journal send evidence. Without preparation readback ports,
TypeScript refuses that first retirement. An already retired parent's
completion retry remains read-only and permits its child to progress.

## TypeScript proof completion and coordinated checkpoint

Runtime amendment, 2026-11-26: the TypeScript controller now owns the
`committed_local` to `proved` to `checkpointed` transitions behind the
shipped attended `ts/src/controller.ts` command. `prepare` performs freeze,
stage, local commit, proof completion and checkpoint as separately durable
transitions; `continue` resumes only the batch's current state, and `inspect`
is read-only. Every mutating command requires the exact object confirmation.

For issuance the normalized controller configuration accepts
`minimumFeeRateSatVb` and `maximumFeeRateSatVb`. Both are positive
integers, with an ordered range and a maximum of 100,000. The attended
command is `issue <bid> --fee-rate <sat/vB> --confirm <bid>`. Explicit
confirmation and an integer within the configured range are both required
before issuance. An older configuration without the range still supports
inspection and preparation. Supply operator-selected bounds before issue.

After local commitment, proof completion and checkpoint can still verify a
cancelled member against its immutable frozen recipient and native root.
Issuance rechecks eligibility and rolls back a known-unsent parent before
building the paid successor. The before-send checks retain the identity,
journal, store entry and possible-send fences.

Proof completion rereads the immutable store bindings and the complete exact
native commitment before saving `proved`. For an initial commitment the rule
is explicit: no proof input is invented and no provider push is made; the
native pipeline must report zero pending proofs, no active proving job, and
`proving` as `skipped` or `complete` for that same root and membership. A
noninitial commitment requires `proving` to be `complete`, never merely
`skipped`. Existing `proof_push_intent` and `proof_push_completion` records
identify the old protocol. An unanswered push or disappearance at the same
index requires reconciliation. The controller cannot submit for a commitment
that has used the old path.

## Installed proof ownership

The runner is the sole submitter. The pinned native process must have no
prover endpoint, credential or outstanding job. Before starting the service,
reject existing job keys and clear the old endpoint and credential together.
Require the live pipeline to report no configured provider and no active
native job. The runner uses a protected bearer token, an HTTPS origin
(loopback HTTP is permitted) and explicit `input-sha256` job identifiers.
There is no automatic fallback to the pinned UUID service.

Read `GET /spaces/:space/proving/next` as a Borsh option. Its exact inner
bytes become the provider request. Check the native commitment ID, index,
prior and current roots, proof order, pending count and complete input framing.
The first noninitial commitment requires a step. Subsequent commitments
require a step followed by a fold. Verify both input receipts and their
serialized public commitments before dispatching a fold. The current step
must match the saved step for this batch byte for byte.

Bind the batch ID, native ID and index, roots, request digest, provider,
space and kind into the journaled operation. Confirm the exclusive dispatch
claim before one authenticated submission. Only a 202 pending reply with
the exact digest acknowledges acceptance. An ambiguous submission, a missing
job or an interrupted consuming read cannot authorize another billable
request. Poll a known job only. Read back encrypted receipt objects and
verify a succinct receipt with the pinned verifier, including both policy
IDs, kind, initial root and final root. Refuse bodies exceeding 2 MiB,
including the nine bytes for commitment ID and proof kind.

Before each new billable job on the native batch path, save a coordinated
checkpoint labeled `prove-<input SHA-256>`. The first commitment skips
proving. A fold requires its own checkpoint after verification and
acknowledged native fulfillment of the step. Keep the batch locally
committed and keyless. Stop the native service, copy the databases,
confirm the encrypted upload and restart through the usual checkpoint
ports. Check the same member set, pending commitment, provider ownership,
verified prior receipts, exact input bytes and complete acknowledged
controller prefix on both sides. Require the pinned native response
`steps.proving === "in_progress"` whenever the controller sees a proof
request. A missing commitment can report `pending` and cannot authorize
a job. Refuse any change, absent acknowledgment
or loss of controller ownership before dispatch. An accepted job needs no
further copy to poll its status or retrieve its receipt. The final
proof-complete checkpoint remains mandatory before entry creation.

Recheck the native request and live owner. Record and confirm one
`proof_fulfill_intent` binding the operation, batch and receipt digest before
`POST /spaces/:space/proving/fulfill`. On advancement, require the exact
receipt on the latest unsent commitment in the pinned per-space database.
Use a read-only connection and check the native ID, index, roots and
receipt kind. A drained queue or a successful HTTP reply alone is
insufficient. A step may leave the chain tip receipt reference empty.
Confirm `proof_fulfilled` only after readback. Reopen may confirm a lost
reply from that same evidence. An intent without advancement remains
blocked for manual reconciliation. Never repeat the POST.

Before and after checkpoint and at the first-send fence, recheck completed
proof history, saved objects, native receipt bytes and verification. Invalid,
unrelated, uncertain or incomplete proof history blocks recovery readiness.
A proved or checkpointed unsent batch must pass the same native pipeline,
receipt and verifier checks during readiness as at checkpoint. Installed readiness
uses the attended runner’s order lookup and read-only proof checks for
receipts still in the SQLite write-ahead log of the running native service.
A matching handle root does not prove receipt application. Use a read-only
port with no submit, poll, receipt download or fulfillment capability. A missing port
for controller-owned work refuses readiness. Check an unattempted issuance
the same way while its commitment is still pending. An already sent or
retired batch requires its own recorded proof history and saved objects.
Do not look it up as the latest unsent native commitment.

Known-unsent release must refuse unresolved proof work before acquiring a
close identity or changing native state. Rebuilding a parent never erases
its uncertain prover history. The offline command checks the same evidence
before clearing controller recovery, as specified in
[reconciliation](RECONCILIATION.md).

These rules require exclusive native writer ownership and an intact
controller journal. They grant no authority to use a paid service.

| Case | Required evidence |
| --- | --- |
| O221 | Before each new native prover submission require a coordinated copy for the exact job, prior receipts and journal prefix. Lost acknowledgments and changed input refuse before billing. |
| O198 | A lost fulfillment reply advances only on exact native and saved receipt readback. Receipt loss blocks checkpoint and recovery. |
| O199 | A competing submitter or wrong root refuses before billing. Lost acceptance, failed verification and an unobserved fulfillment remain blocked across reopen without another effect. |
| O200 | Bearer credentials stay on the provider connection. Enforce digest acceptance, bounded transport and exact latest unsent commitment readback. |
| O201 | Verify both fold inputs and the exact prior step before dispatch. Preserve order and recheck both receipts at checkpoint. |
| O203 | Installed readiness reads a verified receipt still in the live SQLite write-ahead log. Missing orders, unavailable journals, verifier failure and changed or absent native evidence block readiness without provider access. |

The coordinated checkpoint port is a first-party TypeScript adapter, not test
database seeding. It stops `subs` through the configured command, requires the
status endpoint to refuse connections, copies the real subs data directory
without following symbolic links, creates consistent SQLite backup images of
the store and controller databases, records store and controller journal
positions in a manifest, verifies every copied subs byte against the stopped
source, requires the service still to be stopped, atomically publishes the
snapshot directory, starts `subs`, and waits for a valid status response. The
controller performs exact commitment/member/pipeline readback before and after
that snapshot. Only the post-restart readback permits `checkpointed`. If the
root or any member identity disappears or changes, the batch remains
unavailable to issuance and checkpoint inspection refuses; a later plausible
root is not silently adopted.

The local milestone fixture executes these commands in a child process with
Python absent from `PATH`, against the real TypeScript store HTTP boundary,
SQLite journals, a recording native HTTP service and actual filesystem copies.
Its native service is still a recording stand-in: the initial-commitment rule,
control, snapshot and refusal behavior are executable evidence, while real
Merkle proving, prover billing ownership, package acceptance and production
activation are not.

## Evidence boundary

Runtime amendment following external audit, 2026-11-13: the selected Python
controller now checks the exact native pipeline head, absence of a native
transaction ID, and every member's label, recipient script, root, commitment
index and unparked state during proving, before and after the coordinated
checkpoint, and before consuming its first-send arm. It rereads the head after
member reads. The post-arm check runs again immediately before `/broadcast`;
a failure there retains attempted uncertainty and never grants another arm.
An absent or changed head before arming refuses without consuming the attempt.
The checkpoint cannot become `checkpointed` if restart loses the commitment.

The existing restore helper `subs_holds()` only checks member roots and is
insufficient here: `/broadcast` selects the latest native commitment, which
may differ while older member roots remain unchanged. These checks require
the installation's exclusive native writer; separate HTTP readback is not an
atomic fence against an unsupported external writer. The installed controller follows the proof ownership rules above. A successful
source regression does not qualify native restart or a release package.

The `controller-preparation-*.test.ts` tests use real authenticated store
HTTP, SQLite, JSONL, native HTTP recording facts and child processes with
durable effect counters. They distinguish intentional exit 9 from ordinary
refusal at ownership, effect intent/completion, pending clear, stage and
commit boundaries. Tests cover before/after-forward reply loss, delayed
pending/sync/unpark effects, false acknowledgments, stale copies with native
ahead, strict malformed facts, stable pagination, capacity, immutable bindings,
complete committed membership and direct send fences. The existing controller
case fixture now supplies the same pinned public shapes and reads the actual
pending listener. Python focused tests exercise the active repairs and direct
mutation fences; actual HTTP Python preparation/crash composition runs from
the TypeScript suite.

The native service is a recording stand-in with made-up roots. These checks
establish source protocol and normal-process crash behavior, not real Merkle
commitments, proving, snapshot safety, Spaces sends, package acceptance,
whole-host recovery or production activation.

Runtime amendment, 2026-11-26: the shipped TypeScript controller now wires the
same checkpointed batch into issuance and certificate verification through the
normalized native/chain/certificate HTTP boundary. Before the first-send
attempt is marked or the store arm is requested, the exact native commitment is
reread; after a granted arm it is reread again immediately before broadcast.
Pre-arm loss leaves the attempt unused, post-arm loss records uncertainty, and
neither path broadcasts. A crash after the checkpoint database write but before
its journal append is repairable only by rereading the live commitment and then
durably appending the checkpoint acknowledgment; other gaps require recovery.
The local fixture evidence remains a recording native/chain/certificate
stand-in, not cryptographic certificate, wallet, prover or production native
qualification.
