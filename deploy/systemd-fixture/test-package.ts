/** Actual package and systemd evidence with explicit fake app/node adapters. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative as relativePath, resolve } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { build } from "../native/release.ts";
import { copyFixtureEffect, DRAFT, HERE, Hosts, run, write } from "./fixtures.ts";
import { event, withPhase } from "./progress.ts";

function copyFilteredDir(
  sourceDir: string,
  destDir: string,
  ignore?: (name: string) => boolean,
): void {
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

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const visit = (cur: string) => {
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) out.push(full);
    }
  };
  visit(dir);
  return out;
}

async function createPackageEnv(t: TestContext) {
  return await withPhase("package.setup", async () => {
    mkdirSync(join(DRAFT, "evidence"), { recursive: true, mode: 0o700 });
    const host = await Hosts.create();
    t.after(async () => {
      await host.close();
    });

    const config: Record<string, any> = {
      version: 1,
      installation: "fixture",
      baseDirectory: "/srv/subspace-store",
      releaseDirectory: "/opt/subspace-store/releases",
      currentPath: "/opt/subspace-store/current",
      runtimeDirectory: "/run/subspace-store",
      trustKey: "/etc/subspace-store/trust.pem",
      storeConfig: "/etc/subspace-store/store.json",
      runnerConfig: "/etc/subspace-store/runner.json",
      secretsConfig: "/etc/subspace-store/secrets.json",
      recoveryConfig: "/etc/subspace-store/recovery.json",
      walletBackupDirectory: "/srv/subspace-store/onboarding",
      network: "regtest",
      minimumFreeBytes: 1024 * 1024,
      publicOrigin: `https://store.fixture.test:${host.tlsPort}`,
      tls: {
        certificateFile: "/run/subspace-secrets/proxy/tls-cert",
        privateKeyFile: "/run/subspace-secrets/proxy/tls-key",
        caFile: "/etc/subspace-store/fixture-ca.pem",
        listenPort: host.tlsPort,
        listenAddress: "127.0.0.1",
      },
      services: {},
      commands: {},
      operator: {
        url: `http://127.0.0.1:${host.operatorPort}`,
        credentialFile: "/run/subspace-secrets/maintenance/operator-token",
      },
    };

    for (const role of ["store", "subs", "proxy"] as const) {
      config.services[role] = {
        user: `subspace-${role}`,
        group: `subspace-${role}`,
        command:
          role !== "proxy"
            ? ["bin/node", "fixture-service.ts", role, "${INSTALLATION_CONFIG}"]
            : ["bin/node", "native/proxy.ts", "--serve", "${INSTALLATION_CONFIG}"],
        credentials:
          role === "store"
            ? { operator: "operator-token" }
            : role === "subs"
              ? { registry: "registry-token" }
              : { "tls-cert": "tls-cert", "tls-key": "tls-key" },
      };
    }
    for (const [name, operation] of [
      ["preflight", "preflight"],
      ["reconcile", "reconcile"],
      ["controllerReadiness", "ready"],
    ] as const) {
      config.commands[name] = ["bin/node", "fixture-lifecycle.ts", operation, "${INSTALLATION_CONFIG}"];
    }

    host.put("/etc/subspace-store/installation.json", config);
    host.put("/etc/subspace-store/store.json", {
      database: "/srv/subspace-store/store/store.db",
      listen: { buyer: host.buyerPort, operator: host.operatorPort },
    });
    host.put("/etc/subspace-store/runner.json", {
      controller: {
        dir: "/srv/subspace-store/controller",
        snapshot_dir: "/srv/subspace-store/checkpoints-runtime",
      },
      subs: {
        data_dir: "/srv/subspace-store/subs",
        url: `http://127.0.0.1:${host.subsPort}`,
      },
    });

    const roleSecrets: Record<string, string[]> = {
      store: ["operator-token"],
      subs: ["registry-token"],
      proxy: ["tls-cert", "tls-key"],
      maintenance: ["recovery-ssh-key", "recovery-key", "operator-token"],
    };
    const secrets: Record<string, any> = {
      version: 1,
      source: "infisical",
      endpoint: `https://${host.bridgeAddress}:${host.apiPort}`,
      projectId: "fixture-project",
      environment: "fixture",
      outputRoot: "/run/subspace-secrets",
      caFile: "/etc/subspace-store/fixture-ca.pem",
      roles: {},
    };
    for (const [role, names] of Object.entries(roleSecrets)) {
      secrets.roles[role] = Object.fromEntries(
        names.map(name => [
          name,
          { name, path: "/installation", encoding: name === "recovery-key" ? "base64-key32" : "text" },
        ]),
      );
    }
    host.put("/etc/subspace-store/secrets.json", secrets);
    host.put("/etc/subspace-store/recovery-known-hosts", host.known);
    host.put("/etc/subspace-store/recovery.json", {
      version: 1,
      installation: "fixture",
      host: host.bridgeAddress,
      port: host.recoveryPort,
      user: "recovery",
      knownHostsFile: "/etc/subspace-store/recovery-known-hosts",
      identityFile: "/run/credentials/subspace-fixture-store.service/recovery-ssh-key",
      encryptionKeyFile: "/run/credentials/subspace-fixture-store.service/recovery-key",
      connectTimeoutSeconds: 2,
      operationTimeoutSeconds: 30,
    });

    host.exec(["mkdir", "-p", "/srv/subspace-store/onboarding"]);
    const onboardingFiles: Record<string, Buffer> = {
      "core-wallet.backup": Buffer.from("fixture original Core backup"),
      "spaced-wallet.export": Buffer.from("fixture original spaced export"),
    };
    for (const [name, data] of Object.entries(onboardingFiles)) {
      host.put(`/srv/subspace-store/onboarding/${name}`, data, 0o600);
    }
    host.put(
      "/srv/subspace-store/onboarding/manifest.json",
      {
        label: "onboarding",
        store_journal: 0,
        controller_journal: 0,
        files: Object.fromEntries(
          Object.entries(onboardingFiles).map(([name, data]) => [
            name,
            createHash("sha256").update(data).digest("hex"),
          ]),
        ),
      },
      0o600,
    );

    const applicationSource = process.env.SUBSPACE_PACKAGE_APPLICATION_SOURCE ?? resolve(DRAFT, "..");

    const makeRelease = (
      name: string,
      options: { prior?: string; fail?: boolean; legacyNativeDir?: string } = {},
    ) => {
      withPhase("package.make-release", () => {
        const { prior, fail = false, legacyNativeDir } = options;
        const source = join(host.root, `${name}-source`);
        mkdirSync(source);
        for (const directory of ["native", "client"] as const) {
          const origin = legacyNativeDir && directory === "native" ? legacyNativeDir : join(DRAFT, directory);
          copyFilteredDir(
            origin,
            join(source, directory),
            entry =>
              entry.startsWith("test") ||
              entry === "__pycache__" ||
              entry.endsWith(".pyc") ||
              entry.endsWith(".py"),
          );
        }
        for (const file of ["fixture-service.ts", "fixture-lifecycle.ts", "package.json"]) {
          copyFileSync(join(HERE, file), join(source, file));
          chmodSync(join(source, file), 0o644);
        }
        mkdirSync(join(source, "app/ts"), { recursive: true });
        copyFilteredDir(join(applicationSource, "ts/src"), join(source, "app/ts/src"));
        copyFixtureEffect(applicationSource, source);
        copyFileSync(join(applicationSource, "ts/test/fixtures/pinned-effect.ts"), join(source, "app/ts/pinned-effect.ts"));
        copyFileSync(join(applicationSource, "ts/package.json"), join(source, "app/ts/package.json"));
        chmodSync(join(source, "app/ts/package.json"), 0o644);
        mkdirSync(join(source, "app/runner"), { recursive: true });
        copyFileSync(join(HERE, "fixture-normal-checkpoint.ts"), join(source, "app/runner/checkpoint.ts"));
        chmodSync(join(source, "app/runner/checkpoint.ts"), 0o644);
        write(join(source, "fixture-version.json"), { release: name, fail });
        write(join(source, "bin/node"), '#!/bin/sh\nexec /usr/local/bin/node "$@"\n', 0o755);

        const output = join(host.root, `${name}-artifact`);
        build(source, output, name, "1".repeat(40), host.signer, prior ? [prior] : [], prior ? [prior] : []);
        if (legacyNativeDir) {
          const manifestFile = join(output, `${name}.manifest.json`);
          const val = JSON.parse(readFileSync(manifestFile, "utf8"));
          val.schemas.controllerJournal = 2;
          val.schemas.applicationRecords = 2;
          write(manifestFile, val);
          run([
            "openssl", "pkeyutl", "-sign", "-rawin",
            "-inkey", host.signer,
            "-in", manifestFile,
            "-out", join(output, `${name}.manifest.sig`),
          ]);
        }
        host.exec(["mkdir", "-p", `/var/lib/subspace-incoming/${name}`]);
        for (const suffix of ["manifest.json", "manifest.sig", "tar.gz"] as const) {
          const remoteName = suffix === "tar.gz" ? "release.tar.gz" : suffix;
          host.copy(join(output, `${name}.${suffix}`), `/var/lib/subspace-incoming/${name}/${remoteName}`);
        }
      });
    };

    makeRelease("fixture-v1");
    makeRelease("fixture-v2", { prior: "fixture-v1" });
    makeRelease("fixture-broken", { prior: "fixture-v2", fail: true });

    const installer = (
      release: string | null = null,
      options: { success?: boolean; flags?: string[]; bootstrap?: string } = {},
    ): [Record<string, any>, number] => {
      const { success = true, flags = [], bootstrap = "/bootstrap/native/installer.ts" } = options;
      return withPhase(release === null ? "package.installer-status" : "package.installer-apply", () => {
        const args = ["/usr/local/bin/node", bootstrap, "--config", "/etc/subspace-store/installation.json"];
        if (release === null) {
          args.push("status");
        } else {
          const p = `/var/lib/subspace-incoming/${release}`;
          args.push("apply", "--manifest", `${p}/manifest.json`, "--signature", `${p}/manifest.sig`, "--artifact", `${p}/release.tar.gz`, ...flags);
        }
        const res = host.exec(["/bin/sh", "-c", 'umask 077; exec "$@"', "installer", ...args], {
          success: false,
          timeout: 120,
        });
        const code = res.status ?? -1;
        if (success && code !== 0) {
          const journal = host.exec(["journalctl", "--no-pager", "-n", "60", "--unit=subspace-*"], { success: false });
          const unitCat = host.exec(["systemctl", "cat", "subspace-secrets-fixture-store.service"], { success: false });
          assert.fail(
            `${res.stdout.toString("utf8")}\n${res.stderr.toString("utf8")}\n` +
              `${journal.stdout.toString("utf8")}\n${unitCat.stdout.toString("utf8")}\n` +
              `API request count: ${host.requests.length}`,
          );
        }
        return [JSON.parse(res.stdout.toString("utf8")), code];
      });
    };

    const sql = (statement: string): unknown[][] => {
      const script = [
        'const { DatabaseSync } = require("node:sqlite");',
        'const db = new DatabaseSync("/srv/subspace-store/store/store.db");',
        "try {",
        "  const stmt = db.prepare(process.argv[1]);",
        '  if (/^\\s*select\\b/i.test(process.argv[1])) {',
        "    stmt.setReturnArrays(true);",
        "    console.log(JSON.stringify(stmt.all()));",
        "  } else {",
        "    stmt.run();",
        '    console.log("[]");',
        "  }",
        "} finally { db.close(); }",
      ].join(" ");
      const res = host.exec(["/usr/local/bin/node", "-e", script, statement]);
      return JSON.parse(res.stdout.toString("utf8")) as unknown[][];
    };

    const alchemy = (operation: string, release = "fixture-v1") => {
      const dir = join(host.root, "alchemy-private");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const artifacts = join(dir, "release");
      mkdirSync(artifacts, { recursive: true });
      for (const [suffix, name] of [
        ["manifest.json", "manifest.json"],
        ["manifest.sig", "manifest.sig"],
        ["tar.gz", "release.tar.gz"],
      ] as const) {
        copyFileSync(join(host.root, `${release}-artifact`, `${release}.${suffix}`), join(artifacts, name));
      }
      const deploy = {
        version: 1,
        hosts: {
          fixture: {
            host: "127.0.0.1",
            port: host.guest!.port,
            user: "root",
            identityFile: host.guest!.identity,
            knownHostsFile: host.guest!.known,
            installer: "/bootstrap/native/installer.ts",
            installationConfig: "/etc/subspace-store/installation.json",
            incomingDirectory: "/var/lib/alchemy-incoming",
          },
        },
      };
      write(join(dir, "deploy.json"), deploy, 0o600);
      const nodeBinDir = dirname(process.execPath);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${nodeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        SUBSPACE_DEPLOY_CONFIG: join(dir, "deploy.json"),
        SUBSPACE_RELEASE_DIRECTORY: artifacts,
        SUBSPACE_RELEASE: release,
        SUBSPACE_MANIFEST_DIGEST: createHash("sha256").update(readFileSync(join(artifacts, "manifest.json"))).digest("hex"),
      };
      const result = spawnSync(process.execPath, [join(DRAFT, "alchemy/fixture-driver.ts"), operation], {
        cwd: dir,
        env,
        timeout: 120_000,
      });
      assert.equal(
        result.status,
        0,
        (result.stdout ?? Buffer.alloc(0)).toString("utf8") + (result.stderr ?? Buffer.alloc(0)).toString("utf8"),
      );
      const persistedParts: Buffer[] = [];
      for (const p of walkFiles(dir)) {
        if (p === join(dir, "deploy.json")) continue;
        const rel = relativePath(artifacts, p);
        if (!rel.startsWith("..") && !rel.startsWith("/")) continue;
        persistedParts.push(readFileSync(p));
      }
      const combined = Buffer.concat([
        ...persistedParts,
        result.stdout ?? Buffer.alloc(0),
        result.stderr ?? Buffer.alloc(0),
      ]);
      for (const secretBuf of [
        readFileSync(host.clientKey),
        readFileSync(host.guest!.identity),
        Buffer.from(host.values["operator-token"]!, "utf8"),
        Buffer.from(host.values["recovery-key"]!, "utf8"),
      ]) {
        assert.equal(combined.includes(secretBuf), false, "secret leaked in Alchemy state or output");
      }
      return result;
    };

    const rebootWithSecretOutage = async () => {
      const boot = host.exec(["cat", "/proc/sys/kernel/random/boot_id"]).stdout.toString("utf8").trim();
      host.put("/run/fixture-reboot-canary", "volatile fixture marker", 0o600);
      const apiRequestsBefore = host.requests.length;
      host.apiAvailable = false;
      host.exec(["systemctl", "reboot"], { success: false, timeout: 15 });
      const deadline = performance.now() + 180_000;
      while (true) {
        try {
          const res = host.exec(["cat", "/proc/sys/kernel/random/boot_id"], { success: false, timeout: 3 });
          if (res.status === 0 && res.stdout.toString("utf8").trim() !== boot) break;
        } catch {
          /* rebooting */
        }
        assert.ok(performance.now() < deadline, "actual guest reboot was not observed");
        await new Promise(r => setTimeout(r, 250));
      }
      host.exec(["systemctl", "is-system-running", "--wait"], { success: false, timeout: 90 });
      host.exec(["test", "!", "-e", "/run/fixture-reboot-canary"]);
      assert.equal(host.exec(["systemctl", "show", "subspace-fixture-store.service", "--property=MainPID", "--value"]).stdout.toString("utf8").trim(), "0");
      assert.deepEqual(sql("select address from preserved_history"), [["fixture-historical-payment-address"]]);
      assert.deepEqual(sql("select review_count,blocker from fixture_settings"), [[7, "active_hold"]]);

      host.apiAvailable = true;
      host.exec(["systemctl", "reset-failed", "subspace-secrets-fixture-store.service", "subspace-fixture-store.service"]);
      host.exec(["systemctl", "start", "subspace-fixture-store.service"], { timeout: 60 });
      assert.notEqual(
        host.exec(["systemctl", "show", "subspace-fixture-store.service", "--property=MainPID", "--value"]).stdout.toString("utf8").trim(),
        "0",
      );
      assert.ok(host.requests.length > apiRequestsBefore);

      const propScript = [
        'const fs = require("node:fs");',
        "const root = process.argv[1];",
        "const s = fs.lstatSync(root);",
        'const pw = fs.readFileSync("/etc/passwd", "utf8").split("\\n").find(l => l.startsWith("subspace-secrets:"));',
        'const secretUid = Number(pw.split(":")[2]);',
        "console.log(JSON.stringify({ mode: s.mode & 0o777, owner: s.uid === secretUid, regular: s.isDirectory() && !s.isSymbolicLink() }));",
      ].join(" ");
      const properties = JSON.parse(
        host.exec(["/usr/local/bin/node", "-e", propScript, String(secrets.outputRoot)]).stdout.toString("utf8"),
      ) as { mode: number; owner: boolean; regular: boolean };
      assert.deepEqual(properties, { mode: 0o700, owner: true, regular: true });
      assert.deepEqual(sql("select review_count,blocker from fixture_settings"), [[7, "active_hold"]]);

      return {
        bootIdChanged: true,
        volatileCanaryLost: true,
        ordinaryRestoration: true,
        runtimeRootMode: properties.mode,
        runtimeRootOwnerVerified: true,
        addressAndReviewAndHoldPreserved: true,
        manualDirectoryRepair: false,
      };
    };

    return {
      host,
      config,
      secrets,
      applicationSource,
      makeRelease,
      installer,
      sql,
      alchemy,
      rebootWithSecretOutage,
    };
  });
}

