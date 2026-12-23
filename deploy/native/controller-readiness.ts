#!/usr/bin/env node
/** Reduce the actual attended runner's recovery proof to a packaging receipt. */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalJson, command, config, jsonFile, Refused, requireCondition } from "./common.ts";
import { maintenance } from "./host.ts";
import { pendingBatches, statusPrepared } from "./recovery-prepared.ts";
import { statusIssuance, solePendingProof } from "./recovery-issuance.ts";
import { preflight } from "./host-preflight.ts";

// Keep the installed order lookup, proof reader and journal identical to
// the attended runner. The HTTP store peer alone cannot look up local orders.
export async function openReadinessRunner(appSrc: string, config: unknown) {
  const runner: typeof import("../../ts/src/runner.ts") = await import(pathToFileURL(join(appSrc, "runner.ts")).href);
  return runner.buildRunnerFromHostConfig(config);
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

    const runner = await openReadinessRunner(appSrc, runnerRaw);
    let bootstrap = false;
    let pending = false, preparation = false;
    let prepared: ReturnType<typeof statusPrepared>;
    let issuance: ReturnType<typeof statusIssuance>;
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

      const recState = await runner.controller.recoveryState!();
      const report = recState !== null || storeStatus.application_recovery
        ? await runner.recovery() : await runner.controller.recoveryReport!();
      const proving = !bootstrap && recState === null && solePendingProof(report);
      requireCondition((report.ready === true || proving) && Array.isArray(report.paused) && report.paused.length === 0 &&
        (await runner.controller.journalDown!()) === false, "controller-not-reconciled");
      const maint = await maintenance(value);
      requireCondition(maint.acknowledged === true, "store-not-acknowledged");
      const roDb = new DatabaseSync(controllerDbPath, { readOnly: true });
      try {
        const position = acknowledgedControllerPosition(roDb, recoveryCmd);
        pending = !bootstrap && maint.paused === true && maint.blockers.some((b: {kind: string}) => b.kind === "armed_entry");
        preparation = pendingBatches(roDb).length > 0;
        if (pending || (preparation && maint.paused === true)) {
          const last = (await runner.controller.journalEntries!()).at(-1);
          requireCondition(last && last.seq === position, "controller-position-changed");
          const store = new DatabaseSync(String(runtime.database), { readOnly: true });
          try {
            store.exec("begin");
            if (preparation) {
              const { successorDigest } = await import(pathToFileURL(join(appSrc, "controller/rebuild-records.ts")).href);
              prepared = statusPrepared(store, roDb, storeStatus, report, maint, last, position, successorDigest);
            } else issuance = statusIssuance(store, roDb, storeStatus, report, maint, last, position);
          } finally { store.close(); }
        }
        requireCondition(!proving || prepared?.proving === true, "recovery-prepared-unbound");
      } finally { roDb.close(); }
    } finally {
      runner.close();
    }

    process.stdout.write(
      JSON.stringify({
        ready: true,
        acknowledged: true,
        productionReady: !bootstrap && !pending && !preparation,
        ...(preparation && { preparationActive: true }),
        ...(prepared && { prepared }),
        ...(issuance && { issuance }),
        waitingSellerSetup: bootstrap,
        diagnostic: prepared?.proving ? "proving-pending" : prepared ? "prepared-pending" : preparation ? "preparation-active" : issuance?.deliveryOnly ? "delivery-review" : pending ? "issuance-pending" : bootstrap ? "waiting-seller-setup" : "ready",
      }) + "\n",
    );
  } catch (error) {
    // Return no private RPC or credential diagnostics. A changed replacement
    // binding requires a fresh statement and cannot benefit from polling.
    const changed = error instanceof Refused && error.code === "recovery-prepared-unbound";
    process.stdout.write(JSON.stringify({ ready: false, acknowledged: false,
      ...(changed && { diagnostic:"recovery-prepared-unbound" }) }) + "\n");
    process.exitCode = changed ? 3 : 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void main();
}
