import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { fixture, refundPolicy, setup, use } from "./application-fixture.ts";

const credential = "packaged-seller-operator-token".padEnd(48, "x");

function write(path: string, value: unknown, mode = 0o600): void {
  writeFileSync(path, JSON.stringify(value) + "\n", { mode });
  chmodSync(path, mode);
}

function portNear(port: number, offset: number): number {
  return 20000 + ((port + offset * 7919) % 40000);
}

function operatorProxy(target: string): Promise<{ url: string; count: () => number; inflateStatus: (bytes: number | null) => void; close: () => Promise<void> }> {
  let count = 0, inflatedStatusBytes: number | null = null;
  const server = createServer((request, response) => {
    count++;
    const parts: Buffer[] = [];
    request.on("data", part => parts.push(Buffer.from(part)));
    request.on("end", () => void (async () => {
      try {
        const body = parts.length ? Buffer.concat(parts) : undefined;
        const upstream = await fetch(target + (request.url ?? "/"), {
          method: request.method ?? "GET",
          headers: { ...(typeof request.headers.authorization === "string" ? { authorization: request.headers.authorization } : {}),
            ...(body ? { "content-type": "application/json" } : {}) },
          ...(body ? { body } : {}),
        });
        let data = Buffer.from(await upstream.arrayBuffer());
        if (upstream.status === 200 && request.url === "/operator/status" && inflatedStatusBytes !== null) {
          const text = data.toString("utf8"), fill = inflatedStatusBytes;
          data = Buffer.from(text.slice(0, -1) + `,"pad":"${"x".repeat(fill)}"}`);
        }
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        response.end(data);
      } catch {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "service unavailable" }));
      }
    })());
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      const address = server.address();
      if (!address || typeof address === "string") { rejectListen(Error("operator proxy listener unavailable")); return; }
      resolveListen({ url: `http://127.0.0.1:${address.port}`, count: () => count, inflateStatus: bytes => { inflatedStatusBytes = bytes; },
        close: () => new Promise(resolveClose => { server.closeAllConnections(); server.close(() => resolveClose()); }) });
    });
  });
}

type Layout = {
  installation: string; release: string; node: string; configPath: string; storePath: string; runtimeDirectory: string;
  credentials: string; moduleTarget: string; systemctl: string; systemctlLog: string; nativeRpc: { core: { cookiePath: string }; spaced: { cookiePath: string } };
};

