#!/usr/bin/env node
/** Explicit recorded native RPCs for package/application composition only. */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

interface NodeSettings {
  corePort: number;
  subsPort: number;
  coreCookie: string;
  coreNetwork: string;
  spacesNetwork: string;
  paymentWallet: string;
  operatorWallet: string;
  genesis: string;
  tipHash: string;
  publicDescriptor: string;
  paymentScript: string;
  stateFile: string;
  broadcastFile?: string;
  callsFile: string;
  subsDirectory: string;
  registryUrl: string;
  registryTokenFile?: string;
}

interface SharedState {
  coreAvailable?: boolean;
  nextAddressIndex?: number;
  addresses?: Record<string, string>;
  payments?: { address: string; script: string; sats: number; txid: string; confirmations: number }[];
  broadcastTxid?: string | null;
  broadcastRoot?: string | null;
  broadcastRaw?: string | null;
  broadcastMined?: boolean;
}

interface SubsHandle {
  name: string;
  script_pubkey: string;
  status: "staged" | "committed";
  commitment_root: string | null;
  commitment_idx: number | null;
  publish_status: string | null;
  parked: boolean;
}

interface SubsSpaceState {
  chain: string | null;
  root: string | null;
  txid: string | null;
  pending: boolean;
  idx: number | null;
  provingComplete: boolean;
  handles: SubsHandle[];
  raw: string | null;
}

interface SubsState {
  spaces: Record<string, SubsSpaceState>;
  syncs: number;
  commits: number;
}

const argv = process.argv.slice(2);
if (argv.length !== 3 || argv[0] !== "--config" || (argv[2] !== "core" && argv[2] !== "subs")) {
  throw Error("usage: recorded-nodes.ts --config <nodes.json> <core|subs>");
}
const settings = JSON.parse(readFileSync(argv[1]!, "utf8")) as NodeSettings;
const role = argv[2];
const calls: Record<string, number> = {};
const delegateTxid = "d".repeat(64);

