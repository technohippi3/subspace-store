# TypeScript controller preparation, entry and release kernel

The development controller under `ts/src/controller/` composes Effect with
the existing controller batch states. It now freezes, stages and verifies
one local commitment as specified in `CONTROLLER-PREPARATION.md`. Its issuance
input remains a preexisting checkpointed batch with a bound root and exact
sorted member IDs. It ports
the entry and first-attempt rules in `ENTRY-RECOVERY.md`, bound known-unsent
release/rebuild in `ENTRY-RELEASE.md`, B5's durable throttle and
interrupted-answer rules A20–A22. Uncertain-broadcast readback is composed
behind normalized positive-evidence ports, but no real chain, mempool, wallet
or `subs` readback adapter is supplied. Safe precommit retirement requires
concrete native preparation readback. The installed runner owns native step and fold
submission, encrypted receipt storage, verification and exact fulfillment
readback as specified in `CONTROLLER-PREPARATION.md`. The separate development
runner retains its explicit input-file interface. Hosted billing behavior and
replacement-host readiness require separate acceptance. Commitment
watching is composed behind normalized Core/spaced observation ports and the
store's bound commitment receipts. Certificate verification is composed behind
normalized message, anchor and verifier ports; no production `subs` message
adapter, root-anchor adapter or libveritas executable adapter is supplied. No
real chain adapter, unattended watcher, publication path or independent model
change is supplied.

The shipped Python controller and attended runner remain selected. The
TypeScript runner remains a development command seam with no polling loop,
native service setup or production deployment selection. The attended
preparation command can checkpoint one batch through the configured local
control/snapshot boundary in `CONTROLLER-PREPARATION.md`; that is not package,
systemd or whole-host recovery evidence. It supplies neither rebroadcast nor
unattended finality polling, publication, supersession or whole-host reconciliation. Real commitment-readback
adapters, those remaining ports and their real-native/package acceptance are
required before the controller can replace Python. Full Python removal remains
the target in `PORT-PLAN.md`.

The [preparation availability amendment](CONTROLLER-AVAILABILITY.md) defines
completed-owner abort and sent-batch progress through unrelated ownership.
Unknown request outcomes and post-arm recovery remain open. Prover ownership
has only the narrow attended-runner fixture integration described above.

The [mandatory protocol amendment](CONTROLLER-PROTOCOL.md) excludes older
JSON-only controller builds after abort activation and defines native proof
that a surviving paid member can complete a fresh batch after abort.

The proposed [recovery operation contracts](CONTROLLER-RECOVERY-CONTRACT.md)
govern the remaining effectful port. The current library does not implement the
new native operation ledger, terminal arm closure or prover deduplication.

## Ownership, storage and history

Opening acquires the existing lifetime database flock before schema work,
the journal factory or startup settlement. Scope closure releases it;
failed startup also closes the database and releases ownership. Concurrent
commands on one instance serialize through an Effect semaphore.

Only the controller's three-table batch/alert/recovery schema is admitted,
including its existing nullable additive migrations. Recovery rows may carry
nullable journal prefix sequence and digest evidence. Before replay that
evidence binds recovery to the history that established its need; replay
atomically advances it to the exact journal prefix written into the batch
rows. Unknown tables,
views, triggers, extra indexes and changed column/constraint definitions
refuse before schema mutation. A missing journaled batch or unfinished
recovery refuses with restore required. Admission is deliberately bounded;
it does not qualify arbitrary historical databases for cutover. Batch
membership and field shapes are checked. Preparation reconstructs and checks
the immutable tuple digest; issuance of supplied checkpointed batches still
trusts their digest. This kernel does not prove the frozen tree.

The controller retains the existing Python JSONL envelope:
`{"seq":1,"kind":"batch","batch":{...}}`. Other sequenced controller
events are preserved as opaque history, except for the explicitly validated
versioned rebuild-guard, preparation ownership/effect and prover
ownership/receipt records. Attended prover promises carry an ownership
lifetime. That lifetime is checked before submission-history inspection or
mutation and at later provider and journal-outcome boundaries: interruption
prevents later provider calls or journal appends after the database owner
changes, while an already durable dispatch or retrieval claim remains
non-retrying uncertainty. The store's DurableStore envelope
is separate. Complete prefixes require contiguous sequence numbers, valid
UTF-8, unambiguous JSON and validated batch rows. Previously read bytes
cannot change or disappear within an instance.