function prepareLayout(): Layout {
  const repository = resolve(import.meta.dirname, "../../..");
  const fixtureId = process.env.SUBSPACE_LAUNCH_FIXTURE_ID ?? `direct-${process.pid}`;
  const artifact = join(tmpdir(), `launcher-fixture-${fixtureId}`);
  if (!existsSync(join(artifact, "installation.json"))) {
    const rendered = spawnSync(process.execPath, [join(repository, "ts/tools/render-launcher-fixture.ts"), fixtureId, artifact], { encoding: "utf8" });
    assert.equal(rendered.status, 0, rendered.stderr + rendered.stdout);
  }
  const installation = mkdtempSync(join(tmpdir(), "subspace-native-seller-"));
  const release = join(installation, "release"), current = join(installation, "current"), etc = join(installation, "etc");
  const base = join(installation, "base"), runtimeDirectory = join(installation, "runtime"), credentials = join(installation, "credentials");
  for (const directory of [join(release, "bin"), join(release, "native"), join(release, "app/ts"), join(release, "client"), etc, base, runtimeDirectory, credentials,
    join(credentials, "maintenance")]) mkdirSync(directory, { recursive: true });
  const node = join(release, "bin/node");
  copyFileSync(process.execPath, node); chmodSync(node, 0o755);
  assert.equal(spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim(), "v24.14.0");
  for (const name of ["service-launch.ts", "maintenance-view.ts", "seller.ts", "package.json"]) copyFileSync(join(repository, "deploy/native", name), join(release, "native", name));
  cpSync(join(repository, "ts/src"), join(release, "app/ts/src"), { recursive: true });
  copyFileSync(join(repository, "ts/package.json"), join(release, "app/ts/package.json"));
  const moduleTarget = process.env.SUBSPACE_PYTHON_FREE ? "/workspace/ts/node_modules" : join(repository, "ts/node_modules");
  symlinkSync(moduleTarget, join(release, "app/ts/node_modules"), "dir");
  writeFileSync(join(release, "client/client.mjs"), "export {}\n", { mode: 0o644 });
  symlinkSync(release, current, "dir");
  const coreCookie = join(credentials, "core-cookie"), spacedCookie = join(credentials, "spaced-cookie");
  writeFileSync(coreCookie, "fixture:core-cookie\n", { mode: 0o600 }); chmodSync(coreCookie, 0o600);
  writeFileSync(spacedCookie, "fixture:spaced-cookie\n", { mode: 0o600 }); chmodSync(spacedCookie, 0o600);
  writeFileSync(join(credentials, "maintenance/operator-token"), credential + "\n", { mode: 0o600 });
  writeFileSync(join(credentials, "maintenance/registry-token"), "packaged-registry-token".padEnd(48, "x") + "\n", { mode: 0o600 });
  writeFileSync(join(credentials, "maintenance/recovery-ssh-key"), "fixture-private-key-placeholder\n", { mode: 0o600 });
  writeFileSync(join(credentials, "maintenance/recovery-key"), "a".repeat(64) + "\n", { mode: 0o600 });
  const config = JSON.parse(readFileSync(join(artifact, "installation.json"), "utf8")) as Record<string, any>;
  for (const [key, value] of Object.entries({ baseDirectory: base, currentPath: current, runtimeDirectory,
    storeConfig: join(etc, "store.json"), runnerConfig: join(etc, "runner.json"), secretsConfig: join(etc, "secrets.json"),
    recoveryConfig: join(etc, "recovery-maintenance.json") })) config[key] = value;
  config.profile = "existing-native-linux-x86_64-systemd255";
  config.nativeRpc = { core: { url: "http://127.0.0.1:18443", cookiePath: coreCookie }, spaced: { url: "http://127.0.0.1:7224", cookiePath: spacedCookie } };
  config.proverUrl = "http://127.0.0.1:18111";
  const configPath = join(etc, "installation.json");
  write(configPath, config, 0o644);
  write(join(etc, "secrets.json"), { version: 1, outputRoot: credentials }, 0o600);
  write(join(etc, "recovery-maintenance.json"), { version: 1, identityFile: join(credentials, "old-identity"), encryptionKeyFile: join(credentials, "old-key") }, 0o600);
  write(join(etc, "runner.json"), {
    bitcoind: { cookie_file: coreCookie }, spaced: { cookie_file: spacedCookie }, store: { operator_token_file: join(credentials, "old-operator") },
    recovery_backend: { version: 1, node: join(release, "bin/node"), client: join(release, "client/client.mjs"), config: join(etc, "old-recovery.json") },
  }, 0o600);
  const systemctl = join(installation, "fixture-systemctl"), systemctlLog = join(installation, "systemctl.log");
  writeFileSync(systemctl, `#!${node}\nconst fs=require('node:fs');\nfs.appendFileSync(process.env.FIXTURE_SYSTEMCTL_LOG,JSON.stringify(process.argv.slice(2))+'\\n');\nif(process.env.FIXTURE_SYSTEMCTL_MODE==='fail')process.exit(1);\n`, { mode: 0o755 });
  writeFileSync(systemctlLog, "", { mode: 0o600 });
  return { installation, release, node, configPath, storePath: join(etc, "store.json"), runtimeDirectory, credentials, moduleTarget, systemctl, systemctlLog,
    nativeRpc: config.nativeRpc };
}

function writeStoreConfig(layout: Layout, operatorPort: number): void {
  const { installation, release, credentials, storePath } = layout;
  const base = join(installation, "base");
  write(storePath, {
    version: 2, network: "regtest",
    database: join(base, "store.db"), journalDirectory: join(base, "journal"),
    listen: { buyer: portNear(operatorPort, 1), operator: operatorPort, subs: portNear(operatorPort, 2) },
    core: { url: "http://127.0.0.1:18443", cookiePath: layout.nativeRpc.core.cookiePath, wallet: "operator" },
    credentials: { operator: join(credentials, "old-operator"), subs: join(credentials, "old-registry") },
    riskBudgetSats: 1000000, refundPolicy, merchantDestinations: [], pollMilliseconds: 2000,
    maintenanceLock: join(base, "lifecycle/maintenance.lock"),
    installation: { genesis: "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206", descriptorHash: "0".repeat(64) },
    recoveryBackend: { version: 1, node: join(release, "bin/node"), client: join(release, "client/client.mjs"), config: join(installation, "etc/old-recovery.json") },
  }, 0o600);
}

