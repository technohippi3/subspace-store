# Nacho device test

Run this test only after the release candidate's source, installed-host and
isolated native/browser qualifications have passing receipts. Record the exact
candidate manifest hash and receipt locations in the private session record
before starting.
The candidate uses disposable test signing trust. Production installation and
paid sales require their separate release and acceptance gates.

## Identify the client

Record Nacho's version, build identifier, phone OS and supported network. Match
that build's certificate decoder and verifier to a supported export before
claiming compatibility. The historical public client at commit
32a1d438438de959ab7ce2b83d789d48057d373d expects a different JSON schema and
does not accept these native formats. Its opaque fields have no reviewed
conversion.

The inspected Android build on 2026-11-13 is Nacho 0.1.1, versionCode 18,
running on Android 17. Its waiting-request file picker requests
`application/json`. Static inspection of the installed bundle traces both
file and QR import through JSON parsing and the legacy certificate shape
check. The bundled native library supports SCRT, but this screen does not
call its binary parser, verifier or native certificate persistence path.
The disassembler does not formally support this bytecode version; direct
opcode inspection and the observed file-picker MIME support the finding,
but no successful import or cryptographic acceptance is claimed.

This build's manual-import path is a compatibility blocker for the current
native exports. A JSON wrapper that merely satisfies the legacy shape does
not establish verified ownership. A client fix needs native decoding,
verification against trusted client anchors, exact handle and recipient
checks, and native certificate persistence. The workspace_owner confirms
this is the latest Google Play release and that matching current source or
a newer build is unavailable. The store cannot repair this client screen.
[NACHO-COMPATIBILITY-REPORT.md](NACHO-COMPATIBILITY-REPORT.md) is the draft
maintainer report with the exact package, sample hashes, import contract and
requested acceptance tests. Recheck these paths if the installed build
changes; do not fund a test solely to confirm the known format mismatch.

Device testing on 2026-11-27 closed the compatibility test for the installed
build with a negative result: native manual import blocked on Android Nacho
0.1.1 build 18. A verified 224,851-byte SCRT v1 `certificate.spacecert` was
visible but disabled in the private-space Downloads picker, and the device
rejected a QR-linked download of the same binary bytes. Its recipient belonged
to the disposable regtest fixture rather than the phone, so the test does not
isolate later recipient checking. The QR fixture used a loopback test URL, so
it was suitable only for this negative format test and not for positive
cross-device buyer acceptance. No signing, transfer or recovery step is
authorized by this result.

The next compatibility question for the Nacho maintainer is which Android
build supports importing an SCRT v1 `.spacecert` both from Downloads and from
a QR-linked binary URL. Once such a build is identified, repeat the file and
QR tests with fresh certificates issued to recipient scripts generated and
controlled on the phone. For a manual-import buyer gate, only after both
manual imports succeed should the import-based signing, transfer and
clean-recovery sequence below proceed. The relay probe described next is
compatibility reconnaissance and does not substitute for that gate unless the
workspace_owner explicitly retires the file and QR requirements.

A separate relay probe on the same installed build has now succeeded in an
isolated local regtest fixture. In an ephemeral managed Android test profile,
the client was configured with only a loopback certrelay and the matching
fallback trust source. It resolved the pre-existing disposable handle
`five@test10000` as sovereign through fallback trust sources. A fresh request
for `phn729@test10000` was then generated in that profile, issued on regtest
to the exact phone-generated recipient script
`5120c9e47648148437baa5b29e10c1657aec5a39fc0b0188a9604d77076b5a962297`,
published through the isolated relay, adopted by the client after its trust
anchor was refreshed from 4,680 to 4,860, and displayed as sovereign with a
final certificate. The ownership state remained visible after a cold app
restart while the relay forwarding was temporarily removed. No explicit
`Check now` tap has been established; adoption followed resolution and trust
refresh. This evidence uses loopback adb forwarding and fallback trust
sources, not a production network path.

The same phone-controlled handle then signed and published one disposable
Nostr record. Before publication, the relay answer was 226,129 bytes with
SHA-256 `18e4d4c01e2b8e6b66e4b0c28ce26e056cbc67ddc02c6c6bcb9c427863675b67`
and independently verified with no records for the handle. After publication,
the answer was 226,315 bytes with SHA-256
`65dd2a9281d2871c9eddba41bb65a20407f2c01a89817b5037cbbcfd20f4312a`. The
independent verifier accepted the message against the 4,860 anchor set,
carried the record set without dropping it, and verified sequence
`1795759417`, the Nostr value
`npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6`, and the
signature record for exactly `phn729@test10000` against the phone-generated
recipient script above.

