import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createHash, randomBytes, createHmac } from "node:crypto";
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { startLiveAdapter, JsonRpc } from "./live-adapter.ts";

const execute = promisify(execFile);
const repository = resolve(new URL("../..", import.meta.url).pathname);
const cache = join(repository, "regtest", ".cache"), bin = join(cache, "bin"), preset = join(cache, "preset", "bitcoin_core_regtest_data");
const ports = { bitcoind: 18943, spaced: 18944, subs: 18946, prover: 18948, registry: 18949, certrelay: 18950, buyer: 18951, operator: 18952, adapter: 18953 };
const space = "@test10000", spaceName = "test10000", price = 10_000, operatorWallet = "wallet_99";
const verifier = join(repository, "regtest", "verifier", "target", "release", "subspace-regtest-verifier");
const runId = process.argv[2] ?? `typescript-milestone-${new Date().toISOString().replace(/[-:.]/g, "").replace("T", "T").replace("Z", "Z")}`;
if (!/^[A-Za-z0-9_.-]+$/.test(runId)) throw Error("invalid run id");
const runDir = join(repository, "regtest", ".run", runId), logs = join(runDir, "logs"), pids = join(runDir, "pids");
const evidenceDir = join(runDir, "evidence");
const evidence: Record<string, unknown> = { run_id: runId, label: "regtest", started_at: new Date().toISOString(), checks: [] as unknown[] };
function check(name: string, value: unknown) { (evidence.checks as unknown[]).push({ name, value }); console.log(`check: ${name}`); }
function saveEvidence(status: string, error?: unknown) {
  evidence.status = status; evidence.finished_at = new Date().toISOString();
  if (error) { evidence.error = error instanceof Error ? error.message : String(error); if (error instanceof Error && error.stack) evidence.error_stack = error.stack; }
  writeFileSync(join(runDir, "typescript-milestone-report.json"), JSON.stringify(evidence, null, 1), { mode: 0o600 });
}
if (existsSync(runDir)) throw Error(`${runDir} already exists; choose a fresh run id`);
mkdirSync(logs, { recursive: true }); mkdirSync(pids, { recursive: true }); mkdirSync(evidenceDir, { recursive: true });
if (!existsSync(join(bin, "bitcoind")) || !existsSync(join(bin, "subs-combined")) || !existsSync(verifier) || !existsSync(preset))
  throw Error("pinned regtest binaries or preset chain are missing");
