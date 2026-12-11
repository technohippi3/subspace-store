/** Production upstream RPC, HTTP, and verifier adapters for a host runner configuration. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { carriesCommitmentRoot } from "../bitcoin/commitment.ts";
import { SINGLE_USE } from "../http-client.ts";
import { queryRootAnchors, type RpcClientPeer, type SubsClientPeer } from "../runtime/controller-recovery.ts";
import type { Json } from "../storage/codec.ts";
import type { RecoveryCommand } from "../storage/ssh-journal.ts";
import { localCheckpoint, remoteCheckpoint } from "./checkpoint.ts";
import { ControllerError, refuse } from "./errors.ts";
import { boundedResponseBody } from "./http.ts";
import { strictJson } from "./json.ts";
import type {
  BroadcastAnswer,
  CapturedTransaction,
  CertificatePorts,
  CertificateVerifierResult,
  CommitmentChainPorts,
  ControllerPorts,
  DecodedChainTransaction,
  FulfillmentPorts,
  MempoolSpendReadback,
  PostsendReadbackPorts,
  PublicationPorts,
  RebroadcastPorts,
  RelayLookupResult,
  Result,
  SupersessionChainPorts,
  WalletSpendReadback,
} from "./ports.ts";
import { httpPreparationNative, httpPreparationRegistry, operatorToken } from "./preparation-adapters.ts";
import { hash, outpoint, type Batch } from "./records.ts";
import { HttpRegistry } from "./registry-client.ts";

export interface HostAdapterConfig {
  readonly store: {
    readonly url: string;
    readonly operator_token_file: string;
    readonly db: string;
    readonly journal_dir: string;
  };
  readonly controller: {
    readonly dir: string;
    readonly journal_dir: string;
    readonly journal_name?: string | undefined;
    readonly operator_wallet: string;
    readonly snapshot_dir?: string | undefined;
  };
  readonly bitcoind: { readonly url: string; readonly cookie_file: string };
  readonly spaced: { readonly url: string; readonly cookie_file: string };
  readonly subs: {
    readonly url: string;
    readonly write_url?: string | undefined;
    readonly data_dir: string;
    readonly stop_command: readonly string[];
    readonly start_command: readonly string[];
    readonly command_timeout?: number | undefined;
    readonly ready_timeout?: number | undefined;
    readonly capabilities: { readonly attach_txid: boolean };
  };
  readonly relay: { readonly url: string };
  readonly verifier: string;
}

const unavailable = (message: string) => new ControllerError({ code: "unavailable", message });
function invalid(message: string): never {
  throw new ControllerError({ code: "invalid", message });
}

function asRecord(value: unknown, message = "invalid upstream response"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(message);
  return value as Record<string, unknown>;
}

function isAbsentRpcError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const row = error as { rpcCode?: unknown; rpcMessage?: unknown; message?: unknown };
  const msg = typeof row.rpcMessage === "string" ? row.rpcMessage : typeof row.message === "string" ? row.message : "";
  return (
    row.rpcCode === -5 ||
    msg.includes("No such mempool or blockchain transaction") ||
    msg.includes("not found") ||
    msg.includes("does not exist")
  );
}

const tryEffect = <A>(label: string, fn: () => Promise<A>): Result<A> =>
  Effect.tryPromise({
    try: fn,
    catch: err =>
      err instanceof ControllerError
        ? err
        : unavailable(`${label}: ${err instanceof Error ? err.message.slice(0, 180) : "transport failed"}`),
  });

function nextArtifactDir(certsRoot: string, suffix: string): string {
  mkdirSync(certsRoot, { recursive: true, mode: 0o700 });
  const existing = readdirSync(certsRoot, { withFileTypes: true }).filter(e => e.isDirectory()).length;
  const dir = join(certsRoot, `${String(existing + 1).padStart(3, "0")}-${suffix}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function runVerifier(verifierBin: string, outDir: string, stem: string, message: Uint8Array, anchors: Json): {
  exitCode: number;
  parsed: Record<string, unknown>;
} {
  const anchorsPath = join(outDir, "anchors.json");
  const msgPath = join(outDir, `${stem}.message.bin`);
  writeFileSync(anchorsPath, JSON.stringify(anchors), { mode: 0o600 });
  writeFileSync(msgPath, message, { mode: 0o600 });
  const proc = spawnSync(verifierBin, [msgPath, anchorsPath], { encoding: "utf8", timeout: 30_000 });
  const stdout = proc.stdout ?? "";
  const stderr = proc.stderr ?? "";
  writeFileSync(join(outDir, `${stem}.libveritas.json`), stdout + stderr, { mode: 0o600 });
  const exitCode = proc.status ?? -1;
  const parsed = stdout.trim().startsWith("{")
    ? asRecord(strictJson(stdout), "invalid verifier JSON")
    : { verified: false, error: stderr.slice(-500) };
  return { exitCode, parsed };
}

export function buildHostControllerPorts(
  config: HostAdapterConfig,
  peers: {
    readonly btc: RpcClientPeer;
    readonly spaced: RpcClientPeer;
    readonly subs: SubsClientPeer;
    readonly subsRead: SubsClientPeer;
    readonly recoveryBackend?: RecoveryCommand | undefined;
  },
): ControllerPorts {
  const { btc, spaced, subs, subsRead, recoveryBackend } = peers;
  const writeOrigin = (config.subs.write_url ?? config.subs.url).replace(/\/+$/, "");
  const readOrigin = config.subs.url.replace(/\/+$/, "");
  const relayOrigin = config.relay.url.replace(/\/+$/, "");
  const certsRoot = resolve(config.controller.dir, "certs");

  const tokenEffect = Effect.try({
    try: () => operatorToken(config.store.operator_token_file),
    catch: err => (err instanceof ControllerError ? err : unavailable("operator credential unavailable")),
  });
  const httpRegistry = new HttpRegistry(config.store.url, tokenEffect);

  const readNative = httpPreparationNative(readOrigin);
  const writeNative = writeOrigin === readOrigin ? readNative : httpPreparationNative(writeOrigin);

  const queryOnchainCommitment = async (space: string, root?: string): Promise<Record<string, unknown> | null> => {
    try {
      const res = root !== undefined
        ? await spaced.call("getcommitment", space, root)
        : await spaced.call("getcommitment", space);
      if (res === null || res === undefined) return null;
      return asRecord(res, "invalid spaced commitment");
    } catch (err) {
      if (isAbsentRpcError(err)) return null;
      throw err;
    }
  };

  const queryLiveDelegate = async (space: string): Promise<{ num: string; outpoint: string; spent: unknown } | null> => {
    const num = await spaced.call("getdelegation", space);
    if (!num || typeof num !== "string") return null;
    const out = await spaced.call("getnum", num);
    if (!out || typeof out !== "object") return null;
    const rec = out as Record<string, unknown>;
    const candidate = `${rec.txid}:${rec.n}`;
    if (!outpoint(candidate)) invalid("invalid native delegate outpoint");
    return { num, outpoint: candidate, spent: rec.spent ?? null };
  };

  const queryTxPosition = async (txid: string): Promise<{ height: number; depth: number } | null> => {
    let tx: Record<string, unknown>;
    try {
      tx = asRecord(await btc.call("getrawtransaction", txid, true));
    } catch (err) {
      if (isAbsentRpcError(err)) return null;
      throw err;
    }
    if (typeof tx.blockhash !== "string" || !hash(tx.blockhash)) return null;
    const header = asRecord(await btc.call("getblockheader", tx.blockhash));
    const confirmations = Number(header.confirmations ?? 0);
    if (confirmations < 1) return null;
    const height = Number(header.height);
    const tip = Number(await btc.call("getblockcount"));
    if (!Number.isSafeInteger(height) || height < 0 || !Number.isSafeInteger(tip) || tip < height) {
      invalid("invalid chain block height");
    }
    return { height, depth: tip - height };
  };

  const delegate = (space: string): Result<string> =>
    tryEffect("live delegate unavailable", async () => {
      const found = await queryLiveDelegate(space);
      if (!found) refuse("space has no live delegation", "unavailable");
      return found.outpoint;
    });

  const broadcast = (space: string, feeRate: number): Result<BroadcastAnswer> =>
    tryEffect("native broadcast unavailable", async () => {
      const response = await fetch(`${writeOrigin}/spaces/${encodeURIComponent(space)}/broadcast`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(600_000),
        headers: { ...SINGLE_USE, "Content-Type": "application/json" },
        body: JSON.stringify({ fee_rate: feeRate }),
      });
      const raw = await boundedResponseBody(response, 1024 * 1024);
      return { status: response.status, body: raw.toString("utf8") };
    });

  const capture = (batch: Batch): Result<CapturedTransaction | null> =>
    tryEffect("commitment capture unavailable", async () => {
      if (!batch.txid) return null;
      let rawHex: unknown;
      try {
        rawHex = await btc.call("getrawtransaction", batch.txid);
      } catch {
        return null;
      }
      if (typeof rawHex !== "string" || !/^[0-9a-f]+$/i.test(rawHex)) return null;
      const ancestors: [string, string][] = [];
      const seen = new Set<string>();
      const visit = async (txid: string): Promise<void> => {
        const decoded = asRecord(await btc.call("getrawtransaction", txid, true));
        const vin = Array.isArray(decoded.vin) ? decoded.vin : [];
        for (const input of vin) {
          const parent = typeof (input as any)?.txid === "string" ? String((input as any).txid) : "";
          if (!parent || seen.has(parent)) continue;
          seen.add(parent);
          let ptx: Record<string, unknown>;
          try {
            ptx = asRecord(await btc.call("getrawtransaction", parent, true));
          } catch {
            continue;
          }
          if (ptx.blockhash && Number(ptx.confirmations ?? 1) > 0) continue;
          await visit(parent);
          if (typeof ptx.hex === "string") ancestors.push([parent, ptx.hex.toLowerCase()]);
        }
      };
      await visit(batch.txid);
      return { txid: batch.txid, raw: rawHex.toLowerCase(), ancestors };
    });

  const height = (): Result<number> =>
    tryEffect("Core height unavailable", async (): Promise<number> => {
      const count = await btc.call("getblockcount");
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) invalid("invalid block count");
      return count;
    });

  const readback: PostsendReadbackPorts = {
    onchainCommitment: (space, root) =>
      tryEffect("spaced commitment readback unavailable", async () => (await queryOnchainCommitment(space, root)) as Json),
    liveDelegate: space =>
      tryEffect("spaced delegation readback unavailable", async () => (await queryLiveDelegate(space)) as unknown as Json),
    mempoolSpendWithRoot: (delegateOutpoint, root) =>
      tryEffect("Core mempool readback unavailable", async (): Promise<MempoolSpendReadback | null> => {
        const [dTxid, dVoutRaw] = delegateOutpoint.split(":");
        const dVout = Number(dVoutRaw);
        const mempool = await btc.call("getrawmempool");
        if (!Array.isArray(mempool)) invalid("invalid raw mempool response");
        for (const candidate of mempool) {
          if (typeof candidate !== "string") continue;
          const tx = asRecord(await btc.call("getrawtransaction", candidate, true));
          const vin = Array.isArray(tx.vin) ? tx.vin : [];
          if (vin.some((i: any) => i?.txid === dTxid && Number(i?.vout) === dVout)) {
            const vout = Array.isArray(tx.vout) ? tx.vout : [];
            const hasRoot = Boolean(root && carriesCommitmentRoot(vout as any, root));
            return { txid: candidate, location: hasRoot ? "mempool" : "mempool_spend_without_root" };
          }
        }
        return null;
      }),
    walletSpendWithRoot: (delegateOutpoint, root) =>
      tryEffect("spaced wallet readback unavailable", async (): Promise<readonly WalletSpendReadback[]> => {
        const [dTxid, dVoutRaw] = delegateOutpoint.split(":");
        const dVout = Number(dVoutRaw);
        const list = await spaced.call("walletlisttransactions", config.controller.operator_wallet, 50, 0);
        if (!Array.isArray(list)) invalid("invalid wallet transaction list");
        const found: WalletSpendReadback[] = [];
        for (const item of list) {
          const rec = asRecord(item);
          const txid = String(rec.txid ?? "");
          if (!hash(txid)) continue;
          const raw = asRecord(await btc.call("getrawtransaction", txid, true));
          const vin = Array.isArray(raw.vin) ? raw.vin : [];
          if (vin.some((i: any) => i?.txid === dTxid && Number(i?.vout) === dVout)) {
            const vout = Array.isArray(raw.vout) ? raw.vout : [];
            found.push({
              txid,
              blockHeight: typeof rec.block_height === "number" ? rec.block_height : null,
              rootSeen: Boolean(root && carriesCommitmentRoot(vout as any, root)),
              events: (rec.events ?? null) as Json,
            });
          }
        }
        return found;
      }),
    commitStatus: space =>
      tryEffect("subs commit status unavailable", async () => (await subsRead.get(`/spaces/${encodeURIComponent(space)}/commit/status`)) as Json),
  };

  const coreTip = (): Result<{ readonly height: number; readonly hash: string }> =>
    tryEffect("Core tip unavailable", async () => {
      const info = asRecord(await btc.call("getblockchaininfo"));
      if (typeof info.blocks !== "number" || !Number.isSafeInteger(info.blocks) || info.blocks < 0 || !hash(info.bestblockhash)) {
        invalid("invalid Core blockchaininfo");
      }
      return { height: info.blocks, hash: info.bestblockhash };
    });

  const spacedTip = (): Result<{ readonly hash: string }> =>
    tryEffect("spaced tip unavailable", async () => {
      const info = asRecord(await spaced.call("getserverinfo"));
      const tip = asRecord(info.tip);
      if (!hash(tip.hash)) invalid("invalid spaced serverinfo tip");
      return { hash: tip.hash };
    });

  const commitment: CommitmentChainPorts = {
    coreTip,
    spacedTip,
    transactionPosition: txid => tryEffect("transaction position unavailable", () => queryTxPosition(txid)),
    commitmentRoot: (space, root) =>
      tryEffect("spaced commitment root unavailable", async () => {
        const res = await queryOnchainCommitment(space, root);
        if (!res || res.state_root !== root || typeof res.block_height !== "number") return null;
        return { root, height: res.block_height };
      }),
    newestRootAnchor: () =>
      tryEffect("spaced root anchors unavailable", async () => {
        const anchors = await queryRootAnchors(spaced);
        if (!Array.isArray(anchors) || anchors.length === 0) return null;
        const first = asRecord(anchors[0]);
        const block = asRecord(first.block);
        return typeof block.height === "number" ? block.height : null;
      }),
  };

  const certificates: CertificatePorts = {
    anchors: () => tryEffect("spaced root anchors unavailable", async () => (await queryRootAnchors(spaced)) as unknown as Json),
    message: handle =>
      tryEffect("subs certificate message unavailable", async () => {
        const response = await fetch(`${readOrigin}/certs/${encodeURIComponent(handle)}/message`, {
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
          headers: SINGLE_USE,
        });
        if (!response.ok) throw Error(`subs certificate HTTP ${response.status}`);
        return new Uint8Array(await boundedResponseBody(response, 1024 * 1024));
      }),
    verify: (message, anchors) =>
      tryEffect("libveritas verifier execution failed", async (): Promise<CertificateVerifierResult> => {
        const outDir = nextArtifactDir(certsRoot, "cert");
        const { exitCode, parsed } = runVerifier(config.verifier, outDir, "certificate", message, anchors);
        return {
          exitCode,
          verified: parsed.verified,
          ...(Array.isArray(parsed.zones) ? { zones: parsed.zones as any } : {}),
          ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
        };
      }),
  };

  const publication: PublicationPorts = {
    publish: (space, labels) =>
      tryEffect("subs publish unavailable", async () => {
        await subs.post(`/spaces/${encodeURIComponent(space)}/publish`, { handles: [...labels] });
      }),
    status: (space, label) =>
      tryEffect("subs handle status unavailable", async () => {
        const row = asRecord(await subsRead.get(`/spaces/${encodeURIComponent(space)}/handles/${encodeURIComponent(label)}`));
        if (row.publish_status !== null && row.publish_status !== undefined && typeof row.publish_status !== "string") {
          invalid("invalid publish_status");
        }
        return { publish_status: (row.publish_status as string | null | undefined) ?? null };
      }),
  };

  const fulfillment: FulfillmentPorts = {
    lookup: handle =>
      tryEffect("relay lookup unavailable", async (): Promise<RelayLookupResult> => {
        const atIdx = handle.indexOf("@");
        if (atIdx <= 0) invalid("invalid handle for relay lookup");
        const space = handle.slice(atIdx);
        const anchors = (await queryRootAnchors(spaced)) as unknown as Json;
        const q = new URLSearchParams({ q: `${space},${handle}` }).toString();
        const response = await fetch(`${relayOrigin}/query?${q}`, {
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
          headers: SINGLE_USE,
        });
        if (!response.ok) throw Error(`relay HTTP ${response.status}`);
        const msg = new Uint8Array(await boundedResponseBody(response, 1024 * 1024));
        const outDir = nextArtifactDir(certsRoot, "relay");
        const { exitCode, parsed } = runVerifier(config.verifier, outDir, handle, msg, anchors);
        return {
          exitCode,
          verified: parsed.verified,
          proofHash: createHash("sha256").update(msg).digest("hex"),
          zones: Array.isArray(parsed.zones) ? (parsed.zones as any) : [],
        };
      }),
  };

  const supersession: SupersessionChainPorts = {
    coreTip,
    spacedTip,
    decodeRawTransaction: rawHex =>
      tryEffect("decodeRawTransaction unavailable", async () => (await btc.call("decoderawtransaction", rawHex)) as DecodedChainTransaction),
    getRawTransaction: txid =>
      tryEffect("getRawTransaction unavailable", async () => (await btc.call("getrawtransaction", txid, true)) as DecodedChainTransaction),
    getBlockHeader: blockHash =>
      tryEffect("getBlockHeader unavailable", async () => {
        const h = asRecord(await btc.call("getblockheader", blockHash));
        return { height: Number(h.height), confirmations: Number(h.confirmations) };
      }),
    getBlockHash: h =>
      tryEffect("getBlockHash unavailable", async () => String(await btc.call("getblockhash", h))),
    onchainCommitment: (space, root) =>
      tryEffect("onchainCommitment unavailable", async () => (await queryOnchainCommitment(space, root)) as Json),
  };

  const rebroadcast: RebroadcastPorts = {
    rawMempool: () =>
      tryEffect("getrawmempool unavailable", async () => {
        const list = await btc.call("getrawmempool");
        if (!Array.isArray(list)) invalid("invalid mempool list");
        return list.map(String);
      }),
    transactionPosition: txid => tryEffect("transactionPosition unavailable", () => queryTxPosition(txid)),
    sendRawTransaction: rawHex =>
      tryEffect("sendrawtransaction unavailable", async () => String(await btc.call("sendrawtransaction", rawHex))),
  };

  const cmdTimeoutMs = Math.min(120_000, Math.round((config.subs.command_timeout ?? 40) * 1000));
  const readyTimeoutMs = Math.min(120_000, Math.round((config.subs.ready_timeout ?? 120) * 1000));
  const controllerDbPath = resolve(config.controller.dir, "controller.db");
  const snapshotDirectory = resolve(config.controller.snapshot_dir ?? join(config.controller.journal_dir, "snapshots"));
  mkdirSync(snapshotDirectory, { recursive: true, mode: 0o700 });

  const checkpoint = recoveryBackend
    ? remoteCheckpoint({
        snapshotDirectory,
        subsDataDirectory: resolve(config.subs.data_dir),
        storeDatabase: resolve(config.store.db),
        controllerDatabase: controllerDbPath,
        subsUrl: readOrigin,
        stopCommand: config.subs.stop_command,
        startCommand: config.subs.start_command,
        backend: recoveryBackend,
        commandTimeoutMilliseconds: cmdTimeoutMs,
        readyTimeoutMilliseconds: readyTimeoutMs,
      })
    : localCheckpoint({
        snapshotDirectory,
        subsDataDirectory: resolve(config.subs.data_dir),
        storeDatabase: resolve(config.store.db),
        storeJournalDirectory: resolve(config.store.journal_dir),
        controllerDatabase: controllerDbPath,
        subsUrl: readOrigin,
        stopCommand: config.subs.stop_command,
        startCommand: config.subs.start_command,
        commandTimeoutMilliseconds: cmdTimeoutMs,
        readyTimeoutMilliseconds: readyTimeoutMs,
      });

  return {
    registry: {
      boundEntries: true,
      failing: (b, issuing) => httpRegistry.failing(b, issuing),
      lookup: b => httpRegistry.lookup(b),
      enter: b => httpRegistry.enter(b),
      arm: b => httpRegistry.arm(b),
      close: b => httpRegistry.close(b),
      order: (b, oid) => httpRegistry.order(b, oid),
      journalOk: (b, oid) => httpRegistry.journalOk(b, oid),
      certificateEvidence: b => httpRegistry.certificateEvidence(b),
      commitmentStatus: b => httpRegistry.commitmentStatus(b),
      acceptCertificate: (b, rev, oid, root, h, msg) => httpRegistry.acceptCertificate(b, rev, oid, root, h, msg),
      deliveryStatus: (b, oid) => httpRegistry.deliveryStatus(b, oid),
      fulfillOrder: (b, rev, oid, certHash, relayRoot, relayHeight, proofHash) =>
        httpRegistry.fulfillOrder(b, rev, oid, certHash, relayRoot, relayHeight, proofHash),
      reportCommitment: (b, expectedRev, obs) => httpRegistry.reportCommitment(b, expectedRev, obs),
      supersessionStatus: b => httpRegistry.supersessionStatus(b),
      acceptSupersession: (b, proof) => httpRegistry.acceptSupersession(b, proof),
    },
    delegate,
    broadcast,
    capture,
    height,
    release: writeNative.release,
    preparation: {
      registry: {
        converted: () => httpPreparationRegistry(config.store.url, config.store.operator_token_file).converted(),
        inspect: oid => httpPreparationRegistry(config.store.url, config.store.operator_token_file).inspect(oid),
        batchable: oid => httpPreparationRegistry(config.store.url, config.store.operator_token_file).batchable(oid),
        pending: oids => httpPreparationRegistry(config.store.url, config.store.operator_token_file).pending(oids),
      },
      native: {
        pipeline: space => readNative.pipeline(space),
        page: (space, page, filter) => readNative.page(space, page, filter),
        handle: (space, label) => readNative.handle(space, label),
        sync: () => writeNative.sync(),
        park: (space, labels, parked) => writeNative.park(space, labels, parked),
        commit: space => writeNative.commit(space),
        provePush: space => writeNative.provePush!(space),
      },
      chainRoot: space =>
        tryEffect("spaced chain root unavailable", async (): Promise<string | null> => {
          const res = await queryOnchainCommitment(space);
          if (!res || res.state_root === null || res.state_root === undefined) return null;
          if (!hash(res.state_root)) invalid("invalid spaced state_root");
          return res.state_root;
        }),
    },
    checkpoint,
    readback,
    commitment,
    certificates,
    fulfillment,
    publication,
    ...(config.subs.capabilities.attach_txid
      ? {
          attachTxid: (space: string, txid: string) =>
            tryEffect("subs attach-txid unavailable", async () => (await subs.post(`/spaces/${encodeURIComponent(space)}/commit/txid`, { txid })) as Json),
        }
      : {}),
    supersession,
    rebroadcast,
  };
}