Transfer was then exercised through the same client. The first attempt
showed that the manual UTXO form accepts an ordinary output at the handle's
script even when that output is not a numeric binding: a 10,000-sat output
without the numeric-minting value and locktime signals produced a signed PSBT
and broadcast transaction `0464844cf088a51e7f97bc9f78a0f036a05ea365ed27ce9ea2ec5cf20bb0544c`,
but `spaced` never recognized it as a numout and resolution still showed the
original script. A correct binding was then created at
`8a72bf2d5b870a6abe52ac431cf91ac578b20dfa28d115f89228e32f76b9f470:0` with
value 1,077 sats and locktime 500000777. `spaced` recognized it as numeric
`#5043-1-0` / `num1qyxemdnnxcans3jg09j9g5rpzh037q2887zt9wl6a4t0nn0p9tdq7v3plh`.
Nacho signed a transfer of that exact UTXO to recipient script
`51203206ce8790d902522d2676a4fa6f755a22058fb5c9591680c0611ab2222abe27`; the
completed transaction was
`ac7063c531502fd75f15c15c70c1c585b684349efbb23e61d4a1ee6c1a1cac6d`.

After the chain reached anchor 5,220, independent verification of the relay
answer for `phn729@test10000` accepted final certificates, verified the handle
as sovereign, and showed the recipient script above. The 226,769-byte answer
has SHA-256 `694c9e0171b5c25e7a4c86dcd079e50cb4ddde9be5156c0b91bc2198ef872299`.
The independently verified numeric certificate for `#5043-1-0` showed the same
recipient script. The earlier Nostr record was still carried but was dropped,
as expected, because it was signed with the prior key.

These results demonstrate relay delivery, persistence of phone-controlled
ownership, one independently verified signed record, and one independently
verified transfer on Android Nacho 0.1.1 build 18 in the isolated regtest
fixture. They do not close the buyer gate. Only one issued handle has been
tested, the transfer recipient was a disposable local test key rather than a
second client, clean-client recovery had not yet been tested, and relay pickup
does not satisfy the separate file-import and QR-import requirements if those
remain part of v1. No production network, sale or real-funded transaction was
used; all value movements were local regtest fixtures.

A clean-client recovery probe then advanced further for a second disposable
handle, `phn731@test10000`. The store operator and prover were stopped after
the certificate and one pre-recovery Website record were published. A seed-and-
SQLite backup restored the handle into a fresh Nacho installation without
exposing recovery material to the agent. The restored client showed the
original recipient script ending `036a9fab`, displayed the handle as sovereign
with a final certificate, and published a second Website record,
`https://phn731.example.invalid/after-recovery`. Independent verification at
anchor 5,400 accepted sequence `1795767866`, both Website records, and the
signature under the recovered key. The post-recovery relay answer was 226,598
bytes with SHA-256
`0730a5944a5c2839ba7e807563912a9caaf86ac4ed711fa84963967da098de4a`.

The recovery probe then transferred `phn731@test10000` to a fresh recipient key
generated by a second, independently reset Nacho installation. That recipient
key came from a request for `phn732@test10000` and was
`5120325f0f17e76074cc374e06bf8f51edfc8bbfdac929cd9069d007037b1bff820b`.
Nacho in the restored installation signed the transfer; the completed regtest
transaction was
`62d7c342b7a2043572f494c00e671ed379ba1a9c598d0718526cb16b3d29672d`.
At anchor 5,580, independent verification accepted the 226,877-byte relay
answer with SHA-256
`9afccea21a2f726b84deb16f915d4a2940d2d7034aeeaa29db32026786c6520f`,
showed the handle sovereign under the exact recipient script, and dropped the
prior owner's record set.

The receiving installation could resolve the transferred handle and display it
as sovereign, verified on-device with its trust anchor, under public key
`325f0f17…1bff820b`. It nevertheless did not adopt the handle into its
Handles list. Entering the exact transferred name `phn731@test10000` in the
Add a handle / Create a request flow produced: “Already registered on the
network — import its private key to manage it.”

