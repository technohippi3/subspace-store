import { HttpRpcPeer, mempoolEntry } from "./controller/chain-rpc.ts";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs, promisify } from "node:util";
import { Effect } from "effect";
import { proofHash } from "./application/reconciliation-records.ts";
import { GENESIS } from "./bitcoin/identity.ts";
import { SINGLE_USE } from "./http-client.ts";
import { canonicalHandle } from "./recipient.ts";
import { ControllerError } from "./controller/errors.ts";
import { checkHostConfig, ConfigError, RecoveryInventoryRegistry, type HostConfig } from "./controller/host.ts";
import { proofReadback } from "./controller/prover-http.ts";
import { buildHostControllerPorts } from "./controller/host-adapters.ts";
import { BoundController } from "./controller/issuance.ts";
import { FileControllerJournal, RemoteControllerJournal, type ControllerJournal } from "./controller/journal.ts";
import { listFilesWithPrefix, parseSnapshotNumber, RecoveryHostController, type SubsProcessControl } from "./controller/recovery-host.ts";
import { InstallationBusyError, ownConfiguredRunnerInstallation } from "./runtime/installation-fence.ts";
import { backendReference, RecoveryCommand } from "./storage/ssh-journal.ts";

export class NotConfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConfirmed";
  }
}

export class ControllerBusyError extends Error {
  constructor(message = "controller busy") {
    super(message);
    this.name = "ControllerBusy";
  }
}

export const RESTORE_REQUIRED = "the controller's database lacks journaled batches; run restore first";

export interface PublicPilotConfig {
  readonly version: 1;
  readonly space: string;
  readonly minimum_fee_rate_sat_vb: number;
  readonly maximum_fee_rate_sat_vb: number;
}

const PILOT_GENESIS: Record<"mainnet" | "regtest", string> = {
  mainnet: GENESIS.main,
  regtest: GENESIS.regtest,
};

const NAMES: Record<"regtest" | "mainnet", { bitcoind: string; spaced: string; subs: string; store: string }> = {
  regtest: { bitcoind: "regtest", spaced: "regtest", subs: "regtest", store: "regtest" },
  mainnet: { bitcoind: "main", spaced: "mainnet", subs: "mainnet", store: "main" },
};

function exactInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function publicConfig(config: unknown): PublicPilotConfig | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  const row = config as Record<string, unknown>;
  const raw = row.public_pilot;
  if (raw === undefined || raw === null) return null;
  if (typeof row.network !== "string" || !(row.network in PILOT_GENESIS) ||
      row.private_attended_test !== undefined && row.private_attended_test !== null ||
      !row.store || typeof row.store !== "object" || Array.isArray(row.store) ||
      (row.store as Record<string, unknown>).implementation !== "typescript" ||
      typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).sort().join(",") !== "maximum_fee_rate_sat_vb,minimum_fee_rate_sat_vb,space,version") {
    throw new ConfigError("public_pilot requires an explicit TypeScript network and separate exact configuration");
  }
  const pilot = raw as Record<string, unknown>;
  if (!exactInt(pilot.version) || pilot.version !== 1 ||
      typeof pilot.space !== "string" || !canonicalHandle("name@" + pilot.space) ||
      !exactInt(pilot.minimum_fee_rate_sat_vb) || !exactInt(pilot.maximum_fee_rate_sat_vb) ||
      pilot.minimum_fee_rate_sat_vb < 1 || pilot.minimum_fee_rate_sat_vb > pilot.maximum_fee_rate_sat_vb ||
      pilot.maximum_fee_rate_sat_vb > 100_000) {
    throw new ConfigError("public_pilot requires one canonical space and positive bounded issuance fee rates");
  }
  return {
    version: 1,
    space: pilot.space,
    minimum_fee_rate_sat_vb: pilot.minimum_fee_rate_sat_vb,
    maximum_fee_rate_sat_vb: pilot.maximum_fee_rate_sat_vb,
  };
}

export function pilotFeeRate(pilot: PublicPilotConfig, rate: unknown): number {
  if (!exactInt(rate) || rate < pilot.minimum_fee_rate_sat_vb || rate > pilot.maximum_fee_rate_sat_vb) {
    throw new NotConfirmedError("an explicit issuance fee rate within the public pilot bounds is required; nothing was sent");
  }
  return rate;
}

export interface RpcPeer {
  call(method: string, ...params: unknown[]): Promise<unknown> | unknown;
}

export interface SubsPeer {
  get(path: string): Promise<unknown> | unknown;
  post(path: string, body?: unknown): Promise<unknown> | unknown;
}

