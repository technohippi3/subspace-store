# Native operator commands

The first profile uses an existing Ubuntu 24.04 amd64/systemd 255 host with
Node 24.14.0 and OpenSSL 3 (Python is not required on the target host). Core 31.2, spaced, the selected wallets, prover and relay
must already be ready. The installer owns the store, subs and HTTPS services.
Use the exact candidate's acceptance record and `NATIVE-PACKAGE.md` alongside
these commands. Paid sales remain closed until both the buyer and operator gates pass and `workspace_owner` authorizes activation.

The target host must provide Node 24.14.0 and OpenSSL 3
at `/usr/bin/openssl` before invoking the bootstrap installer. The payload
also bundles `bin/node` (Node 24.14.0).

## Prepare the artifact and host

Launch the existing Core and spaced processes with `umask 077`, or retain
`UMask=0077` in their existing systemd units, on every start. Set
`core.cookiePath` and `spaced.cookiePath` to their current native-generated
cookie files. Verify after every upstream start that both cookies are regular,
single-link files with mode 0600, accessible to the root installer, with no
symlink at either configured file path. Keep cookie values in those protected files.

The installer and profile generator create their public directories with
explicit traversal permissions even when the operator uses `umask 077`.
Existing parent-directory permissions are retained; provision those parents
so the service accounts can traverse the installation and configuration paths.
Do not broaden wallet, checkpoint or credential directory permissions.

Keep signing keys, native input profiles, wallet backups and deployment state
outside the public checkout. The native input profile must bind all ten binaries
and their owned build manifests. Assemble from clean reviewed source into a new
directory outside the checkout, then sign with the independently controlled
release key. The shell variables below are explicit operator-selected paths.

```sh
node deploy/native/assemble.ts --repository "$store_source" \
  --packaging-source "$store_source/deploy" --native-profile "$native_inputs" \
  --destination "$candidate_workspace/payload"
node deploy/native/release.ts --source "$candidate_workspace/payload" \
  --output "$candidate_workspace/release" --release "$release_id" \
  --source-commit "$source_commit" --signing-key "$offline_signing_key"
"$candidate_workspace/payload/bin/node" "$candidate_workspace/payload/native/profile.ts" --input "$profile_input" --output "$generated_config"
```

Use `native/profile-input.example.json` as the input shape, replacing every
network, wallet, origin, endpoint, policy and limit with reviewed values. An
optional bare `operatorEmail` string may be added to the profile input so
generated `store.json` displays a contact mailbox on incident and rejected-key
order pages.
`native/inspect-native.ts --help` describes read-only wallet identity inspection.
For updates, the release builder accepts explicit `--upgrade-from` predecessors
and `--rollback-to` compatible targets. Matching database DDL alone is insufficient.

The profile generator reports the fixed host configuration destination.
Provision its files, the independently trusted release public key, the pinned
recovery SSH host key and the encrypted systemd Infisical bootstrap. The exact
role names and secret scopes appear in generated secrets.json. Prepare original
wallet backups and their digest manifest through the onboarding procedure in
`../docs/spec/HOST-RECOVERY.md`. Keep the decryption key independently recoverable.
Provision the reviewed bootstrap installer with its sibling modules before the
first install; the wallet host receives no release signing secret.

## Install and configure the seller

The same bootstrap entrypoint verifies and applies the signed artifact for both
manual and Alchemy installation:

```sh
sudo node "$bootstrap_installer" --config "$installation_config" apply \
  --manifest "$release_manifest" --signature "$release_signature" --artifact "$release_archive"
sudo node "$bootstrap_installer" --config "$installation_config" status
sudo "$current_release/bin/node" "$current_release/native/seller.ts" --config "$installation_config" diagnose
sudo "$current_release/bin/node" "$current_release/native/seller.ts" --config "$installation_config" space add "$space"
sudo "$current_release/bin/node" "$current_release/native/seller.ts" --config "$installation_config" name list "$handle" "$price_sats"
sudo "$current_release/bin/node" "$current_release/native/seller.ts" --config "$installation_config" admission set "$window_seconds" "$maximum_requests" "$maximum_orders"
```

