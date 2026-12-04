# TypeScript second sale, fulfillment and refund regtest milestone

Result: passed. This is regtest evidence only; it is not integration, mainnet, operator-recovery, release-review, signed-package or buyer-acceptance evidence.

Source revision: `a0bd72e3a740f5a3fcfed4990c936e176ef1ece4`. The run used the uncommitted working tree directly. No commit, rebase, clean or reset was performed. At report time the tree contained 57 modified tracked files and 39 untracked files.

Run directory: `regtest/.run/typescript-milestone-011`. The machine-readable evidence is `typescript-milestone-report.json`; buyer, relay, anchor and verifier artifacts are under `evidence`; controller proof and delivery journals are under `offhost`; adapter verification artifacts are under `adapter-artifacts`. No credential or private buyer link is included here.

## Reproduction

Use Node 24.14.0 from the repository root, choose a fresh run id, and run:

```sh
SUBSPACE_SUBS_BIN=$PWD/regtest/.cache/bin/subs-combined \
SUBSPACE_RELAY=1 SUBSPACE_TYPESCRIPT_STACK_ISOLATED=1 \
regtest/in-netns.sh node ts/regtest/milestone.ts typescript-milestone-reproduction
```

The command starts bitcoind, spaced, subs-prover, certrelay, subs-combined, the TypeScript store and the TypeScript live protocol adapter inside a new unprivileged network namespace with loopback only. It uses the pinned preset chain and local binaries already under `regtest/.cache`; it does not use Docker, a VM, a public relay or a paid service.

## Adapter and harness corrections in this working tree

The live adapter now treats Bitcoin Core RPC error `-5` as transaction absence only when Core's message is the actual `No such mempool or blockchain transaction` absence reply. The same numeric error with Core's txindex or still-indexing messages remains a read failure and surfaces as unavailable. Capture now also fails when a transaction input has no valid ancestor outpoint or when a supposedly confirmed ancestor has inconsistent position fields; malformed inputs are not skipped.

The refund harness now counts `sendrawtransaction` on every proxied Core endpoint used by the store. The store correctly sends that node RPC to `/`, not to `/wallet/store`; the preceding `typescript-milestone-010` run completed the sale evidence but its refund count was zero because the harness watched only the wallet path. The corrected counting is what this run reports.

## Sale evidence

The first checkout was a fresh buyer request for `one@test10000` at 10,000 sats. Its payment transaction was `2c8c9d100f219d9b62f86befc49b32baf4a154a54c81ef710867e344347672b1`. Batch `b1` reached `checkpointed` with null `prior_root` and root `dc34f4490e0e264fcb1922570dd1f293cdb9de8cfb963201895e51d7765eb3e2`. The shipped controller commands were executed in order: `prepare --confirm @test10000`, `continue b1 --confirm b1`, `inspect b1`, `issue b1 --confirm b1`, `certify b1 --confirm b1`, `publish b1 --confirm b1`, and `fulfill b1 o1 --confirm o1`. Issuance broadcast exactly one transaction, `1b1f0bdf44900555ee3490b6b3119ad669dc1ee259892df3b665d328c7dd8340`; certification reached `final` at mined height `3454`; publication returned per-member status `final`; and the store acknowledged the order as `fulfilled`.

The second checkout was a fresh buyer request for `two@test10000` at 10,000 sats. Its payment transaction was `00bc3c1d571e6e044a9456ea17a24c42ab527df7d954863e91a65e68dbd0c055`, and its intended recipient script was `5120c5b6433c0fb126483c33139ea568249f7451bb5b5ffce9bec536d31a23f4fcdf`.

The second batch `b2` reached `checkpointed` with member `o2`, `prior_root` `dc34f4490e0e264fcb1922570dd1f293cdb9de8cfb963201895e51d7765eb3e2` and root `8c0aedddd0d08491c96ff318f1750e5c39ae8aa7b407e69cff610f2e9d925f43`. This was therefore not the initial commitment. Real subs reported `pending_proofs: 0` and pipeline step `proving: complete`. The controller journal contains exactly one proof push completion for that batch and root: proof index `1`, job `525f69c6-2104-4b53-8f1f-ee5a9402ba8d`, sequence `52`, with the message `proving request submitted to prover`. The coordinated snapshot is `snapshots/002-b2`.

The same shipped controller command sequence was then executed for `b2`. Issuance reached `broadcast` with exactly one attempt and commitment transaction `ae3faed1dbe139f1833b9f6db38a1edc1112c2693d92c463ac175d0545f74371`. Certification reached `final` at mined height `3608`; the controller accepted and stored the certificate for `two@test10000`.

The buyer-downloaded second certificate has SHA-256 digest `45dadbfe5eb4aac62eb5d7aacbb055f36498fdad2cafd0ef905f1eab9564a030`. Independent invocation of `regtest/verifier/target/release/subspace-regtest-verifier` on the saved buyer download and freshly saved anchors exited successfully and reported `verified: true`, handle `two@test10000`, the intended recipient script and sovereignty `sovereign`. The space zone reported commitment root `8c0aedddd0d08491c96ff318f1750e5c39ae8aa7b407e69cff610f2e9d925f43` at height `3608` and anchor `3780`. A manual verifier rerun after the harness finished produced the same positive result.

