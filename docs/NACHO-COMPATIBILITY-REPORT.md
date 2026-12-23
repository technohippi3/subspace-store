# Nacho certificate compatibility report

This draft records the certificate-import blocker observed with public
application artifacts and retained regtest samples. The compatibility
decision below records the device result and retest criteria.

## Summary

Android Nacho 0.1.1, versionCode 18, cannot consume the subspace store's
native certificate exports through either required manual-import path. Static
inspection traces its file-import and QR-import paths through JSON parsing and
the legacy certificate object shape. Device testing on 2026-11-27 confirmed
the negative result: a real `.spacecert` was disabled in the file picker, and
the device rejected a QR-linked download of the same binary artifact. The
store's exports are binary formats, so they fail before cryptographic
verification or persistence can begin.

The installed application also contains native libveritas certificate support
and can export a `.spacecert` for an already controlled handle. That native
support is not connected to the manual file/QR import path identified here.
By subsequent workspace_owner decision, v1 uses automatic relay pickup as its
delivery path and drops manual file and QR import from the v1 buyer gate;
automatic pickup through public relays on mainnet remains unproved.

## Exact client and source identity

The inspected handset runs Android 17, SDK 37, build `2026111801`. The
installed package is `com.impervious.nacho`, versionName `0.1.1`, versionCode
18, installed by Google Play and last updated on 2026-11-06. The extracted
base APK has SHA-256
`ae973845ef834f74ff589d200e47c84d7efaaf86166188689b1caeb3622d97a0`. Its
`assets/index.android.bundle` is Hermes bytecode version 98 with source hash
`99eaefbe9a7851e15a2b1e9cfe43d5f801197db3`.

The public source repository currently exposes only branch `main` at commit
`32a1d438438de959ab7ce2b83d789d48057d373d`, dated 2026-01-18, and no tags.
That source predates the installed build and is not a matching source release.
No newer compatible build or matching source tree has been located.

## Native samples tested against the import contract

The retained samples are disposable regtest artifacts, not production
certificates:

- `downloaded-native.spacecert`, 663 bytes, SHA-256
  `e4cc1964db46d6491c6f10be37fba9ba08426a00e274cc4d72ad3f30eff9d2d7`.
  It begins with bytes `53 43 52 54 01`, ASCII `SCRT` followed by container
  version one, and is an official SCRT CertificateChain v1 artifact.
- `downloaded-original.spacemsg`, 2149 bytes, SHA-256
  `d629ec4888abb6d8a2c8bd855ba180422e5abcf5a272e7eac62d333d8b4f6f9b`.
  It is an official libveritas 0.4.4 Message artifact.
- The certificate QR in the same retained acceptance packet encodes a
  certificate-only download URL. The decoded URL has SHA-256
  `080edb40b49c5242c4aba68e87de4bb3a75913cb4c49f627a0d0203d3b12ab42`, and
  the retained receipt records that the QR-decoded URL matches the download
  link. The response bytes are binary certificate bytes, not JSON.

Neither artifact begins with JSON text. Renaming either artifact to `.json`
would not make it valid JSON. A JSON wrapper around opaque binary data would
only satisfy the legacy shape check; it would not establish verified ownership
and has no reviewed conversion from the native certificate formats.

## Device-observed negative result

On 2026-11-27 the installed Android Nacho 0.1.1, versionCode 18 build was
exercised with a fresh waiting request for the disposable regtest handle
`five@test10000`. The test artifact was `certificate.spacecert`, 224,851
bytes, SHA-256
`fd18a2ea863e43e399b0463c2c2d5a12e6344c94e033049790bd8e5f337b71f6`. It
begins with bytes `53 43 52 54 01`, ASCII `SCRT` followed by container version
one. The pinned native exporter verified the artifact and reproduced the input
message byte-for-byte before the device test.

For file import, the exact artifact was downloaded into the same Android
private space that runs Nacho. The system picker displayed
`certificate.spacecert` in Downloads, but the entry was dimmed and disabled,
so it could not be selected. This dynamically confirms the JSON-only picker
block for the native file artifact.