A fresh install stays paused with waitingSellerSetup=true and productionReady=false.
Seller changes preview their effects by default. Repeat the reviewed command
with `--apply` to persist it. The same CLI provides price, reservation,
withdrawal, reopening and global or per-space pause operations. Old invoices
retain their acknowledged terms; the review pause at ten conversions remains.
The owner buyer-client test still needs the identified client build and platform.

## Update and recover

Apply a new signed release with the same install command. Live holds and uncertain
operations block maintenance and are reported; there is no fixed drain timer.
A compatible rollback uses that command with `--rollback` and the earlier
verified artifact. Both its compatibility epochs and signed whitelist must match.
Current databases and wallet history survive the rollback.

Provision the matching bootstrap first for offline worker supervision
(O219), even on controller journal epoch 4. Check its inventory digest.
A dry run with an older bootstrap can accept the release schema and still
lack the updater descriptor required by the new reconciliation wrapper.
Keep the supervised bootstrap and payload together for recovery and
rollback. After a lost apply reply, inspect status and the journal for
`subspace-<installation>-offline.service` before retrying. A client timeout
can leave the remote installer in progress.

Before updating from controller journal epoch 2 or 3 to 4, provision a new
versioned bootstrap directory containing the reviewed installer and all sibling
modules. Verify its file inventory through the same independent review and trust
path used for initial bootstrap provisioning. Keep the existing release public
key. A payload update does not replace this separately provisioned bootstrap;
an old verifier refuses the epoch 4 manifest with `unsupported-release-schema`.

Reconcile every prior proof job and interrupted submission before updating.
Keep admission paused. Generate the runner, installation and maintenance
credential references together. Only the runner receives the HTTPS provider
origin and maintenance `prover-token` path. Check digest-addressed acceptance
on a disposable network first. Refuse startup if any old job key remains.
Verify that the native service has no provider endpoint or token. Never clear
an unknown job by hand to force an upgrade.

Point `bootstrap_installer` to that reviewed successor and run the following
preflight with the exact signed update inputs before maintenance. For Alchemy,
update its explicit `installer` path to the same reviewed bootstrap. Retain the
bootstrap inventory digest with the candidate's acceptance index. Do not edit
installed receipts or relax schema checks to make an old bootstrap accept it.

```sh
sudo node "$bootstrap_installer" --config "$installation_config" apply \
  --manifest "$release_manifest" --signature "$release_signature" --artifact "$release_archive" --dry-run
```

After this succeeds, apply with the same inputs and bootstrap path. Downgrading
to a schema-2 package remains prohibited, including before the first abort.

Cached releases and attended recovery now require the complete authenticated
file set. Unexpected code, bytecode caches, empty directories, links or unsafe
permissions refuse before payload execution. The installer does not delete
these additions or repair their permissions. Preserve the suspect cache for
inspection and restage the authenticated artifact through attended maintenance.
Do not edit its manifest or receipt to bless it. The current pilot payload
uses the bundled Node executable. The historical Python baseline and test
harness stay on the development side of the release boundary.

Treat an upstream restart or cookie rotation as attended maintenance. Pause
admission and inspect reported blockers before a planned restart. Once Core,
spaced and both selected wallets are current at the same tip, verify both new
cookies and use the paused recovery command below to refresh the managed store
and subs credential copies. Their existing LoadCredential copies stay unchanged
until those units start again. Complete blocker review and fresh readiness
checks before explicitly resuming admission.

After restoring original wallet identities and completing rescans, run:

```sh
sudo node "$bootstrap_installer" --config "$installation_config" recover --confirm "$installation_id"
```