The shipped controller `publish b2 --confirm b2` command enrolled `o2`, made the real subs publication call and returned `publish_status.o2: final`. Cumulative adapter publication calls were `1` after the first sale and `2` after the second, so the second sale used one additional publication call. The isolated relay `/query` answer was independently verified by libveritas with the same positive handle, recipient and sovereignty result. The saved relay message has the same SHA-256 digest as the buyer download and is byte-for-byte identical to it.

The shipped controller `fulfill b2 o2 --confirm o2` command then returned `confirmed: true` with store acknowledgment `acknowledged: true`. The operator order readback for `o2` reported status `fulfilled`, revision `5`, certificate hash and proof hash both `45dadbfe5eb4aac62eb5d7aacbb055f36498fdad2cafd0ef905f1eab9564a030`, relay root `8c0aedddd0d08491c96ff318f1750e5c39ae8aa7b407e69cff610f2e9d925f43`, relay height `3608`, anchor height `3780` and no incident.

## Restart and retry evidence

After the second sale was fulfilled, the store process was killed with `SIGKILL` and restarted. Retrying the shipped `publish b2 --confirm b2` command enrolled no members, had no outstanding members and made no publication chunks. Retrying the shipped `fulfill b2 o2 --confirm o2` command returned the already acknowledged fulfillment.

Across that restart and both retries, aggregate adapter publication calls stayed at `2` and aggregate operator `/operator/fulfillments` callbacks stayed at `2`. Since the counts cover both completed sales and did not change, the completed second sale triggered no additional publication call or fulfillment callback.

## Refund evidence

The third checkout was a fresh buyer request for `three@test10000` at 10,000 sats. Its payment transaction was `1ce156bbbf6c05e832d4b8a764222342e169d54cee0c297916988373524a9f65`. The buyer supplied a refund address and cancelled. The shipped seller command `refund o3 --kind cancellation --cause buyer` built refund group `g-e49e6446-f310-40aa-8627-2504701e97b8` and deterministic refund transaction `5d596d6880c331de73f89dfb6089a1a73887d4bbce9ba5b409ea71eda70d887e`.

The store process was killed and restarted. `refund-status` returned the same transaction and zero broadcast intents before broadcast. `broadcast-refund g-e49e6446-f310-40aa-8627-2504701e97b8 --txid 5d596d6880c331de73f89dfb6089a1a73887d4bbce9ba5b409ea71eda70d887e --confirm g-e49e6446-f310-40aa-8627-2504701e97b8` then reported exactly one broadcast intent. After another kill and restart, `refund-status` still returned the same transaction and one intent. Retrying the same reviewed broadcast returned the same transaction, `status: mempool`, `broadcast_result: accepted` and `broadcast_intents: 1`.

Bitcoin Core independently returned the transaction from mempool, and its decoded outputs include the buyer's refund address. The proxy counted exactly one matching `sendrawtransaction` call for that transaction across the first broadcast and retry. The call went to Core endpoint `/`; its raw-transaction hex SHA-256 is `a3e187274f7f376b8f5b2770c94711fc0a49c81084b26b125e4270efcc6702ba`. The refund paid 9,778 sats to the buyer with 222 sats of fees.

## Targeted verification

`python3 -m unittest discover -s tests -t .` passed 355 tests. `python3 tools/case_coverage.py --check` passed with 498 specification cases discovered and all 458 fixed-price MVP cases covered.

`cd ts && npm ci --ignore-scripts` passed. `cd ts && node tools/build-native-export.ts --fetch` completed and reproduced artifact SHA-256 `f4307e4f48473a5972ec3857ac68a32fdc7ff95540c843529e43c3031b295d5e`. `cd ts && npm run check` passed.

The three live-adapter regression tests passed: exact absence is distinguished from txindex and still-indexing read failures, an unreadable unconfirmed ancestor fails capture, and a malformed transaction input fails capture instead of being skipped. The focused fulfillment, preparation and refund tests also passed: A40, A41, A42, A43, the publication retry/enrollment tests, O185 and O66, 8 tests in all.

The first full `npm test` run exposed one fixture wiring failure in the rebuild crash process: it did not supply the preparation ports now required by the live commitment fence. The fixture was corrected, the focused rebuild-policy file passed 5 of 5 tests, and the rerun full suite passed 811 of 811 tests in 472,903.780129 milliseconds.

## Scope and remaining limitations

This run demonstrates two fixed-price sales on one regtest space through the shipped TypeScript controller commands, including a real non-initial proof for the second commitment, real relay delivery verified independently with libveritas, an acknowledged fulfilled order, restart/retry idempotence and one matching Core refund broadcast. It does not demonstrate production deployment, mainnet behavior, whole-host recovery, signed-package acceptance, buyer-device import or browser/device acceptance. Paid sales remain closed.