The local backend requires an existing dedicated directory. Before an append
mutates storage it checks that the complete serialized batch remains within
the shared 1,000,000-entry and 512 MiB cumulative-byte replay bounds. Append,
file fsync, directory fsync and exact readback then precede acknowledgment. The
existing `<name>.down` marker refuses access. This preserves Python JSONL
read/write compatibility; it does not give that legacy plaintext format a
cryptographic origin proof across independent starts.

Versioned global ownership and per-request staging effects preserve unknown
pending set/clear, sync and park/unpark outcomes across restart. No plausible
readback releases an unresolved request; the library refuses onward external
work for separately established reconciliation. Conservative local startup
safety evidence may still advance. A completed false
pending acknowledgment withholds progress while permitting its exact owner
to make a new request. One local commit intent is separately consumed per
batch/space. No automatic retry, root adoption or proof recovery is provided.
Older controller writers that ignore the ownership events must not alternate
mid-stage; compatible JSONL envelopes are not cutover qualification.

Preparation requires a loaded inspectable native space and an initial or
finalized prior pipeline. Pinned subs reports `has_pending=false` while a
finalized commitment awaits publication; publication does not block the next
preparation. Full stable staged and committed pages are bounded
to 10,000 rows, and capacity is checked before commit. The strict explicit
TypeScript selection API refuses a partly ineligible request; Python retains
its existing filtered selection.

The remote adapter retains the recovery client's `controller` stream and
`journal-read`/`journal-append` request and acknowledgment shapes. It checks
every returned object digest and sequence over the full bounded prefix. Before
an append mutates remote storage it checks that the complete serialized batch
remains within the shared 1,000,000-entry and 512 MiB cumulative-byte replay
bounds. For a lost append or readback response, the instance retains the
batch's starting sequence and exact serialized frames until final readback. A retry first
verifies the durable prefix and writes only the missing suffix; a mismatched
durable prefix refuses rather than overwriting or reinterpreting history.
Pending bytes are resolved before exposing history for another count, reset or
progress decision, including when the lost request never reached storage. A
transport outage never selects a local mirror. Tests exercise the transport
callback and Python-produced history; they do not qualify an installed
remote-backend cutover.

## Entry and one first-send opportunity

Before any entry lookup or creation, the controller durably saves and
acknowledges one stable random entry ID with the root and exact members.
The strict HTTP adapter rejects unknown or duplicate fields, changed IDs,
roots or member order, invalid phases/delegates and ambiguous booleans.
Requests have a finite timeout, a bounded response body, injected operator
credentials, no redirect following and no request retry or protocol fallback.
Each request uses its own connection. A pooled idle connection can be
closed by its server while the controller is stalled, for example by a slow
synchronous write, and a request sent on it fails unanswered. Every local
HTTP client in a process follows this rule, because a request is sent on any
idle pooled connection to its origin.
The native kernel adapter follows the same rule for every request,
including the commitment broadcast. A refused redirect is an unavailable
answer: the broadcast becomes uncertain and is never resent to the
redirect target.

When the registry adapter reports only "controller registry response
unavailable", it also publishes one record on the
`subspace.controller.registry-unavailable` diagnostics channel. The record
gives the route with any order identifier masked, the failed phase
(request, body or decode), elapsed time, any HTTP status and the error and
cause names and code. It carries no credential, origin, query or response
bytes. Publishing changes neither the error nor the request.

An absent entry is created with the same ID only after fresh member checks.
A recovered open entry must remain acknowledged and batchable. A closed
entry uses fresh converted-order checks; an open issuing entry uses the
issuing recheck. A failed binding enters the known-unsent release protocol.
An already armed entry becomes uncertain and cannot grant a first send.