export interface RunnerStorePeer {
  readonly boundEntries?: boolean;
  readonly offlineRecovery?: boolean;
  readonly inventory?: unknown;
  readonly dbPath?: string;
  readonly db?: DatabaseSync;
  storeIdentity?(): Promise<string | null> | string | null;
  status(): Promise<Record<string, unknown>> | Record<string, unknown>;
  alerts?(): Promise<unknown[]> | unknown[];
  orders?(status: string): Promise<unknown[]> | unknown[];
  cancel?(oid: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  refund?(oid: string, kind: string, cause?: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  refundGroup?(gid: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  broadcast?(gid: string, txid?: string): Promise<unknown> | unknown;
  deliverCertificate?(oid: string, message: Uint8Array): Promise<unknown> | unknown;
  close?(): void;
}

export interface RunnerControllerPeer {
  readonly operatorWallet: string;
  readonly capabilities: { readonly attach_txid: boolean };
  readonly btc: RpcPeer;
  readonly spaced: RpcPeer;
  readonly subs: SubsPeer;
  readonly subsRead: SubsPeer;
  readonly snapshotDir?: string;
  readonly subsProcess?: SubsProcessControl;
  readonly recoveryBackend?: unknown;
  recoveryState?(): Promise<string | null> | string | null;
  restorePending?(): Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  recoveryReport?(): Promise<Record<string, unknown>> | Record<string, unknown>;
  markRecovered?(): Promise<void> | void;
  markSubsRestored?(snapshot: string): Promise<void> | void;
  subsStopped?(): Promise<boolean> | boolean;
  subsReady?(): Promise<boolean> | boolean;
  waitSubsReady?(): Promise<void> | void;
  listRemoteSnapshots?(): Promise<string[]> | string[];
  materializeRemoteSnapshot?(name: string, destination: string): Promise<{ snapshot?: unknown; kind?: unknown }> | { snapshot?: unknown; kind?: unknown };
  validateOfflineSnapshot?(snapDir: string, manifest?: unknown): Promise<void> | void;
  restoreFromJournal?(): Promise<unknown> | unknown;
  journalEntries?(): Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
  journalPosition?(): Promise<number> | number;
  journalDown?(): Promise<boolean> | boolean;
  batches?(): Promise<Record<string, unknown>[]> | Record<string, unknown>[];
  alerts?(): Promise<unknown[]> | unknown[];
  batch(bid: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  issue(bid: string, feeRate: number): Promise<string> | string;
  resume?(bid: string): Promise<string> | string;
  pauseMissingCommitmentBytes?(bid: string): Promise<void> | void;
  rebroadcastCommitment?(bid: string): Promise<string> | string;
  verifyCertificates?(bid: string): Promise<Record<string, Record<string, unknown>>> | Record<string, Record<string, unknown>>;
  watch?(bid: string): Promise<string> | string;
  tip?(): Promise<number> | number;
  certificateStatus?(bid: string): Promise<string> | string;
  readback?(bid: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  attachTxid?(bid: string): Promise<unknown> | unknown;
  abortPreparation?(bid: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  recordSupersession?(bid: string, conflictTxid: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  continuePreparation?(bid: string, space: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  prepare?(space: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  publish?(bid: string): Promise<Record<string, unknown>> | Record<string, unknown>;
  restore?(): Promise<Record<string, unknown>> | Record<string, unknown>;
  close?(): void;
}

export interface RunnerOptions {
  readonly ask?: ((prompt: string) => Promise<string> | string) | null;
  readonly network?: "regtest" | "mainnet";
  readonly publicPilot?: PublicPilotConfig | null;
  readonly recoveryOnly?: boolean;
}

async function confirmPrompt(
  what: string,
  expected: string,
  given: string | undefined | null,
  ask: RunnerOptions["ask"],
): Promise<void> {
  let answer = given ?? null;
  if (answer === null && ask) {
    answer = (await ask(`This sends a transaction. Type the ${what} to confirm: `)).trim();
  }
  if (answer !== expected) {
    throw new NotConfirmedError(`not confirmed: the ${what} ${expected} must be typed or given as --confirm; nothing was sent`);
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export class Runner {
  readonly store: RunnerStorePeer;
  readonly controller: RunnerControllerPeer;
  readonly ask: RunnerOptions["ask"];
  readonly network: "regtest" | "mainnet";
  readonly publicPilot: PublicPilotConfig | null;
  readonly recoveryOnly: boolean;
  private releaseFence: (() => void) | null = null;

  constructor(store: RunnerStorePeer, controller: RunnerControllerPeer, options: RunnerOptions = {}) {
    const network = options.network ?? "regtest";
    const recoveryOnly = options.recoveryOnly === true;
    const publicPilot = options.publicPilot ?? null;
    if (!(network in NAMES) || (recoveryOnly && !(store instanceof RecoveryInventoryRegistry))) {
      throw new NotConfirmedError("invalid runner network or offline recovery capability");
    }
    if (publicPilot && store.boundEntries !== true) {
      throw new NotConfirmedError("public pilot requires the TypeScript store");
    }
    if (network === "mainnet" && !publicPilot && !recoveryOnly) {
      throw new NotConfirmedError("mainnet requires the explicit public pilot configuration");
    }
    this.store = store;
    this.controller = controller;
    this.ask = options.ask ?? null;
    this.network = network;
    this.publicPilot = publicPilot;
    this.recoveryOnly = recoveryOnly;
  }

  attachFence(release: (() => void) | null): void {
    this.releaseFence = release;
  }

  close(): void {
    try {
      this.controller.close?.();
    } finally {
      try {
        this.store.close?.();
      } finally {
        const release = this.releaseFence;
        this.releaseFence = null;
        release?.();
      }
    }
  }

  private requireActive(): void {
    if (this.recoveryOnly) {
      throw new NotConfirmedError("offline recovery cannot prepare, sign or send transactions");
    }
  }

  private checkPilotSpace(space: unknown): void {
    if (this.publicPilot && (typeof space !== "string" || space.replace(/^@+/, "") !== this.publicPilot.space)) {
      throw new NotConfirmedError("batch space differs from the configured public pilot; nothing was sent");
    }
  }

  private checkFeeRate(rate: unknown): number {
    this.requireActive();
    if (this.publicPilot) return pilotFeeRate(this.publicPilot, rate);
    return rate === undefined || rate === null ? 1 : (exactInt(rate) && rate >= 1 ? rate : (() => {
      throw new NotConfirmedError("an explicit positive integer issuance fee rate is required; nothing was sent");
    })());
  }

  private async onBestChain(blockHash: unknown): Promise<boolean> {
    if (typeof blockHash !== "string" || !blockHash) return false;
    try {
      const header = asObject(await this.controller.btc.call("getblockheader", blockHash));
      return typeof header.confirmations === "number" && header.confirmations >= 1;
    } catch {
      return false;
    }
  }

  private async checkSubsChain(
    who: string,
    client: SubsPeer,
    want: string,
    currentTip: Record<string, unknown>,
    problems: string[],
  ): Promise<unknown> {
    const info = asObject(await client.get("/rpc/endpoints"));
    const spWrapper = asObject(await client.post("/rpc/spaced", { method: "getserverinfo", params: [] }));
    const sp = asObject(spWrapper.result);
    if (sp.network !== want) {
      problems.push(`${who}'s spaced is on ${JSON.stringify(sp.network)}, not ${JSON.stringify(want)}`);
    }
    const tipObj = asObject(sp.tip);
    const tip = tipObj.hash;
    if (!tip || !(await this.onBestChain(tip))) {
      problems.push(`${who}'s spaced tip isn't on the controller's bitcoind best chain`);
    }
    if (info.wallet !== this.controller.operatorWallet) {
      problems.push(`${who} uses wallet ${JSON.stringify(info.wallet)}, not the configured ${JSON.stringify(this.controller.operatorWallet)}`);
    }
    if (this.publicPilot && (tip !== currentTip.bestblockhash || tipObj.height !== currentTip.blocks)) {
      problems.push(`${who} is not at the current Core tip`);
    }
    return sp.network;
  }

  private async qualifyPublicPilot(
    status: Record<string, unknown>,
    btc: Record<string, unknown>,
    spaced: Record<string, unknown>,
  ): Promise<void> {
    const pilot = this.publicPilot!;
    const identity = asObject(status.installation_identity);
    const expectedStoreNet = this.network === "mainnet" ? "main" : "regtest";
    const genesis0 = await this.controller.btc.call("getblockhash", 0);
    if (identity.network !== expectedStoreNet ||
        identity.genesis !== PILOT_GENESIS[this.network] ||
        typeof identity.wallet !== "string" || !identity.wallet ||
        typeof identity.descriptorHash !== "string" || !/^[0-9a-f]{64}$/.test(identity.descriptorHash) ||
        genesis0 !== PILOT_GENESIS[this.network]) {
      throw new ConfigError("public pilot installation identity differs");
    }
    const indexInfo = asObject(await this.controller.btc.call("getindexinfo", "txindex"));
    const txindex = asObject(indexInfo.txindex);
    const netInfo = asObject(await this.controller.btc.call("getnetworkinfo"));
    const mempoolInfo = asObject(await this.controller.btc.call("getmempoolinfo"));
    if (netInfo.version !== 310200 || btc.initialblockdownload !== false ||
        btc.headers !== btc.blocks || txindex.synced !== true ||
        txindex.best_block_height !== btc.blocks || mempoolInfo.loaded !== true) {
      throw new ConfigError("public pilot requires ready Core 31.2 and a current transaction index");
    }
    const tip = btc.bestblockhash, height = btc.blocks;
    const spacedTip = asObject(spaced.tip);
    const storeChain = asObject(status.chain);
    if (!tip || spacedTip.hash !== tip || spacedTip.height !== height ||
        storeChain.best_block_hash !== tip || storeChain.blocks !== height) {
      throw new ConfigError("public pilot peers must share the current Core tip");
    }
    const wallet = asObject(await this.controller.spaced.call("walletgetinfo", this.controller.operatorWallet));
    if (wallet.tip !== height || (wallet.scanning ?? false) !== false) {
      throw new ConfigError("public pilot operator wallet is not scanned to the current tip");
    }
    const seller = asObject(status.seller);
    const spaces = Array.isArray(seller.spaces) ? seller.spaces.map(asObject) : [];
    if (seller.explicit_limits !== true || status.production_ready !== true ||
        spaces.length !== 1 || spaces[0]!.space !== pilot.space) {
      throw new ConfigError("public pilot requires explicit installation limits and exactly its configured space");
    }
  }

  async networks(subs = true): Promise<{ ok: boolean; problems: string[]; seen?: Record<string, unknown> }> {
    const want = NAMES[this.network];
    const problems: string[] = [];
    let btc: Record<string, unknown>;
    let sp: Record<string, unknown>;
    let store: Record<string, unknown>;
    const seen: Record<string, unknown> = {};
    try {
      btc = asObject(await this.controller.btc.call("getblockchaininfo"));
      sp = asObject(await this.controller.spaced.call("getserverinfo"));
      const status = asObject(await this.store.status());
      store = asObject(status.chain);
      if (this.publicPilot) {
        await this.qualifyPublicPilot(status, btc, sp);
      } else if (this.network === "mainnet") {
        const indexInfo = asObject(await this.controller.btc.call("getindexinfo", "txindex"));
        const txindex = asObject(indexInfo.txindex);
        if (txindex.synced !== true) throw new ConfigError("mainnet requires synced txindex");
      }
      seen.bitcoind = btc.chain;
      seen.spaced = sp.network;
      seen.store = store.network;
      if (subs) {
        seen["subs (writes)"] = await this.checkSubsChain("subs (writes)", this.controller.subs, want.subs, btc, problems);
        seen["subs (reads)"] = await this.checkSubsChain("subs (reads)", this.controller.subsRead, want.subs, btc, problems);
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, problems: [`a component didn't answer: ${name}: ${message}`] };
    }
    for (const who of ["bitcoind", "spaced", "store"] as const) {
      if (seen[who] !== want[who]) {
        problems.push(`${who} is on ${JSON.stringify(seen[who])}, not ${JSON.stringify(want[who])}`);
      }
    }
    const spTip = asObject(sp.tip).hash;
    if (!spTip || !(await this.onBestChain(spTip))) {
      problems.push("spaced's tip isn't on the controller's bitcoind best chain");
    }
    const storeBest = store.best_block_hash;
    if (!storeBest || !(await this.onBestChain(storeBest))) {
      problems.push("the store's node best block isn't on the controller's bitcoind best chain");
    }
    if (this.publicPilot) {
      try {
        const again = asObject(await this.controller.btc.call("getblockchaininfo"));
        if (again.bestblockhash !== btc.bestblockhash || again.blocks !== btc.blocks) {
          problems.push("Core tip changed during public pilot readiness");
        }
        const spAgain = asObject(await this.controller.spaced.call("getserverinfo"));
        if (asObject(spAgain.tip).hash !== btc.bestblockhash) {
          problems.push("Spaces tip changed during public pilot readiness");
        }
      } catch {
        problems.push("public pilot readiness could not be refreshed");
      }
    }
    return { ok: problems.length === 0, problems, seen };
  }

  async requireNetworks(subs = true): Promise<void> {
    const result = await this.networks(subs);
    if (!result.ok) {
      throw new NotConfirmedError(`network check failed, nothing was done: ${result.problems.join("; ")}`);
    }
  }

  async requireRecovered(): Promise<void> {
    const state = (await this.controller.recoveryState?.()) ?? null;
    if (state === null) return;
    if (state !== "reconciling") {
      throw new NotConfirmedError(`${RESTORE_REQUIRED}, nothing was sent`);
    }
    const report = await this.recovery();
    if (!report.ready) {
      const waiting = Array.isArray(report.waiting) ? report.waiting.join("; ") : "recovery incomplete";
      throw new NotConfirmedError(`a restore isn't reconciled yet, nothing was sent: ${waiting}`);
    }
  }

  private async readStoreIdentity(): Promise<string | null> {
    if (this.store.storeIdentity) return await this.store.storeIdentity();
    if (this.store.db) {
      const row = this.store.db.prepare("select store from store_meta where id=1").get() as { store?: unknown } | undefined;
      return typeof row?.store === "string" ? row.store : null;
    }
    if (this.store.dbPath && existsSync(this.store.dbPath)) {
      const db = new DatabaseSync(this.store.dbPath, { readOnly: true });
      try {
        const row = db.prepare("select store from store_meta where id=1").get() as { store?: unknown } | undefined;
        return typeof row?.store === "string" ? row.store : null;
      } finally {
        db.close();
      }
    }
    return null;
  }

  async recovery(): Promise<Record<string, unknown>> {
    if (this.store instanceof RecoveryInventoryRegistry || this.store.offlineRecovery === true) {
      return {
        ready: false,
        waiting: ["store completion required"],
        paused: [],
        state: (await this.controller.recoveryState?.()) ?? null,
      };
    }
    const rawReport = { ...(await this.controller.recoveryReport?.()) };
    const waiting = Array.isArray(rawReport.waiting) ? [...rawReport.waiting.map(String)] : [];
    const paused = Array.isArray(rawReport.paused) ? [...rawReport.paused.map(String)] : [];
    let recState: string | null = null;
    let recStateUnavailable = false;
    try {
      recState = (await this.controller.recoveryState?.()) ?? null;
    } catch {
      recStateUnavailable = true;
    }
    const report: Record<string, unknown> = {
      ...rawReport,
      waiting,
      paused,
      state: recState,
    };

    if (this.store.boundEntries === true) {
      const status = asObject(await this.store.status());
      const marker = asObject(status.application_recovery);
      const isDown = recStateUnavailable || ((await this.controller.journalDown?.()) ?? false);
      let valid = false;
      if (marker.version === 2 && marker.required === false && Boolean(status.chain) && !isDown) {
        const position = marker.controllerSequence;
        const history = (await this.controller.journalEntries?.()) ?? [];
        if (exactInt(position) && position >= 1 && position <= history.length) {
          const proof = asObject(history[position - 1]);
          const statement = asObject(proof.statement);
          const identity = await this.readStoreIdentity();
          valid =
            proof.kind === "store_reconciliation" &&
            typeof marker.proofHash === "string" &&
            proof.proofHash === marker.proofHash &&
            marker.proofHash === proofHash(statement) &&
            identity !== null &&
            statement.store === identity &&
            statement.sourceSequence === marker.sourceSequence;
        }
      }
      report.store_reconciled = valid;
      if (!valid) {
        report.ready = false;
        waiting.push("store/controller recovery completion is not acknowledged");
      }
      if (report.ready && (await this.controller.restorePending?.())) {
        await this.controller.markRecovered?.();
      }
      return report;
    }

    const status = asObject(await this.store.status());
    const startup = asObject(status.startup);
    const hasStartup = Object.keys(startup).length > 0;
    report.refunds = {
      reconciled_at_store_start: hasStartup,
      rebroadcast_at_store_start: startup.rebroadcast,
    };
    if (!hasStartup) {
      report.ready = false;
      waiting.push("the store hasn't reconciled its refund attempts");
    }
    if (report.ready && (await this.controller.restorePending?.())) {
      await this.controller.markRecovered?.();
    }
    return report;
  }

  async status(): Promise<Record<string, unknown>> {
    const rawBatches = (await this.controller.batches?.()) ?? [];
    const batches = rawBatches.map(b => ({
      bid: b.bid, space: b.space, members: b.members, state: b.state, txid: b.txid, mined_height: b.mined_height,
    }));
    const recState = (await this.controller.recoveryState?.()) ?? null;
    const statuses = ["requested", "quoted", "converted", "issuing", "ready", "fulfilled", "cancelled", "refund_due"];
    const orders: Record<string, unknown> = {};
    for (const s of statuses) orders[s] = (await this.store.orders?.(s)) ?? [];
    return {
      networks: await this.networks(),
      store: await this.store.status(),
      alerts: (await this.store.alerts?.()) ?? [],
      controller_alerts: (await this.controller.alerts?.()) ?? [],
      subs_capabilities: this.controller.capabilities,
      orders,
      batches,
      recovery: recState ? await this.recovery() : null,
      ...(recState === null && batches.some(b => typeof b.state === "string" && ["frozen", "staged", "committed_local", "proved"].includes(b.state)) &&
          this.controller.recoveryReport ? { preparation: await this.controller.recoveryReport() } : {}),
    };
  }

  async issue(bid: string, feeRate?: unknown, confirm?: string | null): Promise<Record<string, unknown>> {
    const rate = this.checkFeeRate(feeRate);
    if (this.network === "mainnet") await this.requireNetworks();
    this.requireActive();
    await this.requireRecovered();
    const b = await this.controller.batch(bid);
    this.checkPilotSpace(b.space ?? "@space");
    if (b.state !== "checkpointed") {
      throw new NotConfirmedError(`${bid} is ${String(b.state)}, not checkpointed; nothing was sent`);
    }
    await confirmPrompt("batch id", bid, confirm, this.ask);
    const went = await this.controller.issue(bid, rate);
    const after = await this.controller.batch(went || bid);
    return { bid: after.bid, state: after.state, txid: after.txid, rebuilt_from: went && went !== bid ? bid : null };
  }

  async resume(bid: string, confirm?: string | null): Promise<Record<string, unknown>> {
    this.requireActive();
    await this.requireRecovered();
    const b = await this.controller.batch(bid);
    this.checkPilotSpace(b.space ?? "@space");
    const release = this.store.boundEntries === true &&
      ["releasing", "rebuilding", "rebuilt"].includes(String(b.state)) &&
      b.release_failed !== null && b.release_failed !== undefined;
    if (this.publicPilot && !release) {
      this.checkFeeRate(b.fee_rate);
    }
    if (this.network === "mainnet") await this.requireNetworks();
    if (!release && (b.state !== "issuing" || Boolean(b.attempted))) {
      throw new NotConfirmedError(
        `${bid} is ${String(b.state)}${b.attempted ? ", and its broadcast was attempted" : ""}; only a batch issuing and never sent resumes; nothing was sent`,
      );
    }
    await confirmPrompt("batch id", bid, confirm, this.ask);
    if (!this.controller.resume) throw new NotConfirmedError("controller resume unavailable; nothing was sent");
    const went = await this.controller.resume(bid);
    const after = await this.controller.batch(went || bid);
    return { bid: after.bid, state: after.state, txid: after.txid, rebuilt_from: went && went !== bid ? bid : null };
  }

  async rebroadcast(bid: string, confirm?: string | null): Promise<Record<string, unknown>> {
    this.requireActive();
    const b = await this.controller.batch(bid);
    this.checkPilotSpace(b.space ?? "@space");
    if (this.publicPilot) {
      this.checkFeeRate(b.fee_rate);
    }
    if (this.network === "mainnet") await this.requireNetworks();
    if ((b.state === "broadcast" || b.state === "broadcast_uncertain") && !b.txid) {
      await this.controller.pauseMissingCommitmentBytes?.(bid);
    }
    if ((b.state !== "broadcast" && b.state !== "broadcast_uncertain") || !b.txid) {
      throw new NotConfirmedError(`${bid} is ${String(b.state)} with no known txid; nothing to rebroadcast, nothing was sent`);
    }
    await confirmPrompt("batch id", bid, confirm, this.ask);
    if (!this.controller.rebroadcastCommitment) throw new NotConfirmedError("controller rebroadcast unavailable; nothing was sent");
    const txid = await this.controller.rebroadcastCommitment(bid);
    const inPool = await mempoolEntry(this.controller.btc, txid);
    const after = await this.controller.batch(bid);
    const parsedAncestors = typeof after.ancestors === "string" && after.ancestors ? JSON.parse(after.ancestors) as [string, string][] : [];
    const ancestors = [];
    for (const [ancestor] of parsedAncestors) {
      ancestors.push({ txid: ancestor, in_mempool: await mempoolEntry(this.controller.btc, ancestor) });
    }
    return {
      bid,
      txid,
      in_mempool: inPool,
      ancestors,
    };
  }

  async broadcastRefund(gid: string, confirm?: string | null, txid?: string | null): Promise<unknown> {
    this.requireActive();
    if (this.network === "mainnet") await this.requireNetworks();
    await confirmPrompt("refund group id", gid, confirm, this.ask);
    if (this.store.boundEntries === true) {
      if (!txid) {
        throw new NotConfirmedError("TypeScript refund requires --txid from the reviewed receipt; nothing was sent");
      }
      if (!this.store.broadcast) throw new NotConfirmedError("store refund broadcast unavailable; nothing was sent");
      return await this.store.broadcast(gid, txid);
    }
    if (txid) {
      throw new NotConfirmedError("explicit refund transaction requires the TypeScript store; nothing was sent");
    }
    if (!this.store.broadcast) throw new NotConfirmedError("store refund broadcast unavailable; nothing was sent");
    return await this.store.broadcast(gid);
  }

  async continuePreparation(bid: string, confirm: string): Promise<Record<string, unknown>> {
    this.requireActive();
    if (!/^b[1-9][0-9]*$/.test(bid) || bid !== confirm)
      throw new NotConfirmedError("continue requires the exact batch ID as confirmation");
    if (this.publicPilot || this.network === "mainnet") await this.requireNetworks();
    await this.requireRecovered();
    const batch = await this.controller.batch(bid);
    if (batch.bid !== bid || typeof batch.space !== "string" ||
        !["frozen", "staged", "committed_local", "proved", "checkpointed"].includes(String(batch.state)))
      throw new NotConfirmedError("batch is not in preparation");
    this.checkPilotSpace(batch.space);
    if (!this.controller.continuePreparation) throw new NotConfirmedError("controller continuation unavailable");
    return await this.controller.continuePreparation(bid, batch.space);
  }

  async prepare(space: string): Promise<Record<string, unknown>> {
    this.requireActive();
    this.checkPilotSpace(space);
    if (this.publicPilot) await this.requireNetworks();
    await this.requireRecovered();
    if (!this.controller.prepare) throw new NotConfirmedError("controller prepare unavailable");
    return await this.controller.prepare(space);
  }

  async refund(oid: string, kind = "cancellation", cause?: string | null): Promise<Record<string, unknown>> {
    this.requireActive();
    if (this.publicPilot) await this.requireNetworks();
    if (this.store.boundEntries === true) {
      if ((kind !== "cancellation" && kind !== "excess") || (cause !== "buyer" && cause !== "merchant")) {
        throw new NotConfirmedError("TypeScript refund requires --cause buyer or merchant; nothing was sent");
      }
      if (!this.store.refund) throw new NotConfirmedError("store refund unavailable");
      return { ...(await this.store.refund(oid, kind, cause)), oid };
    }
    if (kind !== "cancellation" || cause) {
      throw new NotConfirmedError("refund kind/cause options require the TypeScript store; nothing was sent");
    }
    if (!this.store.refund) throw new NotConfirmedError("store refund unavailable");
    return { ...(await this.store.refund(oid, "cancellation")), oid };
  }

  async cancel(oid: string): Promise<Record<string, unknown>> {
    this.requireActive();
    if (!this.store.cancel) throw new NotConfirmedError("store cancel unavailable");
    return { ...(await this.store.cancel(oid)), oid };
  }

  async publish(bid: string): Promise<Record<string, unknown>> {
    this.requireActive();
    if (!this.controller.publish) throw new NotConfirmedError(`publish ${bid} requires configured publisher`);
    return await this.controller.publish(bid);
  }

  async certify(bid: string): Promise<Record<string, unknown>> {
    this.requireActive();
    const b = await this.controller.batch(bid);
    try { await this.controller.subs.post("/registry/notify", { space: b.space, root: b.root }); } catch { /* verification decides */ }
    if (!this.controller.verifyCertificates) throw new NotConfirmedError("certificate verification unavailable");
    const results = await this.controller.verifyCertificates(bid);
    const out: Record<string, unknown> = {};
    for (const [oid, res] of Object.entries(results).sort(([l], [r]) => l.localeCompare(r))) {
      let delivered = false;
      if (res.ok) {
        if (this.store.boundEntries === true) delivered = Boolean(res.stored);
        else if (this.store.deliverCertificate && typeof res.artifacts === "string" && typeof res.handle === "string") {
          const msg = readFileSync(resolve(res.artifacts, `${res.handle}.message.bin`));
          await this.store.deliverCertificate(oid, msg);
          delivered = true;
        }
      }
      out[oid] = { handle: res.handle, verified: Boolean(res.ok), checks: res.checks, delivered };
    }
    return { bid, members: out };
  }

  async watch(bid: string): Promise<Record<string, unknown>> {
    if (!this.controller.watch) throw new NotConfirmedError("controller watch unavailable");
    const state = await this.controller.watch(bid);
    const b = await this.controller.batch(bid);
    const tip = (await this.controller.tip?.()) ?? 0;
    const minedHeight = typeof b.mined_height === "number" ? b.mined_height : null;
    return {
      bid,
      state,
      txid: b.txid,
      depth: minedHeight !== null ? tip - minedHeight : null,
      certificate_status: (await this.controller.certificateStatus?.(bid)) ?? null,
    };
  }

  async readback(bid: string): Promise<Record<string, unknown>> {
    if (!this.controller.readback) throw new NotConfirmedError("controller readback unavailable");
    const rb = await this.controller.readback(bid);
    const ev = asObject(rb.evidence);
    const b = await this.controller.batch(bid);
    return {
      bid,
      adopted: Boolean(rb.adopted),
      txid: rb.txid ?? null,
      reason: rb.reason ?? null,
      state: b.state,
      evidence: { getcommitment: ev.getcommitment ?? ev.commitment ?? null, mempool: ev.mempool ?? null, wallet: ev.wallet ?? null },
    };
  }

  async attachTxid(bid: string): Promise<Record<string, unknown>> {
    if (!this.controller.attachTxid) throw new NotConfirmedError("controller attach-txid unavailable");
    const answer = await this.controller.attachTxid(bid);
    const b = await this.controller.batch(bid);
    return { bid, txid: b.txid, answer };
  }

  async abortPreparation(bid: string): Promise<Record<string, unknown>> {
    this.requireActive();
    if (!this.controller.abortPreparation) throw new NotConfirmedError("controller abort-preparation unavailable");
    const b = await this.controller.abortPreparation(bid);
    return { bid, state: b.state, aborted: true };
  }

  async supersede(bid: string, conflictTxid: string, confirm?: string | null): Promise<Record<string, unknown>> {
    this.requireActive();
    if (this.store.boundEntries !== true) {
      throw new NotConfirmedError("supersession acknowledgment requires the TypeScript store");
    }
    let given = confirm ?? null;
    if (given === null && this.ask) {
      given = (await this.ask(`Acknowledge existing conflict ${conflictTxid}. Type batch id ${bid}: `)).trim();
    }
    if (given !== bid) {
      throw new NotConfirmedError("supersession needs the exact batch confirmation; nothing released or sent");
    }
    if (!this.controller.recordSupersession) throw new NotConfirmedError("controller supersession unavailable");
    return await this.controller.recordSupersession(bid, conflictTxid);
  }

  async restore(): Promise<Record<string, unknown>> {
    if (this.controller.restore) {
      return await this.controller.restore();
    }
    const c = this.controller;
    const state = (await c.recoveryState?.()) ?? null;
    if (state === null) {
      const existing = (await c.batches?.()) ?? [];
      if (existing.length > 0) {
        throw new NotConfirmedError("the controller's database already holds every journaled batch; a restore never overwrites, nothing was done");
      }
      throw new NotConfirmedError("the controller's journal holds no batches: nothing to restore, nothing was done");
    }
    const pending = asObject(await c.restorePending?.());
    const pendingSnap = typeof pending.snapshot === "string" && pending.snapshot ? pending.snapshot : null;
    const snapshotDir = c.snapshotDir;
    if (!snapshotDir) throw new NotConfirmedError("controller snapshot directory unavailable");

    let snapshots: string[];
    if (c.recoveryBackend) {
      if (!c.listRemoteSnapshots || !c.materializeRemoteSnapshot) {
        throw new NotConfirmedError("remote recovery backend materialization unavailable");
      }
      let names = (await c.listRemoteSnapshots()).filter(name => parseSnapshotNumber(name) >= 0);
      if (pendingSnap) names = names.filter(name => name === pendingSnap);
      if (!names.length) throw new NotConfirmedError("no acknowledged coordinated snapshot; nothing was done");
      const chosen = names.reduce((a, b) => parseSnapshotNumber(a) >= parseSnapshotNumber(b) ? a : b);
      mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
      const stageRoot = mkdtempSync(join(snapshotDir, "restore-"));
      const snapPath = join(stageRoot, chosen);
      const res = await c.materializeRemoteSnapshot(chosen, snapPath);
      if (res.snapshot !== chosen || res.kind !== "checkpoint") {
        throw new NotConfirmedError("remote coordinated snapshot identity differs");
      }
      snapshots = [snapPath];
    } else {
      const entries = existsSync(snapshotDir) ? readdirSync(snapshotDir) : [];
      snapshots = entries
        .filter(name => parseSnapshotNumber(name) >= 0 && existsSync(join(snapshotDir, name, "manifest.json")))
        .sort((a, b) => parseSnapshotNumber(a) - parseSnapshotNumber(b))
        .map(name => join(snapshotDir, name));
      if (pendingSnap) snapshots = snapshots.filter(p => basename(p) === pendingSnap);
    }

    if (!snapshots.length) {
      throw new NotConfirmedError(
        `no coordinated snapshot in ${snapshotDir}${pendingSnap ? ` named ${pendingSnap}` : ""}; nothing was done`,
      );
    }
    const snap = snapshots[snapshots.length - 1]!;
    const snapName = basename(snap);
    const manifest = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8")) as { files?: Record<string, string> };
    if (this.store instanceof RecoveryInventoryRegistry || this.store.offlineRecovery === true) {
      await c.validateOfflineSnapshot?.(snap, manifest);
    }
    const rawFiles = manifest.files && typeof manifest.files === "object" && !Array.isArray(manifest.files) ? manifest.files : {};
    const files: Record<string, string> = {};
    for (const [rel, digest] of Object.entries(rawFiles)) {
      if (rel.startsWith("subs/")) files[rel] = digest;
    }
    const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
    const bad: string[] = [];
    for (const [rel, digest] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
      const full = join(snap, rel);
      if (!existsSync(full) || sha256(readFileSync(full)) !== digest) bad.push(rel);
    }
    const actualSubs = listFilesWithPrefix(join(snap, "subs"), "subs/");
    for (const rel of [...actualSubs].sort()) {
      if (!(rel in files)) bad.push(rel);
    }
    if (Object.keys(files).length === 0 || bad.length > 0) {
      throw new NotConfirmedError(
        `snapshot ${snapName} doesn't match its manifest (${bad.length ? JSON.stringify(bad) : "no subs files"}); nothing was copied`,
      );
    }

    if (!c.subsProcess) throw new NotConfirmedError("subs process control unavailable");
    const dataDir = c.subsProcess.dataDir;
    let copied = false;
    if (!pending.subs_at) {
      const held = listFilesWithPrefix(dataDir, "subs/");
      const exact =
        held.size === Object.keys(files).length &&
        Object.entries(files).every(([rel, d]) => held.has(rel) && sha256(readFileSync(join(dataDir, rel.slice("subs/".length)))) === d);
      if (held.size > 0 && !exact) {
        throw new NotConfirmedError(`subs' data directory ${dataDir} isn't empty; a restore never overwrites, nothing was done`);
      }
      await this.requireNetworks(false);
      await c.subsProcess.stop();
      if (!(await c.subsStopped?.())) {
        throw new NotConfirmedError("subs answers or its shutdown isn't established; nothing was copied");
      }
      if (!exact) {
        mkdirSync(dirname(dataDir), { recursive: true, mode: 0o700 });
        const stage = mkdtempSync(join(dirname(dataDir), `${basename(dataDir)}.restoring-`));
        for (const rel of Object.keys(files)) {
          const subRel = rel.slice("subs/".length);
          const dest = join(stage, subRel);
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          cpSync(join(snap, rel), dest);
        }
        renameSync(stage, dataDir);
        copied = true;
      }
      await c.markSubsRestored?.(snapName);
      await c.subsProcess.start();
      await c.waitSubsReady?.();
    } else {
      await this.requireNetworks(false);
      if (!(await c.subsReady?.())) {
        await c.subsProcess.start();
        await c.waitSubsReady?.();
      }
    }
    await this.requireNetworks(true);
    const resumed = asObject(await c.restorePending?.());
    const log = await c.restoreFromJournal?.();
    const journalPos = (await c.journalPosition?.()) ?? 0;
    const allBatches = (await c.batches?.()) ?? [];
    return {
      snapshot: snapName,
      subs_files_checked: Object.keys(files).length,
      subs_copied: copied,
      resumed_from: state,
      replayed: !resumed.replayed_at,
      controller_journal_entries: journalPos,
      batches: allBatches.length,
      log,
      recovery: await this.recovery(),
    };
  }
}

class HttpSubsPeer implements SubsPeer {
  private readonly origin: string;
  constructor(origin: string) {
    this.origin = origin.replace(/\/+$/, "");
  }
  async get(path: string): Promise<unknown> {
    const response = await fetch(this.origin + path, { redirect: "error", signal: AbortSignal.timeout(30_000), headers: SINGLE_USE });
    if (!response.ok) throw Error(`subs HTTP ${response.status}`);
    return JSON.parse(await response.text()) as unknown;
  }
  async post(path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(this.origin + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { ...SINGLE_USE, "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    if (!response.ok) throw Error(`subs HTTP ${response.status}`);
    const text = await response.text();
    return text ? JSON.parse(text) as unknown : {};
  }
}

class HttpStorePeer implements RunnerStorePeer {
  readonly boundEntries: boolean;
  readonly dbPath: string;
  private readonly origin: string;
  private readonly tokenFile: string;
  constructor(origin: string, tokenFile: string, boundEntries: boolean, dbPath: string) {
    this.origin = origin.replace(/\/+$/, "");
    this.tokenFile = tokenFile;
    this.boundEntries = boundEntries;
    this.dbPath = dbPath;
  }
  private headers(): Record<string, string> {
    const token = readFileSync(this.tokenFile, "utf8").trim();
    return { ...SINGLE_USE, Authorization: `Bearer ${token}` };
  }
  async status(): Promise<Record<string, unknown>> {
    const response = await fetch(this.origin + "/operator/status", {
      redirect: "error", signal: AbortSignal.timeout(15_000), headers: this.headers(),
    });
    if (!response.ok) throw Error(`store status HTTP ${response.status}`);
    return asObject(await response.json());
  }
  async alerts(): Promise<unknown[]> {
    const response = await fetch(this.origin + "/operator/alerts", {
      redirect: "error", signal: AbortSignal.timeout(15_000), headers: this.headers(),
    });
    if (!response.ok) throw Error(`store alerts HTTP ${response.status}`);
    const row = asObject(await response.json());
    return Array.isArray(row.alerts) ? row.alerts : [];
  }
  async orders(status: string): Promise<unknown[]> {
    const response = await fetch(`${this.origin}/operator/orders?status=${encodeURIComponent(status)}`, {
      redirect: "error", signal: AbortSignal.timeout(15_000), headers: this.headers(),
    });
    if (!response.ok) throw Error(`store orders HTTP ${response.status}`);
    const row = asObject(await response.json());
    return Array.isArray(row.orders) ? row.orders : [];
  }
  async refundGroup(gid: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.origin}/operator/refunds/${encodeURIComponent(gid)}`, {
      redirect: "error", signal: AbortSignal.timeout(15_000), headers: this.headers(),
    });
    if (!response.ok) throw Error(`store refund inspection HTTP ${response.status}`);
    return asObject(await response.json());
  }
  async refund(oid: string, kind: string, cause?: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.origin}/operator/orders/${encodeURIComponent(oid)}/refunds`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(cause ? { kind, cause } : { kind }),
    });
    const text = await response.text();
    if (!response.ok) {
      let msg = `store refund HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string") msg = parsed.error;
      } catch { /* ignore */ }
      throw new NotConfirmedError(msg);
    }
    return asObject(JSON.parse(text));
  }
  async broadcast(gid: string, txid?: string): Promise<unknown> {
    const response = await fetch(`${this.origin}/operator/refunds/${encodeURIComponent(gid)}/broadcast`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(txid ? { txid, confirm: gid } : {}),
    });
    const text = await response.text();
    if (!response.ok) {
      let msg = `store refund broadcast HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string") msg = parsed.error;
      } catch { /* ignore */ }
      throw new NotConfirmedError(msg);
    }
    return JSON.parse(text) as unknown;
  }
}

const execFileAsync = promisify(execFile);

function mapControllerError(error: unknown): never {
  if (error instanceof ControllerError) {
    if (error.message.includes("controller busy")) {
      throw new ControllerBusyError(error.message);
    }
    throw new NotConfirmedError(error.message);
  }
  throw error;
}

function createLazyHostController(checked: HostConfig, store: RunnerStorePeer): RunnerControllerPeer {
  const writeUrl = checked.subs.write_url ?? checked.subs.url;
  const btc = new HttpRpcPeer(checked.bitcoind.url, checked.bitcoind.cookie_file);
  const spaced = new HttpRpcPeer(checked.spaced.url, checked.spaced.cookie_file);
  const subs = new HttpSubsPeer(writeUrl);
  const subsRead = new HttpSubsPeer(checked.subs.url);
  const snapshotDir = resolve(checked.controller.snapshot_dir ?? join(checked.controller.journal_dir, "snapshots"));
  const controllerDir = resolve(checked.controller.dir);
  const controllerDbPath = join(controllerDir, "controller.db");
  const recoveryRef = checked.recovery_backend ? backendReference(checked.recovery_backend) : undefined;
  const recoveryCmd = recoveryRef
    ? new RecoveryCommand(recoveryRef.node, recoveryRef.client, recoveryRef.config)
    : undefined;
  const cmdTimeoutMs = Math.round((checked.subs.command_timeout ?? 300) * 1000);
  const subsProcess: SubsProcessControl = {
    dataDir: resolve(checked.subs.data_dir),
    stop: async () => {
      await execFileAsync(checked.subs.stop_command[0]!, [...checked.subs.stop_command.slice(1)], {
        timeout: cmdTimeoutMs,
        maxBuffer: 1024 * 1024,
      });
    },
    start: async () => {
      await execFileAsync(checked.subs.start_command[0]!, [...checked.subs.start_command.slice(1)], {
        timeout: cmdTimeoutMs,
        maxBuffer: 1024 * 1024,
      });
    },
  };

  const makeJournal = (): ControllerJournal => {
    if (recoveryCmd) return new RemoteControllerJournal(recoveryCmd);
    mkdirSync(checked.controller.journal_dir, { recursive: true, mode: 0o700 });
    return new FileControllerJournal(checked.controller.journal_dir, checked.controller.journal_name ?? "runner");
  };

  let cachedRecovery: RecoveryHostController | null = null;
  const closeRecovery = () => {
    if (cachedRecovery) {
      cachedRecovery.close();
      cachedRecovery = null;
    }
  };
  const storeDbPath = resolve(checked.store.db);
  const readStoreOrders = (): Map<string, { name: string; status: string; recipient_spk: string }> => {
    const map = new Map<string, { name: string; status: string; recipient_spk: string }>();
    if (!existsSync(storeDbPath)) return map;
    const db = new DatabaseSync(storeDbPath, { readOnly: true });
    try {
      const rows = db.prepare("select key, value from records where kind = 'sales_order'").all() as { key: string; value: string }[];
      for (const r of rows) {
        const parsed = JSON.parse(r.value) as { handle?: unknown; name?: unknown; status?: unknown; script?: unknown; recipient?: unknown };
        map.set(r.key, {
          name: String(parsed.handle ?? parsed.name ?? ""),
          status: String(parsed.status ?? "requested"),
          recipient_spk: String(parsed.script ?? parsed.recipient ?? ""),
        });
      }
    } catch {
      /* ignore if schema differs */
    } finally {
      db.close();
    }
    return map;
  };
  const openRecovery = (): RecoveryHostController => {
    if (cachedRecovery) return cachedRecovery;
    mkdirSync(controllerDir, { recursive: true, mode: 0o700 });
    try {
      cachedRecovery = new RecoveryHostController({
        databasePath: controllerDbPath,
        journal: makeJournal(),
        ...(checked.prover && { proofReadback: proofReadback(checked.prover, checked.subs.data_dir, checked.subs.url) }),
        store: {
          boundEntries: store.boundEntries === true,
          ordersMap: () => readStoreOrders(),
          order: oid => {
            const found = readStoreOrders().get(oid);
            if (!found) throw new ControllerError({ code: "invalid", message: `missing store order ${oid}` });
            return found;
          },
        },
        btc,
        spaced,
        subs,
        subsRead,
        subsProcess,
        operatorWallet: checked.controller.operator_wallet,
        capabilities: checked.subs.capabilities,
        snapshotDir,
        ...(checked.subs.ready_timeout !== undefined ? { readyTimeoutSeconds: checked.subs.ready_timeout } : {}),
        network: checked.network,
        ...(recoveryCmd ? { recoveryBackend: recoveryCmd } : {}),
      });
      return cachedRecovery;
    } catch (err) {
      return mapControllerError(err);
    }
  };

  const withBoundController = async <A>(work: (c: BoundController) => Effect.Effect<A, ControllerError>): Promise<A> => {
    closeRecovery();
    mkdirSync(controllerDir, { recursive: true, mode: 0o700 });
    const ports = buildHostControllerPorts(checked, { btc, spaced, subs, subsRead, recoveryBackend: recoveryCmd });
    try {
      return await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const c = yield* BoundController.open(
              { database: controllerDbPath, makeJournal },
              ports,
            );
            return yield* work(c);
          }),
        ),
      );
    } catch (err) {
      return mapControllerError(err);
    }
  };

  return {
    operatorWallet: checked.controller.operator_wallet,
    capabilities: { attach_txid: checked.subs.capabilities.attach_txid },
    btc,
    spaced,
    subs,
    subsRead,
    snapshotDir,
    subsProcess,
    ...(recoveryCmd ? { recoveryBackend: recoveryCmd } : {}),
    recoveryState: () => openRecovery().recoveryState(),
    restorePending: () => (openRecovery().restorePending() as unknown as Record<string, unknown> | null),
    recoveryReport: () => openRecovery().recoveryReport(),
    markRecovered: () => openRecovery().markRecovered(),
    markSubsRestored: snap => openRecovery().markSubsRestored(snap),
    subsStopped: () => openRecovery().subsStopped(),
    subsReady: () => openRecovery().subsReady(),
    waitSubsReady: () => openRecovery().waitSubsReady(),
    listRemoteSnapshots: () => openRecovery().listRemoteSnapshots(),
    materializeRemoteSnapshot: (name, dest) => openRecovery().materializeRemoteSnapshot(name, dest),
    validateOfflineSnapshot: (dir, manifest) => openRecovery().validateOfflineSnapshot(dir, manifest),
    restoreFromJournal: () => openRecovery().restoreFromJournal(),
    journalEntries: () => openRecovery().journalEntries() as unknown as readonly Record<string, unknown>[],
    journalPosition: () => openRecovery().journalPosition(),
    journalDown: () => openRecovery().journalDown(),
    batches: () => openRecovery().batches() as unknown as Record<string, unknown>[],
    alerts: () => openRecovery().alerts(),
    batch: bid => {
      try {
        return openRecovery().batch(bid) as unknown as Record<string, unknown>;
      } catch (err) {
        return mapControllerError(err);
      }
    },
    tip: async () => Number(await btc.call("getblockcount")),
    continuePreparation: async (bid, space) =>
      await withBoundController(c => Effect.gen(function* () {
        const { batch, snapshot } = yield* c.continuePreparation(bid, space);
        return { bid: batch.bid, space: batch.space, state: batch.state, members: [...batch.members], root: batch.root,
          ...(snapshot ? { snapshot: { directory: snapshot.directory, objects: snapshot.objects,
            storeJournal: snapshot.storeJournal, controllerJournal: snapshot.controllerJournal } } : { alreadyCheckpointed: true }) };
      })),
    prepare: async space =>
      await withBoundController(c =>
        Effect.gen(function* () {
          const result = yield* c.prepare(space);
          return {
            bid: result.batch.bid,
            space: result.batch.space,
            state: result.batch.state,
            members: [...result.batch.members],
            root: result.batch.root,
            snapshot: {
              directory: result.snapshot.directory,
              objects: result.snapshot.objects,
              storeJournal: result.snapshot.storeJournal,
              controllerJournal: result.snapshot.controllerJournal,
            },
          };
        }),
      ),
    issue: async (bid, feeRate) =>
      await withBoundController(c =>
        Effect.gen(function* () {
          const result = yield* c.issue(bid, feeRate);
          return result.bid;
        }),
      ),
    resume: async bid =>
      await withBoundController(c =>
        Effect.gen(function* () {
          const result = yield* c.resume(bid);
          return result.bid;
        }),
      ),
    pauseMissingCommitmentBytes: async bid => {
      await withBoundController(c => c.pauseMissingCommitmentBytes(bid));
    },
    rebroadcastCommitment: async bid =>
      await withBoundController(c => c.rebroadcastCommitment(bid)),
    watch: async bid =>
      await withBoundController(c => c.watch(bid)),
    certificateStatus: async bid =>
      await withBoundController(c => c.certificateStatus(bid)),
    verifyCertificates: async bid =>
      await withBoundController(c => c.verifyCertificates(bid)) as unknown as Record<string, Record<string, unknown>>,
    readback: async bid =>
      await withBoundController(c => c.readback(bid)) as unknown as Record<string, unknown>,
    attachTxid: async bid =>
      await withBoundController(c => c.attachTxid(bid)),
    abortPreparation: async bid =>
      await withBoundController(c => c.abortPreparation(bid)) as unknown as Record<string, unknown>,
    recordSupersession: async (bid, conflictTxid) =>
      await withBoundController(c => c.recordSupersession(bid, conflictTxid)) as unknown as Record<string, unknown>,
    publish: async bid =>
      await withBoundController(c =>
        Effect.gen(function* () {
          const enrolled = yield* c.enrollPublication(bid);
          const outstanding = enrolled.rows.filter(r => r.state === "outstanding").map(r => r.oid);
          const published: unknown[] = [];
          for (let i = 0; i < outstanding.length; i += 100) {
            published.push(yield* c.publish(bid, outstanding.slice(i, i + 100)));
          }
          const deliveries: Record<string, unknown> = {};
          const after = yield* c.enrollPublication(bid);
          for (const row of after.rows) {
            if (row.state === "published" || row.state === "delivered") {
              deliveries[row.oid] = yield* c.confirmFulfillment(bid, row.oid);
            }
          }
          return { bid, enrolled: enrolled.added, published, deliveries };
        }),
      ),
    close: () => closeRecovery(),
  };
}

function validatePrivateLoopbackUrls(config: HostConfig): void {
  const urls = [
    config.store.url, config.bitcoind.url, config.spaced.url,
    config.subs.url, ...(config.subs.write_url ? [config.subs.write_url] : []),
  ];
  for (const raw of urls) {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      throw new ConfigError("public pilot requires loopback or HTTPS internal endpoints");
    }
  }
}

/** Lazy host runner constructor: validates configuration without creating files,
 * directories, databases, locks or network connections until commands run. */
export function buildRunnerFromHostConfig(
  rawConfig: unknown,
  options: {
    readonly ask?: RunnerOptions["ask"];
    readonly openStore?: (config: HostConfig) => RunnerStorePeer;
    readonly openController?: (config: HostConfig, store: RunnerStorePeer) => RunnerControllerPeer;
  } = {},
): Runner {
  const pilot = publicConfig(rawConfig);
  if (!pilot && rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig) &&
      "private_attended_test" in rawConfig && (rawConfig as Record<string, unknown>).private_attended_test !== null &&
      (rawConfig as Record<string, unknown>).private_attended_test !== undefined) {
    throw new ConfigError("private_attended_test is not supported by the TypeScript public pilot runner");
  }
  const checked = checkHostConfig(rawConfig);
  if (checked.network === "mainnet" && !pilot) {
    throw new ConfigError("mainnet requires explicit public_pilot configuration");
  }
  if (pilot) validatePrivateLoopbackUrls(checked);
  if (checked.recovery_backend) backendReference(checked.recovery_backend);

  const releaseFence = ownConfiguredRunnerInstallation(checked as unknown as Record<string, unknown>, false);
  try {
    const bound = (checked.store.implementation ?? "typescript") === "typescript";
    const store = options.openStore
      ? options.openStore(checked)
      : new HttpStorePeer(checked.store.url, checked.store.operator_token_file, bound, resolve(checked.store.db));
    const controller: RunnerControllerPeer = options.openController
      ? options.openController(checked, store)
      : createLazyHostController(checked, store);
    const runner = new Runner(store, controller, {
      ask: options.ask ?? null,
      network: checked.network,
      publicPilot: pilot,
    });
    runner.attachFence(releaseFence);
    return runner;
  } catch (error) {
    releaseFence?.();
    throw error;
  }
}

export async function runRunnerCli(
  argv: readonly string[],
  options: {
    readonly ask?: RunnerOptions["ask"];
    readonly build?: (config: unknown, ask: RunnerOptions["ask"]) => Runner | Promise<Runner>;
    readonly writeStdout?: (line: string) => void;
  } = {},
): Promise<number> {
  const writeStdout = options.writeStdout ?? ((line: string) => process.stdout.write(line + "\n"));
  const [configPath, command, ...rest] = argv;
  if (!configPath || !command) {
    writeStdout(JSON.stringify({ error: "Error: usage: runner <config.json> <command> ..." }));
    return 2;
  }
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    writeStdout(JSON.stringify({ error: `Error: ${error instanceof Error ? error.message : String(error)}` }));
    return 1;
  }
  let runner: Runner | null = null;
  try {
    const ask = options.ask ?? null;
    runner = options.build ? await options.build(config, ask) : buildRunnerFromHostConfig(config, { ask });
    if (command !== "status" && command !== "restore") {
      const recState = (await runner.controller.recoveryState?.()) ?? null;
      if (recState === "required" || recState === "incomplete") {
        throw new NotConfirmedError(`${RESTORE_REQUIRED}; nothing was done`);
      }
      await runner.requireNetworks();
    }
    let out: unknown;
    switch (command) {
      case "status":
        out = await runner.status();
        break;
      case "continue": {
        const [bid, flag, confirm] = rest;
        if (rest.length !== 3 || !bid || flag !== "--confirm" || confirm !== bid)
          throw new NotConfirmedError("continue requires <batch> --confirm <batch>");
        out = await runner.continuePreparation(bid, confirm);
        break;
      }
      case "prepare": {
        const [space] = rest;
        if (!space) throw new NotConfirmedError("prepare requires space");
        out = await runner.prepare(space);
        break;
      }
      case "issue": {
        const { values, positionals } = parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: { "fee-rate": { type: "string" }, confirm: { type: "string" } },
        });
        const [bid] = positionals;
        if (!bid) throw new NotConfirmedError("issue requires batch id");
        const parsedRate = values["fee-rate"] === undefined ? undefined :
          (/^-?[0-9]+$/.test(values["fee-rate"]) ? Number(values["fee-rate"]) : NaN);
        out = await runner.issue(bid, parsedRate, values.confirm ?? null);
        break;
      }
      case "resume":
      case "rebroadcast": {
        const { values, positionals } = parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: { confirm: { type: "string" } },
        });
        const [bid] = positionals;
        if (!bid) throw new NotConfirmedError(`${command} requires batch id`);
        out = command === "resume"
          ? await runner.resume(bid, values.confirm ?? null)
          : await runner.rebroadcast(bid, values.confirm ?? null);
        break;
      }
      case "broadcast-refund": {
        const { values, positionals } = parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: { confirm: { type: "string" }, txid: { type: "string" } },
        });
        const [gid] = positionals;
        if (!gid) throw new NotConfirmedError("broadcast-refund requires group id");
        out = await runner.broadcastRefund(gid, values.confirm ?? null, values.txid ?? null);
        break;
      }
      case "refund": {
        const { values, positionals } = parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: { kind: { type: "string" }, cause: { type: "string" } },
        });
        const [oid] = positionals;
        if (!oid) throw new NotConfirmedError("refund requires order id");
        out = await runner.refund(oid, values.kind ?? "cancellation", values.cause ?? null);
        break;
      }
      case "supersede": {
        const { values, positionals } = parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: { "conflict-txid": { type: "string" }, confirm: { type: "string" } },
        });
        const [bid] = positionals;
        if (!bid || !values["conflict-txid"]) throw new NotConfirmedError("supersede requires batch id and --conflict-txid");
        out = await runner.supersede(bid, values["conflict-txid"], values.confirm ?? null);
        break;
      }
      case "watch":
        out = await runner.watch(rest[0]!);
        break;
      case "readback":
        out = await runner.readback(rest[0]!);
        break;
      case "attach-txid":
        out = await runner.attachTxid(rest[0]!);
        break;
      case "abort-preparation":
        out = await runner.abortPreparation(rest[0]!);
        break;
      case "certify":
        out = await runner.certify(rest[0]!);
        break;
      case "publish":
        out = await runner.publish(rest[0]!);
        break;
      case "cancel":
        out = await runner.cancel(rest[0]!);
        break;
      case "restore":
        out = await runner.restore();
        break;
      default:
        throw new NotConfirmedError(`unknown runner command ${command}`);
    }
    writeStdout(JSON.stringify(out, null, 1));
    return 0;
  } catch (error) {
    if (error instanceof NotConfirmedError || error instanceof ControllerBusyError || error instanceof InstallationBusyError) {
      writeStdout(JSON.stringify({ refused: error.message }));
      return 3;
    }
    if (error instanceof ConfigError) {
      writeStdout(JSON.stringify({ error: `configuration: ${error.message}` }));
      return 2;
    }
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);
    writeStdout(JSON.stringify({ error: `${name}: ${message}` }));
    return 1;
  } finally {
    runner?.close();
  }
}

if (import.meta.main) {
  process.exitCode = await runRunnerCli(process.argv.slice(2));
}
