/** Installed v2 application and real shipped runner CLI with recorded upstream facts, never real funds. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { generate } from "../native/profile.ts";
import { build } from "../native/release.ts";
import { REQUIRED } from "../native/source-provenance.ts";
import { copyFixtureEffect, DRAFT, freePort, HERE, Hosts, run, write } from "./fixtures.ts";

function copyFilteredDir(sourceDir: string, destDir: string, ignore?: (name: string) => boolean): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (ignore?.(entry.name)) continue;
    const from = join(sourceDir, entry.name);
    const to = join(destDir, entry.name);
    const info = lstatSync(from);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      copyFilteredDir(from, to, ignore);
    } else if (info.isFile() && !info.isSymbolicLink()) {
      copyFileSync(from, to);
      chmodSync(to, info.mode & 0o777);
    }
  }
}

describe("ApplicationPackageTests", { concurrency: 1 }, () => {
  test("actual v2 bootstrap, real runner prepare/issue, update, and installed host-loss recovery with Python absent", async (t: TestContext) => {
    const began = performance.now();
    const applicationSource = process.env.SUBSPACE_PACKAGE_APPLICATION_SOURCE ?? resolve(DRAFT, "..");

    const bootstrapHashes: Record<string, string> = {};
    for (const directory of ["native", "client", "recovery"] as const) {
      for (const entry of readdirSync(join(DRAFT, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || entry.name.startsWith("test")) continue;
        if (extname(entry.name) === ".ts" || entry.name === "package.json") {
          const rel = `${directory}/${entry.name}`;
          bootstrapHashes[rel] = createHash("sha256").update(readFileSync(join(DRAFT, rel))).digest("hex");
        }
      }
    }

    const host = await Hosts.create();
    t.after(async () => {
      await host.close();
    });

    // Strict Python-absence check across /usr/bin, /usr/local/bin, /bin inside both KVM guest and SSH container
    const scanPythonScript =
      'const fs=require("node:fs");const found=["/usr/bin","/usr/local/bin","/bin"].flatMap(d=>fs.existsSync(d)?fs.readdirSync(d).filter(n=>/^python/i.test(n)):[]);console.log(JSON.stringify(found));';
    assert.deepEqual(JSON.parse(host.exec(["/usr/local/bin/node", "-e", scanPythonScript]).stdout.toString("utf8")), []);
    assert.deepEqual(
      JSON.parse(run(["docker", "exec", host.remote, "/usr/local/bin/node", "-e", scanPythonScript]).stdout.toString("utf8")),
      [],
    );

    const etc = "/etc/subspace-store/fixture";
    host.put("/run/offline-worker-fixture.ts", readFileSync(join(HERE,"offline-worker-fixture.ts")), 0o600);
    const offlineWorkerChecks = JSON.parse(host.exec(
      ["/usr/local/bin/node", "/run/offline-worker-fixture.ts"], {timeout:45}).stdout.toString("utf8"));
    assert.deepEqual(offlineWorkerChecks, ["timeout", "lost-worker", "lost-wrapper", "stop-on-failure", "combined-loss", "retry"]);
    const base = "/srv/subspace-store/fixture";
    const current = "/opt/subspace-store/fixture/current";
    const configPath = `${etc}/installation.json`;
    const corePort = await freePort();
    const registryPort = await freePort();
    const genesis = "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206";
    const tip = "a".repeat(64);
    const descriptor = "tr(" + "b".repeat(64) + ")#fixture";
    const paymentScript = "5120" + "2".repeat(64);

    const p = JSON.parse(readFileSync(join(DRAFT, "native/profile-input.example.json"), "utf8")) as Record<string, any>;
    Object.assign(p, {
      installation: "fixture",
      network: "regtest",
      publicOrigin: `https://store.fixture.test:${host.tlsPort}`,
      tlsCAFile: "/etc/subspace-store/fixture-ca.pem",
      core: {
        url: `http://127.0.0.1:${corePort}`,
        cookiePath: "/fixture/core.cookie",
        wallet: "store",
        genesis,
        descriptorHash: createHash("sha256").update(JSON.stringify([descriptor])).digest("hex"),
      },
      spaced: {
        url: `http://127.0.0.1:${corePort}`,
        cookiePath: "/fixture/core.cookie",
        operatorWallet: "operator",
        space: "space",
      },
      proverUrl: "http://127.0.0.1:18111",
      relayUrl: "http://127.0.0.1:18112",
      ports: {
        buyer: host.buyerPort,
        operator: host.operatorPort,
        registry: registryPort,
        subs: host.subsPort,
        https: host.tlsPort,
      },
      limits: { windowSeconds: 3600, maximumRequests: 120, maximumOrders: 10000 },
      minimumFeeRateSatVb: 2,
      maximumFeeRateSatVb: 20,
      riskBudgetSats: 100000,
      refundPolicy: {
        minimumRate: 1000,
        maximumRate: 100000,
        fallbackRate: 2000,
        buyerFeeCeiling: 300,
        confirmationTarget: 6,
        maximumFee: 10000,
        maximumRefund: 100000,
      },
      merchantDestinations: [],
      certificateTTLSeconds: 3600,
      recovery: {
        host: host.bridgeAddress,
        port: host.recoveryPort,
        user: "recovery",
        knownHostsFile: `${etc}/recovery-known-hosts`,
      },
      secrets: {
        endpoint: `https://${host.bridgeAddress}:${host.apiPort}`,
        projectId: "fixture-project",
        environment: "fixture",
        path: "/installation",
        caFile: "/etc/subspace-store/fixture-ca.pem",
      },
    });

    const srcInput = join(host.root, "profile-input.json");
    write(srcInput, p, 0o600);
    const generated = join(host.root, "generated");
    generate(srcInput, generated);

    // Preserve the installed service launcher, credentials, data lock and
    // config.db updates. Only the node behind the native RPC boundary is recorded.
    host.exec(["mkdir", "-p", etc, "/fixture", `${base}/onboarding`, `${base}/recorded`]);
    host.exec(["chmod", "0777", `${base}/recorded`]);
    for (const entry of readdirSync(generated)) {
      host.copy(join(generated, entry), `${etc}/${entry}`);
    }
    host.put(`${etc}/recovery-known-hosts`, host.known);

    const trustPath = process.env.SUBSPACE_PACKAGE_RELEASE_TRUST ?? host.trust;
    host.copy(trustPath, `${etc}/release-trust.pem`);
    host.put("/fixture/core.cookie", "fixture:recorded-only-credential", 0o600);
    // Guest root and the separate subs user both run this code. A private
    // checkout may have mode 0600 even for ordinary tracked source files.
    host.put("/fixture/recorded-nodes.ts", readFileSync(join(HERE, "recorded-nodes.ts")), 0o644);
    assert.equal(host.exec(["stat", "-c", "%u:%a", "/fixture/recorded-nodes.ts"]).stdout.toString().trim(), "0:644");
    host.put("/fixture/state.json", { coreAvailable: true });
    host.put("/fixture/nodes.json", {
      corePort,
      subsPort: host.subsPort,
      coreCookie: "/fixture/core.cookie",
      coreNetwork: "regtest",
      spacesNetwork: "regtest",
      paymentWallet: "store",
      operatorWallet: "operator",
      genesis,
      tipHash: tip,
      publicDescriptor: descriptor,
      paymentScript,
      stateFile: "/fixture/state.json",
      broadcastFile: `${base}/recorded/broadcast.json`,
      callsFile: "/fixture/rpc-calls.json",
      subsDirectory: `${base}/subs`,
      registryUrl: `http://127.0.0.1:${registryPort}`,
    });
    host.put(
      "/usr/lib/systemd/system/fixture-recorded-core.service",
      "[Service]\nExecStart=/usr/local/bin/node /fixture/recorded-nodes.ts --config /fixture/nodes.json core\n",
    );
    host.exec(["systemctl", "daemon-reload"]);
    host.exec(["systemctl", "start", "fixture-recorded-core.service"]);

    const onboardingFiles: Record<string, Buffer> = {
      "core-wallet.backup": Buffer.from("recorded original Core backup"),
      "spaced-wallet.export": Buffer.from("recorded original spaced export"),
    };
    for (const [name, data] of Object.entries(onboardingFiles)) {
      host.put(`${base}/onboarding/${name}`, data, 0o600);
    }
    host.put(
      `${base}/onboarding/manifest.json`,
      {
        label: "onboarding",
        store_journal: 0,
        controller_journal: 0,
        files: Object.fromEntries(
          Object.entries(onboardingFiles).map(([name, data]) => [name, createHash("sha256").update(data).digest("hex")]),
        ),
      },
      0o600,
    );

    const buildAppRelease = (name: string, prior?: string): string => {
      const source = join(host.root, `${name}-source`);
      mkdirSync(source, { recursive: true });
      for (const dir of ["native", "client", "recovery"] as const) {
        copyFilteredDir(
          join(DRAFT, dir),
          join(source, dir),
          entry => entry.startsWith("test") || entry === "__pycache__" || entry.endsWith(".pyc") || entry.endsWith(".py"),
        );
      }
      mkdirSync(join(source, "app/ts"), { recursive: true });
      copyFilteredDir(join(applicationSource, "ts/src"), join(source, "app/ts/src"));
      copyFixtureEffect(applicationSource, source);
      for (const pkgFile of ["package.json", "package-lock.json"]) {
        copyFileSync(join(applicationSource, "ts", pkgFile), join(source, "app/ts", pkgFile));
        chmodSync(join(source, "app/ts", pkgFile), 0o644);
      }
      mkdirSync(join(source, "bin"), { recursive: true });
      write(join(source, "bin/node"), '#!/bin/sh\nexec /usr/local/bin/node "$@"\n', 0o755);
      const exportBin = join(applicationSource, "native/export/target/release/subspace-certificate-tools");
      const exportManifest = join(applicationSource, "native/export/target/native-artifact.json");
      assert.ok(existsSync(exportBin) && existsSync(exportManifest), "built subspace-export artifact required");
      copyFileSync(exportBin, join(source, "bin/subspace-export"));
      chmodSync(join(source, "bin/subspace-export"), 0o755);
      mkdirSync(join(source, "share/native"), { recursive: true });
      copyFileSync(exportManifest, join(source, "share/native/subspace-export.manifest.json"));
      chmodSync(join(source, "share/native/subspace-export.manifest.json"), 0o644);

      write(join(source, "bin/subs"),
        '#!/bin/sh\nexec /usr/local/bin/node /fixture/recorded-nodes.ts --config /fixture/nodes.json subs\n', 0o755);
      const artifacts: Record<string, { path: string; sha256: string; version: string }> = {};
      for (const reqName of REQUIRED) {
        const binPath = join(source, "bin", reqName);
        if (!existsSync(binPath)) {
          write(binPath, "#!/bin/sh\nexit 1\n", 0o755);
        }
        artifacts[reqName] = {
          path: `bin/${reqName}`,
          sha256: createHash("sha256").update(readFileSync(binPath)).digest("hex"),
          version: "fixture-1",
        };
      }
      write(join(source, "native-artifacts.json"), { version: 1, artifacts }, 0o644);

      const repositoryInputs: Record<string, string> = {};
      const payloadInputs: Record<string, string> = {};
      const recordCopied = (repoRel: string, payloadRel: string) => {
        const digest = createHash("sha256").update(readFileSync(join(source, payloadRel))).digest("hex");
        repositoryInputs[repoRel] = digest;
        payloadInputs[payloadRel] = digest;
      };
      recordCopied("ts/package.json", "app/ts/package.json");
      recordCopied("ts/package-lock.json", "app/ts/package-lock.json");
      const walkPayload = (dirRel: string, repoPrefix: string) => {
        for (const e of readdirSync(join(source, dirRel), { withFileTypes: true })) {
          const nextPayload = `${dirRel}/${e.name}`;
          const nextRepo = `${repoPrefix}/${e.name}`;
          if (e.isDirectory()) walkPayload(nextPayload, nextRepo);
          else if (e.isFile()) recordCopied(nextRepo, nextPayload);
        }
      };
      walkPayload("app/ts/src", "ts/src");
      walkPayload("native", "deploy/native");
      walkPayload("client", "deploy/client");
      walkPayload("recovery", "deploy/recovery");
      write(
        join(source, "source-provenance.json"),
        { version: 1, sourceCommit: "1".repeat(40), repositoryInputs, payloadInputs },
        0o644,
      );

      const output = join(host.root, `${name}-artifact`);
      build(source, output, name, "1".repeat(40), host.signer, prior ? [prior] : [], prior ? [prior] : []);
      return join(output, name);
    };

    const releasePrefixes = [
      process.env.SUBSPACE_PACKAGE_RELEASE_V1 ?? buildAppRelease("app-v1"),
      process.env.SUBSPACE_PACKAGE_RELEASE_V2 ?? buildAppRelease("app-v2", "app-v1"),
    ];
    const releases: string[] = [];
    const releaseInputs: Record<string, unknown>[] = [];
    for (const prefix of releasePrefixes) {
      const name = basename(prefix);
      releases.push(name);
      const manifestFile = `${prefix}.manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, any>;
      assert.deepEqual(
        Object.fromEntries(Object.keys(bootstrapHashes).map(k => [k, manifest.files[k]?.sha256])),
        bootstrapHashes,
      );
      releaseInputs.push({
        release: name,
        sourceCommit: manifest.sourceCommit,
        manifestSha256: createHash("sha256").update(readFileSync(manifestFile)).digest("hex"),
        artifactSha256: manifest.artifact.sha256,
        schemas: manifest.schemas,
        trustKeySha256: createHash("sha256").update(readFileSync(trustPath)).digest("hex"),
      });
      host.exec(["mkdir", "-p", `/incoming/${name}`]);
      for (const [suffix, out] of [
        ["manifest.json", "manifest.json"],
        ["manifest.sig", "manifest.sig"],
        ["tar.gz", "release.tar.gz"],
      ] as const) {
        host.copy(`${prefix}.${suffix}`, `/incoming/${name}/${out}`);
      }
    }

    const invoke = (args: string[], options: { success?: boolean; timeout?: number } = {}): [Record<string, any>, number] => {
      const { success = true, timeout = 180 } = options;
      const res = host.exec(
        ["/usr/local/bin/node", "/bootstrap/native/installer.ts", "--config", configPath, ...args],
        { success: false, timeout },
      );
      const code = res.status ?? -1;
      if (success && code !== 0) {
        const evidence = host.exec(
          ["journalctl", "--no-pager", "-n", "100", "--unit=subspace-*", "--unit=fixture-recorded-core.service"],
          { success: false },
        );
        assert.fail(
          res.stdout.toString("utf8") + res.stderr.toString("utf8") + evidence.stdout.toString("utf8"),
        );
      }
      return [JSON.parse(res.stdout.toString("utf8")), code];
    };

    const install = (name: string, success = true) => {
      const root = `/incoming/${name}`;
      return invoke(["apply", "--manifest", `${root}/manifest.json`, "--signature", `${root}/manifest.sig`, "--artifact", `${root}/release.tar.gz`], { success });
    };

    const operator = (path:string, body?:unknown): Record<string, any> => {
      const script = [
        'import { config } from "file:///bootstrap/native/common.ts";',
        'import { operator } from "file:///bootstrap/native/host.ts";',
        'console.log(JSON.stringify(await operator(config(process.argv[1]), process.argv[2], process.argv[3] ? JSON.parse(process.argv[3]) : undefined)));',
      ].join(" ");
      return JSON.parse(host.exec(["/usr/local/bin/node", "--input-type=module", "-e", script, configPath, path,
        ...(body === undefined ? [] : [JSON.stringify(body)])]).stdout.toString("utf8"));
    };
    const status = () => operator("/operator/status");

    const seller = (...args: string[]): Record<string, any> =>
      JSON.parse(host.exec([`${current}/bin/node`, `${current}/native/seller.ts`, "--config", configPath, ...args], { timeout: 60 }).stdout.toString("utf8"));

    const buyer = (method: string, path: string, body: unknown = null): Record<string, any> => {
      const script = [
        "const [url, method, raw] = process.argv.slice(1);",
        "const opts = { method, headers: { 'Content-Type': 'application/json', Connection: 'close' }, signal: AbortSignal.timeout(30000) };",
        "if (raw !== 'null') opts.body = raw;",
        "const r = await fetch(url, opts);",
        "const t = await r.text();",
        "if (!r.ok) throw Error(`HTTP ${r.status}: ${t}`);",
        "console.log(t);",
      ].join(" ");
      return JSON.parse(
        host.exec(["/usr/local/bin/node", "--input-type=module", "-e", script, `http://127.0.0.1:${host.buyerPort}${path}`, method, JSON.stringify(body)], { timeout: 40 }).stdout.toString("utf8"),
      );
    };

    const runnerCli = (...args: string[]): Record<string, any> => {
      host.exec(["systemctl", "start", "subspace-secrets-fixture-maintenance.service"], { timeout: 35 });
      const res = host.exec(
        ["/bin/sh", "-c", `cd ${current}/app/ts && exec ${current}/bin/node src/runner.ts ${etc}/runner.json "$@"`, "runner", ...args],
        { timeout: 120 },
      );
      return JSON.parse(res.stdout.toString("utf8")) as Record<string, any>;
    };

    // 1. Fresh paused bootstrap
    const [first] = install(releases[0]!);
    assert.equal(first.ready, true);
    assert.equal(first.paused, true);
    assert.equal(first.productionReady, false);
    assert.equal(first.waitingSellerSetup, true);
    const initialStatus = status();
    assert.equal(initialStatus.paused, true);
    assert.equal(initialStatus.acknowledged, true);
    assert.equal(initialStatus.seller.explicit_limits, false);
    assert.deepEqual(initialStatus.seller.spaces, []);
    assert.equal(JSON.parse(host.exec(["cat", "/fixture/rpc-calls.json"]).stdout.toString("utf8")).getnewaddress ?? 0, 0);

    // 2. Seller setup through shipped preview/apply CLI
    seller("space", "add", "space", "--apply");
    assert.equal(JSON.parse(host.exec(["cat", "/fixture/rpc-calls.json"]).stdout.toString("utf8")).getnewaddress ?? 0, 0);
    seller("admission", "set", "3600", "120", "10000", "--apply");
    seller("name", "list", "n0@space", "1000", "--apply");
    seller("name", "list", "n1@space", "1000", "--apply");
    seller("resume", "--apply");

    // 3. Unpaid active hold blocks update; secret outage closes prompt while preserving hold
    const link = String(buyer("POST", "/requests", { handle: "n0@space", script_pubkey: "5120" + "1".padStart(64, "0") }).order_link);
    const invoice = buyer("POST", `${link}/quote`, {});
    assert.equal(invoice.payment_request_open, true);
    assert.notEqual(invoice.address, null);
    const heldUntil = invoice.hold_expires_at;

    const [blocked, blockedCode] = install(releases[1]!, false);
    assert.equal(blockedCode, 2);
    assert.ok((blocked.blockers as { kind: string }[]).some(v => v.kind === "active_hold"));

    host.apiAvailable = false;
    assert.notEqual(host.exec(["systemctl", "restart", "subspace-fixture-store.service"], { success: false }).status, 0);
    host.apiAvailable = true;
    host.exec(["systemctl", "reset-failed", "subspace-secrets-fixture-store.service"]);
    host.exec(["systemctl", "start", "subspace-fixture-store.service"]);

    let afterOutage: Record<string, any> | undefined;
    const outageDeadline = performance.now() + 30_000;
    while (performance.now() < outageDeadline) {
      try {
        afterOutage = buyer("GET", link);
        break;
      } catch {
        await new Promise(r => setTimeout(r, 100));
      }
    }
    assert.ok(afterOutage);
    assert.equal(afterOutage.payment_history, "unknown");
    assert.equal(afterOutage.payment_request_open, false);
    assert.equal(afterOutage.address, null);
    assert.equal(afterOutage.hold_expires_at, heldUntil);
    assert.equal(status().paused, true);
    assert.equal(buyer("POST", `${link}/cancel`, {}).cancellation, "final");

    // 4. Release update succeeds once active hold is cancelled
    const [updated] = install(releases[1]!);
    assert.equal(updated.paused, true);
    assert.equal(updated.ready, true);

    host.apiAvailable = false;
    assert.notEqual(host.exec(["systemctl", "restart", "subspace-fixture-store.service"], { success: false }).status, 0);
    assert.equal(host.exec(["systemctl", "show", "subspace-fixture-store.service", "--property=MainPID", "--value"]).stdout.toString("utf8").trim(), "0");
    host.apiAvailable = true;

    const [recoveredInPlace] = invoke(["recover", "--confirm", "fixture"], { timeout: 300 });
    assert.equal(recoveredInPlace.paused, true);
    assert.equal(recoveredInPlace.ready, true);
    assert.equal(status().paused, true);
    assert.ok(status().unknown_payment_history >= 1);

    // 5. Full seller host loss: delete store.db*, controller/*, subs/* and recover from remote encrypted history
    host.exec(["systemctl", "stop", "subspace-fixture-proxy.service", "subspace-fixture-store.service", "subspace-fixture-subs.service"]);
    const wipeScript = [
      'const fs = require("node:fs"), path = require("node:path");',
      'const root = "/srv/subspace-store/fixture";',
      'for (const n of fs.readdirSync(path.join(root, "store"))) { if (n.startsWith("store.db")) fs.rmSync(path.join(root, "store", n), { recursive: true, force: true }); }',
      'for (const sub of ["controller", "subs"]) { if (fs.existsSync(path.join(root, sub))) { for (const n of fs.readdirSync(path.join(root, sub))) fs.rmSync(path.join(root, sub, n), { recursive: true, force: true }); } }',
    ].join(" ");
    host.exec(["/usr/local/bin/node", "-e", wipeScript]);

    host.apiAvailable = false;
    const [failedRec, failedRecCode] = invoke(["recover", "--confirm", "fixture"], { success: false, timeout: 300 });
    assert.equal(failedRecCode, 2);
    assert.equal(failedRec.paused, true);
    host.exec(["test", "-f", `${base}/lifecycle/recovery.json`]);
    host.exec(["test", "!", "-e", `${base}/store/store.db`]);
    const beforeCalls = JSON.parse(host.exec(["cat", "/fixture/rpc-calls.json"]).stdout.toString("utf8"));
    assert.notEqual(host.exec([`${current}/bin/node`, `${current}/app/ts/src/main.ts`, `${etc}/store.json`], { success: false }).status, 0);
    host.exec(["test", "!", "-e", `${base}/store/store.db`]);
    assert.deepEqual(JSON.parse(host.exec(["cat", "/fixture/rpc-calls.json"]).stdout.toString("utf8")), beforeCalls);

    const roleMap = JSON.parse(host.exec(["cat", `${etc}/secrets.json`]).stdout.toString("utf8")).roles as Record<string, Record<string, unknown>>;
    for (const [role, names] of Object.entries(roleMap)) {
      const dir = `/run/subspace-store-fixture/attended/${role}`;
      host.exec(["mkdir", "-p", dir]);
      host.exec(["chmod", "0700", dir]);
      for (const name of Object.keys(names)) {
        host.put(`${dir}/${name}`, host.values[name]!, 0o600);
      }
    }

    const [attended] = invoke(["recover", "--confirm", "fixture", "--attended-credentials"], { timeout: 300 });
    assert.equal(attended.paused, true);
    assert.equal(attended.ready, true);
    assert.equal(attended.credentialSource, "attended");

    const restoredOrder = buyer("GET", link);
    assert.equal(restoredOrder.payment_history, "unknown");
    assert.equal(restoredOrder.payment_request_open, false);
    assert.equal(restoredOrder.address, null);

    // Next normal start still selects Infisical and cannot silently reuse attended values when Infisical is down
    assert.notEqual(host.exec(["systemctl", "restart", "subspace-fixture-store.service"], { success: false }).status, 0);
    assert.equal(host.exec(["systemctl", "show", "subspace-fixture-store.service", "--property=MainPID", "--value"]).stdout.toString("utf8").trim(), "0");

    // 6. Restore Infisical, resume seller, and execute complete sale prepare/issue + remote controller/subs recovery through REAL installed runner.ts
    host.apiAvailable = true;
    host.exec(["systemctl", "reset-failed", "subspace-secrets-fixture-store.service", "subspace-fixture-store.service"], { success: false });
    host.exec(["systemctl", "start", "subspace-fixture-store.service"]);
    {
      const readyDeadline = performance.now() + 30_000;
      while (true) {
        try {
          status();
          break;
        } catch (err) {
          if (performance.now() >= readyDeadline) throw err;
          await new Promise(r => setTimeout(r, 100));
        }
      }
    }
    seller("resume", "--apply");

    const saleLink = String(buyer("POST", "/requests", { handle: "n1@space", script_pubkey: "5120" + "3".padStart(64, "0") }).order_link);
    const saleInvoice = buyer("POST", `${saleLink}/quote`, {});
    assert.equal(saleInvoice.payment_request_open, true);
    assert.ok(typeof saleInvoice.address === "string");
    {
      const st = JSON.parse(host.exec(["cat", "/fixture/state.json"]).stdout.toString("utf8")) as Record<string, any>;
      const script = st.addresses?.[saleInvoice.address] ?? paymentScript;
      st.payments = [{ address: saleInvoice.address, script, sats: 1000, txid: "7".repeat(64), confirmations: 6 }];
      host.put("/fixture/state.json", st);
      const convertedDeadline = performance.now() + 30_000;
      while (true) {
        const currentOrder = buyer("GET", saleLink);
        if (currentOrder.status === "converted") break;
        assert.ok(performance.now() < convertedDeadline, `order never converted: ${JSON.stringify(currentOrder)}`);
        await new Promise(r => setTimeout(r, 200));
      }
    }

    const rStatusBefore = runnerCli("status");
    assert.equal(rStatusBefore.networks.ok, true);
    const rPrepared = runnerCli("prepare", "@space");
    assert.equal(rPrepared.bid, "b1");
    assert.equal(rPrepared.state, "checkpointed");
    const snapshotSize = () => Number(host.exec(["stat", "-c", "%s", `${base}/subs/@space/subs.db`]).stdout.toString().trim());
    const snapshotBytes = snapshotSize();
    assert(snapshotBytes > 4 * 1024 * 1024);
    // Lose a seller before the entry exists. Repeat recovery with the
    // restored controller still present, then use the ordinary attended CLI.
    host.exec(["systemctl", "stop", "subspace-fixture-proxy.service", "subspace-fixture-store.service", "subspace-fixture-subs.service"]);
    host.exec(["/usr/local/bin/node", "-e", wipeScript]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const [prepared] = invoke(["recover", "--confirm", "fixture"], { timeout: 300 });
      assert.equal(prepared.recovered, true);
      assert.equal(snapshotSize(), snapshotBytes);
      for (const report of [prepared, invoke(["status"])[0]]) {
        assert.equal(report.diagnostic, "prepared-pending");
        assert.equal(report.reviewRequired, true);
        assert.equal(report.ready, false);
        assert.equal(report.productionReady, false);
        assert.equal(report.paused, true);
      }
      assert.equal(status().application_recovery.required, false);
      const batch = runnerCli("status").batches[0];
      assert.equal(batch.state, "checkpointed");
      assert.equal(batch.txid, null);
      const readBatch = [
        'const { DatabaseSync } = require("node:sqlite");',
        'const db = new DatabaseSync(process.argv[1], {readOnly:true});',
        'const row = db.prepare("select entry_key,attempted,intent from batches where bid=?").get("b1");',
        'process.stdout.write(JSON.stringify(row)); db.close();',
      ].join(" ");
      const result = host.exec(["/usr/local/bin/node", "-e", readBatch, `${base}/controller/controller.db`]);
      assert.deepEqual(JSON.parse(result.stdout.toString()), {entry_key:null,attempted:0,intent:0});
      host.exec(["test", "!", "-e", `${base}/recorded/broadcast.json`]);
    }
    const rIssued = runnerCli("issue", "b1", "--fee-rate", "2", "--confirm", "b1");
    assert.equal(rIssued.bid, "b1");
    assert.equal(rIssued.state, "broadcast");
    assert.ok(typeof rIssued.txid === "string" && rIssued.txid.length === 64);

    // Lose the entire seller again after an acknowledged batch. An early
    // native launch here would put writer.lock and config.db in the restore target.
    {
      const bcast = JSON.parse(host.exec(["cat", `${base}/recorded/broadcast.json`]).stdout.toString("utf8")) as Record<string, any>;
      bcast.mined = true;
      host.put(`${base}/recorded/broadcast.json`, bcast);
    }
    seller("pause", "--apply");
    // The last journal record is an ordinary broadcast. A paused operator
    // must still see status even without a current replacement statement.
    const [beforeLoss] = invoke(["status"]);
    assert.equal(beforeLoss.paused, true);
    assert.equal(beforeLoss.ready, false);
    assert.equal(beforeLoss.productionReady, false, JSON.stringify(beforeLoss));
    assert.equal(beforeLoss.diagnostic, undefined);
    host.exec(["systemctl", "stop", "subspace-fixture-proxy.service", "subspace-fixture-store.service", "subspace-fixture-subs.service"]);
    host.exec(["/usr/local/bin/node", "-e", wipeScript]);
    const [afterBatch] = invoke(["recover", "--confirm", "fixture"], { timeout: 300 });
    assert.equal(afterBatch.recovered, true);
    assert.equal(afterBatch.ready, false);
    assert.equal(afterBatch.productionReady, false);
    assert.equal(afterBatch.diagnostic, "issuance-pending");
    assert.equal(afterBatch.paused, true);
    assert.equal(afterBatch.reviewRequired, true);
    const restoredStatus = status();
    assert.equal(restoredStatus.paused, true);
    assert.equal(restoredStatus.application_recovery.required, false);
    const [installed] = invoke(["status"]);
    assert.equal(installed.ready, false);
    assert.equal(installed.paused, true);
    // After the durable store marker is clear, a retry selects maintain.
    // It must inspect a fresh proof without promoting the service to ready.
    const [retry] = invoke(["recover", "--confirm", "fixture"], { timeout: 300 });
    assert.equal(retry.recovered, true);
    assert.equal(retry.diagnostic, "issuance-pending");
    assert.equal(retry.ready, false);
    assert.equal(retry.paused, true);
    assert.deepEqual(status().application_recovery, restoredStatus.application_recovery);
    const service = "subspace-fixture-subs.service";
    assert.equal(host.exec(["systemctl", "show", service, "--property=LoadState", "--value"]).stdout.toString().trim(), "loaded");
    const owner = host.exec(["id", "-u", "subspace-subs"]).stdout.toString().trim();
    for (const file of ["writer.lock", "config.db", "state.json"]) {
      assert.equal(host.exec(["stat", "-c", "%u:%a", `${base}/subs/${file}`]).stdout.toString().trim(), owner + ":600");
    }

    const postRecoveryRunner = runnerCli("status");
    assert.equal(postRecoveryRunner.recovery, null);
    assert.equal(postRecoveryRunner.batches.length, 1);
    assert.equal(postRecoveryRunner.batches[0].bid, "b1");
    assert.equal(postRecoveryRunner.batches[0].state, "mined");
    assert.equal(postRecoveryRunner.batches[0].txid, rIssued.txid);

    // Advance the recorded chain and record an authenticated delivery.
    // This exercises custody and recovery, not a real relay or buyer import.
    const snapshot = (path:string) => JSON.parse(host.exec(["cat",path]).stdout.toString("utf8"));
    // The two service users share only a read-only height marker.
    host.exec(["touch", "/fixture/state.json.anchored"]);
    const watched = runnerCli("watch","b1");
    assert.equal(watched.state,"final");
    assert.equal(watched.certificate_status,"awaiting_certificate_verification");
    const arm = JSON.parse(host.exec(["/usr/local/bin/node","-e",[
      'const { DatabaseSync } = require("node:sqlite");',
      'const db = new DatabaseSync(process.argv[1], {readOnly:true});',
      'const row = db.prepare("select value from records where kind=?").get("entry_arm");',
      'process.stdout.write(row.value); db.close();',
    ].join(" "),`${base}/store/store.db`]).stdout.toString("utf8"));
    const bound = {entry:arm.id,root:arm.root,oids:arm.oids,delegate:arm.delegate};
    const order = {...bound,oid:arm.oids[0]};
    const acceptRecorded = () => {
      const fact = operator("/operator/commitments/lookup",bound);
      assert(fact.acknowledged && fact.observation.covered);
      const certificate = operator("/operator/certificates",{...order,revision:fact.revision,certificateRoot:bound.root,
        certificateHeight:95,message_b64:Buffer.from("recorded certificate lookup").toString("base64")});
      assert(certificate.acknowledged);
      return {revision:fact.revision,certificateHash:certificate.hash};
    };
    const firstCertificate = acceptRecorded();
    const firstDelivery = operator("/operator/fulfillments",{...order,...firstCertificate,relayRoot:bound.root,
      relayHeight:95,proofHash:"f".repeat(64)});
    assert(firstDelivery.acknowledged && firstDelivery.fulfilled);
    const firstReceipt = operator("/operator/orders/" + order.oid).fulfillment;
    assert.equal(firstReceipt.certificateHash, firstCertificate.certificateHash);
    assert(operator("/operator/maintenance").ready);
    host.exec(["systemctl","stop","subspace-fixture-proxy.service","subspace-fixture-store.service","subspace-fixture-subs.service"]);
    host.exec(["/usr/local/bin/node","-e",wipeScript]);
    for (let attempt=0; attempt<2; attempt++) {
      const [delivered] = invoke(["recover","--confirm","fixture"],{timeout:300});
      assert(delivered.recovered);
      for (const report of [delivered,invoke(["status"])[0]]) {
        assert.equal(report.diagnostic,"delivery-review");
        assert(report.reviewRequired && report.paused && !report.ready && !report.productionReady);
      }
      assert.deepEqual(operator("/operator/maintenance").blockers,[{kind:"armed_entry",id:arm.id}]);
      const restored = operator("/operator/deliveries/lookup",order);
      assert(restored.fulfilled && !restored.acknowledged);
      assert.equal(restored.certificateHash, firstCertificate.certificateHash);
      assert.deepEqual(operator("/operator/orders/" + order.oid).fulfillment, firstReceipt);
      assert.deepEqual(status().recovery_incidents.map((i:Record<string,any>)=>[i.oid,i.reasons,i.resolution]),
        [[order.oid,["application_restored"],null]]);
    }
    const [refusal, code] = install(releases[1]!, false);
    assert.notEqual(code, 0);
    assert.deepEqual(refusal.blockers, [{kind:"armed_entry", id:arm.id}]);
    assert.equal(acceptRecorded().certificateHash, firstCertificate.certificateHash);
    assert.equal(operator("/operator/maintenance").ready,false);
    const resolved = operator("/operator/incidents/resolve",{incident:1,resolution:"recorded delivery checked on replacement"});
    assert(resolved.acknowledged);
    assert(operator("/operator/maintenance").ready && status().paused);
    assert.equal(snapshot(`${base}/recorded/broadcast.json`).txid,rIssued.txid);
    assert.deepEqual(operator("/operator/orders/" + order.oid).fulfillment, firstReceipt);

    const finalCalls = JSON.parse(host.exec(["cat", "/fixture/rpc-calls.json"]).stdout.toString("utf8")) as Record<string, number>;
    assert.equal(finalCalls.getnewaddress, 2);
    assert.ok(finalCalls.retainedAndNew! >= 1, "missing ownership checks for cancelled and new invoices");
    for (const forbidden of ["createwallet", "importdescriptors", "walletpassphrase", "signrawtransactionwithwallet", "sendrawtransaction"]) {
      assert.equal(Object.hasOwn(finalCalls, forbidden), false);
    }

    const evidence = {
      scope: "actual v2 TS application, shipped runner CLI (status/prepare/issue), remote adapters, installer, systemd255 credentials and HTTPS; Core/spaced/subs RPCs recorded, no financial qualification",
      pythonFreeGuestAndContainer: true,
      releaseInputs,
      configurationOverrides: ["bin/subs uses the recorded RPC fixture behind the installed launcher"],
      installedSubsStartAfterSnapshot: true,
      offlineWorkerChecks,
      restoredSubsDatabaseBytes: snapshotBytes,
      minedIssuancePausedAcrossRetry: true,
      restoredDeliveryReviewAcrossRetry: true,
      preparedPausedAcrossRetryBeforeAttendedIssue: true,
      bootstrapCodeHashes: bootstrapHashes,
      release: releases[1],
      elapsedSeconds: Number(((performance.now() - began) / 1000).toFixed(3)),
      pausedBootstrap: true,
      unconfiguredSeller: true,
      installedRunnerSalePrepareAndIssue: true,
      secretOutageRefused: true,
      installedRecoveryPaused: true,
      remoteHostLossRecoveredWithBroadcastBatch: true,
      explicitAttendedRecovery: true,
      noAutomaticAttendedFallback: true,
      startupUnknownClosedPrompt: true,
      holdUnchanged: true,
      activeHoldUpdateRefused: true,
      rpcMethodCounts: finalCalls,
    };
    const outDir = process.env.SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY ?? join(DRAFT, "evidence");
    mkdirSync(outDir, { recursive: true });
    write(join(outDir, "actual-v2-installed-application.json"), evidence);
  });
});