Before requesting an arm, the controller verifies its exact live journaled
issuing intent and the store's exact live bound-entry receipt. The store
lookup itself obtains fresh payment observations and recomputes current
member eligibility and journal confirmation. The public internal `send`
boundary applies the same checks. A cached issuing record cannot bypass
payment-depth loss or a journal outage.

The durable local attempted flag is written before requesting the exclusive
one-use arm. After a successful exact arm grant, both live journals are
checked again before the sole broadcast call. An arm failure, missing reply,
repeated grant or lost post-arm confirmation writes uncertain state and its
alert together, with no broadcast. No reply, a transport truncation or unusable response after the
call likewise becomes uncertain. Responses retain up to 2,000 characters
and the original character count when truncated. Every second send refuses.
The uncertain-readback boundary looks for positive chain, mempool, wallet and
commit-status evidence through normalized ports. Positive mempool and wallet
observations form a set: exactly one unique transaction ID may be adopted,
matching observations agree, and conflicting IDs remain uncertain without
precedence. Malformed evidence fails closed. Finding nothing adopts nothing and
proves nothing. Adoption is appended to the controller journal before the
local row changes; when that acknowledgment is unavailable the positive
candidate is reported but not adopted locally. After acknowledgment and local
adoption, capture failure preserves the known broadcast and never permits
another send.

A successful response records its transaction ID before asking the capture
port for signed bytes. Capture failure preserves that known broadcast and
does not permit another call. Native adapters are trusted here to bind raw
transaction and ancestor bytes cryptographically to their transaction IDs.
The kernel checks shape and matching claimed identity only; the fixture's
made-up bytes are no evidence of native transaction verification.

### Host capture and replay (A15)

The TypeScript host records the known transaction ID first. It saves the
signed commitment and the complete unconfirmed ancestor list together.
Each input must identify a valid transaction and output. Each parent must
have either a positive confirmation count in an active block or readable
bytes and complete inputs of its own. Parents precede children and shared
parents appear once. Missing parents, malformed evidence, cycles and failed
reads stop capture. A read-only retry after restart uses the same ID.
Rebroadcast requires the journal to agree on ID, commitment bytes and
ancestors, including an explicit empty list when none are needed.

Host RPC replies must match the request ID and fit in 16 MiB. Only Core's
specific unknown-transaction response to `getrawtransaction` (code `-5`
with the mempool-or-blockchain absence message) establishes absence.
Unavailable indexes and unrelated errors stop the operation. For
`spaced` only a successful null `getcommitment` result establishes absence.
Host mempool readback checks the exact delegate outpoint with
`gettxspendingprevout` (`mempool_only: true`) and fetches only the reported
spending transaction rather than enumerating `getrawmempool`. Rebroadcast
checks single-transaction mempool presence with `getmempoolentry`, where
only Core code `-5` (`Transaction not in mempool`) establishes absence.
Host wallet readback paginates `walletlisttransactions` in 100-row pages
up to 100,000 rows, refusing overflow and skipping only explicit Core `-5`
absent transactions.

## Known-unsent release and rebuild

Release and release-resume compare local and complete journal history before
writing progress. Attempted, sent or contradictory transaction evidence
refuses. Legacy batch rows are normalized before that check, so absent
nullable migration columns are not mistaken for send evidence. A conflicting
batch binding refuses; stale progress cannot erase a newer send or intent.

The controller persists and acknowledges `releasing` before exact store
closure, then persists and acknowledges `rebuilding` before native work.
Live exact closed-entry confirmation and controller-journal checks immediately
precede rollback and parking. An armed observation records the exact delegate,
intent, attempted uncertainty and its alert atomically, including when the
local row claimed rebuilding. No native action follows an unavailable journal.

Fresh member inspections must carry known statuses outside issuing, ready
and fulfilled before first retirement, rollback and parking. This also covers
failed members and the rootless precommit path. Closing a new absent entry
ID does not prove that another entry no longer owns those orders. An already
retired parent's completion retry only validates its existing successor;
that child's later legitimate issuance remains allowed.

