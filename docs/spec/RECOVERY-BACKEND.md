# Offhost recovery backend wiring

The packaged native profile uses the encrypted SSH recovery client for both
journals and coordinated snapshots. This document specifies its runtime
composition. It adds no provider, financial policy or sending permission.
The existing Python owner-only baseline and version 1 TypeScript fixtures
retain their FileJournal protocol.

Version 2 TypeScript configuration may contain `recoveryBackend`, exactly
`{version: 1, node, client, config}`. The three values are distinct absolute
paths. They refer to the bundled Node binary, bundled client entrypoint and a
protected recovery configuration file. The runner names the same object
`recovery_backend`; it requires version 2, the explicit TypeScript store and
an absolute `controller.snapshot_dir`. A present malformed or inaccessible
reference fails closed. No error chooses a local journal. The first packaged
production profile requires this field on both sides; its credentials and
installation lifecycle are specified by that profile.

The recovery configuration contains installation identity and SSH/encryption
credential file references. Neither application configuration nor journals
contain private credential bytes. A normal service uses its own credential
references. Offline maintenance generates a separate private maintenance
view. Within that view, the TypeScript parent and Python recovery child must
name identical version, Node, client and recovery-config references. A
one-sided or different reference refuses before controller recovery. A
stopped service unit's private credential mount is never reused for this
view.

The store journal validates each live decrypted entry's raw SHA-256,
sequence, codec hash chain and store identity. The controller journal validates
its full decrypted sequence and raw hashes. Replay is bounded to one million
entries and 512 MiB; a head change during full replay refuses. Previously read
entries alone never authorize a decision.
A page contains at most 8192 entries and 16 MiB of decoded records; byte
limits can return an earlier nonempty page. This batches transport while
retaining full-prefix proof. The complete native profile pins the
matching client and helper. An older helper with a smaller request limit
refuses; no compatibility error selects a local fallback.
Read, head and immutable retry acknowledgments require durable remote
publication before the client returns. An unavailable remote refuses startup,
quotes and normal or refund sends through the existing live journal guards.

One decision about an entry and all its orders may compare every target
sequence with one fresh, complete prefix. Arming requires separate proofs
before and after the write. No proof survives an intervening RPC, write or
decision. Refund preflight and send retain separate live confirmations.

### Publication and interrupted retries

The restricted helper is the only writer in the private installation
directory. All publishers hold the installation lock. Manifest workers
own disjoint block names while the parent retains the lock. Imports and
manual maintenance must stop all writers first.

After creating or reopening a stream, blob or snapshot directory, sync
its parent before relying on the name. A failed sync can leave a visible
directory. An existing installation binding also requires a successful
root sync. No acknowledgment may assume that a previous attempt finished.

For ordinary objects, sync a private single-link temporary file in the
same directory. Check the target without following links while holding
the lock. Publish by atomic rename only into an absent name. Existing
objects must pass the normal descriptor, exact-byte and sync checks
without replacement. Sync the directory and read the object back before
acknowledging. A crash on either side of publication leaves an absent
or single-link target. Ignore abandoned private temporary names. Never
accept a multi-link object, including one left by an older helper.

### Live store confirmation

After full authenticated replay or an acknowledged append with exact
readback, the store retains only immutable sequence, store and entry hash
identities, ordered encrypted envelope hashes and referenced J2 chunk
digests in memory. Replay callers receive independent objects. Never derive
this evidence from a proposed write. On immutable retry the existing
ciphertext wins. The local recovery client issues an encrypted empty
context check under `store-confirm-v1` to bind later reads, writes and
confirmations to the same installation and key. It stays on the client.

The restricted helper accepts `journal-confirm` for the store only. The
request supplies the expected nonzero head, a fresh 32-byte random nonce
as lowercase hex and at most 1,024 sorted unique chunk digests. Under the
protocol lock the helper validates an exact gap-free head. It reads all
encrypted records with the same content, metadata and durability checks
as replay. Every named chunk must be safely opened, synced, read in full
and match its name. Sync both relevant directories. Any outage, unsafe
object, missing chunk, changed head, incomplete prefix or lock timeout
denies the operation.

