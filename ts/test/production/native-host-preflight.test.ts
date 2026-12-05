import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function write(path: string, value: unknown, mode = 0o644): void {
  writeFileSync(path, JSON.stringify(value), { mode });
  chmodSync(path, mode);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  return (server.address() as AddressInfo).port;
}

test("O141: native host preflight verifies coherent disposable native nodes without Python", async (t) => {
  const repository = resolve(import.meta.dirname, "../../..");
  assert.match(readFileSync(join(repository, "deploy/native/profile.ts"), "utf8"), /preflight: \["bin\/node", "native\/host-preflight\.ts", "--config", "\$\{INSTALLATION_CONFIG\}"\]/);
  const root = mkdtempSync(join(tmpdir(), "native-host-preflight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "release"), current = join(root, "current"), etc = join(root, "etc"), base = join(root, "base");
  for (const directory of [join(release, "bin"), join(release, "native"), etc, base]) mkdirSync(directory, { recursive: true });
  copyFileSync(process.execPath, join(release, "bin/node"));
  chmodSync(join(release, "bin/node"), 0o755);
  assert.equal(spawnSync(join(release, "bin/node"), ["--version"], { encoding: "utf8" }).stdout.trim(), "v24.14.0");
  for (const name of ["host-preflight.ts", "service-launch.ts", "fetch-secrets.ts", "package.json"]) copyFileSync(join(repository, "deploy/native", name), join(release, "native", name));
  symlinkSync(release, current, "dir");
  const fixtureBinary = join(release, "fixture-native");
  writeFileSync(fixtureBinary, "fixture-native-bytes\n", { mode: 0o755 });
  write(join(release, "native-artifacts.json"), { version: 1, artifacts: { fixture: { path: "fixture-native", sha256: createHash("sha256").update(readFileSync(fixtureBinary)).digest("hex") } } });
  const coreCookie = join(etc, "core.cookie"), spacedCookie = join(etc, "spaced.cookie");
  writeFileSync(coreCookie, "fixture-core-token\n", { mode: 0o600 }); chmodSync(coreCookie, 0o600);
  writeFileSync(spacedCookie, "fixture-spaced-token\n", { mode: 0o600 }); chmodSync(spacedCookie, 0o600);

  const genesis = "g".repeat(64), tipHash = "a".repeat(64), descriptor = "tr(fixture-public-expression/*)#fixture";
  const baseResponses = () => ({
    blockchain: { chain: "regtest", blocks: 100, headers: 100, bestblockhash: tipHash, initialblockdownload: false },
    wallet: { walletname: "store", descriptors: true, private_keys_enabled: true, scanning: false, lastprocessedblock: { height: 100, hash: tipHash } },
    server: { network: "regtest", tip: { height: 100, hash: tipHash } },
    operator: { tip: 100 },
  });
  let responses = baseResponses(), changeTip = false, blockchainCalls = 0, coreFormat = false, failMethod = "";
  const calls: string[] = [];
  const makeServer = (kind: "core" | "spaced", cookie: string) => createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method: string; params?: unknown[] };
      calls.push(`${kind}:${body.method}:${request.url}`);
      const expected = `Basic ${Buffer.from(readFileSync(cookie, "utf8").trim()).toString("base64")}`;
      let result: unknown;
      if (request.headers.authorization === expected && body.method !== failMethod) {
        if (kind === "core") {
          if (body.method === "getblockchaininfo") {
            blockchainCalls += 1;
            result = changeTip && blockchainCalls === 2 ? { ...responses.blockchain, bestblockhash: "b".repeat(64) } : responses.blockchain;
          } else if (body.method === "getnetworkinfo") result = { version: 310200 };
          else if (body.method === "getmempoolinfo") result = { loaded: true };
          else if (body.method === "getblockhash") result = genesis;
          else if (body.method === "getwalletinfo") result = responses.wallet;
          else if (body.method === "listdescriptors") result = { wallet_name: "store", descriptors: [{ desc: descriptor }] };
          else if (body.method === "getblockheader") result = { height: 100, hash: tipHash, confirmations: 1 };
        } else {
          if (body.method === "getserverinfo") result = responses.server;
          else if (body.method === "walletgetinfo") result = responses.operator;
        }
      }
      response.writeHead(200, { "content-type": "application/json" });
      const id = body.method ? "preflight" : null;
      // Bitcoin Core's JSON-RPC 2.0 replies carry either `result` or `error`, never `error: null`.
      const reply = result === undefined ? { jsonrpc: "2.0", id, error: { code: -1, message: "refused" } }
        : coreFormat ? { jsonrpc: "2.0", id, result } : { jsonrpc: "2.0", id, error: null, result };
      response.end(JSON.stringify(reply));
    });
  });
  const coreServer = makeServer("core", coreCookie), spacedServer = makeServer("spaced", spacedCookie);
  t.after(() => { coreServer.close(); spacedServer.close(); });
  const corePort = await listen(coreServer), spacedPort = await listen(spacedServer);
  const coreUrl = `http://127.0.0.1:${corePort}`, spacedUrl = `http://127.0.0.1:${spacedPort}`;
  const descriptorHash = createHash("sha256").update(JSON.stringify([descriptor]), "utf8").digest("hex");
  const storePath = join(etc, "store.json"), runnerPath = join(etc, "runner.json"), configPath = join(etc, "installation.json");
  write(storePath, { version: 2, network: "regtest", core: { url: coreUrl, cookiePath: coreCookie, wallet: "store" }, installation: { genesis, descriptorHash } });
  write(runnerPath, { spaced: { url: spacedUrl, cookie_file: spacedCookie }, controller: { operator_wallet: "operator" }, store: { implementation: "typescript" } });
  const services = Object.fromEntries(["store", "subs", "proxy"].map(role => [role, { user: `subspace-${role}`, group: `subspace-${role}`, command: ["bin/node", "fixture-service.mjs"], credentials: {} }]));
  write(configPath, { version: 1, installation: "fixture", network: "regtest", baseDirectory: base, releaseDirectory: join(root, "releases"), currentPath: current,
    runtimeDirectory: join(root, "runtime"), trustKey: join(etc, "release-trust.pem"), storeConfig: storePath, runnerConfig: runnerPath, secretsConfig: join(etc, "secrets.json"),
    recoveryConfig: join(etc, "recovery-maintenance.json"), walletBackupDirectory: join(base, "onboarding"), minimumFreeBytes: 0, services,
    commands: { preflight: ["bin/node", "native/host-preflight.ts", "--config", "${INSTALLATION_CONFIG}"], reconcile: [], controllerReadiness: [] },
    operator: { url: "http://127.0.0.1:19000", credentialFile: join(etc, "operator-token") }, publicOrigin: "https://fixture.test",
    tls: { certificateFile: join(etc, "tls-cert"), privateKeyFile: join(etc, "tls-key"), caFile: join(etc, "tls-ca.pem"), listenPort: 8443, listenAddress: "127.0.0.1" },
    nativeRpc: { core: { url: coreUrl, wallet: "store", cookiePath: coreCookie }, spaced: { url: spacedUrl, cookiePath: spacedCookie } }, proverUrl: "http://127.0.0.1:18111" });
  const command = [join(release, "bin/node"), join(release, "native/host-preflight.ts"), "--config", configPath];
  const run = async (equals = false) => await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
    const child = spawn(command[0]!, equals ? [command[1]!, `--config=${configPath}`] : command.slice(1), { cwd: release, env: { PATH: "/tmp/no-python-path", TMPDIR: "/tmp", HOME: "/tmp" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", rejectRun);
    child.once("close", status => resolveRun({ status, stdout, stderr }));
  });
  console.log(`O141 generated host preflight command: ${command.join(" ")}`);

  const ready = await run();
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);
  assert.equal(ready.stdout, '{"ready": true, "network": "regtest"}\n');
  assert.equal(ready.stderr, "");
  assert.ok(calls.includes("core:getwalletinfo:/wallet/store"));
  assert.ok(!calls.some(call => /:(send|sign|create|import|getnewaddress)/.test(call)));
  const equalsForm = await run(true);
  assert.equal(equalsForm.status, 0);
  assert.equal(equalsForm.stdout, ready.stdout);
  coreFormat = true;
  const coreReady = await run();
  assert.equal(coreReady.status, 0, coreReady.stderr + coreReady.stdout);
  assert.equal(coreReady.stdout, ready.stdout);
  console.log("O141 host preflight accepted JSON-RPC 2.0 success replies without an error member");
  for (const format of [false, true]) {
    coreFormat = format; failMethod = "getwalletinfo";
    const rpcError = await run();
    assert.equal(rpcError.status, 2, rpcError.stdout + rpcError.stderr);
    assert.equal(rpcError.stdout, '{"ready": false, "code": "native-host-preflight-refused"}\n');
  }
  failMethod = "";
  console.log("O141 host preflight refused an RPC error reply in both success formats");

  const cases: [string, () => void][] = [
    ["stale core headers", () => { responses.blockchain.headers = 101; }],
    ["stale payment wallet", () => { responses.wallet.lastprocessedblock = { height: 99, hash: "b".repeat(64) }; }],
    ["stale spaced tip", () => { responses.server.tip = { height: 99, hash: "b".repeat(64) }; }],
    ["stale operator wallet", () => { responses.operator.tip = 99; }],
    ["tip change during readiness", () => { changeTip = true; }],
  ];
  for (const format of [false, true]) for (const [name, mutate] of cases) {
    responses = baseResponses(); changeTip = false; blockchainCalls = 0; coreFormat = format;
    mutate();
    const refused = await run();
    assert.equal(refused.status, 2, `${name}: ${refused.stdout}${refused.stderr}`);
    assert.equal(refused.stdout, '{"ready": false, "code": "native-host-preflight-refused"}\n');
    assert.equal(refused.stderr, "");
    console.log(`O141 host preflight refused ${name}${format ? " with JSON-RPC 2.0 replies" : ""}`);
  }
  responses = baseResponses(); changeTip = false; blockchainCalls = 0; coreFormat = true;
  writeFileSync(fixtureBinary, "changed-native-bytes\n", { mode: 0o755 });
  const artifactRefused = await run();
  assert.equal(artifactRefused.status, 2);
  assert.equal(artifactRefused.stdout, '{"ready": false, "code": "native-host-preflight-refused"}\n');
  console.log("O141 host preflight refused a pinned artifact digest mismatch");
});
