# Historical pilot review boundary

This document records the superseded mixed-language review boundary for the
first fixed-price pilot. It is historical scoping analysis and migration input,
not a release proposal, independent review, acceptance evidence or authorization
to deploy, move funds or open sales.


## Status correction

`ca28ea1` is no longer proposed as a pilot release freeze. It is a behavioral
reference only. The corrected pre-pilot requirement makes all first-party
runtime code and project tooling TypeScript, with no Python dependency. This
conflicts with the mixed-language boundary described below, which is retained
as historical scoping analysis and as the reference behavior for the port. The
successor freeze must be named only after the TypeScript migration passes
installation, sale, refund and replacement-host recovery with Python
unavailable to project commands.

## Historical boundary

The behavioral reference is `ca28ea19ecd91333e0f515103590603ffa1f4f0a`, the
head of `spec/controller-recovery-contracts`. That commit contains PR24 through
`593b6bece79b2550658fc3b9962cfbfb0c47b9d0` plus the two controller recovery
contract specification commits. PR24 is the mixed-language migration reference;
PR25 states operation-ownership limits and prerequisites that reviewers must
apply to the all-TypeScript replacement. It is not a release freeze.

The current research head `a0bd72e3a740f5a3fcfed4990c936e176ef1ece4` is also
not a pilot freeze. It is ten commits beyond PR24 and carries the dormant
store-operation-journal stack. The last signed test candidate at `c63e96b` is
inside PR24 but is not a valid acceptance payload for the future all-TypeScript
release. Candidate acceptance must be generated from a successor frozen tree
after the migration gate passes.

No commit should be added silently to that successor boundary. If a review fix
is needed, advance the freeze explicitly, regenerate the candidate and repeat
every same-payload acceptance receipt required by the package gate.

## Stacked-change disposition

| Change | Disposition for this pilot review | Reason |
| --- | --- | --- |
| PR24 `typescript-host-recovery` | Include | This is the active TypeScript store, shipped Python controller/runner, native packaging and recovery implementation. |
| PR25 `spec/controller-recovery-contracts` | Include as governing specification | It changes no runtime, but it is the clearest statement of the native operation, prover and terminal-arm requirements that the selected controller does not yet satisfy. Reviewers need it in the same boundary. |
| PR26 `port/controller-offline-verifier` | Exclude and defer | It is a side branch and a read-only offline adapter. No runtime entrypoint selects it, so it is not needed to operate the pilot and should be reviewed with the later controller-replacement line. |
| PR27 `spec/store-operation-journal` | Exclude and defer | It is a proposed journal format and explicitly changes no runtime. |
| PR28 `port/store-journal-envelope-codec` | Exclude and defer | Dormant byte-custody code only. |
| PR29 `port/store-envelope-file-journal` | Exclude and defer | Dormant local-file journal slice. |
| PR30 `ci/package-fixture-progress` | Exclude from the runtime release; use separately as diagnostics | It is test/CI evidence tooling, not pilot runtime. If it is needed to investigate a fixture stall, review it as test infrastructure rather than hiding it in the runtime payload. |
| PR31 `port/store-envelope-ssh-journal` | Exclude and defer | Dormant encrypted SSH journal slice. |
| PR32 `port/store-envelope-outbox` | Exclude and defer | Dormant SQLite outbox slice. |
| PR33 `ci/package-fixture-ssh-reuse` | Exclude from the runtime release; use separately as diagnostics | Test/CI fixture behavior only. |
| PR34 `port/store-envelope-projection` | Exclude and defer | Dormant projection persistence slice. |

This boundary does not delete or reject the deferred work. It keeps the pilot
review tied to code that can affect the pilot. The dormant journal line still
needs its own model, reader, lifecycle and activation review before any runtime
use.

## Making PR24 reviewable

PR24 remains too large for one meaningful review pass. The freeze should not be
accepted on the strength of a green compile or a large test count. Independent
review should be split into at least these separately signed-off areas, each
against the same commit:

1. Specifications, the independent TypeScript model and coverage-gate rules.
2. Sales, holds, checkout, cancellation, refunds and buyer HTTP behavior.
3. Durable storage, journal confirmation, registry entries, runtime ownership
   and reconciliation.
4. Certificate readiness, native export formats, seller operations and operator
   inspection.
5. The shipped Python controller and attended runner boundary described below.
6. Native packaging, signing, systemd integration, secrets handling, updates
   and rollback.