A control test then exercised that built-in keypair-import path without another
transfer, profile reset or seed phrase. The disposable private key for the
earlier `phn729@test10000` recipient script
`51203206ce8790d902522d2676a4fa6f755a22058fb5c9591680c0611ab2222abe27`
was imported into the second test installation. Nacho adopted
`phn729@test10000`, displayed it as sovereign with a final certificate and
public key `3206ce87…222abe27`, and published Website record
`https://phn729.example.invalid/recipient-test`. Before publication, the
227,084-byte relay answer had SHA-256
`2eec03ce10343119aa4801ef56205a767661e108fc81e04433db6a94ccc68396`;
its old record set was still carried but dropped because it was signed by the
prior key. After publication, the 227,068-byte answer had SHA-256
`89d9ea6318cfaade8e4a8ebda0df83ffab988e30ffe672bcc416616955e1505e`.
Independent verification at anchor 5,580 accepted sequence `1795772589`, the
exact Website value, and the signature under the recipient script above.

That control proves build 18 can adopt and use an already transferred handle
through Import keypair when the recipient private key is available for import.
The rehearsal of the recovery step stands on the evidence for `phn731` alone.
With the operator offline, the restored client verified the certificate,
signed a new record and transferred the name to the independently verified
recipient script. Formal M11 requires the same demonstration on mainnet.
See [the buyer-gate steps](BUYER-GATE.md#steps).

One recipient usability question remains open. The second client holds the
`phn731` recipient key under its request for `phn732`. Resolve verifies the
transferred name, but the tested flows did not add it to Handles using that
existing key. The required native file and QR imports also remain open.

The store offers `certificate.spacecert` (official SCRT CertificateChain v1),
`certificate.spacemsg` (official libveritas 0.4.4 Message) and the original
`certificate.message`. Its JSON manifest records format and digests; it is
metadata. A certificate QR encodes an expiring certificate-only download URL.
Check whether the identified client can fetch that URL and decode its exact
format. Generic URL scanning establishes only that the link opens.

## Prepare two buyer requests

Use an operator-supplied HTTPS storefront reachable from the phone, with its
trusted origin fixed in the generated profile. Isolated fixture QR URLs use
loopback addresses and cannot establish cross-device access. Retain downloads
locally when testing file decoding; enable a reachable test host only within
the separately reviewed test setup.

Use a dedicated test wallet and two independently controlled recipient scripts,
created by the owner in the identified client. Keep recovery material outside
agent sessions and test evidence. Use fresh requests for two names under the
chosen throwaway space. Check each public request with
`python3 tools/check_request.py request-1.json request-2.json` and retain the
validated handle/script bindings privately.

The retained isolated regtest certificates demonstrate native format handling;
their recipient keys belong to disposable fixtures. Fresh owner requests are
required to demonstrate control from the owner's client. If that client only
supports mainnet, complete the transaction plan in [BUYER-GATE.md](BUYER-GATE.md)
and obtain its required concrete authorization before any funded action. Include
the browser invoice amount, its payment transaction and the payment/refund fee
budgets in that plan; the historical direct-issuance plan alone does not
authorize an additional checkout payment.

## Run the owner acceptance sequence

1. Complete the browser checkout for both approved test requests. Keep the
   private order links private. Check each displayed handle, recipient and
   payment state against its request, then wait for fresh verified delivery.
2. Create the selected native certificate export for each order. Download one
   on the phone and scan the other's certificate-only QR from another screen.
   Record the exact filename, SHA256, format and what the client accepts.
3. Verify both names and their independent recipient scripts in the client.
   Sign one record update for each. Independently verify the resulting signed
   records against the corresponding certificate and trusted Spaces anchors.
4. Transfer one name through the client. Independently verify its new holder
   and verify that the second name remains controlled by its original holder.
5. Make the store unavailable. On a clean client installation, restore using
   the client's documented recovery procedure, verify the remaining name,
   sign another independently verified record and transfer it.

Record a result and evidence for every step. An unsupported import is a client
compatibility failure with an exact build and format, rather than a completed
buyer gate. Preserve the files and error text so a supported adapter or client
change can be reviewed against the real decoder. Do not fabricate a legacy
certificate wrapper.

## Passing result

The buyer gate passes when both import paths, independent recipient control,
verified records, transfer and recovery with the store unavailable succeed in
the identified client. [BUYER-GATE.md](BUYER-GATE.md) retains the complete gate
and transaction-plan requirements. Operator recovery, official release signing
and authorization to open the first commercial pilot remain separate gates.