For QR import, the scanned code encoded a test URL serving the exact same
binary bytes. The device rejected the scan as not being a certificate. The
local server logged requests for the path, but those logs do not identify
which application made each request. The observed rejection therefore does not
establish that Nacho completed a download, and it does not establish that the
client reached cryptographic verification. No native decode, trusted-anchor
verification, exact handle/recipient acceptance or persistence was observed.

The artifact recipient belonged to the disposable regtest fixture rather than
to the phone. A native-capable client should therefore reject it eventually at
the exact recipient check. That recipient mismatch does not weaken the negative
result for this build: the file could not even be selected, and the installed
manual import contract is the legacy JSON path rather than a native decoder.
The test does not isolate which later check a compatible client would reach.

The compatibility outcome is: native manual import blocked on Android Nacho
0.1.1 build 18. This closes the compatibility test for this installed build
with a negative result. The buyer gate remains open.

## Observed manual-import contract

The public source's `open` implementation requests `application/json`,
requires a filename ending in `.json`, reads the file as text and calls
`JSON.parse`. Its QR handler treats an HTTP or HTTPS scan as a URL, downloads
the response as text and calls the same JSON path; otherwise it parses the
scanned text directly as JSON.

The legacy object accepted after parsing has string fields `handle`,
`script_pubkey` and `anchor`, plus a `witness` object whose `type` is the
literal string `subtree` and whose `data` is a string. This shape check is not
native certificate verification.

The installed bundle retains the same manual-import implementation markers:
`application/json`, `.json`, `Please select a JSON file`,
`Invalid JSON format in file`, `invalidJson`, `downloadFailed`,
`fileLoadFailed`, `Invalid certificate format`, `invalidHandle`,
`wrongHandle`, `anchor`, `witness` and `subtree`. It contains compiled
functions named `downloadAndApplyJson`, `applyJson`, `handleFileImport`,
`applyJsonData`, `isCertData`, `isCert`, `extractCertData` and `buildCert`.
The compiled `applyJsonData` path invokes `isCert` before handle/recipient
checking.

The Hermes disassembly of this build is partially unreliable, so it is not a
substitute for matching source. The retained function names, string constants
and direct call references nevertheless corroborate the public source's legacy
JSON import contract and the device-observed JSON-only picker.

## Relationship to operator certificate formats

The legacy shape is not arbitrary. It matches the pre-libveritas `subs` JSON
certificate format: flattened `handle` and hexadecimal `script_pubkey` fields,
an `anchor` hex string, and a `witness` object whose `data` is base64-encoded
bincode serialization of a `SubTree<Sha256Hasher>` inclusion proof. That older
format also required a separate root certificate carrying the proving receipt
for meaningful verification.

Current `subs` does not emit that leaf JSON shape. At the pinned upstream
commit used by the store, `GET /certs/:handle` returns JSON fields `root_cert`
and optional `handle_cert`, each containing base64-encoded Borsh serialization
of a libveritas `Certificate`. `GET /certs/:handle/message` returns the binary
libveritas Message. The store's `.spacecert` is the official chain container
around those current certificates. None of these current artifacts is the
legacy leaf JSON document expected by Nacho's manual-import screen.

A current leaf certificate does contain a handle inclusion subtree, so a
transcoding tool could be designed. It would have to extract that subtree,
re-encode it in the legacy bincode representation, pair it with the correct
root/receipt evidence, and define how the client verifies the result. No such
reviewed conversion exists. Merely renaming or base64 wrapping a current
artifact does not produce the legacy certificate semantics, and the installed
manual-import path still does not verify or persist the result as a native
certificate.

## Native support present but not connected

The installed bundle also contains compiled libveritas functions named
`createCertificateChain`, `decodeCertificate` and `verifySpacesMessage`, a
certificate table storing binary `bytes` by handle, and an export path that
writes a filename ending in `.spacecert`. It contains user-facing warnings
about certificates that cannot be verified against a configured trust anchor.
These facts show that the application has native certificate machinery.

