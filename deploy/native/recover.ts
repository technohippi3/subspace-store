/** Explicit installed-profile recovery, with persistent masks during raw SH work. */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, relative as relativePath, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  atomicJson,
  canonicalJson,
  command,
  jsonFile,
  paths,
  requireCondition,
  requirePasswdUser,
  syncDirectory,
} from "./common.ts";
import { lifecycle, maintenance } from "./host.ts";
import { requirePausedPrepared } from "./recovery-prepared.ts";
import { requirePausedIssuance } from "./recovery-issuance.ts";
import { storePrefix } from "./checkpoint.ts";
import { acquire } from "./fence.ts";
import { capabilities, currentReceipt, fetchRuntime, installedRelease, liveReady } from "./installer.ts";
import { maintenanceView } from "./maintenance-view.ts";
import { privateTree } from "./recover-tree.ts";
import { SCHEMAS } from "./release.ts";
import { fingerprint, type ProcessFingerprint } from "./subs-fence.ts";
import { control, prepare, stopped, unit } from "./unit-control.ts";

export { privateTree };

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isStrictlyInside(childInput: string, parentInput: string): boolean {
  const child = resolve(childInput);
  const parent = resolve(parentInput);
  if (child === parent) return false;
  const rel = relativePath(parent, child);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
}

function sameFingerprint(a: unknown, b: ProcessFingerprint): boolean {
  if (!a || typeof a !== "object") return false;
  const obj = a as Record<string, unknown>;
  return obj.pid === b.pid && obj.uid === b.uid && obj.start === b.start && obj.boot === b.boot;
}

export const recoverOps = {
  storePrefix,
  jsonFile,
  command,
};

export function adoptStore(value: Record<string, any>, release: string): void {
  const runtime = recoverOps.jsonFile(value.storeConfig);
  const file = resolve(String(runtime.database));
  const identity = {
    version: 1,
    network: runtime.network,
    wallet: runtime.core.wallet,
    ...runtime.installation,
  };
  const fileInfo = lstatSync(file, { throwIfNoEntry: false });
  requireCondition(
    runtime.version === 2 && fileInfo !== undefined && fileInfo.isFile() && !fileInfo.isSymbolicLink(),
    "recognized-v2-restore-required",
  );
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare("select value from records where kind='installation_identity' and key='global'")
      .get() as { value?: string } | undefined;
    requireCondition(
      row !== undefined &&
        typeof row.value === "string" &&
        canonicalJson(JSON.parse(row.value)) === canonicalJson(identity),
      "restored-installation-identity-mismatch",
    );
    recoverOps.storePrefix(db, value, release);
  } finally {
    db.close();
  }
  const user = requirePasswdUser(value.services.store.user);
  for (const suffix of ["", "-wal", "-shm", "-journal", ".lock"]) {
    const candidate = file + suffix;
    const info = lstatSync(candidate, { throwIfNoEntry: false });
    if (info === undefined) continue;
    requireCondition(
      info.isFile() &&
        !info.isSymbolicLink() &&
        info.nlink === 1 &&
        (info.uid === 0 || info.uid === user.uid) &&
        (info.mode & 0o077) === 0,
      "unsafe-restored-store-file",
    );
    if (info.uid === 0) {
      chownSync(candidate, user.uid, user.gid);
    }
    const fd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  const cacheDirs = [
    `${file}.certificates`,
    String(runtime.certificateExport?.directory ?? `${file}.exports`),
  ];
  const parentDir = dirname(file);
  for (const dir of cacheDirs) {
    requireCondition(isStrictlyInside(dir, parentDir), "restored-cache-outside-application");
    if (lstatSync(dir, { throwIfNoEntry: false }) !== undefined) {
      privateTree(dir, user.uid, user.gid);
    }
  }
}