describe("PackageTests", { concurrency: 1 }, () => {
  test("schema2 bootstrap transition and installed post-abort update", async t => {
    const env = await createPackageEnv(t);
    const { host, applicationSource, makeRelease, installer } = env;

    event("state", "package.schema2.reference");
    const legacyNative = join(host.root, "legacy-schema2-native");
    copyFilteredDir(
      join(DRAFT, "native"),
      legacyNative,
      name => name.startsWith("test") || name === "__pycache__" || name.endsWith(".pyc") || name.endsWith(".py"),
    );
    const releasePath = join(legacyNative, "release.ts");
    const legacyRelease = readFileSync(releasePath, "utf8")
      .replace("controllerJournal: 4,", "controllerJournal: 2,")
      .replace("applicationRecords: 3,", "applicationRecords: 2,");
    assert.match(legacyRelease, /controllerJournal: 2,/);
    assert.match(legacyRelease, /applicationRecords: 2,/);
    writeFileSync(releasePath, legacyRelease);
    const installerPath = join(legacyNative, "installer.ts");
    const legacyInstaller = readFileSync(installerPath, "utf8");
    const begin = legacyInstaller.indexOf("    if (!rollback && (previous.controllerJournal");
    const end = legacyInstaller.indexOf("    requireCondition(canonicalJson(previous)", begin);
    assert(begin > 0 && end > begin);
    // The old bootstrap requires exact equality for both schema epochs.
    writeFileSync(installerPath, legacyInstaller.slice(0, begin) + legacyInstaller.slice(end));

    event("state", "package.schema2.copy-bootstrap");
    host.exec(["mkdir", "-p", "/reviewed-schema2/native"]);
    for (const entry of readdirSync(legacyNative, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.startsWith("test") && [".ts", ".mjs", ".json"].includes(extname(entry.name))) {
        host.copy(join(legacyNative, entry.name), `/reviewed-schema2/native/${entry.name}`);
      }
    }

    makeRelease("fixture-schema2", { legacyNativeDir: legacyNative });
    makeRelease("fixture-upgrade4", { prior: "fixture-schema2" });
    makeRelease("fixture-postabort", { prior: "fixture-upgrade4" });

    const oldBootstrap = "/reviewed-schema2/native/installer.ts";
    event("state", "package.schema2.initial-install");
    const [first] = installer("fixture-schema2", { bootstrap: oldBootstrap });
    assert.equal(first.ready, true);

    event("state", "package.schema2.old-bootstrap-refusal");
    const [refused, refusedCode] = installer("fixture-upgrade4", { bootstrap: oldBootstrap, success: false });
    assert.equal(refusedCode, 2);
    assert.equal(refused.code, "unsupported-release-schema");
    assert.equal(installer()[0].release, "fixture-schema2");

    event("state", "package.schema2.upgrade");
    const [upgraded] = installer("fixture-upgrade4");
    assert.equal(upgraded.ready, true);

    host.exec(["systemctl", "stop", "subspace-fixture-proxy.service", "subspace-fixture-store.service", "subspace-fixture-subs.service"]);

    event("state", "package.schema2.abort-history");
    const historyDir = join(host.root, "abort-history");
    mkdirSync(historyDir, { mode: 0o700 });
    const dbFile = join(historyDir, "controller.db");
    write(dbFile, host.exec(["cat", "/srv/subspace-store/controller/controller.db"]).stdout, 0o600);
    const pub = readFileSync(join(host.root, "recovery-server/host.pub"), "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
    write(join(historyDir, "known-hosts"), `[127.0.0.1]:${host.recoveryPort} ${pub}\n`, 0o600);
    write(join(historyDir, "key"), Buffer.from(host.values["recovery-key"]!, "base64"), 0o600);
    write(
      join(historyDir, "recovery.json"),
      {
        version: 1,
        installation: "fixture",
        host: "127.0.0.1",
        port: host.recoveryPort,
        user: "recovery",
        identityFile: host.clientKey,
        knownHostsFile: join(historyDir, "known-hosts"),
        encryptionKeyFile: join(historyDir, "key"),
        connectTimeoutSeconds: 2,
        operationTimeoutSeconds: 30,
      },
      0o600,
    );
    write(
      join(historyDir, "abort.json"),
      {
        database: dbFile,
        recoveryConfig: join(historyDir, "recovery.json"),
        node: process.execPath,
      },
      0o600,
    );
    const abortRes = run(
      [process.execPath, join(HERE, "fixture-abort.ts"), join(host.root, "fixture-upgrade4-source"), join(historyDir, "abort.json")],
      { timeout: 120 },
    );
    const aborted = JSON.parse(abortRes.stdout.toString("utf8")) as Record<string, any>;
    assert.equal(aborted.state, "rebuilt");
    assert.equal(aborted.pendingClears, 1);

    host.copy(dbFile, "/srv/subspace-store/controller/controller.db");
    host.exec(["systemctl", "start", "subspace-fixture-subs.service", "subspace-fixture-store.service", "subspace-fixture-proxy.service"]);

    event("state", "package.schema2.post-abort-update");
    const [updated] = installer("fixture-postabort");
    assert.equal(updated.ready, true);
    assert.equal(updated.paused, true);

    event("state", "package.schema2.verify");
    const receipt = JSON.parse(host.exec(["cat", "/srv/subspace-store/lifecycle/installed.json"]).stdout.toString("utf8"));
    assert.equal(receipt.checkpoint.controllerJournal, aborted.journalPosition);
    assert.equal(receipt.schemas.controllerJournal, 4);
    assert.equal(receipt.schemas.applicationRecords, 3);

    const cpDir = `/srv/subspace-store/checkpoints/${receipt.checkpoint.name}`;
    const queryScript = [
      'const { DatabaseSync } = require("node:sqlite");',
      "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
      'try { const st = db.prepare("select bid,state from batches"); st.setReturnArrays(true); console.log(JSON.stringify(st.all())); } finally { db.close(); }',
    ].join(" ");
    for (const p of [`${cpDir}/controller.db`, "/srv/subspace-store/controller/controller.db"]) {
      const rows = JSON.parse(host.exec(["/usr/local/bin/node", "-e", queryScript, p]).stdout.toString("utf8"));
      assert.deepEqual(rows, [["b1", "rebuilt"]]);
    }

    event("state", "package.schema2.downgrade-refusal");
    const [rolled, rolledCode] = installer("fixture-schema2", {
      bootstrap: oldBootstrap,
      success: false,
      flags: ["--rollback"],
    });
    assert.equal(rolledCode, 2);
    assert.equal(rolled.code, "incompatible-schema");
    assert.equal(installer()[0].release, "fixture-postabort");

    const bootstrapHashes: Record<string, string> = {};
    for (const entry of readdirSync(join(DRAFT, "native")).sort()) {
      if (entry.endsWith(".ts") && !entry.startsWith("test")) {
        bootstrapHashes[entry] = createHash("sha256")
          .update(readFileSync(join(DRAFT, "native", entry)))
          .digest("hex");
      }
    }
    write(join(DRAFT, "evidence/post-abort-update.json"), {
      scope: "actual guest installer/systemd/encrypted SSH; host-generated actual controller abort history with recording store/native ports",
      schema2BootstrapRefused: true,
      reviewedBootstrapTransition: true,
      postAbortUpdate: true,
      abort: aborted,
      checkpoint: receipt.checkpoint,
      schema2DowngradeRefused: true,
      bootstrapHashes,
      codecSha256: createHash("sha256")
        .update(readFileSync(join(applicationSource, "ts/src/controller/journal-protocol.ts")))
        .digest("hex"),
    });
  });

  test("actual package install, update, restarts, fences and failures with Python absent", async t => {
    const env = await createPackageEnv(t);
    const { host, installer, sql, alchemy, rebootWithSecretOutage } = env;

    // Prove Python (including versioned binaries like python3.12) is completely absent inside the disposable guest and SSH recovery container
    const scanPythonScript =
      'const fs=require("node:fs");const found=["/usr/bin","/usr/local/bin","/bin"].flatMap(d=>fs.existsSync(d)?fs.readdirSync(d).filter(n=>/^python/i.test(n)):[]);console.log(JSON.stringify(found));';
    assert.deepEqual(JSON.parse(host.exec(["/usr/local/bin/node", "-e", scanPythonScript]).stdout.toString("utf8")), []);
    assert.deepEqual(
      JSON.parse(run(["docker", "exec", host.remote, "/usr/local/bin/node", "-e", scanPythonScript]).stdout.toString("utf8")),
      [],
    );
    assert.notEqual(host.exec(["which", "python3"], { success: false }).status, 0);
    assert.notEqual(host.exec(["which", "python"], { success: false }).status, 0);
    assert.notEqual(run(["docker", "exec", host.remote, "which", "python3"], { success: false }).status, 0);

    const [first] = installer("fixture-v1");
    assert.equal(first.ready, true);
    assert.equal(first.paused, true);
    assert.equal(first.reviewCount, 7);

    // Launch real remoteCheckpoint concurrently over SSH into the guest so we can test competing systemd restart while stopped
    const sshArgs = [
      ...host.guest!.options(),
      "-T",
      "-p",
      String(host.guest!.port),
      "root@127.0.0.1",
      "cd /opt/subspace-store/current/app && exec /usr/local/bin/node runner/checkpoint.ts /etc/subspace-store/installation.json",
    ];
    const cpChild = spawn("ssh", sshArgs, { stdio: ["ignore", "pipe", "pipe"] });
    const cpStdout: Buffer[] = [];
    const cpStderr: Buffer[] = [];
    cpChild.stdout.on("data", c => cpStdout.push(Buffer.from(c)));
    cpChild.stderr.on("data", c => cpStderr.push(Buffer.from(c)));
    const cpDone = new Promise<number | null>(r => cpChild.once("close", code => r(code)));

    try {
      const deadline = performance.now() + 20_000;
      while (host.exec(["test", "-f", "/run/subspace-store/normal-snapshot.ready"], { success: false }).status !== 0) {
        assert.equal(cpChild.exitCode, null, Buffer.concat(cpStderr).toString("utf8") || "checkpoint exited prematurely");
        assert.ok(performance.now() < deadline, "timed out waiting for normal-snapshot.ready");
        await new Promise(r => setTimeout(r, 50));
      }
      const competing = host.exec(["systemctl", "start", "subspace-fixture-subs.service"], { success: false });
      assert.notEqual(competing.status, 0);
      assert.equal(
        host.exec(["systemctl", "show", "subspace-fixture-subs.service", "--property=MainPID", "--value"]).stdout.toString("utf8").trim(),
        "0",
      );
      host.put("/run/subspace-store/normal-snapshot.continue", "continue", 0o600);
    } finally {
      const code = await cpDone;
      assert.equal(code, 0, Buffer.concat(cpStderr).toString("utf8") + Buffer.concat(cpStdout).toString("utf8"));
    }
    assert.equal(JSON.parse(Buffer.concat(cpStdout).toString("utf8")).controller_journal, 0);

    const cacheScript = [
      'const fs = require("node:fs"), path = require("node:path");',
      "const out = [];",
      'const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.name === "__pycache__" || p.endsWith(".pyc")) out.push(p); if (e.isDirectory()) walk(p); } };',
      'walk("/opt/subspace-store/releases/fixture-v1");',
      "console.log(JSON.stringify(out));",
    ].join(" ");
    const caches = JSON.parse(host.exec(["/usr/local/bin/node", "-e", cacheScript]).stdout.toString("utf8"));
    assert.deepEqual(caches, []);

    alchemy("deploy");
    alchemy("remove");
    assert.equal(installer()[0].release, "fixture-v1");
    assert.deepEqual(sql("select address from preserved_history"), [["fixture-historical-payment-address"]]);
    alchemy("deploy");
    alchemy("destroy");
    assert.equal(installer()[0].release, "fixture-v1");

    const probe = host.exec([
      "systemd-run",
      "--wait",
      "--pipe",
      "--property=User=subspace-secrets",
      "--property=LoadCredentialEncrypted=bootstrap:/etc/credstore.encrypted/subspace-fixture-infisical.cred",
      "/usr/local/bin/node",
      "--input-type=module",
      "-e",
      "import {protectedFile,sha} from 'file:///bootstrap/client/transport.ts'; const p=process.env.CREDENTIALS_DIRECTORY+'/bootstrap'; const value=protectedFile(p,4096); console.log(JSON.stringify({case:'O151',verified:true,sha256:sha(value)}));",
    ]);
    const positive = JSON.parse(probe.stdout.toString("utf8")) as Record<string, any>;
    assert.equal(positive.verified, true);
    Object.assign(positive, {
      platform: "Ubuntu24.04Minimal20261105/systemd255/Node24.14.0",
      scope: "test-only encrypted credential in disposable KVM guest",
      helperSha256: createHash("sha256").update(readFileSync(join(DRAFT, "client/systemd-credential.ts"))).digest("hex"),
    });
    writeFileSync(join(DRAFT, "evidence/O151-systemd255-credential-positive.json"), JSON.stringify(positive) + "\n");

    assert.equal(installer("fixture-v1")[0].unchanged, true);

    const unsigned = "/opt/subspace-store/releases/fixture-v1/native/unsigned.ts";
    host.put(unsigned, 'throw new Error("unsigned cache content");\n');
    const [rejected, rejectedCode] = installer("fixture-v1", { success: false });
    assert.equal(rejectedCode, 2);
    assert.equal(rejected.code, "installed-release-file-set-differs");
    assert.equal(installer()[0].release, "fixture-v1");
    assert.equal(installer()[0].ready, false);
    host.exec(["rm", unsigned]);
    assert.equal(installer("fixture-v1")[0].unchanged, true);

    sql("update fixture_settings set blocker='active_hold'");
    const reboot = await rebootWithSecretOutage();
    const [blocked, blockedCode] = installer("fixture-v2", { success: false });
    assert.equal(blockedCode, 2);
    assert.deepEqual(blocked.blockers, [{ kind: "active_hold", id: "fixture-order" }]);
    assert.equal(installer()[0].release, "fixture-v1");

    sql("update fixture_settings set blocker=null");
    const [updated] = installer("fixture-v2");
    assert.equal(updated.release, "fixture-v2");
    assert.deepEqual(sql("select address from preserved_history"), [["fixture-historical-payment-address"]]);
    const receipt = JSON.parse(host.exec(["cat", "/srv/subspace-store/lifecycle/installed.json"]).stdout.toString("utf8"));
    assert.notEqual(receipt.checkpoint, null);
    assert.deepEqual(sql("select review_count from fixture_settings"), [[7]]);

    host.apiAvailable = false;
    const restarted = host.exec(["systemctl", "restart", "subspace-fixture-store.service"], { success: false });
    assert.notEqual(restarted.status, 0);
    assert.equal(
      host.exec(["systemctl", "show", "subspace-fixture-store.service", "--property=MainPID", "--value"]).stdout.toString("utf8").trim(),
      "0",
    );
    host.apiAvailable = true;
    host.exec(["systemctl", "reset-failed", "subspace-secrets-fixture-store.service"]);
    host.exec(["systemctl", "start", "subspace-fixture-store.service"]);

    const [failed, failedCode] = installer("fixture-broken", { success: false });
    assert.equal(failedCode, 2);
    assert.equal(failed.paused, true);
    const [brokenStatus] = installer();
    assert.equal(brokenStatus.ready, false);
    assert.equal(brokenStatus.paused, true);

    host.exec(["systemctl", "start", "subspace-fixture-subs.service"], { success: false });
    const stopDeadline = performance.now() + 5_000;
    while (
      host.exec(["systemctl", "show", "subspace-fixture-subs.service", "--property=MainPID", "--value"]).stdout.toString("utf8").trim() !== "0"
    ) {
      assert.ok(performance.now() < stopDeadline);
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(
      host.exec(["systemctl", "show", "subspace-fixture-subs.service", "--property=ExecMainStatus", "--value"]).stdout.toString("utf8").trim(),
      "75",
    );

    const [rolled] = installer("fixture-v2", { flags: ["--rollback"] });
    assert.equal(rolled.release, "fixture-v2");
    assert.equal(rolled.paused, true);

    writeFileSync(
      join(DRAFT, "evidence/package-platform-rehearsal.json"),
      JSON.stringify({
        scope: "real installer, systemd, TLS, Infisical HTTP and encrypted SSH; recording application and native-node fixtures",
        productionDomainQualification: false,
        pythonFreeGuestAndContainer: true,
        fresh: first,
        updated,
        failed,
        rolledBack: rolled,
        historyPreserved: true,
        reviewCountPreserved: true,
        infisicalUnavailableStartRefused: true,
        alchemyVersion: "2.0.0-beta.86",
        alchemySameArtifact: true,
        alchemyRemovalAndDestroyPreserveData: true,
        unsignedCachedContentRefused: true,
        actualRebootSecretRestoration: reboot,
        ordinaryActualControllerSnapshotRemoteAck: true,
        competingSubsRestartRefusedDuringCopy: true,
        installerSha256: createHash("sha256").update(readFileSync(join(DRAFT, "native/installer.ts"))).digest("hex"),
      }) + "\n",
    );
  });
});