Native readback checks every exact recipient script and root. Rollback is
permitted only for the original complete root; all-null roots skip a rollback
that already happened. Mixed or foreign roots refuse. A rollback intent is
acknowledged first. Lost close, rollback or parking replies resume through
exact readback and idempotent operations. A rootless precommit batch can
retire only without entry, intent or any unresolved `commit_local_intent`,
and after fresh native head/prior-root and absent-or-exact null-member checks.
Missing preparation ports or advanced native state refuse before retirement.

After fresh observation the failed set can only grow. Persisted exclusions
from database and journal are unioned on restart, and rebuilding never
downgrades to an older releasing row. Failed handles are parked and every
member's script, null root and parked flag are checked. Parent retirement
and its sole frozen successor, or its all-failed alert, commit in one SQLite
transaction. The successor digest uses Python's existing sorted tuple and
spaced JSON encoding. Completion acknowledges child and parent; a newer or
conflicting child journal cannot be overwritten by an old parent retry.
A journaled child absent from the database still requires restore.

B5 counts distinct failed parents in acknowledged `rebuild_guard` history.
Retries, process death, intervening failures and resets cannot count an old
parent again. The third failed parent retires without a successor and alerts;
new issue and the internal send boundary wait for a later observed block.
A fresh successful issue binding and delegate read reset the global count
before intent/send. Resuming an existing intent preserves intervening counts
and cannot clear a pause. Historical paused parents remain childless after
later blocks and resets. Explicit operator rollback does not add a failure.
The legacy unbound-entry rollback path is retained only behind an explicit
port selection and still refuses any preparing batch with intent or possible
send evidence; the normal TypeScript store path remains bound-entry release.

The 2026-11-13 runtime repairs in `CONTROLLER-DESIGN.md` and `ENTRY-RELEASE.md`
also update the active Python controller: all-history failure-ID deduplication
and fresh all-member status checks before first retirement/native mutations.
Existing history is retained without retroactively rewriting old counts.
`CONTROLLER-PREPARATION.md` records the subsequent active Python extraction
and safety repairs: global staging ambiguity barriers, strict bound pending
receipts, one local commit opportunity and rootless native-ahead/send-evidence
refusal. Python remains selected; preparation is split into cohesive modules
instead of expanding the controller core.


## Bound commitment observation

Watching a broadcast commitment first validates the controller journal and
captures any signed bytes still missing, then reads the store's current
commitment revision before collecting chain facts. A locally superseded batch
is returned unchanged until live supersession-history recovery is ported; it
receives no ordinary observation, report or new journal frame. Core and spaced
tips are sampled at both ends of one observation; the transaction position,
exact commitment-root height and newest root anchor are read inside that
bounded snapshot. Heights are checked against the closing coherent tip, so a
transaction mined while the chain advances is distinguished from impossible
stable-tip data. A changed or inconsistent coherent tip retries up to three
times and then refuses. The normalized facts are transaction ID, tip
height/hash, mined height, exact same-height root visibility and anchor
height. No cached facts are reused for a retry.

The exact binding, expected store revision and complete observation are
acknowledged in the controller journal before the report is posted. A strict
HTTP client validates the receipt's binding, transaction identity, revision
increment, hashes, heights and derived phase/depth/coverage. If the store's live acknowledgment is
absent, the controller makes no local progress even when the store has already
committed the observation. After acknowledgment, the phase and mined height
commit locally; when a previously final commitment loses finality, the state
change and its single `finality_lost` alert commit in one SQLite transaction.
Only then is the resulting controller batch appended to the controller
journal. Certificate verification refuses while the batch is not final;
certificate status additionally distinguishes an unconfirmed observation and a
final commitment still waiting for anchor coverage.

## Bound certificate verification

`verifyCertificates` first performs the ordinary watched observation, then
requires an acknowledged store commitment observation that is final, covered
and bound to the controller transaction. Certificate evidence is normalized:
injected ports supply root anchors, the exact message bytes for a handle, and
a verifier result. The kernel owns the safety ordering and output validation.
It bounds messages at the store's 1 MiB certificate limit, requires successful
verifier exit with literal boolean `verified: true`, and requires exactly one
zone for the member handle and exactly one zone for the space. The member zone
must carry the exact recipient script and sovereign status; the space zone must
carry the batch commitment root at its mined height. A later root is otherwise valid under the
certificate specification but is intentionally refused here until later-root
chain inclusion is ported. Bytes are copied before verification so adapter
mutation cannot alter the bytes that are digested and delivered.

