#!/usr/bin/env node
/** Reduce the actual attended runner's recovery proof to a packaging receipt. */
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalJson, command, config, jsonFile, requireCondition } from "./common.ts";
import { maintenance } from "./host.ts";
import { preflight } from "./host-preflight.ts";

const SINGLE_USE = { Connection: "close" } as const;

class DirectRpc {
  private n = 0;
  private readonly url: string;
  private readonly cookieFile: string;
  constructor(url: string, cookieFile: string) {
    this.url = url;
    this.cookieFile = cookieFile;
  }
  async call(method: string, ...params: unknown[]): Promise<unknown> {
    const cookie = readFileSync(this.cookieFile, "utf8").trim();
    const id = ++this.n;
    const response = await fetch(this.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        ...SINGLE_USE,
        "Content-Type": "application/json",
        Authorization: "Basic " + Buffer.from(cookie).toString("base64"),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const row = JSON.parse(await response.text()) as { result?: unknown; error?: unknown };
    if (row.error !== null && row.error !== undefined) throw Error(`RPC ${method} failed`);
    return row.result;
  }
}

class DirectSubs {
  private readonly origin: string;
  constructor(origin: string) {
    this.origin = origin.replace(/\/+$/, "");
  }
  async get(path: string): Promise<unknown> {
    const response = await fetch(this.origin + path, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: SINGLE_USE,
    });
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
    return text ? (JSON.parse(text) as unknown) : {};
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  try {
    requireCondition(argv.length === 2 && argv[0] === "--config" && Boolean(argv[1]));
    const value = config(argv[1]!);
    const release = realpathSync(String(value.currentPath));
    const here = dirname(fileURLToPath(import.meta.url));
    const appSrc = existsSync(join(release, "app/ts/src"))
      ? join(release, "app/ts/src")
      : resolve(here, "../../ts/src");

    const { buildRunnerFromHostConfig } = await import(pathToFileURL(join(appSrc, "runner.ts")).href);
    const { RecoveryHostController } = await import(pathToFileURL(join(appSrc, "controller/recovery-host.ts")).href);
    const { RemoteControllerJournal } = await import(pathToFileURL(join(appSrc, "controller/journal.ts")).href);
    const { RecoveryCommand, backendReference } = await import(pathToFileURL(join(appSrc, "storage/ssh-journal.ts")).href);
    const { acknowledgedControllerPosition } = await import(pathToFileURL(join(appSrc, "controller/recovery-backend.ts")).href);

    command(["/usr/bin/systemctl", "start", `subspace-secrets-${value.installation}-maintenance.service`], { timeout: 35 });

    const runnerRaw = jsonFile(value.runnerConfig);
    requireCondition(
      runnerRaw?.recovery_backend !== undefined && runnerRaw?.recovery_backend !== null,
      "offhost-controller-required",
    );
    const backendRef = backendReference(runnerRaw.recovery_backend);
    const recoveryCmd = new RecoveryCommand(backendRef.node, backendRef.client, backendRef.config);
    const controllerDir = resolve(String(runnerRaw.controller.dir));
    mkdirSync(controllerDir, { recursive: true, mode: 0o700 });
    const controllerDbPath = join(controllerDir, "controller.db");

    let hostController: InstanceType<typeof RecoveryHostController> | null = null;
    const runner = buildRunnerFromHostConfig(runnerRaw, {
      openController: (checked: any, store: any) => {
        const writeUrl = checked.subs.write_url ?? checked.subs.url;
        hostController = new RecoveryHostController({
          databasePath: controllerDbPath,
          journal: new RemoteControllerJournal(recoveryCmd),
          store,
          btc: new DirectRpc(checked.bitcoind.url, checked.bitcoind.cookie_file),
          spaced: new DirectRpc(checked.spaced.url, checked.spaced.cookie_file),
          subs: new DirectSubs(writeUrl),
          subsRead: new DirectSubs(checked.subs.url),
          operatorWallet: checked.controller.operator_wallet,
          capabilities: checked.subs.capabilities,
          snapshotDir: checked.controller.snapshot_dir ?? join(controllerDir, "snapshots"),
          network: checked.network,
          recoveryBackend: recoveryCmd,
        });
        return hostController;
      },
    });

    let bootstrap = false;
    try {
      const storeStatus = await runner.store.status();
      const seller = (storeStatus.seller as Record<string, any> | undefined) ?? {};
      const spaces = Array.isArray(seller.spaces) ? seller.spaces : [];
      bootstrap = seller.explicit_limits !== true || spaces.length === 0;
      const runtime = jsonFile(value.storeConfig);
      const expected = {
        version: 1,
        network: runtime.network,
        wallet: runtime.core.wallet,
        ...runtime.installation,
      };
      requireCondition(
        canonicalJson(storeStatus.installation_identity) === canonicalJson(expected) &&
          storeStatus.acknowledged === true,
        "store-identity-not-acknowledged",
      );
      if (bootstrap) {
        requireCondition(storeStatus.paused === true, "seller-bootstrap-must-stay-paused");
        await preflight(value as any);
      } else {
        const net = await runner.networks();
        requireCondition(net.ok === true, "controller-network-not-ready");
      }

      const recState = hostController!.recoveryState();
      const report = recState !== null ? await runner.recovery() : await hostController!.recoveryReport();
      requireCondition(report.ready === true && !hostController!.journalDown(), "controller-not-reconciled");
    } finally {
      hostController?.close();
      runner.close();
    }

    const roDb = new DatabaseSync(controllerDbPath, { readOnly: true });
    try {
      acknowledgedControllerPosition(roDb, recoveryCmd);
    } finally {
      roDb.close();
    }
    const maint = await maintenance(value);
    requireCondition(maint.acknowledged === true, "store-not-acknowledged");

    process.stdout.write(
      JSON.stringify({
        ready: true,
        acknowledged: true,
        productionReady: !bootstrap,
        waitingSellerSetup: bootstrap,
        diagnostic: bootstrap ? "waiting-seller-setup" : "ready",
      }) + "\n",
    );
  } catch {
    process.stdout.write(JSON.stringify({ ready: false, acknowledged: false }) + "\n");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void main();
}