No corresponding native decode, trusted-anchor verification or binary
certificate persistence call is visible in the manual `downloadAndApplyJson`,
`applyJson`, `handleFileImport` or `applyJsonData` import path. The manual
path remains JSON-shaped. The fact that the client can export `.spacecert`
after obtaining control through another route does not imply that it can
import that same artifact.

## Relay-path evidence after the import test

A separate isolated regtest probe on 2026-11-27 showed that this build's
native relay path can work when it already controls the recipient key. In an
ephemeral managed Android test profile configured with only a loopback
certrelay and matching fallback trust source, the client adopted a freshly
issued phone-controlled regtest handle after refreshing its trust anchor,
displayed it as sovereign with a final certificate, retained that state across
a cold app restart, and published one signed Nostr record. Independent
verification accepted the relay message against the regtest anchor set,
carried the record set without dropping it, and verified the signature for
the exact phone-generated recipient script.

The same probe also produced one signed transfer. A correctly signalled
numeric UTXO binding was required: an ordinary output at the handle script was
not a binding even though the manual transfer form accepted it for signing.
After a valid binding was created and Nacho signed its transfer, independent
verification at the later regtest anchor showed the handle and its numeric
certificate controlled by the recipient script, and the prior key's record was
dropped. The recipient was a disposable local test key rather than a second
client, and at that point clean-client recovery had not been tested.

A later isolated regtest probe tested clean recovery for `phn731@test10000`.
With the store operator and prover stopped, a seed-and-SQLite backup restored
the handle into a fresh Nacho installation. The restored client showed the
original recipient script, displayed the certificate as final, and published a
new Website record. Independent verification at anchor 5,400 accepted both the
pre-recovery and post-recovery Website records at sequence `1795767866` under
the recovered key. The restored client then signed a transfer to a fresh
recipient key generated by a second independently reset Nacho installation.
Independent verification at anchor 5,580 accepted the relay answer, showed the
handle sovereign under that exact recipient script, and dropped the prior
owner's records.

Automatic recipient-side key association remains blocked in build 18. The
receiving installation can resolve the transferred `phn731@test10000` as
sovereign and verified on-device with its trust anchor under the recipient key
already in its keystore, but the handle does not appear in its Handles list.
Entering the exact transferred name in Add a handle / Create a request
produces: “Already registered on the network — import its private key to
manage it.”

A control test showed that the keypair-import path itself works when the
private key is externally available. Importing the disposable private key for
the earlier `phn729@test10000` recipient script into the second test
installation adopted the handle as sovereign with a final certificate and the
expected public key. The client then published
`https://phn729.example.invalid/recipient-test`; independent verification at
anchor 5,580 accepted sequence `1795772589`, the exact Website value and the
signature under the transferred recipient script. The post-publication relay
answer was 227,068 bytes with SHA-256
`89d9ea6318cfaade8e4a8ebda0df83ffab988e30ffe672bcc416616955e1505e`.
The post-recovery transfer was demonstrated separately with `phn731` on
regtest. Formal M11 requires the demonstration on mainnet.

The remaining recipient-adoption question is narrower than general key import:
how does a recipient reuse a key already present in the seed-derived keystore
for a different already-registered handle? In the `phn731` case, Resolve
verifies the handle against that key, but the key was derived through a
request for `phn732@test10000` and build 18 does not associate it with
`phn731` in Handles.

The “I have a code” screen says redemption binds a claim to a new key.
Static inspection of build 18 shows that Redeem obtains the next recipient
script and submits the code and `script_pubkey` to the configured API's
`/claim-code` endpoint. The service returns the handle on success.
The phone inspection stopped at the form. There is no observed link from
the direct transfer to a redeemable code.

Those results do not change the manual-import conclusion. The relay and
recovery probes did not use the file or QR import implementation and did not
test a store-exported binary artifact. They show that native certificate
verification, persistence, record signing, recovery signing, transfer and
keypair-import machinery exist elsewhere in the application, but the manual
import paths remain blocked as described above. Recipient-side key reuse also
remains a separate client dependency.

## Required client change