Immediately before each store callback, the controller repeats its coherent
chain observation and requires every normalized fact to equal the acknowledged
observation used for verification. It then journals a
`certificate_verification` event containing the batch, order, entry,
observation revision, root, height, SHA-256 digest and byte length. The raw
message is never journaled. Only after that journal acknowledgment does the
strict HTTP client post the exact verified bytes to `/operator/certificates`.
The client validates the receipt's exact binding, revision, root, height,
digest, length and boolean acknowledgment. A controller-journal failure or a
changed chain produces no certificate callback. A false store acknowledgment
withholds readiness confirmation. Certificate status uses current store
evidence rather than the controller's local success result. After the initial
final covered commitment lookup, every member must be `ready` or `fulfilled`
in both its inspected order and its exact order-journal evidence. That
evidence must also acknowledge the exact valid certificate, commitment,
immutable entry and arm, and must name the same commitment revision. The
final positive decision then uses one refreshed store lookup of the bound
entry, commitment and every member. That receipt must acknowledge the same
commitment revision and each member's exact ready or fulfilled order, valid
certificate, commitment, immutable entry and arm. Partial completion,
negative evidence, a revision change or certificate checkpoint loss remains
`awaiting_certificate_verification`; an unavailable journal endpoint remains
an error rather than positive evidence. This binds the positive result to one
coherent refreshed store view without requiring a certificate to be reissued
for an ordinary descendant observation.

The attended development runner now has an explicit `certify` command. It
validates the configured space and batch confirmation, calls the same kernel
verification path once, and reports each member as `verified` and `delivered`
only from the kernel's bound callback result. It performs no legacy anonymous
certificate delivery request. It does not notify `subs`, use a production
message/anchor/libveritas adapter or run unattended. Real libveritas
execution, real certificate-message lookup, real anchor production,
later-root verification and unattended polling remain unported.

## Bound relay fulfillment

`confirmFulfillment` first reads durable controller publication history. A
member whose row is absent, merely outstanding, or lacks final publication
status returns unconfirmed before any delivery-status lookup, relay lookup or
fulfillment callback. For a published member, the controller watches and
requires the same acknowledged final covered commitment evidence used for
certificates, validates the exact store delivery status at that revision, and
uses a normalized relay lookup result. The current TypeScript boundary accepts
only the batch root at its mined height; later relay roots remain unported.
The relay result must exit successfully, carry literal `verified: true`, the
exact handle and recipient script, sovereign status, and the batch root at its
mined height. The coherent chain observation is repeated before the callback.

The controller journals the final publication snapshot and then the exact
`verified_delivery` intent before `/operator/fulfillments`. That intent binds
the batch, order, entry, commitment revision, certificate digest, relay root,
height and proof digest; raw relay messages are not journaled. Only a strictly
validated acknowledged fulfillment receipt permits the local publication row
to become delivered. A failure at the exact `verified_delivery` append makes
no store callback. If the store commits fulfillment but cannot acknowledge its
journal entry, the controller receives the negative acknowledgment and leaves
the local row published. A reopened controller retries through fresh
commitment, delivery-status and relay checks plus the idempotent callback. The
store preserves its first fulfillment receipt, and only the acknowledged
callback permits the local row to become delivered. The retry reuses the
previously journaled final publication row. Publication input validation now
uses a normalized recording publication port: invalid chunks, a locally
non-ordinary or superseded commitment state and a changed chain make no
external call, and the durable outstanding set is journaled before
publication. A real Spaces `/publish` adapter, publish-reply loss and
retry behavior, and external no-republication evidence remain unported.
Production relay and libveritas adapters, malformed-reply cases and unattended
polling remain unported.

## Restart and evidence