The proof is SHA-256 of the compact UTF-8 JSON array
`["store-confirm-v1",installation,nonce,head,chunkCount]` followed by one
32-byte envelope digest per sequence and one 32-byte digest per verified
chunk in request order. Return the proof, head and encrypted head object.
The local client checks the encrypted head digest against its replay
evidence before authenticating that object under the current key. The
store compares its encrypted and plaintext digests, decoded length and
ordered chunk references with replay evidence, and compares the complete
proof for this nonce. It then checks local acknowledged target records,
identity and head against the bound history. A failed comparison never
falls back to cached success. A legacy client lacking this capability
still needs a complete live decrypted replay.

This protocol assumes the installed helper executes the checks honestly.
It detects storage damage and stale replies. It cannot establish retrieval
against a dishonest server that keeps hashes while discarding objects.
The existing two-second lock acquisition budget still applies to competing
operations. A live check may scan up to four disjoint block ranges in
parallel under that same lock. All ranges must exit successfully, in
sequence order for hashing, before returning a proof. A failed scan must
also join all workers before releasing the lock. After 1.5 seconds of scan
time no new cold block may begin manifest initialization. An incomplete
check denies the operation. Use full replay to initialize imported storage.
This bound cannot interrupt a stalled system call. Measure lock contention
and the one-second live confirmation target on the intended storage before
acceptance.

Under the installation lock the helper may record a durability manifest
in the private recovery root for a complete aligned block of 256 journal
objects. This is helper-owned metadata. It is never accepted from a client
or snapshot. Each object must have passed the normal descriptor checks,
readback and file sync, followed by stream directory sync before immutable
manifest publication, sync and readback. The helper syncs the manifest and
its directory before relying on it, including after lost acknowledgment.
The helper creates a new manifest by syncing a private temporary file and
renaming it under the lock only after establishing absence. A crash leaves
either the old absence or a single-link manifest. A changed device number
after remount can make subsequent reads use the slower sync path.

Each subsequent page still opens and validates every returned file, reads
all bytes and checks the live content digest. Only an exact match including
installation, stream, filename, device, inode, nanosecond change time and
length can omit another file sync. A missing manifest, partial block or
changed metadata requires ordinary sync. Conflicting bytes or malformed
metadata refuse. The stream directory still syncs on every page. If the
head falls outside the page it is read and synced separately. Manifests
are disposable on import and must be excluded from manual imports.
Append retries, blobs and snapshots keep their original durability checks.

Each controller append batch uses one fresh full replay to choose its
first sequence and one complete replay after the last append to confirm
the entire prefix and every new byte. Within the same operation the
final verified replay of a pending batch can serve as the next preflight.
An interrupted operation starts with a fresh replay and may only append
the missing exact suffix. An earlier read from a separate operation,
a local cache or a matching remote head cannot replace either check.

For controller-owned proof receipts the remote journal stores the ordered
encrypted blob identifiers and the verified completion metadata. Each
512 KiB or smaller piece is encrypted under the installation, operation
and index using the recovery client. Reopening requires a live read,
authenticated decryption, length and digest checks per piece and for the
whole receipt. A missing piece or incomplete manifest cannot establish
readiness or authorize a second consuming provider read. Legacy local
inline and chunked records remain readable. This storage evidence alone
does not establish proof validity or qualify a native provider.

The restricted helper serializes store and controller operations with one
installation-wide operating-system lock. A request may wait at most two seconds
for that lock, retrying nonblocking acquisition at intervals no longer than ten
milliseconds. No identity publication, stream read or mutation occurs before
ownership. Transient concurrent polling therefore waits for its current owner;
continued contention returns `storage-busy` without publishing the request.
This bounded wait grants no acknowledgment, local fallback or permission to
advance an unresolved controller append. The caller retains its existing
operation timeout and exact-byte immutable retry rules.