Nacho needs one native certificate-import implementation shared by file and
QR import. The buyer gate requires at least one supported store-exported native
format through both paths; it does not require both profiles. Supporting both
`.spacecert` and `.spacemsg` is still requested because the store emits both
official profiles and because support for both removes ambiguity for buyers.
For file import, the picker must admit the binary artifact types or otherwise
permit the supported file extensions. For QR import, an HTTP or HTTPS scan must
inspect the downloaded bytes rather than assume text JSON; detection by content
type is useful but not sufficient because the store correctly serves these
profiles as `application/octet-stream`. Direct binary QR content should also be
rejected or handled explicitly rather than passed to `JSON.parse`.

For both profiles, the implementation should detect the official SCRT
CertificateChain v1 container and the official libveritas Message encoding,
decode them with the bundled libveritas support, verify the certificate against the client's
configured trusted Spaces anchors, check that the certificate's handle exactly
matches the handle being imported, check that its recipient exactly matches
the device-controlled recipient script for that handle, and persist the native
certificate bytes in the same certificate store used for automatically
discovered certificates. It should distinguish malformed input, unsupported
format, cryptographic verification failure, wrong handle and wrong recipient
in its error reporting.

A legacy JSON compatibility path may remain for old operator certificates, but
it must not be treated as proof of ownership merely because it has the
expected object shape. If legacy JSON remains meaningful, its semantic
conversion to the native certificate chain needs its own reviewed specification
and verification tests.

## Maintainer acceptance tests

The negative samples above should fail cleanly as fixture-recipient
certificates on a test device: they must not be reported as valid for an
unrelated handle or recipient. Positive device acceptance needs fresh
certificates issued to recipient scripts generated by that device. The test
should use two independently controlled recipient scripts and two names. Import
one fresh native artifact as a file and the other through a certificate-only QR
URL; verify both handles and independent recipient scripts; sign one record
update for each name; independently verify both signed records against the
corresponding certificates and trusted Spaces anchors; transfer one name;
independently verify its new holder and verify that the untouched name remains
controlled by its original holder; make the store unavailable; restore on a
clean client installation using the documented recovery procedure; verify the
remaining name; sign another independently verified record; and transfer it
after clean recovery. Those steps are the buyer-gate sequence in
`NACHO-TEST.md`; this report covers only the import compatibility defect.

## Compatibility decision

There is no currently identified Nacho build or matching public source release
that accepts the store's native certificate formats through both manual file
and QR import. The installed Android Nacho 0.1.1 build 18 has failed both
manual routes on device. The store cannot repair this client screen, and a
store-side JSON wrapper would be a format shim rather than verified ownership
evidence.

Following the workspace_owner's v1 decision, automatic relay pickup is now the
v1 delivery path and manual file and QR import are dropped from the v1 buyer
gate. Optional native `.spacecert` and `.spacemsg` downloads remain available
for compatible clients without claiming Nacho manual-import support. The v1
buyer gate still remains open until automatic pickup through public relays on
mainnet, two-name independent control, verified signed records, transfer and
clean recovery are proved on mainnet.

A team update relayed to the project anticipates a manual-import fix in
a forthcoming Android build. The update gave no build identifier. Build 18
remains the last tested Android version. Retest both manual import paths
when an updated build is available. Recipient-side association of a
transferred handle with a key already on the receiving device also needs
a device test.

The earlier checkout handoff uses Nacho's Copy request button. The
phone exports the selected handle and its public recipient script. The
buyer pastes the request into the store for that handle before requesting
an invoice. The local phone observations identify the button and fields.
The published checkout guide describes the same copy-and-paste sequence.
[Buyer observations](BUYER-GATE.md#preparation-local-no-mainnet-effect)
· [Checkout guide](https://atbitcoin.com/faq)

When the build arrives, record its version and identifier. Start with the
existing SCRT v1 `.spacecert` from Downloads and a certificate-only QR URL
that returns the binary file. Check each path with a certificate issued to
a key the phone controls. Record verification, key association and persistence
after restart. The full buyer gate also requires signing, transfer and clean
recovery.