function spawnService(name: string, argv: string[], env: Record<string, string> = {}) {
  const logPath = join(logs, `${name}.log`);
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  writeFileSync(join(pids, `${name}.pid`), String(child.pid), { mode: 0o600 });
  writeFileSync(join(runDir, `${name}-argv.json`), JSON.stringify(argv), { mode: 0o600 });
  const out = createWriteStream(logPath, { flags: "a" }); child.stdout!.pipe(out); child.stderr!.pipe(out);
  return child;
}
function pidAlive(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8"), state = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[0];
    return state !== "Z";
  } catch { return false; }
}
async function stopService(name: string) {
  let pid = 0; try { pid = Number(readFileSync(join(pids, `${name}.pid`), "utf8")); } catch { return; }
  if (pid > 0 && pidAlive(pid)) {
    process.kill(pid, "SIGTERM");
    const deadline = Date.now() + 20_000;
    while (pidAlive(pid) && Date.now() < deadline) await new Promise(done => setTimeout(done, 100));
    if (pidAlive(pid)) process.kill(pid, "SIGKILL");
  }
  try { rmSync(join(pids, `${name}.pid`)); } catch { /* absent */ }
}
async function waitFor<T>(what: string, work: () => Promise<T>, timeout = 120_000): Promise<T> {
  const deadline = Date.now() + timeout; let last: unknown;
  while (Date.now() < deadline) {
    try { return await work(); } catch (error) { last = error; await new Promise(done => setTimeout(done, 250)); }
  }
  throw Error(`${what} not ready: ${last instanceof Error ? last.message : String(last)}`);
}
async function http(url: string, path: string, value?: unknown, token?: string, raw = false) {
  const response = await fetch(url + path, { method: value === undefined ? "GET" : "POST",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(value === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }), signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw Error(`${path} returned HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return raw ? Buffer.from(await response.arrayBuffer()) : await response.json() as Record<string, unknown>;
}
interface CountedRequest { readonly method: string; readonly path: string; readonly rpcMethod?: string; readonly hex?: string }
async function countingProxy(target: string, observe: (request: CountedRequest, body: Buffer) => void) {
  const server: Server = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(Buffer.from(part));
      const body = Buffer.concat(parts);
      observe({ method: request.method ?? "", path: request.url ?? "" }, body);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.headers))
        if (!["host", "connection", "content-length"].includes(key) && typeof value === "string") headers[key] = value;
      const upstream = await fetch(target.replace(/\/$/, "") + (request.url ?? "/"), { method: request.method ?? "GET", headers,
        ...( ["GET", "HEAD"].includes(request.method ?? "GET") ? {} : { body }), signal: AbortSignal.timeout(30_000), redirect: "error" });
      response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream" });
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message.slice(0, 300) : "proxy failure" }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}`, server, close: async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
async function cli(command: string, args: string[], timeout = 600_000) {
  const result = await execute(process.execPath, [join(repository, "ts/src", command), ...args], { timeout, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(result.stdout) as Record<string, unknown>;
}
async function cliStatus(command: string, args: string[], timeout = 600_000) {
  try { return { code: 0, stdout: (await execute(process.execPath, [join(repository, "ts/src", command), ...args], { timeout, maxBuffer: 4 * 1024 * 1024 })).stdout, stderr: "" }; }
  catch (error) {
    const row = error as { code?: number; stdout?: string; stderr?: string };
    return { code: row.code ?? 1, stdout: row.stdout ?? "", stderr: row.stderr ?? "" };
  }
}
async function main() {
  if (process.env.SUBSPACE_TYPESCRIPT_STACK_ISOLATED !== "1" || process.env.SUBSPACE_RELAY !== "1")
    throw Error("run through regtest/in-netns.sh with SUBSPACE_TYPESCRIPT_STACK_ISOLATED=1 and SUBSPACE_RELAY=1");
  copyTree(join(preset, "bitcoind"), join(runDir, "bitcoind"));
  const spacedPreset = join(cache, "spaced-preset-partial");
  if (existsSync(join(spacedPreset, "regtest"))) copyTree(spacedPreset, join(runDir, "spaced")); else mkdirSync(join(runDir, "spaced"));
  mkdirSync(join(runDir, "subs"));
  const user = "spaced", password = randomBytes(16).toString("hex"), salt = randomBytes(16).toString("hex");
  const rpcauth = `${user}:${salt}$${createHmac("sha256", salt).update(password).digest("hex")}`;
  writeFileSync(join(runDir, "spaced-bitcoin-rpc.json"), JSON.stringify({ user, password, rpcauth }), { mode: 0o600 });
  const btcDir = join(runDir, "bitcoind"), spacedDir = join(runDir, "spaced"), subsDir = join(runDir, "subs");
  spawnService("bitcoind", [join(bin, "bitcoind"), `-datadir=${btcDir}`, "-regtest", "-txindex=1", "-listen=0", "-dnsseed=0", "-fixedseeds=0",
    "-rpcbind=127.0.0.1", "-rpcallowip=127.0.0.1", `-rpcport=${ports.bitcoind}`, "-fallbackfee=0.0001", "-rpcworkqueue=100", "-printtoconsole=1", `-rpcauth=${rpcauth}`]);
  const coreCookie = join(btcDir, "regtest", ".cookie"), coreUrl = `http://127.0.0.1:${ports.bitcoind}/`;
  const core = new JsonRpc(coreUrl, coreCookie), coreNoWallet = core;
  await waitFor("bitcoind", () => coreNoWallet.call("getblockchaininfo"));
  spawnService("spaced", [join(bin, "spaced"), "--chain", "regtest", "--bitcoin-rpc-url", `http://127.0.0.1:${ports.bitcoind}`,
    "--block-index-full", "--rpc-bind", "127.0.0.1", "--rpc-port", String(ports.spaced), "--data-dir", spacedDir],
    { SPACED_BITCOIN_RPC_USER: user, SPACED_BITCOIN_RPC_PASSWORD: password });
  const spacedCookiePath = await waitFor("spaced cookie", async () => {
    const found = readdirSync(spacedDir, { recursive: true }).map(String).filter(name => name.endsWith(".cookie"));
    if (!found.length) throw Error("missing");
    return join(spacedDir, found[0]!);
  });
  const spaced = new JsonRpc(`http://127.0.0.1:${ports.spaced}`, spacedCookiePath);
  await waitFor("spaced", () => spaced.call("getserverinfo"), 300_000);
  spawnService("prover", [join(bin, "subs-prover"), "--server", "--server-port", String(ports.prover)], { RUST_LOG: "info" });
  await waitFor("subs-prover", async () => http(`http://127.0.0.1:${ports.prover}`, "/health", undefined, undefined, true));
  mkdirSync(join(runDir, "certrelay"));
  const relayToken = readFileSync(spacedCookiePath, "utf8").trim();
  spawnService("certrelay", [join(bin, "certrelay"), "--chain", "regtest", "--data-dir", join(runDir, "certrelay"),
    "--bind", "127.0.0.1", "--port", String(ports.certrelay), "--self-url", `http://127.0.0.1:${ports.certrelay}`,
    "--is-bootstrap", "--anchor-refresh", "1", "--allow-private-peers"],
    { RUST_LOG: "info", CERTRELAY_SPACED_RPC_URL: `http://${relayToken}@127.0.0.1:${ports.spaced}` });
  await waitFor("certrelay", async () => http(`http://127.0.0.1:${ports.certrelay}`, "/health", undefined, undefined, true));
  for (const wallet of ["miner", "buyer", "store"]) await core.call("createwallet", [wallet]);
  await core.call("loadwallet", ["default"]);
  const walletRpc = (name: string) => new JsonRpc(`${coreUrl}wallet/${name}`, coreCookie);
  const buyerWallet = walletRpc("buyer"), storeWallet = walletRpc("store"), defaultWallet = walletRpc("default");
  const buyerFunding = String(await buyerWallet.call("getnewaddress", ["", "bech32m"]));
  await defaultWallet.call("sendtoaddress", [buyerFunding, 1.0]);
  await mine(1);
  const exportRow = JSON.parse(readFileSync(join(preset, "wallets", `${operatorWallet}.json`), "utf8")) as unknown;
  await spaced.call("walletimport", [exportRow]);
  await waitFor("operator wallet sync", async () => {
    const info = await spaced.call("walletgetinfo", [operatorWallet]) as { tip?: number };
    const height = await core.call("getblockcount") as number;
    assert.equal(info.tip, height);
    const spaces = await spaced.call("walletlistspaces", [operatorWallet]) as { owned?: unknown[] };
    assert(spaces.owned?.length);
  }, 1_200_000);
  for (const target of [space, "@test9999"]) {
    const result = await spaced.call("walletsendrequest", [operatorWallet, { requests: [{ request: "operate", subject: target }],
      fee_rate: 250, dust: null, force: false, confirmed_only: false, skip_tx_check: false }]) as { result?: { error?: unknown }[] };
    assert(!result.result?.some(row => row.error), JSON.stringify(result));
    await mine(6);
  }
  check("operator delegation transactions are mined for both preset spaces", true);
  const subsArgv = [join(bin, "subs-combined"), "--port", String(ports.subs), "--data-dir", subsDir, "--wallet", operatorWallet,
    "--rpc-url", `http://127.0.0.1:${ports.spaced}`, "--rpc-cookie", spacedCookiePath, "--fabric-seed", `http://127.0.0.1:${ports.certrelay}`];
  writeFileSync(join(runDir, "subs-process.json"), JSON.stringify({ argv: subsArgv, env: { RUST_LOG: "info,subsd=info,subs_core=info" } }), { mode: 0o600 });
  spawnService("subs", subsArgv, { RUST_LOG: "info,subsd=info,subs_core=info" });
  const subsUrl = `http://127.0.0.1:${ports.subs}`;
  await waitFor("subs", async () => http(subsUrl, "/status"));
  check("real bitcoind, spaced, prover, certrelay and subs listeners are ready", true);
  const registryToken = randomBytes(24).toString("hex"), operatorToken = randomBytes(24).toString("hex");
  const runtime = join(runDir, "typescript"), storeJournal = join(runDir, "offhost", "store"), controllerJournal = join(runDir, "offhost", "controller");
  mkdirSync(runtime, { recursive: true }); mkdirSync(storeJournal, { recursive: true }); mkdirSync(controllerJournal, { recursive: true });
  const operatorTokenPath = join(runtime, "operator-token"), registryTokenPath = join(runtime, "registry-token");
  writeFileSync(operatorTokenPath, operatorToken, { mode: 0o600 }); writeFileSync(registryTokenPath, registryToken, { mode: 0o600 });
  await http(subsUrl, "/config", { prover_endpoint: `http://127.0.0.1:${ports.prover}`, registry_endpoint: `http://127.0.0.1:${ports.adapter}`,
    registry_auth_token: registryToken, registry_auto_sync: false });
  for (const target of [space, "@test9999"]) await http(subsUrl, `/spaces/${encodeURIComponent(target)}/operate`, {});
  check("subs is configured against the real prover and the TypeScript registry listener", true);
  const adapterWork = join(runDir, "adapter-artifacts"); mkdirSync(adapterWork);
  const adapter = await startLiveAdapter({ port: ports.adapter, coreUrl, coreCookiePath: coreCookie,
    spacedUrl: `http://127.0.0.1:${ports.spaced}`, spacedCookiePath, subsUrl, relayUrl: `http://127.0.0.1:${ports.certrelay}`,
    verifierPath: verifier, operatorWallet, workDirectory: adapterWork,
    storeRegistryUrl: `http://127.0.0.1:${ports.registry}`, storeRegistryToken: registryToken });
  evidence.adapter_url = adapter.url;
  const coreSendRawCalls: CountedRequest[] = [], operatorFulfillmentCalls: CountedRequest[] = [];
  const coreProxy = await countingProxy(coreUrl, (request, body) => {
    if (request.method !== "POST") return;
    try {
      const rpc = JSON.parse(body.toString("utf8")) as { method?: unknown; params?: unknown };
      if (rpc.method === "sendrawtransaction") {
        const params = Array.isArray(rpc.params) ? rpc.params : [];
        coreSendRawCalls.push(typeof params[0] === "string" ? { ...request, rpcMethod: "sendrawtransaction", hex: params[0] } : { ...request, rpcMethod: "sendrawtransaction" });
      }
    } catch { /* malformed upstream input is forwarded without counting */ }
  });
  const operatorProxy = await countingProxy(`http://127.0.0.1:${ports.operator}`, request => {
    if (request.method === "POST" && request.path === "/operator/fulfillments") operatorFulfillmentCalls.push(request);
  });
  evidence.proxies = { core: coreProxy.url, operator: operatorProxy.url };
  const storeConfigPath = join(runtime, "store-config.json"), storeDatabase = join(runtime, "store.db");
  const merchantAddress = String(await storeWallet.call("getnewaddress", ["", "bech32m"]));
  const merchantInfo = await storeWallet.call("getaddressinfo", [merchantAddress]) as { scriptPubKey?: string };
  writeFileSync(storeConfigPath, JSON.stringify({ version: 1, network: "regtest", database: storeDatabase, journalDirectory: storeJournal,
    listen: { buyer: ports.buyer, operator: ports.operator, subs: ports.registry },
    core: { url: coreProxy.url + "/", cookiePath: coreCookie, wallet: "store" }, credentials: { operator: operatorTokenPath, subs: registryTokenPath },
    riskBudgetSats: 100_000, refundPolicy: { minimumRate: 1000, maximumRate: 100_000, fallbackRate: 2000, buyerFeeCeiling: 300,
      confirmationTarget: 6, maximumFee: 10_000, maximumRefund: 100_000 },
    merchantDestinations: [{ address: merchantAddress, script: merchantInfo.scriptPubKey }], pollMilliseconds: 250 }), { mode: 0o600 });
  let storeChild: ChildProcess | undefined;
  async function startStore() {
    storeChild = spawn(process.execPath, [join(repository, "ts/src/main.ts"), storeConfigPath], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "", errors = "";
    storeChild.stdout!.on("data", data => { output += String(data); }); storeChild.stderr!.on("data", data => { errors += String(data); });
    await waitFor("TypeScript store", async () => {
      if (storeChild!.exitCode !== null) throw Error(`store exited: ${errors}`);
      const status = await http(`http://127.0.0.1:${ports.operator}`, "/operator/status", undefined, operatorToken) as { chain?: { network?: string } };
      assert.equal(status.chain?.network, "regtest");
    });
    writeFileSync(join(pids, "store.pid"), String(storeChild!.pid), { mode: 0o600 });
  }
  async function restartStore(kill = false) {
    if (storeChild && storeChild.exitCode === null) {
      storeChild.kill(kill ? "SIGKILL" : "SIGTERM");
      await new Promise(done => storeChild!.once("exit", done));
    }
    await startStore();
  }
  await startStore();
  check("shipped TypeScript store starts against real Core", true);
  const buyerApi = (path: string, value?: unknown, raw = false) => http(`http://127.0.0.1:${ports.buyer}`, path, value, undefined, raw);
  const operatorApi = (path: string, value?: unknown) => http(`http://127.0.0.1:${ports.operator}`, path, value, operatorToken);
  async function checkout(label: string) {
    const recipientAddress = String(await buyerWallet.call("getnewaddress", ["", "bech32m"]));
    const recipientInfo = await buyerWallet.call("getaddressinfo", [recipientAddress]) as { scriptPubKey?: string };
    const recipient = recipientInfo.scriptPubKey!;
    const handle = `${label}${space}`;
    await operatorApi("/operator/listings", { handle, price_sats: price });
    const requested = await buyerApi("/requests", { handle, script_pubkey: recipient }) as { token?: string; order_link?: string };
    assert(typeof requested.order_link === "string");
    const link = requested.order_link;
    const quote = await buyerApi(`${link}/quote`, {}) as { address?: string; price_sats?: number; acknowledged?: boolean };
    assert.equal(quote.acknowledged, true); assert.equal(quote.price_sats, price);
    const paymentTxid = String(await buyerWallet.call("sendtoaddress", [quote.address, price / 100_000_000]));
    await mine(3);
    await waitFor(`${handle} conversion`, async () => {
      const orderPath = `/orders/${requested.token}`;
      const row = await buyerApi(orderPath) as { status?: string };
      assert.equal(row.status, "converted");
    });
    return { handle, token: requested.token!, link, quote, paymentTxid, recipient };
  }
  await operatorApi("/operator/pause", { paused: false });
  const first = await checkout("one");
  check("fresh buyer checkout pays and converts on real Core", first.paymentTxid);
  const snapshotDirectory = join(runDir, "snapshots"); mkdirSync(snapshotDirectory);
  const controllerConfigPath = join(runtime, "controller-config.json"), controllerDatabase = join(runtime, "controller.db");
  writeFileSync(controllerConfigPath, JSON.stringify({ version: 1, space: spaceName, minimumFeeRateSatVb: 1, maximumFeeRateSatVb: 4,
    store: { url: operatorProxy.url, operatorTokenPath, database: storeDatabase, journalDirectory: storeJournal },
    controller: { database: controllerDatabase, journalDirectory: controllerJournal, journalName: "controller" },
    subs: { url: adapter.url, statusUrl: subsUrl, dataDirectory: subsDir }, chain: { url: adapter.url },
    checkpoint: { snapshotDirectory, stopCommand: [process.execPath, join(repository, "ts/regtest/subs-control.ts"), runDir, "stop"],
      startCommand: [process.execPath, join(repository, "ts/regtest/subs-control.ts"), runDir, "start"],
      commandTimeoutMilliseconds: 30_000, readyTimeoutMilliseconds: 30_000 } }), { mode: 0o600 });
  const controller = async (operation: string, args: string[]) => cli("controller.ts", [controllerConfigPath, operation, ...args], 900_000);
  const controllerEvents = () => readFileSync(join(controllerJournal, "controller.jsonl"), "utf8").trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
  const adapterEvents = () => {
    const path = join(adapterWork, "adapter-events.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { method?: string; path?: string }) : [];
  };
  const publicationCallCount = () => adapterEvents().filter(row => row.method === "POST" && typeof row.path === "string" && row.path.endsWith("/publish")).length;
  async function certify(bid: string) {
    let certified: Record<string, unknown> | undefined, lastCertify: unknown;
    for (let attempt = 0; attempt < 8 && !certified; attempt++) {
      const result = await cliStatus("controller.ts", [controllerConfigPath, "certify", bid, "--confirm", bid], 900_000);
      if (result.code === 0) certified = JSON.parse(result.stdout) as Record<string, unknown>;
      else {
        lastCertify = result.stderr || result.stdout;
        if (!/anchor|not final|covered|chain changed/i.test(lastCertify as string)) throw Error(`certify failed: ${lastCertify}`);
        await mine(12);
      }
    }
    if (!certified) throw Error(`certificate verification did not become covered: ${String(lastCertify).slice(0, 500)}`);
    return certified;
  }
  async function sale(purchase: Awaited<ReturnType<typeof checkout>>, oid: string, key: "first_sale" | "second_sale") {
    const prepared = await controller("prepare", ["--confirm", space]);
    assert.equal(prepared.state, "checkpointed"); assert.deepEqual(prepared.members, [oid]);
    evidence[`${key}_purchase`] = { handle: purchase.handle, payment_txid: purchase.paymentTxid, recipient: purchase.recipient };
    evidence[`${key}_preparation`] = prepared;
    const bid = String(prepared.bid);
    if (key === "second_sale") {
      assert.equal(prepared.prior_root, (evidence.first_sale_preparation as { root?: unknown }).root);
      const pipeline = await http(adapter.url, `/spaces/${encodeURIComponent(space)}/pipeline`) as Record<string, unknown>;
      const steps = pipeline.steps as { proving?: unknown } | undefined;
      assert.equal(pipeline.pending_proofs, 0); assert.equal(steps?.proving, "complete");
      const pushes = controllerEvents().filter(row => row.kind === "proof_push_completion" && row.bid === bid && row.root === prepared.root);
      assert(pushes.length >= 1, "second sale has no journaled proof push completion");
      evidence.second_sale_proof = { prior_root: prepared.prior_root, root: prepared.root, pipeline, journaled_push_completions: pushes.length };
      check("second sale requires and completes real non-initial proving", prepared.root);
    } else check("shipped controller prepare completes staging, local commit, proving admission and checkpoint", bid);
    const continued = await controller("continue", [bid, "--confirm", bid]);
    assert.equal(continued.state, "checkpointed");
    const inspected = await controller("inspect", [bid]);
    assert.equal(inspected.state, "checkpointed");
    const issued = await controller("issue", [bid, "--fee-rate", "1", "--confirm", bid]);
    assert.equal(issued.state, "broadcast"); assert.match(String(issued.txid), /^[0-9a-f]{64}$/);
    evidence[`${key}_issuance`] = issued;
    check(`${key} issue sends exactly one commitment transaction`, issued.txid);
    await mine(151);
    const certified = await certify(bid);
    evidence[`${key}_certification`] = certified;
    check(`${key} certify accepts the real libveritas-verified certificate`, true);
    const certificate = await buyerApi(`${purchase.link}/certificate`, undefined, true) as Buffer;
    const certificatePath = join(evidenceDir, `${key}-buyer-certificate.bin`); writeFileSync(certificatePath, certificate, { mode: 0o600 });
    const digest = createHash("sha256").update(certificate).digest("hex");
    const anchorRows = await new JsonRpc(`http://127.0.0.1:${ports.spaced}`, spacedCookiePath).call("getrootanchors") as unknown;
    const anchorsPath = join(evidenceDir, `${key}-anchors.json`); writeFileSync(anchorsPath, JSON.stringify(anchorRows), { mode: 0o600 });
    const verified = await execute(verifier, [certificatePath, anchorsPath], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    writeFileSync(join(evidenceDir, `${key}-independent-libveritas.json`), verified.stdout, { mode: 0o600 });
    const verdict = JSON.parse(verified.stdout) as { verified?: boolean; zones?: { handle?: string; script_pubkey?: string; sovereignty?: string }[] };
    const zone = verdict.zones?.find(row => row.handle === purchase.handle);
    assert.equal(verdict.verified, true); assert.equal(zone?.script_pubkey, purchase.recipient); assert.equal(zone?.sovereignty, "sovereign");
    evidence[`${key}_certificate_digest_sha256`] = digest;
    check(`${key} independent libveritas verification matches buyer download, handle, recipient and sovereignty`, digest);

    let published: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 12 && !published; attempt++) {
      const result = await controller("publish", [bid, "--confirm", bid]);
      const rows = Array.isArray(result.results) ? result.results as { publish_status?: Record<string, unknown> }[] : [];
      if (rows.some(row => row.publish_status?.[oid] === "final")) published = result;
      else await new Promise(done => setTimeout(done, 1000));
    }
    if (!published) throw Error(`${key} publication did not reach final status`);
    evidence[`${key}_publication`] = published;
    evidence[`${key}_publication_adapter_calls`] = publicationCallCount();
    check(`${key} shipped publish command reaches final native publication status`, publicationCallCount());

    await waitFor(`${key} relay verified lookup`, async () => {
      const query = await fetch(`http://127.0.0.1:${ports.certrelay}/query?q=${encodeURIComponent(`${space},${purchase.handle}`)}`, { signal: AbortSignal.timeout(10_000) });
      assert.equal(query.status, 200);
      const relayMessage = Buffer.from(await query.arrayBuffer());
      const relayPath = join(evidenceDir, `${key}-relay-message.bin`); writeFileSync(relayPath, relayMessage, { mode: 0o600 });
      const relayVerify = await execute(verifier, [relayPath, anchorsPath], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
      writeFileSync(join(evidenceDir, `${key}-relay-libveritas.json`), relayVerify.stdout, { mode: 0o600 });
      const relayVerdict = JSON.parse(relayVerify.stdout) as { verified?: boolean; zones?: { handle?: string; script_pubkey?: string; sovereignty?: string }[] };
      const relayZone = relayVerdict.zones?.find(row => row.handle === purchase.handle);
      assert.equal(relayVerdict.verified, true); assert.equal(relayZone?.script_pubkey, purchase.recipient); assert.equal(relayZone?.sovereignty, "sovereign");
    }, 180_000);
    check(`${key} relay delivery verifies independently`, true);

    let fulfilled: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 8 && !fulfilled; attempt++) {
      const result = await controller("fulfill", [bid, oid, "--confirm", oid]);
      const delivery = result.delivery as { confirmed?: unknown; fulfillment?: { acknowledged?: unknown } } | undefined;
      if (delivery?.confirmed === true && delivery.fulfillment?.acknowledged === true) fulfilled = result;
      else await new Promise(done => setTimeout(done, 2000));
    }
    if (!fulfilled) throw Error(`${key} fulfillment was not acknowledged`);
    const inspectedOrder = await operatorApi(`/operator/orders/${oid}`) as { status?: string; fulfillment?: { acknowledged?: unknown } | null };
    assert.equal(inspectedOrder.status, "fulfilled");
    evidence[`${key}_fulfillment`] = { controller: fulfilled, order: inspectedOrder };
    check(`${key} shipped fulfill command is acknowledged by the store`, true);
    return { bid, root: String(prepared.root), digest };
  }

  await sale(first, "o1", "first_sale");
  const second = await checkout("two");
  const secondSale = await sale(second, "o2", "second_sale");
  const publicationCallsBeforeRetry = publicationCallCount(), fulfillmentCallsBeforeRetry = operatorFulfillmentCalls.length;
  await restartStore(true);
  const retryPublish = await controller("publish", [secondSale.bid, "--confirm", secondSale.bid]);
  const retryFulfill = await controller("fulfill", [secondSale.bid, "o2", "--confirm", "o2"]);
  assert.equal(publicationCallCount(), publicationCallsBeforeRetry);
  assert.equal(operatorFulfillmentCalls.length, fulfillmentCallsBeforeRetry);
  const retryDelivery = retryFulfill.delivery as { confirmed?: unknown } | undefined;
  assert.equal(retryDelivery?.confirmed, true);
  evidence.completed_sale_restart_retry = { publication_calls_before: publicationCallsBeforeRetry, publication_calls_after: publicationCallCount(),
    fulfillment_callbacks_before: fulfillmentCallsBeforeRetry, fulfillment_callbacks_after: operatorFulfillmentCalls.length,
    publish_result: retryPublish, fulfill_result: retryFulfill };
  check("restart and retry cause no additional publication call or fulfillment callback for the completed sale", true);

  const third = await checkout("three");
  const refundAddress = String(await buyerWallet.call("getnewaddress", ["", "bech32m"]));
  await buyerApi(`${third.link}/refund-destination`, { address: refundAddress });
  const cancelled = await buyerApi(`${third.link}/cancel`, {}) as { cancellation?: string };
  assert.equal(cancelled.cancellation, "final");
  await mine(3);
  const seller = async (...args: string[]) => cli("seller.ts", [storeConfigPath, ...args], 60_000);
  const refundOrder = "o3";
  const preparedRefund = await seller("refund", refundOrder, "--kind", "cancellation", "--cause", "buyer") as { gid?: string; txid?: string; phase?: string };
  assert.equal(preparedRefund.phase, "built"); assert(typeof preparedRefund.gid === "string"); assert.match(String(preparedRefund.txid), /^[0-9a-f]{64}$/);
  const gid = preparedRefund.gid!, refundTxid = preparedRefund.txid!;
  check("shipped seller refund command builds one deterministic cancellation refund", refundTxid);
  await restartStore(true);
  const afterRestart = await seller("refund-status", gid) as { txid?: string; broadcast_intents?: number };
  assert.equal(afterRestart.txid, refundTxid); assert.equal(afterRestart.broadcast_intents, 0);
  const firstBroadcast = await seller("broadcast-refund", gid, "--txid", refundTxid, "--confirm", gid) as { txid?: string; broadcast_intents?: number; status?: string };
  assert.equal(firstBroadcast.txid, refundTxid); assert.equal(firstBroadcast.broadcast_intents, 1);
  await restartStore(true);
  const recovered = await seller("refund-status", gid) as { txid?: string; broadcast_intents?: number; status?: string };
  assert.equal(recovered.txid, refundTxid); assert.equal(recovered.broadcast_intents, 1);
  const retry = await seller("broadcast-refund", gid, "--txid", refundTxid, "--confirm", gid) as { txid?: string; broadcast_intents?: number; status?: string };
  assert.equal(retry.txid, refundTxid); assert.equal(retry.broadcast_intents, 1);
  const mempool = await core.call("getrawtransaction", [refundTxid, true]) as { hex?: string };
  assert(typeof mempool.hex === "string");
  const matchingCoreSends = coreSendRawCalls.filter(call => call.hex === mempool.hex);
  assert.equal(matchingCoreSends.length, 1);
  const decoded = await core.call("decoderawtransaction", [mempool.hex]) as { vout?: { scriptPubKey?: { address?: string }; value?: number }[] };
  assert(decoded.vout?.some(row => row.scriptPubKey?.address === refundAddress));
  evidence.refund = { order: refundOrder, payment_txid: third.paymentTxid, gid, refund_txid: refundTxid, after_restart: recovered, retry,
    matching_sendrawtransaction_calls: matchingCoreSends.length, sendrawtransaction_calls: coreSendRawCalls.map(({ hex, ...row }) => ({ ...row, hex_sha256: hex ? createHash("sha256").update(hex).digest("hex") : null })) };
  check("cancelled order produces the same refund transaction, one durable intent and exactly one matching Core send across retry", refundTxid);
  evidence.commands = {
    reproduce: `SUBSPACE_SUBS_BIN=${join(bin, "subs-combined")} SUBSPACE_RELAY=1 SUBSPACE_TYPESCRIPT_STACK_ISOLATED=1 regtest/in-netns.sh node ts/regtest/milestone.ts ${runId}-reproduction`,
    controller_config: controllerConfigPath,
  };
  saveEvidence("passed");
  console.log(`milestone passed: ${join(runDir, "typescript-milestone-report.json")}`);
  process.exitCode = 0;
  await shutdown();
  process.exit(process.exitCode);
}
function copyTree(source: string, destination: string) { cpSync(source, destination, { recursive: true, verbatimSymlinks: false }); }
async function mine(n: number) {
  const coreCookie = join(runDir, "bitcoind", "regtest", ".cookie"), coreUrl = `http://127.0.0.1:${ports.bitcoind}/`;
  const miner = new JsonRpc(`${coreUrl}wallet/miner`, coreCookie), core = new JsonRpc(coreUrl, coreCookie), spaced = new JsonRpc(`http://127.0.0.1:${ports.spaced}`, findSpacedCookie());
  const address = await miner.call("getnewaddress", ["", "bech32m"]);
  await core.call("generatetoaddress", [n, address]);
  await waitFor("spaced synchronization", async () => {
    const chain = await core.call("getblockchaininfo") as { bestblockhash?: string };
    const server = await spaced.call("getserverinfo") as { tip?: { hash?: string } };
    assert.equal(server.tip?.hash, chain.bestblockhash);
  }, 600_000);
}
function findSpacedCookie() {
  const base = join(runDir, "spaced");
  const found = readdirSync(base, { recursive: true }).map(String).filter(name => name.endsWith(".cookie"));
  if (!found.length) throw Error("spaced cookie missing");
  return join(base, found[0]!);
}
async function shutdown() {
  for (const name of ["store", "subs", "certrelay", "prover", "spaced", "bitcoind"]) await stopService(name);
}
main().catch(async error => {
  saveEvidence("failed", error);
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
  await shutdown().catch(() => undefined);
  process.exit(process.exitCode);
});