An intact local issuing row with attempted false can resume after fresh
checks, even when its intent was acknowledged before the interruption.
Attempted true becomes uncertain before callers receive the controller.
Uncertainty and its alert commit atomically; an unavailable journal leaves
the local result durable for later acknowledgment without a second alert.

An older checkpointed database may adopt a newer matching journaled entry
identity. Adopting a newer issuing intent means the local attempted evidence
was lost, so the result is uncertain even if that journal row has attempted
false. A later acknowledged sent state is adopted with its bytes and one
database-behind-journal alert. Conflicting immutable identity or intent
refuses startup. Startup never contacts native or registry ports or sends.

The `controller-port-*.test.ts` and `controller-rebuild-*.test.ts` production tests use real SQLite and the
existing TypeScript store's authenticated HTTP listener. They cover A20–A22,
A24–A26, O16, O19 and the arm-loss portion of O23. Entry reply loss before
and after forwarding exercises the O15 boundary. Release adds O23–O26,
A27–A32 and B5 composition checks. Commitment observation adds A33 with a
controller-journal outage, a fault at the exact observation-intent append,
pre-report frame comparison, an unacknowledged store report, fresh retry
facts, loss of finality and certificate refusal. A34 adds changed-tip retry,
three unresolved changing observations and same-depth root-height mismatch.
A35 exercises malformed, inconsistent, mismatched and valid commitment
receipts, including an invalid report response that leaves durable intent
inspectable and controller state unchanged. A separate regression preserves a
locally superseded batch without reports until supersession recovery exists.
Certificate verification adds A36, with recording-verifier evidence that the
journal contains the exact public metadata before each bound callback and that
raw bytes stay out of that journal. A37 covers exact-event journal failure,
changed-chain reobservation and an unconfirmed store callback. A38 exercises
valid and mismatched certificate callback receipts, while the certificate
regressions cover ambiguous verifier rows, all-member verified status, partial
completion, negative journal evidence and finality loss before or after the
last member's journal evidence. A39 uses the Python-free attended runner
process twice, reports each member's bound verified/delivered result and
records zero legacy anonymous certificate-delivery requests. A40 seeds one
published and one unpublished durable member, proves the unpublished member
makes no delivery lookup or fulfillment callback, and compares the durable
verified-delivery intent with the exact fulfillment callback before forwarding.
A41 faults the exact verified-delivery journal append, interrupts store
journal acknowledgment after the fulfillment commit, retries on a reopened
controller through fresh checks and one idempotent callback, and preserves the
first fulfillment receipt before local delivery completion. A42 exercises
valid, unacknowledged and malformed delivery-status and fulfillment receipts
directly, counting exactly one request per attempted bound endpoint. A43 makes
no external publication call for an empty, duplicate or foreign chunk, a
failed outstanding-set journal append, a locally superseded commitment or a
changed coherent chain snapshot, and a valid control publishes one label before
interpreting final and temporary statuses differently. A retry selects only outstanding members, leaves delivered rows unchanged, journals each confirmed final status before reading the next label and republishes only genuinely unknown outcomes.
Child Node processes exit
after entry identity, store entry, intent, local attempt, arm, send, release
and closed progress, rollback intent/effect, parking, atomic retirement,
child/parent acknowledgment, guard acknowledgment and fresh-binding reset,
then restart over retained files. Separate tests read Python-produced
SQLite/JSONL and read TypeScript appends using the Python Journal, reject
malformed histories/schema, and force a SQLite alert failure to prove the
uncertainty and retirement transactions roll back as units. A separate Node
recording recovery command exercises remote mixed-event loss before and
after persistence. The Python HTTP controller fixture also reproduces the
forgotten-entry refusal against the actual TypeScript listener. These are
process/protocol tests, not SSH or native-wallet qualification.

Broadcasts and native capture are recording stand-ins. These checks establish
source-level controller/store composition and normal-process restart only.
Preparation adds real store/native-recording HTTP and child-process tests
described in `CONTROLLER-PREPARATION.md`; their generated roots are not
native cryptographic evidence.
They do not establish real Spaces sends, native-byte validity, installed
package acceptance, whole-host recovery or a production controller switch.