function atomicJsonWrite(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  const fd = openSync(tmp, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function readBroadcastState(): { txid: string; root: string; raw: string; mined?: boolean } | null {
  const bFile = settings.broadcastFile;
  if (bFile && existsSync(bFile)) {
    return JSON.parse(readFileSync(bFile, "utf8")) as { txid: string; root: string; raw: string; mined?: boolean };
  }
  const s = readSharedState();
  if (s.broadcastTxid && s.broadcastRoot && s.broadcastRaw) {
    return { txid: s.broadcastTxid, root: s.broadcastRoot, raw: s.broadcastRaw, ...(s.broadcastMined ? { mined: true } : {}) };
  }
  return null;
}

function recordedTip() {
  return existsSync(settings.stateFile + ".anchored")
    ? { height:250, hash:"8".repeat(64) } : { height:100, hash:settings.tipHash };
}

function readSharedState(): SharedState {
  return JSON.parse(readFileSync(settings.stateFile, "utf8")) as SharedState;
}

function readSubsState(): SubsState {
  const file = join(settings.subsDirectory, "state.json");
  if (!existsSync(file)) {
    return {
      spaces: {
        "@space": {
          chain: null,
          root: null,
          txid: null,
          pending: false,
          idx: null,
          provingComplete: false,
          handles: [],
          raw: null,
        },
      },
      syncs: 0,
      commits: 0,
    };
  }
  return JSON.parse(readFileSync(file, "utf8")) as SubsState;
}

function writeSubsState(state: SubsState): void {
  atomicJsonWrite(join(settings.subsDirectory, "state.json"), state);
}

function registryConfig(): Record<string, string> {
  const db = new DatabaseSync(join(settings.subsDirectory, "config.db"), { readOnly: true });
  try {
    return Object.fromEntries(db.prepare("select key,value from config").all().map(row => [String(row.key), String(row.value)]));
  } finally { db.close(); }
}

const server = createServer(async (req, res) => {
  const reply = (value: unknown, status = 200) => {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(body.length) });
    res.end(body);
  };

  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > 65536) {
        reply({}, 413);
        return;
      }
      chunks.push(buf);
    }
    const rawBody = Buffer.concat(chunks);
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (role === "subs") {
      const subsState = readSubsState();
      const spaceName = decodeURIComponent(parsedUrl.pathname.split("/")[2] ?? "@space");
      const space = subsState.spaces[spaceName] ?? subsState.spaces["@space"]!;

      if (req.method === "GET") {
        if (parsedUrl.pathname === "/rpc/endpoints") {
          reply({ wallet: settings.operatorWallet });
          return;
        }
        if (parsedUrl.pathname === "/config") {
          const config = registryConfig();
          reply({ registry_auth_token_set: !!config.registry_auth_token, registry_auto_sync: config.registry_auto_sync !== "0",
            registry_endpoint: config.registry_endpoint, prover_endpoint: config.prover_endpoint ?? null,
            prover_auth_token_set: !!config.prover_auth_token });
          return;
        }
        if (parsedUrl.pathname === "/status") {
          reply({ ready: true, network: settings.spacesNetwork });
          return;
        }
        if (parsedUrl.pathname.endsWith("/proving/next") && space.idx === 0) {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(Buffer.from([0]));
          return;
        }
        if (parsedUrl.pathname.endsWith("/pipeline")) {
          const initial = space.idx === 0;
          const proven = initial || space.provingComplete;
          reply({
            has_pending: space.pending,
            staged_count: space.handles.filter(h => h.commitment_root === null && !h.parked).length,
            commitment_idx: space.idx,
            root: space.root,
            txid: space.txid,
            pending_proofs: space.root === null || proven ? 0 : 1,
            proof_index: proven ? null : 1,
            prover_configured: false,
            proving_job_active: false,
            proof_total: null,
            steps: Object.fromEntries(
              ["local", "proving", "broadcast", "confirmed", "finalized", "published"].map(step => [
                step,
                space.root === null
                  ? "pending"
                  : step === "local"
                    ? "complete"
                    : step === "proving"
                      ? initial
                        ? "skipped"
                        : proven
                          ? "complete"
                          : "in_progress"
                      : !space.pending
                        ? "complete"
                        : "pending",
              ]),
            ),
          });
          return;
        }
        if (parsedUrl.pathname.endsWith("/handles")) {
          const filter = parsedUrl.searchParams.get("filter");
          const rows = space.handles
            .filter(h => (filter === "staged" ? h.commitment_root === null : h.commitment_root !== null))
            .sort((a, b) => a.name.localeCompare(b.name));
          const page = Number(parsedUrl.searchParams.get("page") ?? "1");
          reply({
            handles: rows.slice((page - 1) * 100, page * 100),
            total: rows.length,
            page,
            per_page: 100,
            total_pages: Math.ceil(rows.length / 100),
          });
          return;
        }
        if (parsedUrl.pathname.includes("/handles/")) {
          const label = decodeURIComponent(parsedUrl.pathname.split("/").at(-1)!);
          const found = space.handles.find(h => h.name === label) ?? null;
          if (!found) {
            reply({}, 404);
            return;
          }
          reply(found);
          return;
        }
        if (parsedUrl.pathname.endsWith("/commit/status")) {
          reply({ root: space.root, txid: space.txid });
          return;
        }
        reply({ root: space.root, txid: space.txid });
        return;
      }

      if (req.method === "POST") {
        const body = rawBody.length ? (JSON.parse(rawBody.toString("utf8")) as Record<string, any>) : {};
        if (parsedUrl.pathname === "/rpc/spaced") {
          reply({ result: { network: settings.spacesNetwork, tip: recordedTip() } });
          return;
        }
        if (parsedUrl.pathname === "/registry/sync") {
          const credDir = process.env.CREDENTIALS_DIRECTORY;
          const tokenPath =
            settings.registryTokenFile ??
            (credDir ? join(credDir, "registry-token") : "/run/credentials/subspace-fixture-subs.service/registry-token");
          const token = registryConfig().registry_auth_token;
          if (!token || token !== readFileSync(tokenPath, "utf8").trim()) throw Error("stale registry credential");
          let pulled = 0;
          let staged = 0;
          for (const [spName, target] of Object.entries(subsState.spaces)) {
            const resp = await fetch(`${settings.registryUrl}/pending?space=${encodeURIComponent(spName)}`, {
              headers: { Connection: "close", Authorization: `Bearer ${token}` },
            });
            if (!resp.ok) throw Error(`pending HTTP ${resp.status}`);
            const pending = (await resp.json()) as { handles: { handle: string; script_pubkey: string }[] };
            for (const order of pending.handles) {
              pulled++;
              const label = order.handle.split("@")[0]!;
              if (!target.handles.some(h => h.name === label)) {
                target.handles.push({
                  name: label,
                  script_pubkey: order.script_pubkey,
                  status: "staged",
                  commitment_root: null,
                  commitment_idx: null,
                  publish_status: null,
                  parked: false,
                });
                staged++;
              }
            }
          }
          subsState.syncs++;
          writeSubsState(subsState);
          reply({ success: true, pulled, staged, errors: [] });
          return;
        }
        if (parsedUrl.pathname.endsWith("/park")) {
          const handles = Array.isArray(body.handles) ? (body.handles as string[]) : [];
          const parked = Boolean(body.parked);
          let updated = 0;
          for (const h of space.handles) {
            if (h.commitment_root === null && handles.includes(h.name)) {
              h.parked = parked;
              updated++;
            }
          }
          writeSubsState(subsState);
          reply({ updated });
          return;
        }
        if (parsedUrl.pathname.endsWith("/commit")) {
          subsState.commits++;
          const prev = space.root;
          const nextRoot = createHash("sha256").update(`recorded-subs-root-${subsState.commits}`).digest("hex");
          space.idx = space.idx === null ? 0 : space.idx + 1;
          let count = 0;
          for (const h of space.handles) {
            if (h.commitment_root === null && !h.parked) {
              h.commitment_root = nextRoot;
              h.commitment_idx = space.idx;
              h.status = "committed";
              count++;
            }
          }
          // Record the pinned SQLite representation as part of the snapshot.
          const directory = join(settings.subsDirectory, spaceName);
          mkdirSync(directory, {recursive:true, mode:0o700});
          const db = new DatabaseSync(join(directory, "subs.db"));
          try {
            db.exec("create table if not exists commitments(idx integer unique,root text,prev_root text,commit_txid text);" +
              "create table if not exists handles(name text unique,script_pubkey blob,commitment_idx integer,commitment_root text,parked integer)");
            // A real snapshot file must be able to grow beyond the CLI response ceiling.
            db.exec("create table if not exists fixture_history(id integer primary key, payload blob);" +
              "insert or ignore into fixture_history values(1,zeroblob(5242880))");
            db.prepare("insert into commitments values(?,?,?,null)").run(space.idx, nextRoot, prev);
            const put = db.prepare("insert into handles values(?,?,?,?,?)");
            for (const h of space.handles.filter(v => v.commitment_root === nextRoot))
              put.run(h.name, Buffer.from(h.script_pubkey,"hex"), h.commitment_idx, nextRoot, Number(h.parked));
          } finally { db.close(); }
          space.root = nextRoot;
          space.txid = null;
          space.pending = true;
          writeSubsState(subsState);
          reply({ space: spaceName, prev_root: prev, root: nextRoot, handles_committed: count, is_initial: prev === null });
          return;
        }
        if (parsedUrl.pathname.endsWith("/rollback-local")) {
          for (const h of space.handles.filter(item => item.commitment_root === space.root)) {
            h.status = "staged";
            h.commitment_root = null;
            h.commitment_idx = null;
          }
          space.root = space.chain;
          space.idx = space.idx === 0 ? null : (space.idx ?? 1) - 1;
          space.pending = false;
          writeSubsState(subsState);
          reply({ success: true });
          return;
        }
        if (parsedUrl.pathname.endsWith("/broadcast")) {
          if (!space.pending || !space.root || space.txid) {
            reply({ error: "not broadcastable" }, 409);
            return;
          }
          const txid = createHash("sha256").update(`recorded-subs-broadcast-${space.root}`).digest("hex");
          const rawHex = "02" + txid;
          space.txid = txid;
          space.raw = rawHex;
          space.pending = false;
          writeSubsState(subsState);
          if (settings.broadcastFile) {
            atomicJsonWrite(settings.broadcastFile, { txid, root: space.root, raw: rawHex });
          } else {
            const shared = readSharedState();
            shared.broadcastTxid = txid;
            shared.broadcastRoot = space.root;
            shared.broadcastRaw = rawHex;
            atomicJsonWrite(settings.stateFile, shared);
          }
          reply({ txid });
          return;
        }
        if (parsedUrl.pathname.endsWith("/commit/txid")) {
          space.txid = String(body.txid ?? "");
          writeSubsState(subsState);
          reply({ ok: true, txid: space.txid });
          return;
        }
        reply({ success: true });
        return;
      }
      reply({}, 405);
      return;
    }

    // Core / spaced role
    if (req.method !== "POST") {
      reply({}, 404);
      return;
    }
    const state = readSharedState(), tip = recordedTip();
    if (state.coreAvailable === false) {
      reply({}, 503);
      return;
    }
    const credential = readFileSync(settings.coreCookie, "utf8").trim();
    if (req.headers.authorization !== "Basic " + Buffer.from(credential).toString("base64")) {
      reply({}, 401);
      return;
    }
    const body = JSON.parse(rawBody.toString("utf8") || "{}") as { id?: unknown; method: string; params?: unknown[] };
    const addressInfo = (address: string) => ({
      address, scriptPubKey: state.addresses?.[address] ?? settings.paymentScript, ismine: true,
    });
    if (Array.isArray(body)) {
      // The installed observer batches only wallet ownership checks. Exercise
      // ID matching by returning them in reverse order.
      if (body.length < 2 || body.length > 100 || new Set(body.map(r => r?.id)).size !== body.length ||
          body.some(r => r?.jsonrpc !== "2.0" || typeof r.id !== "string" || r.method !== "getaddressinfo" ||
            !Array.isArray(r.params) || r.params.length !== 1 || typeof r.params[0] !== "string" ||
            !Object.hasOwn(state.addresses ?? {}, r.params[0]))) {
        reply({}, 400);
        return;
      }
      calls.getaddressinfo = (calls.getaddressinfo ?? 0) + body.length;
      const checked = new Set(body.map(r => r.params[0]));
      if (checked.has("fixture-payment-address") && checked.has("fixture-payment-address-2"))
        calls.retainedAndNew = (calls.retainedAndNew ?? 0) + 1;
      writeFileSync(settings.callsFile, JSON.stringify(calls));
      reply(body.map(r => ({ jsonrpc: "2.0", id: r.id, result: addressInfo(r.params[0]) })).reverse());
      return;
    }
    const method = body.method;
    const params = body.params ?? [];
    calls[method] = (calls[method] ?? 0) + 1;
    writeFileSync(settings.callsFile, JSON.stringify(calls));

    let value: unknown = null;
    let error: unknown = null;
    switch (method) {
      case "getblockchaininfo":
        value = { chain: settings.coreNetwork, blocks: tip.height, headers: tip.height, bestblockhash: tip.hash, initialblockdownload: false };
        break;
      case "getnetworkinfo":
        value = { version: 310200 };
        break;
      case "getmempoolinfo":
        value = { loaded: true };
        break;
      case "getindexinfo":
        value = { txindex: { synced: true, best_block_height: tip.height } };
        break;
      case "getblockhash":
        value = params[0] === 0 ? settings.genesis : params[0] === 95 ? "9".repeat(64) : params[0] === 100 ? settings.tipHash : tip.hash;
        break;
      case "getblockheader":
        if (params[0] === "9".repeat(64)) {
          value = { hash: "9".repeat(64), height: 95, confirmations: tip.height - 94 };
        } else {
          value = { hash: params[0], height: tip.height, confirmations: 1 };
        }
        break;
      case "getblockcount":
        value = tip.height;
        break;
      case "getbestblockhash":
        value = tip.hash;
        break;
      case "getwalletinfo":
        value = {
          walletname: settings.paymentWallet,
          descriptors: true,
          private_keys_enabled: true,
          scanning: false,
          lastprocessedblock: tip,
        };
        break;
      case "listdescriptors":
        value = {
          wallet_name: settings.paymentWallet,
          descriptors: [{ desc: settings.publicDescriptor, active: true, internal: false }],
        };
        break;
      case "getnewaddress": {
        const idx = (state.nextAddressIndex ?? 0) + 1;
        state.nextAddressIndex = idx;
        const addr = idx === 1 ? "fixture-payment-address" : `fixture-payment-address-${idx}`;
        const script = idx === 1 ? settings.paymentScript : "5120" + idx.toString(16).padStart(64, "0");
        state.addresses = { ...(state.addresses ?? {}), [addr]: script };
        atomicJsonWrite(settings.stateFile, state);
        value = addr;
        break;
      }
      case "getaddressinfo": {
        value = addressInfo(String(params[0] ?? ""));
        break;
      }
      case "listsinceblock": {
        const txs = (state.payments ?? []).map(p => ({
          address: p.address,
          category: "receive",
          amount: p.sats / 100_000_000,
          confirmations: p.confirmations + tip.height - 100,
          txid: p.txid,
        }));
        value = { lastblock: tip.hash, transactions: txs };
        break;
      }
      case "gettransaction": {
        const txid = String(params[0] ?? "");
        const found = (state.payments ?? []).find(p => p.txid === txid);
        if (!found) {
          error = { code: -5, message: "Invalid or non-wallet transaction id" };
        } else {
          value = {
            txid: found.txid,
            confirmations: found.confirmations + tip.height - 100,
            blockhash: "9".repeat(64),
            decoded: {
              txid: found.txid,
              vout: [{ n: 0, value: Number((found.sats / 100_000_000).toFixed(8)), scriptPubKey: { hex: found.script } }],
            },
          };
        }
        break;
      }
      case "getserverinfo":
        value = { network: settings.spacesNetwork, tip: recordedTip(), ready: true };
        break;
      case "walletgetinfo":
        value = { tip: tip.height, scanning: false };
        break;
      case "walletlisttransactions": {
        const bcast = readBroadcastState();
        value = bcast ? [{ txid: bcast.txid, block_height: bcast.mined ? 95 : null, events: [] }] : [];
        break;
      }
      case "getcommitment": {
        const bcast = readBroadcastState();
        if (bcast?.mined && (params[1] === undefined || params[1] === bcast.root)) {
          value = { state_root: bcast.root, block_height: 95 };
        } else {
          value = null;
        }
        break;
      }
      case "getdelegation":
        value = "num-delegate-1";
        break;
      case "getnum":
        value = { txid: delegateTxid, n: 0, spent: false };
        break;
      case "gettxout":
        value = params[0] === delegateTxid && params[1] === 0 && params[2] === true && !readBroadcastState()
          ? { bestblock: tip.hash } : null;
        break;
      case "gettxspendingprevout": {
        const outputs = Array.isArray(params[0]) ? params[0] as { txid?: unknown; vout?: unknown }[] : [];
        const bcast = readBroadcastState();
        value = outputs.map(o => ({
          txid: o.txid,
          vout: o.vout,
          ...(bcast && !bcast.mined && o.txid === delegateTxid && o.vout === 0 ? { spendingtxid: bcast.txid } : {}),
        }));
        break;
      }
      case "getrawmempool": {
        const bcast = readBroadcastState();
        value = bcast && !bcast.mined ? [bcast.txid] : [];
        break;
      }
      case "getmempoolentry": {
        const bcast = readBroadcastState();
        if (bcast && !bcast.mined && params[0] === bcast.txid) {
          value = { time: 200000, height: 100 };
        } else {
          error = { code: -5, message: "Transaction not in mempool" };
        }
        break;
      }
      case "decoderawtransaction": {
        const raw = String(params[0] ?? "");
        const bcast = readBroadcastState();
        if (bcast && raw === bcast.raw) {
          value = {
            txid: bcast.txid,
            vin: [{ txid: delegateTxid, vout: 0 }],
            vout: [{ n: 0, value: 0, scriptPubKey: { hex: "6a5220" + bcast.root } }],
          };
        } else {
          error = { code: -22, message: "TX decode failed" };
        }
        break;
      }
      case "getrawtransaction": {
        const txid = String(params[0] ?? "");
        const verbose = Boolean(params[1]);
        const bcast = readBroadcastState();
        if (bcast && txid === bcast.txid) {
          value = verbose
            ? {
                txid,
                hex: bcast.raw,
                ...(bcast.mined ? { blockhash: "9".repeat(64), confirmations: tip.height - 94 } : {}),
                vin: [{ txid: delegateTxid, vout: 0 }],
                vout: [{ n: 0, value: 0, scriptPubKey: { hex: "6a5220" + bcast.root } }],
              }
            : bcast.raw;
        } else if (txid === delegateTxid && verbose) {
          value = { txid: delegateTxid, hex: "02" + delegateTxid, blockhash: settings.tipHash, confirmations: 6, vin: [], vout: [] };
        } else {
          error = { code: -5, message: "No such mempool or blockchain transaction" };
        }
        break;
      }
      case "getrootanchors":
        value = tip.height === 250 ? [{block:tip}] : [];
        break;
      default:
        error = { code: -32601, message: "recorded RPC is unavailable" };
    }
    reply({ jsonrpc: "2.0", id: body.id ?? 1, result: value, error });
  } catch {
    reply({}, 500);
  }
});

server.listen(role === "core" ? settings.corePort : settings.subsPort, "127.0.0.1");
const stop = () => {
  server.close();
  server.closeAllConnections();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