The runner's store snapshot reader compares the SQLite outbox's complete
acknowledged sequence and exact payload bytes with the decrypted remote store
prefix. Its normal live position additionally requires equal heads. A
coordinated snapshot backs up both databases while subs stays stopped. The
remote backups use DELETE journal mode so their readonly validation cannot
introduce WAL/SHM sidecars. Their complete staged files and directories are
fsynced before upload. It then compares the copied registry outbox to its acknowledged remote prefix
and the copied controller's entire batch projection to the latest per-batch
records in the claimed decrypted controller prefix. A same-count different
history is insufficient. An ordinary checkpoint can copy an earlier store
prefix while the running store records later unrelated observations; it
claims only the copied prefix. Exclusive offline maintenance additionally
requires equal live heads because all its writers are stopped.

An ordinary live checkpoint can copy the local-commit to remote-acknowledgment
window. Only a structurally valid contiguous outbox with an acknowledged prefix
and pending suffix qualifies for a fresh copy. The controller selects at most
eight new SQLite backups within a thirty-second copy-selection deadline. The
pending-copy backoff starts at one hundred milliseconds, doubles and caps at
one second so ordinary SSH acknowledgment latency can finish. Backup progress checks
the same deadline. Every failed private copy remains outside the upload payload.
It never truncates an outbox, changes an acknowledgment marker or keeps a
projection while claiming an earlier prefix. The selected copy still requires
the complete exact-byte remote proof; a later unrelated remote head is allowed
only under the existing ordinary-checkpoint rule. Schema, sequence, marker-hole,
remote, payload or controller-projection errors refuse immediately. Continued
pending acknowledgment refuses without upload, subs restart or batch promotion.
The copy-selection budget does not replace existing remote transport/replay
bounds or establish an overall checkpoint latency guarantee.

The controller numbers snapshots from the live remote inventory. Local
checkpoint staging is private and disposable; it is never a recovery
catalogue or acknowledgement. After copied-file validation the controller
uploads the encrypted snapshot and receives verified remote acknowledgement
while subs remains stopped. Only then may it start subs, return the
checkpoint and promote the batch. An upload failure leaves the batch proved
and subs stopped. The package's stop/start commands provide the operating
system fence against a competing subs restart.

Restore lists the remote snapshot inventory and materializes the chosen
acknowledged set into a fresh private directory on every attempt. It validates
both copied databases against the snapshot's authenticated remote prefixes
before copying subs data. A local cached snapshot cannot satisfy a remote
outage. Existing ambiguous subs staging directories are preserved; a new
invocation stages only in its own newly created directory. Existing
nonempty mismatching serving data is never overwritten. The existing
read-only store inventory, binding checks and unknown-transaction quarantine
remain mandatory. Materializing a snapshot grants no send permission and
opens no ordinary listener.

Snapshot file paths preserve native subs names verbatim, including
`subs/@space/@space.sdb`, `subs/@space/@space.8192.hidx.sqlite` and
`subs/@space/subs.db`. Only snapshot path components may have one leading `@`,
immediately followed by an ASCII alphanumeric character; their remaining
characters are ASCII alphanumeric, underscore, period or hyphen. Every
component remains at most100 characters, every path at most4096 characters
and128 components. Empty, absolute, dot, parent, embedded-`@`, encoded or
non-ASCII components refuse. Only the existing root file whitelist or the
`subs/` subtree is allowed. Installation and snapshot identifiers retain their
original alphanumeric-first grammar. Both client and restricted helper enforce
the same path rule; file digests, manifest authentication, path-bound encryption
and no-symlink/no-hardlink checks remain mandatory. An older pair refuses
unsupported paths without renaming files or selecting a fallback.