7. Host recovery, encrypted recovery storage, restore provenance and operator
   rehearsal requirements.
8. Real-stack and regtest evidence, including whether each receipt is bound to
   the exact frozen payload.

A reviewer of one area should not be represented as approving the whole release.
The release decision needs an explicit integration review after the area reviews,
because the risks cross area boundaries.

## Selected controller boundary

The behavioral-reference controller is the shipped Python controller
and attended runner. The TypeScript controller under `ts/src/controller/` is a
development kernel. It is not wired as the deployed controller and its own
specification says it supplies no production controller switch.

The Python controller is conservative about commitment-send uncertainty. Before
the first `/broadcast`, it requires acknowledged order locks and intent, the
one-use store arm when bound entries are active, the exact native commitment head
and exact member recipients. An arm request failure inside its exception
handler, or a confirmed nonexclusive/invalid arm, is recorded as uncertain rather
than retried. A lost post-arm acknowledgment read has a narrower immediate
result: that read occurs outside the arm exception handler after the local
attempted flag is set, so the exception can propagate without an immediate
`broadcast_uncertain` record. The batch can remain `issuing` until reopen or
recovery, where the attempted evidence is treated conservatively. The operator
must not treat the absence of an immediate uncertain record as proof that the
arm did not execute. Every broadcast HTTP error, connection failure, timeout,
unusable answer and answer without a transaction id becomes
`broadcast_uncertain`. `retry_broadcast` always refuses to repeat a broadcast whose outcome is unknown. Later recovery uses
chain, mempool, wallet, store-entry and controller-journal readback. If an armed
entry has no known transaction, recovery stops for manual review rather than
inventing a no-effect outcome.

This prevents automatic double-send, but it is not the proposed operation-ledger
capability. There is no authoritative terminal_no_effect record for an uncertain
arm or broadcast after authority restart, no general durable native request
ledger and no automatic release of a provably unexecuted arm. PR25 states those
requirements; the selected controller does not implement them.

## Prover ownership

The selected controller's `prove` loop reads the `subs` pipeline. When it sees
no active proving job it appends a local `prove_push` journal record and then
posts `/spaces/:space/proving/push`. The response's job identifier is only kept
in the loop's local progress list. The journal intent is not a provider-owned
idempotency record and is not used to reconstruct or fence an ambiguous push.

A lost push response, uncertain provider acceptance or restarted controller can
therefore require operator reconciliation and can repeat or strand a proving
submission depending on what `subs` reports later. The pinned provider gives no
safe way to resolve that ambiguity: job state is in memory, lookup requires the
job ID, receipt retrieval removes the job, and submission has no idempotency
identity. Proving has no direct on-chain effect, but it can consume remote
prover work and is part of issuance availability. PR25 assigns job acceptance
and billing ownership to the prover and requires durable operation evidence.
That requirement remains unimplemented in the selected controller; the separate
TypeScript task is [PROVER-RECOVERY-TASK.md](PROVER-RECOVERY-TASK.md).

## Patched `subs` dependency

The recovery path depends on the U1(b) patched `subs` endpoint
`POST /spaces/:space/commit/txid`. During recovery, if restored `subs` has the
expected pending tree but lacks its transaction attachment, the controller uses
that endpoint to attach the already known transaction id after chain and wallet
checks. Without the capability, recovery waits instead of inventing attachment
evidence.

The native package pins a combined `subs` build containing the loopback, U1(b)
and fabric-seed patches. The U1(b) upstream submission is still a draft and is
not evidence of upstream acceptance. The pilot release therefore carries a
patched-upstream maintenance dependency that must be part of review: either the
exact combined build is accepted as the reviewed deployment input, or launch
waits for an upstream release with equivalent behavior.

The controller also assumes a sole native writer. `require_local_commitment`
verifies the visible head and members immediately before proving or sending,
but it cannot exclude an unrelated process with direct `subs` access. The
packaged service fence and deployment custody are therefore part of the safety
case, not optional hardening.

## Review outcome required

The release is not defined as ready merely by choosing this boundary. The
review must answer at least these questions explicitly: whether the conservative
uncertain-operation behavior is acceptable for the pilot's small fixed-price
scope; how ambiguous prover submissions are reconciled before repeated proving;
whether the patched `subs` build and sole-writer custody are accepted; which
PR24 areas received independent review; and which missing capabilities remain
launch blockers rather than operational limitations. Until those answers are
recorded and a fresh same-payload candidate passes acceptance, paid sales remain
closed.
