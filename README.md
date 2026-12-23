# subspace-store

A self-hosted store for fixed-price names under a seller's top-level Spaces
name. Buyers submit a recipient request, pay on-chain Bitcoin and receive a
certificate for a name controlled by their own key. Checkout needs no account.

The first public pilot is one space with explicit listings, attended hot-wallet
refunds and a durable review pause after ten distinct conversions. Dutch
auctions, proof eligibility, open catalog, bulk import and space archiving are
deferred. The operator chooses prices, admission limits, fees and the risk
budget. The specification in [docs/spec/](docs/spec/) is authoritative.

## Current migration state

The pilot store, issuance controller, attended runner, native installer,
encrypted SSH client and restricted remote recovery helper are TypeScript with
Effect and explicit state machines. Per `workspace_owner` direction, the pinned
Rust certificate exporter (`native/export`) and libveritas verifier
(`regtest/verifier`) are retained, while Python is eliminated from the pilot
runtime, deployment payload and pilot release readiness workflow. The Python
baseline (`model/`, `service/`, `controller/`, `runner/`, `tests/`) and retained
comparison tests remain as behavioral references for development checks, not
pilot runtime dependencies. The [port plan](docs/spec/PORT-PLAN.md) and the
[migration inventory and readiness review](docs/TYPESCRIPT-MIGRATION-INVENTORY.md)
record the completed port and remaining external launch gates.

All 487 applicable pilot production cases have eligible TypeScript production
tests in the 85-file Python-free manifest (`ts/test/python-free-manifest.json`),
enforced without Python by `node ts/tools/case-coverage.ts --release pilot`.
Source tests cover the shipped store, controller, attended runner CLI, recovery,
seller operations, browser transport and native packaging. Isolated regtest
runs also exercise real Core, Spaces, subs, libveritas and a local relay; their
scope and limitations are in [regtest/REPORT.md](regtest/REPORT.md). Sandbox
execution and recorded-RPC VM fixtures do not substitute for journal-host
storage measurements, signed-candidate regtest rehearsals or phone acceptance.

The installed version 2 VM fixtures exercise actual systemd 255, HTTPS,
Infisical retrieval, encrypted SSH, shipped `runner.ts` preparation/issuance,
update and host-loss service recovery with Python absent inside the guest and
recovery container. A release candidate still requires separate real-native,
journal-host (`docs/RECOVERY-SYNC-MEASUREMENT.md`) and browser/device receipts
against its exact signed payload. The candidate acceptance index binds
those results to its source and artifact hashes. Development candidate
signatures use disposable test keys. The supported host profile is Ubuntu 24.04 x86_64 with systemd 255 and OpenSSL 3; it requires existing ready
Core/spaced wallets and explicit prover and relay endpoints, and does not require Python on the target host. See
[deploy/NATIVE-PACKAGE.md](deploy/NATIVE-PACKAGE.md) for the package boundary and
[deploy/OPERATIONS.md](deploy/OPERATIONS.md) for its commands.

Automatic relay pickup is the v1 buyer delivery path; manual file and QR import
are dropped from the v1 buyer gate while optional native SCRT and libveritas
Message exports and certificate-only QR links remain available for compatible
clients (no Nacho manual-import compatibility is claimed; Android Nacho 0.1.1
build 18 still uses a legacy JSON manual-import screen). Automatic pickup
through public relays on mainnet, two-name control, record signing, transfer
and clean-install recovery acceptance remain open and unproved on mainnet.
The [device handoff](docs/NACHO-TEST.md), [buyer gate](docs/BUYER-GATE.md) and
[native export contract](docs/spec/NATIVE-EXPORT.md) describe the required
evidence. Local regtest probes and browser QR checks are not mainnet buyer
acceptance evidence.

Paid sales remain closed. Same-payload native/browser and buyer/operator
acceptance, explicit commercial settings and the workspace_owner's activation
authorization are required before opening the first pilot. This repository
authorizes no production deployment, mainnet transaction or wallet action.

## Code and entrypoints

[ts/src/](ts/src/) owns the pilot store, issuance controller and attended runner:
application records and serialized commands, SQLite and acknowledged journals,
Core observations/refunds, browser checkout, seller operations, bound batch
issuance/recovery (`ts/src/controller/`) and runtime ownership. `ts/src/main.ts`
is the raw runtime/maintenance entrypoint; `ts/src/seller.ts` uses the
authenticated operator API; `ts/src/runner.ts` is the shipped attended operator
runner CLI. Version 1 configuration is regtest-only. Version 2 binds an
explicit network and wallet identity and starts paused. Installed operators
use the generated configuration and native wrapper commands, rather than the
legacy example files.

[controller/](controller/) and [runner/](runner/) retain the frozen Python
behavioral references used by development baseline and differential comparison
tests. Runtime polling and status reads never authorize an unattended refund send.

[deploy/](deploy/) owns signed assembly, installation/update/recovery, systemd
ownership, scoped secret retrieval, HTTPS, the encrypted recovery client and
restricted remote helper. Alchemy drives the same standalone installer over
pinned SSH. It does not provision a host or create wallets.
[native/export/](native/export/) builds the pinned native exporter;
[regtest/verifier/](regtest/verifier/) builds the libveritas verifier.

[ts/model/](ts/model/) is the independent pilot model.
[ts/test/production/](ts/test/production/) checks shipped components and their
boundaries. [model/](model/), [service/](service/) and [tests/](tests/) retain the
Python baseline and its recorded safety amendments; Python baseline tests do
not substitute for TypeScript store evidence. [regtest/](regtest/) contains the
pinned native harness, upstream patches and run reports.

## Development checks

Run tooling from this checkout with Node 24.14.0 and Rust 1.94.1 (plus Python
3.12 when running the retained Python baseline and differential comparison
checks). Pilot runtime operation and `.github/workflows/pilot-release.yml` run
without Python; the pinned Rust exporter and verifier are retained per
`workspace_owner` direction.
The default TypeScript suite also executes native-package fixtures: it needs
Linux `flock` and bubblewrap, a working Docker daemon, QEMU, `genisoimage`, OpenSSH, `gpgv` and
the Ubuntu cloud image keyring. CI's exact prerequisites and pinned native
build preparation are in [.github/workflows/model.yml](.github/workflows/model.yml).
The guest and build inputs are fetched and verified during preparation.

From the repository root:

```sh
python3 -m unittest discover -s tests -t .
python3 tools/case_coverage.py --check
```

Then, from `ts/`:

```sh
npm ci --ignore-scripts
node tools/build-native-export.ts --fetch
npm run check
npm test
```

The exporter builder is TypeScript with Effect. It checks the complete pinned
Cargo lock before fetching, builds offline with remapped paths and records the
same native artifact manifest. From the repository root, after installing the
TypeScript dependencies, its direct command is
`node ts/tools/build-native-export.ts --fetch`.

`node ts/tools/case-coverage.ts --release pilot` (and the equivalent Python
checker `python3 tools/case_coverage.py --release pilot`) enforces both 487/487
eligible TypeScript production test discovery and a clean-commit Python-free
execution receipt (`ts/tools/run-python-free-tests.ts`). The
[pilot readiness workflow](.github/workflows/pilot-release.yml) runs without
Python and also executes the isolated Core qualification. A model pass,
named-test discovery or simulated RPC result alone is not real-chain,
journal-host or buyer acceptance. Paid sales remain closed.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