The TypeScript parent confirms a reconciliation receipt against the entire
live decrypted controller prefix, then rereads its head. The claimed final
row must be the exact `store_reconciliation` statement with the expected
canonical proof hash at the acknowledged position. A valid final row cannot
hide a corrupted earlier entry or a changed prefix. Local JSON-lines proof
confirmation applies only when neither side configures the backend.

These are runtime lifecycle cases. Their controlled-reply composition tests
execute the shipped store, controller and runner, but do not claim native
chain, systemd, mainnet transaction or buyer acceptance coverage. Encrypted
client/helper and OpenSSH qualifications remain separately identified.

| Case | Required executable behavior |
| --- | --- |
| O154 | Explicit backend selection rejects malformed/version-1 references and refuses unavailable remote startup/restore despite a valid local journal, before listeners or publication. |
| O155 | Live full-prefix checks reject earlier corruption, same-count store payload substitution, unacknowledged controller batch state and changed reconciliation receipt heads. |
| O156 | Actual controller checkpoint keeps subs stopped through remote acknowledgement; upload failure leaves proved state, and a later acknowledged retry alone promotes it. |
| O157 | Actual host-loss runner restore requires fresh remote materialization, preserves ambiguous stages and unknown-arm quarantine, and cannot invoke a send. |
| O158 | Store-owned reconciliation requires identical explicit backend references in its temporary parent/child maintenance view; missing or differing references refuse. |
| O159 | Version 1 retains its original FileJournal history and rejects an implicit backend protocol change. |
| O186 | Idle observations, public reads and outage ticks keep time monotonic in the running store without a write per elapsed second. A real transition or crossed time boundary persists the clock with its state. A restart cannot reopen an expired quote. |
| O187 | A ten-member entry uses one fresh full-prefix proof per receipt. Arming verifies both sides of the write and fails closed on lost evidence. |
| O196 | Empty block advances do not grow the journal. Payment depth, a height-based hold expiry and a retreat below the durable tip remain durable. A day of blocks advances mined refund and payment depths across restart without repeating the broadcast. |
| O197 | A fresh single-request confirmation rejects earlier corruption, a lost append reply with a changed head, a stale proof, altered chunks, a different key and unavailability. Reopen and exact retry recover the bound prefix. |
| O220 | Count remote replays around a controller batch and a lost acknowledgment. Missing preflight, rewritten prefix and failed readback still refuse. |
| O181 | Actual concurrent helper processes and OpenSSH store/controller clients serialize transient lock contention; a two-second held-lock timeout returns storage-busy before publication and leaves original history unchanged. |
| O182 | A real live SQLite acknowledgment advances after an initial pending snapshot copy; only a fresh complete copy with exact remote proof uploads. Persistent pending suffix, malformed markers, remote failure and mismatched bytes retain stopped subs and proved state without upload or local repair. |
| O183 | Native @space tree/index/database paths round trip byte-for-byte through the encrypted client and actual OpenSSH helper; hostile paths, oversized components and @ installation/snapshot identifiers remain refused. |

## Bounded store replay

The helper may split a large store read across at most four ranges under
one installation lock. Validate the complete namespace and the requested
page bounds first. File sizes may guide the split. They never certify
content or durability. Align internal boundaries on 256-entry blocks so
only one worker can publish a given witness. When the encrypted byte limit
cuts a large page short, end at the last complete block boundary if that
still advances the cursor. Each range uses the ordinary
descriptor and durability checks. Join every worker, including on failure,
before releasing descriptors or the lock. Refuse a failed range, changed
page size or noncontiguous result. Return one ordered page within the
existing byte and count bounds. Check the actual head even on short pages.

The store validates every envelope and the whole chain before projecting
the last write per record identity. The built-in SSH reader performs that
validation while decoding the authenticated page. Retain every outbox
entry, its sequence and acknowledgment state, including a pending local
tail. A superseded change still participates in history validation.
