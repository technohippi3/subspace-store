# Prover recovery task

The [installed protocol](spec/CONTROLLER-PREPARATION.md#installed-proof-ownership)
uses the native next and fulfill endpoints, the controller journal and a
digest-addressed provider. The controller verifies receipts before applying
them. The historical UUID service and development runner below have different
contracts. Hosted provider acceptance and operator recovery remain open.
This assessment grants no permission to submit, repeat or bill proving work.

## Provider evidence at the pinned build

The pinned `subs`/`subs-prover` source is `4dcc9237af3a807497d4b1532729842ee5dcdb68`.
Its provider API accepts a binary proving request at `POST /prove` and returns
`202 Accepted` with a fresh server-generated UUID `job_id`. The request has no
client idempotency key, proof identity, input digest or duplicate-suppression
field. Repeating the same bytes can create a second job with a second job ID.

The provider exposes `GET /jobs/:job_id` and `GET /jobs/:job_id/receipt`. Those
lookups are useful only when the caller already knows the job ID. The pinned
status response carries `job_id`, `job_type` and a lowercase
`pending`, `processing`, `complete`, `failed` or `cancelled` status. The job
table is an in-memory `HashMap`; a provider restart loses it. A 404 therefore
means only that this running provider does not know the ID. It is not evidence
that a job was never accepted, never ran or never incurred cost. A receipt
request for an incomplete job returns 400 before removal. A completed receipt
pull returns `200` as `application/octet-stream` and removes the job, so a
later lookup can 404 even after successful completion.

`subs` writes its local `job:<space>:<commitment>:<step|fold>` key only after
it receives and parses a successful submission response. If the provider accepts
the job but that response is lost, neither the controller nor `subs` learns the
job ID. There is no provider API to enumerate jobs or look one up by input
digest. The background polling path treats a 404 as disappearance, deletes the
local job key and comments that the job can be pushed again. That behavior is
unsafe as an ownership rule for the store: it can duplicate work and billing
after provider restart or after receipt collection.

The pipeline's `proving_job_active` flag is a local `subs` cache fact. It is
not provider acceptance evidence and cannot resolve a lost submission reply.

### Local source and patch review

At the pinned revision, `prover/src/server.rs` sets a 512 MiB request
body limit and can require bearer authentication on every route, including
health. It assigns a fresh UUID to each accepted step or fold job. Neither
the deployment endpoint's authentication nor proxy limits follow from this
source. The attended runner limits submitted input to 16 MiB and receipt
recovery to 32 MiB independently. A larger destructive response can leave
a receipt claim unresolved.

In `subs/src/routes/proving.rs`, `push_to_prover` stores the returned ID
after the response. In `subs/src/background.rs`, `poll_job` drops that key
on a 404. Treat the controller journal as the source of submission ownership.
Restoring that journal intact is a prerequisite. If it is missing or rolled
back, stop and reconcile with the provider. An empty history cannot prove
that the provider never accepted a job.

The U1(b), fabric seed and loopback patches applied together to a disposable
copy of the pin. With Rust 1.94.1 the locked `subs-core` library run of
`attach::tests` passed all seven tests. The patch adds
`POST /spaces/{space}/commit/txid`. Repeating the stored ID succeeds and
a different stored ID conflicts. For a new attachment, `core/src/attach.rs`
requires a synced chain view, the matching local root and height, and a
unique transaction committing that space and root in the indexed block.
Conflicting wallet evidence refuses attachment. This checks the decision
function only. The six locked `subs-prover` progress tests passed locally.
They cover progress accounting and provide no evidence of job persistence.
Deployment still requires review of U1(b), an approved
build and recovery against the intended nodes. None of these patches
changes job durability or receipt consumption.

## TypeScript implementation status

`ts/src/controller/prover.ts` implements the journal-backed ownership kernel
for one proof operation. Its local operation key is the exact space,
commitment and proof kind, matching the shape of the reference job key. The
first record binds that key to the exact input digest, provider endpoint and
price/billing context; changed input or changed submission context under the
same key refuses rather than becoming a new billable operation. The recorded
operation value remains the digest of the complete identity so records written
by the preceding slice still resolve; local-key matching is derived from each
recorded identity rather than by discarding that history. It records the exact
operation identity and a non-retry dispatch claim before submission. The claim
is acquired under an operating-system file lock so concurrent processes cannot
both move from no claim to provider submission; only the process that persists
the claim submits during that invocation. The provider call remains outside
the lock, while the later acceptance or uncertainty journal write is again
serialized under it so concurrent operations cannot allocate the same journal
sequence. This is a same-host serialization mechanism, not cross-host consensus.
Unanswered dispatch and accepted-job records in both historical journal
formats are recognized without another provider call. When either historical
operation record exists before dispatch, its recorded identifier is carried
through dispatch and outcome recovery; only a newly created operation uses the
full-identity digest. An unanswered or ambiguously acknowledged dispatch is
operator-visible uncertainty across process restart, and neither uncertainty
nor a known job ID permits another submission. Provider acceptance and journal
acknowledgment are separate outcomes: a durable acceptance recovers by job ID
even if its journal reply was lost, while a dispatch without durable acceptance
continues to block replacement.

The runner validates the returned ID, job type and status on ordinary
polls and before collecting receipts. A changed job during lookup stops
collection. Submission and collection each require readback of the exact
claim just written. A completed receipt must read back with the expected
job, claim, length and digest before the runner reports it ready. A missing
completion after a pull leaves a surviving claim uncertain. Fixture tests
drop acknowledged writes and check the provider call counts on reopen.

The kernel also has a narrow destructive receipt-retrieval slice. It first
uses the known job ID for a non-destructive status lookup and does not create
a retrieval claim unless that response is complete, has the requested job ID
and has the matching step or fold job type. The pinned provider has no
non-destructive receipt size lookup. Before writing even a retrieval claim,
the kernel therefore establishes that the journal can hold the worst-case
serialized history for a supported 32 MiB receipt: the claim, every maximum
size chunk and the completion metadata, including base64 inflation and journal
framing. If the byte or entry replay bound cannot hold that history, retrieval
refuses before `GET /jobs/:job_id/receipt` and before any journal mutation.
This is a capacity check under the controller's serialized ownership, not a
cross-writer reservation mechanism. When capacity exists, it journals a
non-retry `prover_receipt_claim` binding the recorded operation, job ID and
claimant under the same file lock. The provider request remains outside the
lock. A bounded non-empty receipt body is streamed with a hard 32 MiB byte
count, independent of `Content-Length`. It is written back under the lock as
ordered 512 KiB chunks, deliberately below both the recovery client's logical
journal-record bound and the narrower object boundary enforced by the fixture.
Each chunk carries its index, bytes and digest; a small completion record binds
the operation, job ID, ordered chunk digests, total byte length and
whole-receipt SHA-256 digest. A completion without its ordered chunks is
invalid, while chunks without completion are operator-visible incomplete
recovery and leave the original claim in force. Existing inline receipt records
remain readable. A lost, malformed, oversized or missing receipt reply becomes
non-retrying uncertainty; an unanswered claim is itself uncertainty across
restart. A 404 before that claim creates no retrieval claim, while an existing
receipt, claim or uncertainty prevents another pull. Receipt journal
acknowledgment is separate from the provider response: a durable receipt
recovers its exact bytes even if the journal reply was lost, while a claim
without a durable completion continues to block retrieval. The stored bytes
are opaque transport evidence bounded at 32 MiB in this fixture slice; they
are not a cryptographic proof verification.

The attended TypeScript runner now has a narrow development integration of
that kernel. Its command seam accepts
`prove <commitment> <step|fold> <input-file> --confirm <commitment>`,
`prover-status <commitment> <step|fold>` and
`prover-receipt <commitment> <step|fold> --confirm <commitment>`. The prove
command requires an exact commitment confirmation and an operator-supplied
input file. The receipt command is explicit because pulling a receipt consumes
provider state. The runner hashes the exact prove input bytes, binds the digest
with the configured provider endpoint and billing context, and submits through
the injected provider port. Status and receipt recovery use the journaled proof
identity, so neither depends on the input file still existing. Prove and
receipt retrieval are fenced by the controller's live preparation history: a
retained global preparation owner or unresolved preparation effect refuses
before a new claim or provider call. The runner's journal factory is lazy; the
controller's first factory call happens after database ownership is acquired,
and the resulting shared instance is used for startup, fencing and prover
ownership. Prover writes therefore cannot interleave with batch writes in
another runner process on the same host. The runner also passes an ownership
lifetime into the prover kernel and invalidates it when the Effect is
interrupted. The kernel checks that lifetime before inspecting or mutating
submission history under the claim lock, and again at provider-transition and
journal-outcome boundaries. A late preliminary lookup cannot create a claim or
contact the destructive receipt endpoint. Once a dispatch or retrieval claim
is in flight, the old invocation cannot append after ownership passes, even
when the provider has already consumed the receipt but not returned its bytes;
the durable claim remains operator-visible uncertainty and blocks a repeat. A
status lookup transport failure returns the durable operation and job ID with
`lookupUnavailable`, while a provider 404 remains a distinct `missing` result.
The Python-free runner fixture uses a local recording HTTP provider and
separate runner processes. It demonstrates a lost acceptance reply as visible
uncertainty with exactly one submission, a stop after the durable claim but
before the provider request with zero provider calls, retained preparation
ownership or an unresolved preparation effect refusing with an unchanged
journal and zero provider calls, and a known job ID surviving restart with a
later 404 causing no replacement submission. It demonstrates exact receipt
chunked exact-byte and digest recovery at 768 KiB and at the advertised 32 MiB bound with one pull across restart, incomplete recovery before the completion record with zero additional pulls, a consumed receipt's
later 404 preserving the job and receipt metadata, a lost receipt reply as
non-retrying uncertainty with one pull, and a stop after the retrieval claim
but before the provider request with zero pulls. A reduced journal byte limit
demonstrates capacity refusal before the destructive pull with zero pulls,
unchanged history and successful reopen. Cancellation during a held receipt
lookup allows a second database owner before the lookup is released, after
which the old invocation makes zero pulls and leaves byte-identical history.
Cancellation after prover dispatch leaves exactly one provider call and durable
uncertainty across reopen. A provider lookup transport failure returns that
durable job ID as `lookupUnavailable` without another submission.

This remains fixture evidence only. It does not construct native proof input,
cryptographically verify a receipt, advance a batch from `committed_local` to
`proved`, implement unattended polling recovery, supply a production
authenticated provider adapter, map the native profile's `proverUrl` into this
runner seam, or establish the production source and schema of billing context.
It does not implement prover-specific restore, replay or journal-loss
detection; ordinary process restart is covered, while loss or truncation of
the controller journal remains outside this slice. It does not qualify the
real provider contract and does not authorize any paid or remote prover.

## Required controller behavior

Before the first submission attempt, the TypeScript controller must durably
record a proof operation identity binding the exact space, commitment, proof
kind, input digest, provider endpoint and price/billing context. It must record
a non-retry dispatch claim before forwarding the request. The claim is not
evidence of provider acceptance; it only prevents silent reinterpretation.

If the provider has no reviewed duplicate-suppression capability, any lost,
malformed or ambiguous submission reply becomes an uncertain prover submission.
The attended runner must expose that state and automatic submission must stop.
The runner may poll a positively known job ID, but it must not submit a
replacement. A local journal entry, a 404, an empty pipeline, provider restart
or missing receipt never establishes no acceptance or no billing.

If a reviewed provider capability is added, it must bind duplicate suppression
to the exact proof identity or input digest across provider restart and billing
records. Only then may the controller retry the identical submission through
that capability. Recovery of an already bound job may poll status and retrieve
its receipt, but receipt retrieval must be treated as destructive provider
state and verified before the local job is retired.

## Pass criteria

The task is complete only when all of the following are demonstrated:

1. The exact provider API contract used by the deployment is documented,
   including authentication, request bounds, job lookup semantics, receipt
   consumption, persistence across restart and billing/duplicate behavior.
2. The controller journals proof identity and dispatch intent before the first
   provider call, with exact bytes or digests sufficient to distinguish a same
   retry from changed work.
3. A lost reply after a recording provider accepts the job produces an operator
   visible uncertain submission and zero automatic repeat submissions across
   runner restart.
4. A reply lost before dispatch produces zero provider calls and does not
   create a second ambiguous attempt when reopened.
5. A known job ID can be polled without submitting; a 404 after provider
   restart or receipt consumption never authorizes a replacement.
6. If duplicate suppression is claimed, the same proof identity across provider
   restart returns or preserves the original acceptance/billing identity, while
   changed input under the same local operation refuses.
7. Tests run with Python unavailable to the command and recording ports assert
   exact provider call counts, job IDs, receipt pulls and restart behavior.

The local runner fixture now supplies evidence for the journaling,
lost-reply, pre-dispatch-stop and known-job 404 behavior in criteria 2 through
5, together with destructive receipt-pull counts, exact bytes and restart
behavior required by criterion 7. The installed protocol adds native integration and
verification. A hosted agreement covering billing, retention and duplicate
suppression still requires independent acceptance under criteria 1 and 6.

This task does not authorize use of a paid remote prover. Fixture providers
must be local or explicitly authorized test infrastructure.