async function packagedNode(layout: Layout, mode: "ok" | "fail", command: string[]) {
  const args = [
    "--unshare-all", "--share-net", "--die-with-parent", "--uid", "0", "--gid", "0", "--tmpfs", "/", "--dev", "/dev", "--proc", "/proc",
    "--dir", "/usr", "--ro-bind", "/usr/lib", "/usr/lib", "--dir", "/usr/bin", "--ro-bind", layout.systemctl, "/usr/bin/systemctl",
    "--ro-bind", "/usr/bin/prlimit", "/usr/bin/prlimit",
  ];
  if (existsSync("/usr/lib64")) args.push("--ro-bind", "/usr/lib64", "/usr/lib64");
  args.push("--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--dir", "/etc");
  if (existsSync("/etc/ld.so.cache")) args.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  args.push(
    "--bind", layout.installation, layout.installation,
    "--ro-bind", layout.moduleTarget, layout.moduleTarget,
    "--setenv", "PATH", "/tmp/no-python-path", "--setenv", "TMPDIR", "/tmp", "--setenv", "HOME", "/tmp",
    "--setenv", "FIXTURE_SYSTEMCTL_LOG", layout.systemctlLog, "--setenv", "FIXTURE_SYSTEMCTL_MODE", mode,
    join(layout.release, "bin/node"), ...command,
  );
  return await new Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }>(resolveResult => {
    const child = spawn("/usr/bin/bwrap", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", part => { stdout += part; });
    child.stderr.on("data", part => { stderr += part; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.once("error", error => { clearTimeout(timeout); resolveResult({ status: null, stdout, stderr, error }); });
    child.once("close", status => { clearTimeout(timeout); resolveResult({ status, stdout, stderr }); });
  });
}

function packagedSeller(layout: Layout, mode: "ok" | "fail", sellerArguments: string[]) {
  return packagedNode(layout, mode, [join(layout.release, "native/seller.ts"), "--config", layout.configPath, ...sellerArguments]);
}

test("O145: packaged seller command refreshes maintenance credentials before running the CLI", async (t) => {
  const layout = prepareLayout();
  t.after(() => rmSync(layout.installation, { recursive: true, force: true }));
  const f = fixture(t);
  await use(f, store => Effect.gen(function* () {
    yield* setup(store);
    const operator = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await operatorProxy(operator.url);
      try {
        const operatorPort = Number(new URL(proxy.url).port);
        writeStoreConfig(layout, operatorPort);
        console.log(`packaged seller command: ${join(layout.release, "bin/node")} ${join(layout.release, "native/seller.ts")} --config ${layout.configPath} diagnose`);
        const diagnose = await packagedSeller(layout, "ok", ["diagnose"]);
        assert.equal(diagnose.status, 0, `${diagnose.stderr}\n${diagnose.stdout}\n${diagnose.error?.message ?? ""}\nsystemctl=${readFileSync(layout.systemctlLog,"utf8")} count=${proxy.count()}`);
        const diagnosis = JSON.parse(diagnose.stdout) as Record<string, any>;
        assert.ok(Array.isArray(diagnosis.waiting));
        assert.equal(typeof diagnosis.status.seller.revision, "number");
        assert.equal(proxy.count(), 1);
        const preview = await packagedSeller(layout, "ok", ["name", "price", "n0@space", "1200"]);
        assert.equal(preview.status, 0, `${preview.stderr}\n${preview.stdout}`);
        const change = JSON.parse(preview.stdout) as Record<string, any>;
        assert.equal(change.applied, false);
        assert.match(change.review, /^[0-9a-f]{64}$/);
        assert.equal(proxy.count(), 2);
        const beforeFailure = proxy.count();
        const failed = await packagedSeller(layout, "fail", ["diagnose"]);
        assert.equal(failed.status, 2);
        assert.equal(failed.stdout, "");
        assert.equal(failed.stderr, "seller command unavailable; inspect private host diagnostics\n");
        assert.equal(proxy.count(), beforeFailure);
        const maintenanceDirs = () => readdirSync(layout.runtimeDirectory).filter(name => name.startsWith("maintenance-"));
        const normalStatus = await packagedSeller(layout, "ok", ["status"]);
        assert.equal(normalStatus.status, 0, normalStatus.stderr);
        assert.equal(normalStatus.stdout, JSON.stringify(JSON.parse(normalStatus.stdout)) + "\n");
        const paddingForLimit = 4 * 1024 * 1024 - Buffer.byteLength(normalStatus.stdout) - 9;
        proxy.inflateStatus(paddingForLimit);
        const exact = await packagedSeller(layout, "ok", ["status"]);
        proxy.inflateStatus(null);
        assert.equal(exact.status, 0, exact.stderr);
        assert.equal(Buffer.byteLength(exact.stdout), 4 * 1024 * 1024);
        assert.deepEqual(maintenanceDirs(), []);
        proxy.inflateStatus(paddingForLimit + 1);
        const oversized = await packagedSeller(layout, "ok", ["status"]);
        proxy.inflateStatus(null);
        assert.equal(oversized.status, 2);
        assert.equal(oversized.stdout, "");
        assert.equal(oversized.stderr, "seller command unavailable; inspect private host diagnostics\n");
        assert.deepEqual(maintenanceDirs(), []);
        console.log("O145 seller capture accepted exactly 4 MiB and rejected one byte over while cleaning the maintenance view");
        const invocations = readFileSync(layout.systemctlLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
        assert.equal(invocations.length, 6);
        for (const invocation of invocations) assert.deepEqual(invocation, ["start", "subspace-secrets-fixture-maintenance.service"]);
        console.log("O145 packaged seller diagnose and listing preview succeeded with Python unavailable");
        console.log("O145 failed maintenance credential refresh made no operator request");
      } finally { await proxy.close(); }
    });
  }));
});