function withSecretSource<T>(
  value: Record<string, any>,
  release: string,
  attended: boolean,
  fn: (selected: Record<string, any>) => Promise<T>,
): Promise<T> {
  if (!attended) return fn(value);
  const root = String(value.runtimeDirectory);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(root, "attended-source-"));
  const selected = { ...value };
  const secrets = jsonFile(value.secretsConfig);
  secrets.source = "attended";
  const file = join(temporary, "secrets.json");
  atomicJson(file, secrets);
  chmodSync(file, 0o644);
  selected.secretsConfig = file;
  prepare(selected, release);
  return fn(selected).finally(() => {
    try {
      prepare(value, release);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
}

export function resetFailedSecrets(value: Record<string, any>, selected: Record<string, any>): void {
  const roles = Object.keys(recoverOps.jsonFile(selected.secretsConfig).roles as Record<string, unknown>);
  for (const role of roles) {
    const name = `subspace-secrets-${value.installation}-${role}.service`;
    const state = recoverOps.command(["/usr/bin/systemctl", "show", name, "--property=ActiveState", "--value"]).toString("utf8").trim();
    if (state === "failed") {
      recoverOps.command(["/usr/bin/systemctl", "reset-failed", name]);
    }
  }
}

export async function recover(
  value: Record<string, any>,
  confirm: string,
  attended = false,
): Promise<Record<string, any>> {
  capabilities(value);
  requireCondition(confirm === value.installation, "explicit-installation-confirmation-required");
  const state = paths(value);
  const receipt = currentReceipt(value);
  requireCondition(receipt !== null, "installed-release-required");
  requireCondition(canonicalJson(receipt.schemas) === canonicalJson(SCHEMAS), "verified-recovery-release-required");
  const release = installedRelease(value, receipt);
  const updater = openSync(join(dirname(state.lock), "updater.lock"), constants.O_RDWR | constants.O_NOFOLLOW);
  let prepared = false;
  try {
    const flockRes = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", updater],
      timeout: 5_000,
    });
    requireCondition(flockRes.status === 0 && !flockRes.error, "installation-update-busy");
    const reread = currentReceipt(value);
    requireCondition(
      reread !== null &&
        reread.manifestDigest === receipt.manifestDigest &&
        realpathSync(String(value.currentPath)) === release,
      "installed-release-changed-before-recovery",
    );
    const record: Record<string, any> = {
      version: 1,
      phase: "recovery-stopping",
      target: receipt.release,
      manifestDigest: receipt.manifestDigest,
      priorPaused: true,
      reviewCount: receipt.reviewCount,
      checkpoint: receipt.checkpoint ?? null,
      applicationPath: join(release, "app"),
    };
    const recoveryFile = join(dirname(state.lock), "recovery.json");
    atomicJson(state.latch, record);
    atomicJson(recoveryFile, record);
    prepared = true;

    control(value, "stop");
    stopped(value);
    command(["/usr/bin/systemctl", "mask", ...(["store", "proxy", "subs"] as const).map(r => unit(value, r))]);

    let exclusive: number | null = acquire(state.lock, { exclusive: true });
    try {
      return await withSecretSource(value, release, attended, async selected => {
        resetFailedSecrets(value, selected);
        fetchRuntime(selected);

        unlinkSync(state.latch);
        syncDirectory(dirname(state.latch));
        closeSync(exclusive!);
        exclusive = null;

        const runtime = jsonFile(value.storeConfig);
        if (!existsSync(String(runtime.database))) {
          const view = maintenanceView(value, release);
          let report: Record<string, any>;
          try {
            const raw = command(
              [join(release, "bin/node"), join(release, "app/ts/src/main.ts"), "restore", view.storeFile],
              { cwd: join(release, "app/ts"), timeout: 300 },
            );
            report = JSON.parse(raw.toString("utf8")) as Record<string, any>;
          } finally {
            view.close();
          }
          requireCondition(report?.acknowledged === true, "restored-application-not-acknowledged");
        }

        if (lstatSync(state.subsLatch, { throwIfNoEntry: false }) !== undefined) {
          const old = jsonFile(state.subsLatch);
          let alive = false;
          try {
            alive = sameFingerprint(old.owner, fingerprint(Number(old.owner.pid)));
          } catch {
            alive = false;
          }
          requireCondition(!alive, "subs-checkpoint-owner-still-live");
          unlinkSync(state.subsLatch);
          syncDirectory(dirname(state.subsLatch));
        }

        const runner = jsonFile(value.runnerConfig);
        const subsUser = requirePasswdUser(value.services.subs.user);
        privateTree(String(runner.subs.data_dir), subsUser.uid, subsUser.gid);
        // Leave the persistent mask in place across reboot. Only the
        // reconciliation owner knows whether the native snapshot is installed.
        const reconcileRaw = command(
          [join(release, "bin/node"), join(release, "native/reconcile.ts"), "--config", String(value._file)],
          { timeout: 300 },
        );
        const reconcileResult = JSON.parse(reconcileRaw.toString("utf8")) as Record<string, any>;
        requireCondition(
          reconcileResult?.ready === true && reconcileResult?.acknowledged === true,
          "paused-recovery-proof-required",
        );

        adoptStore(value, release);

        unlinkSync(recoveryFile);
        syncDirectory(dirname(state.lock));
        for (const role of ["store", "proxy"] as const) {
          command(["/usr/bin/systemctl", "unmask", unit(value, role)]);
          command(["/usr/bin/systemctl", "unmask", "--runtime", unit(value, role)]);
        }
        control(value, "start", ["store"]);

        let readyReport: Record<string, any>;
        {
          const deadline = performance.now() + 30_000;
          let blocked = false;
          while (true) {
            try {
              const live = await maintenance(value);
              blocked = live.blockers.length > 0;
              if (reconcileResult.prepared_pending === true) {
                const proof = lifecycle(value, release, "controllerReadiness");
                requirePausedPrepared(reconcileResult, live, receipt.reviewCount, proof);
                readyReport = { ...live, productionReady: false, preparedPending: true };
              } else if (!blocked && reconcileResult.restored_delivery_hash === undefined) {
                readyReport = await liveReady(value, release, receipt.reviewCount);
              } else {
                const proof = lifecycle(value, release, "controllerReadiness");
                requirePausedIssuance(reconcileResult, live, receipt.reviewCount, proof);
                readyReport = { ...live, productionReady: false, issuancePending: true,
                  deliveryReview: proof.issuance.deliveryOnly === true };
              }
              break;
            } catch {
              requireCondition(performance.now() < deadline, blocked ? "recovery-blockers-not-reconciled" : "restored-store-not-ready");
              await sleep(100);
            }
          }
        }

        control(value, "start", ["proxy"]);
        {
          const deadline = performance.now() + 30_000;
          while (true) {
            try {
              command([join(release, "bin/node"), join(release, "native/proxy.ts"), "--check-live", String(value._file)]);
              break;
            } catch {
              requireCondition(performance.now() < deadline, "restored-https-not-ready");
              await sleep(100);
            }
          }
        }

        atomicJson(state.receipt, {
          ...receipt,
          reviewCount: readyReport.reviewCount,
          priorPaused: true,
        });
        command(["/usr/bin/systemctl", "enable", ...(["store", "subs", "proxy"] as const).map(r => unit(value, r))]);
        return {
          ok: true,
          ready: !readyReport.issuancePending && !readyReport.preparedPending,
          ...(readyReport.preparedPending && { diagnostic: "prepared-pending", reviewRequired: true }),
          ...(readyReport.issuancePending && { diagnostic: readyReport.deliveryReview ? "delivery-review" : "issuance-pending", reviewRequired: true }),
          paused: true,
          release: receipt.release,
          productionReady: readyReport.productionReady ?? true,
          waitingSellerSetup: readyReport.waitingSellerSetup ?? false,
          recovered: true,
          credentialSource: attended ? "attended" : "infisical",
        };
      });
    } finally {
      if (exclusive !== null) closeSync(exclusive);
    }
  } catch (error) {
    if (!prepared) throw error;
    const failedRecord = {
      version: 1,
      phase: "failed-paused",
      diagnostic: "attended-recovery-required",
      target: receipt.release,
      manifestDigest: receipt.manifestDigest,
      priorPaused: true,
      reviewCount: receipt.reviewCount,
      checkpoint: receipt.checkpoint ?? null,
      applicationPath: join(release, "app"),
    };
    atomicJson(state.latch, failedRecord);
    atomicJson(join(dirname(state.lock), "recovery.json"), failedRecord);
    try {
      control(value, "stop");
      command(["/usr/bin/systemctl", "mask", ...(["store", "subs", "proxy"] as const).map(r => unit(value, r))]);
    } catch {
      /* best-effort */
    }
    throw error;
  } finally {
    closeSync(updater);
  }
}