If Infisical is unavailable, supply protected attended role files and explicitly
add `--attended-credentials`. Both the independent decryption key and storage
credentials are required. Successful recovery starts paused; unknown armed
transactions retain quarantine. Inspect diagnostics instead of clearing flags,
latches or ownership files by hand.

## Attend a recovered preparation

Keep admission paused and the old host fenced. Check the exact signed
release, installation ID and acknowledged recovery result. A changed tip
can require another recovery run. A result of `prepared-pending` or
`proving-pending` leaves both readiness flags false. Review each restored
delivery on the paused store. Reverify the certificate and resolve the
matching incident together. Preserve the original fulfillment.

For the normal maintenance credential source, use the installed runner
as root from the release's TypeScript directory. Run these commands only
on the selected replacement. Keep the output private. The runner takes
the shared installation lock and the native fence checks the parent
process, working directory and bundled executable. Do not run an update,
another runner or another recovery at the same time. Installer status
also refreshes credentials and opens the controller. Wait for continuation
to exit before running either status command.

```sh
run_installed_subspace_runner() {
  sudo systemctl start "subspace-secrets-${installation_id}-maintenance.service" || return
  sudo /bin/sh -eu -c '
    current=$1
    config=$2
    shift 2
    cd "$current/app/ts"
    exec "$current/bin/node" src/runner.ts "$config" "$@"
  ' runner "/opt/subspace-store/$installation_id/current" "/etc/subspace-store/$installation_id/runner.json" "$@"
}
run_installed_subspace_runner status
```

For `proving-pending`, require the matching `committed_local` batch and
one `proving_pending` wait in the preparation report. For a recovered
`proved` batch, continuation takes the final checkpoint. An already
`checkpointed` batch needs no new proof. Confirm the exact batch ID,
provider authorization and remaining budget before continuing. The
command can start a new billable step or fold if none was dispatched.

```sh
run_installed_subspace_runner continue "$batch_id" --confirm "$batch_id"
```

An accepted job is polled by its original ID. A saved receipt is verified
locally. Continuation runs outside the offline recovery service and can
stop and restart the native service during a checkpoint. Keep the session
attached. If it is interrupted, inspect status and the two journals again.
The replacement diagnostic expires when the controller journal advances.
An unavailable job, interrupted provider effect or lost fulfillment
requires investigation. Never retry a consuming request by hand. A
checkpoint grants no permission to issue or reopen sales.

## Quarantine runbook

A store or controller quarantine stops normal service startup and blocks sales
until verified evidence settles the installation's state. Follow these hard
rules on every quarantine event:

- Keep admission paused throughout diagnosis, recovery and post-recovery review.
- Fence the old host before starting a replacement: stop its store, subs and
  proxy units and revoke or block its wallet, recovery SSH and remote journal
  access. The local maintenance lock never fences another machine.
- Never clear recovery markers, `recovery.json`, startup latches or quarantine
  flags by hand. Never resubmit a proof job outside guarded `runner.ts continue`,
  never repeat a fulfillment by hand and never roll back or discard an armed or
  uncertain commitment manually.

### Supported exits versus manual disposition

Supported exits are strictly those defined in `docs/spec/RECONCILIATION.md`.
Do not invent additional exits or bypass failed checks.

| Quarantine state | Supported exit | Required operator action after exit |
| --- | --- | --- |
| Complete known bound histories (`O88`) | `recover` / `reconcile` -> paused normal start | Verify paused status, reverify invalidated certificates and resolve restore incidents before any maintenance or reopening. |
| Interrupted broadcast reply with positive Core mempool or active-chain spend of exact delegate and root (`O98`) | `recover` / `reconcile` -> adopts exact `txid` and archives bytes/ancestors (`issuance-pending`, paused) | Wait for mining and finality; never send a manual or repeated wallet broadcast. If the adopted transaction later leaves both the active chain and the node mempool, use only attended `runner.ts rebroadcast <batch_id> --confirm <batch_id>` once its own checks allow it. |
| Restored first delivery on a final anchored commitment with only `application_restored` incidents (`O216`) | `recover` / `reconcile` -> `delivery-review` (paused) | Reverify each restored certificate (`runner.ts certify`) and explicitly resolve each restore incident before further maintenance. |
| Completed unsent preparation (`proved` or `checkpointed`) matching exact remote snapshot, live native tree, unspent delegate and incident-free members (`O209`–`O215`) | `recover` / `reconcile` -> `prepared-pending` (paused) | Confirm batch identity and run guarded `runner.ts continue` to finish checkpointing before any attended issuance. |
| Single keyless `committed_local` batch with exact `prove-<input SHA-256>` snapshot and no dispatch, one digest-addressed accepted job, or one verified saved receipt (`O222`) | `recover` / `reconcile` -> `proving-pending` (paused) | Confirm batch ID, provider authorization and spend budget, then run guarded `runner.ts continue`. |

The following quarantine states have no supported automatic or CLI exit. Leave
the installation quarantined and paused, preserve all logs, databases,
snapshots and journals untouched, and escalate for a separately reviewed
`operator` and `workspace_owner` decision:

- Unknown armed transaction identity with no positive Core mempool or
  active-chain spend evidence (`A52`, `O98`), or conflicting positive broadcast
  readback evidence (`O98`).
- Attempted or intent-bearing unarmed open entry, missing batch-to-entry
  binding, or unbound `issuing`, `ready` or `fulfilled` order (`A53`, `O207`,
  `O208`).
- Missing or older coordinated snapshot, or a locally committed batch without
  its matching `prove-<input SHA-256>` snapshot (`O210`, `O223`).
- Host loss after native proof fulfillment intent before the next coordinated
  snapshot, an unresolved destructive receipt claim, or a missing, failed or
  cancelled provider job (`O202`, `O223`).
- Active hold still open (wait for the hold to expire rather than clearing it),
  or an uncertain refund send whose broadcast outcome is unconfirmed.
- Any unresolved recovery incident on a member of a prepared batch, or any open
  incident other than `application_restored` blocking delivery review (`O215`,
  `O217`).
- Missing, truncated, corrupt or unavailable store or controller journal, or
  mismatched wallet, Core or Spaces state (`O90`, `O95`, `O96`, `A54`).

### Buyer communication and unresolved payments or refunds

The `operator` identifies affected orders from read-only inspection of the
paused or quarantined store records and, with `workspace_owner` authorization,
contacts affected buyers through the configured `operatorEmail` or private
operator support channel. Never place private order links, bearer tokens,
cookies or key material in email.

While quarantined, buyer listeners stay offline or order pages withhold payment
addresses and instruct buyers not to pay again. Never invite a replacement
payment. Durable payment detections, confirmed funds, excess payments and
refund reservations remain intact in the acknowledged history. After a
supported exit reaches paused operation, eligible refunds may be prepared only
from buyer payment outputs that have reached settled depth (six confirmations,
`c >= 6`) above `price_reserve`, through attended `operator` preparation and
explicit confirmation under the recorded `refundPolicy`. Each refund obligation
group stays open and reserved until the broadcast refund transaction itself
reaches settled depth (six confirmations, `c >= 6`). If a quarantine state has
no supported exit, unresolved payments and refunds wait untouched until the
`workspace_owner` approves a reviewed disposition; take no ad-hoc wallet action.

## Alchemy

Run the pinned Alchemy CLI from a private operator directory. Supply the opaque
references defined in `alchemy/alchemy.run.ts`, plus SUBSPACE_DEPLOY_CONFIG and
SUBSPACE_RELEASE_DIRECTORY. Its installed CLI accepts `plan` and `deploy` with
the explicit stack-file path and `--stage`. Removing the resource declaration
or destroying its state leaves the host and data intact.
