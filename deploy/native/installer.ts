#!/usr/bin/env node
/** One attended native installer; Alchemy invokes this same entrypoint. */
import { DatabaseSync } from "node:sqlite";
import { pendingBatches } from "./recovery-prepared.ts";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statfsSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  atomicJson,
  canonicalJson,
  command,
  config,
  jsonFile,
  paths,
  publicDirectory,
  Refused,
  requireCondition,
  syncDirectory,
} from "./common.ts";
import { checkpoint, recovery } from "./checkpoint.ts";
import { acquire } from "./fence.ts";
import { lifecycle, maintenance, pause, unknownInvoiceCount } from "./host.ts";
import { extract, protectedReleasePath, verify, verifyInstalledRelease } from "./release.ts";
import { control, prepare, stopped, unit } from "./unit-control.ts";

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function capabilities(value: Record<string, any>): void {
  requireCondition(
    (process.geteuid?.() ?? -1) === 0 && process.platform === "linux" && process.arch === "x64",
    "unsupported-host",
  );
  requireCondition(readFileSync("/proc/1/comm", "utf8").trim() === "systemd", "systemd-pid1-required");
  const versionLine = command(["/usr/bin/systemctl", "--version"]).toString("utf8").split(/\r?\n/)[0] ?? "";
  requireCondition(Number(versionLine.trim().split(/\s+/)[1]) === 255, "systemd-255-required");
  for (const name of ["releaseDirectory", "baseDirectory"] as const) {
    let cur = String(value[name]);
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    const info = lstatSync(cur);
    const fs = statfsSync(cur);
    const freeBytes = BigInt(fs.bavail) * BigInt(fs.bsize);
    requireCondition(
      !info.isSymbolicLink() && freeBytes >= BigInt(value.minimumFreeBytes),
      "insufficient-storage",
    );
  }
}

export function stage(value: Record<string, any>, manifest: Record<string, any>, artifact: string): string {
  const parent = String(value.releaseDirectory);
  protectedReleasePath(parent, { missing: true });
  publicDirectory(parent, { parents: true, existOk: true });
  protectedReleasePath(parent);
  const target = join(parent, String(manifest.release));
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined) {
    requireCondition(
      existing.isDirectory() &&
        !existing.isSymbolicLink() &&
        jsonFile(join(target, ".verified-manifest.json"), 16 * 1024 * 1024)._digest === manifest._digest,
      "release-id-reused",
    );
    verifyInstalledRelease(target, manifest);
    return target;
  }
  const temporary = join(parent, `.stage-${randomBytes(8).toString("hex")}`);
  extract(artifact, temporary, manifest);
  atomicJson(join(temporary, ".verified-manifest.json"), manifest);
  verifyInstalledRelease(temporary, manifest);
  renameSync(temporary, target);
  syncDirectory(parent);
  return target;
}

export function currentReceipt(value: Record<string, any>): Record<string, any> | null {
  const file = paths(value).receipt;
  return existsSync(file) ? jsonFile(file) : null;
}

export function installedRelease(value: Record<string, any>, receipt: Record<string, any>): string {
  protectedReleasePath(dirname(String(value.currentPath)));
  const target = realpathSync(String(value.currentPath));
  const manifest = jsonFile(join(target, ".verified-manifest.json"), 16 * 1024 * 1024);
  requireCondition(
    manifest._digest === receipt.manifestDigest &&
      canonicalJson(manifest.schemas) === canonicalJson(receipt.schemas) &&
      manifest.release === receipt.release,
    "verified-installed-release-required",
  );
  verifyInstalledRelease(target, manifest);
  return target;
}

export function select(value: Record<string, any>, target: string): void {
  const current = String(value.currentPath);
  const temporary = join(dirname(current), `.current-${randomBytes(8).toString("hex")}`);
  symlinkSync(target, temporary);
  renameSync(temporary, current);
  syncDirectory(dirname(current));
}

export function fetchRuntime(value: Record<string, any>): void {
  const roles = Object.keys(jsonFile(value.secretsConfig).roles as Record<string, unknown>);
  for (const role of roles) {
    command(["/usr/bin/systemctl", "start", `subspace-secrets-${value.installation}-${role}.service`], { timeout: 35 });
  }
}

export async function liveReady(
  value: Record<string, any>,
  release: string,
  minimumReview = 0,
): Promise<Record<string, any>> {
  const report = await maintenance(value);
  requireCondition(
    report.paused &&
      report.ready &&
      report.acknowledged &&
      report.blockers.length === 0 &&
      report.chain !== null &&
      report.reviewCount >= minimumReview,
    "replacement-not-ready",
  );
  const proof = lifecycle(value, release, "controllerReadiness");
  requireCondition(proof.preparationActive !== true && proof.diagnostic !== "prepared-pending", "maintenance-blocked");
  return {
    ...report,
    productionReady: proof.productionReady ?? true,
    waitingSellerSetup: proof.waitingSellerSetup ?? false,
  };
}

export function resumeAdmission(
  record: Record<string, any>,
  report: Record<string, any>,
  unknown: number,
): boolean {
  return (
    !record.priorPaused &&
    unknown === 0 &&
    report.reviewCount === record.reviewCount &&
    (report.productionReady ?? true)
  );
}

export const installerOps = {
  capabilities,
  currentReceipt,
  paths,
  stage,
  lifecycle,
  maintenance,
};

export async function status(value: Record<string, any>): Promise<Record<string, any>> {
  const state = installerOps.paths(value);
  const receipt = installerOps.currentReceipt(value);
  if (lstatSync(join(dirname(state.lock), "recovery.json"), { throwIfNoEntry: false }) !== undefined) {
    return {
      ok: true,
      ready: false,
      paused: true,
      release: receipt === null ? null : receipt.release,
      diagnostic: "attended-recovery-required",
    };
  }
  if (lstatSync(state.latch, { throwIfNoEntry: false }) !== undefined) {
    const latch = jsonFile(state.latch);
    return {
      ok: true,
      ready: false,
      paused: true,
      release: receipt === null ? null : receipt.release,
      diagnostic: latch.diagnostic ?? latch.phase ?? "maintenance",
    };
  }
  if (receipt === null) {
    return { ok: true, ready: false, paused: true, release: null, diagnostic: "not-installed" };
  }
  try {
    const release = installedRelease(value, receipt);
    const report = await installerOps.maintenance(value);
    const proof = installerOps.lifecycle(value, release, "controllerReadiness");
    return {
      ok: true,
      ready:
        proof.preparationActive !== true && proof.diagnostic !== "prepared-pending" && Boolean(report.acknowledged) &&
        report.chain !== null &&
        (report.blockers as { kind: string }[]).every(b => b.kind === "admission_open"),
      paused: report.paused,
      release: receipt.release,
      manifestDigest: receipt.manifestDigest,
      ...((proof.diagnostic === "prepared-pending" || proof.diagnostic === "delivery-review") &&
        { diagnostic: proof.diagnostic, reviewRequired: true }),
      productionReady: proof.productionReady ?? true,
      waitingSellerSetup: proof.waitingSellerSetup ?? false,
    };
  } catch {
    return {
      ok: true,
      ready: false,
      paused: true,
      release: receipt.release,
      diagnostic: "readiness-unavailable",
    };
  }
}

export async function applyUnlocked(
  value: Record<string, any>,
  manifestFile: string,
  signature: string,
  artifact: string,
  options: { dryRun?: boolean; rollback?: boolean } = {},
): Promise<Record<string, any>> {
  const { dryRun = false, rollback = false } = options;
  const manifest = verify(manifestFile, signature, artifact, String(value.trustKey));
  installerOps.capabilities(value);
  requireCondition(
    lstatSync(join(dirname(installerOps.paths(value).lock), "recovery.json"), { throwIfNoEntry: false }) === undefined,
    "attended-recovery-required",
  );
  const old = installerOps.currentReceipt(value);
  if (old && old.manifestDigest !== manifest._digest) {
    const previous = { ...old.schemas };
    if (!rollback && (previous.controllerJournal === 2 || previous.controllerJournal === 3)) {
      previous.controllerJournal = 4;
    }
    if (!rollback && previous.applicationRecords === 2) {
      previous.applicationRecords = 3;
    }
    requireCondition(canonicalJson(previous) === canonicalJson(manifest.schemas), "incompatible-schema");
    requireCondition(
      rollback
        ? Array.isArray(old.rollbackTo) && old.rollbackTo.includes(manifest.release)
        : Array.isArray(manifest.upgradeFrom) && manifest.upgradeFrom.includes(old.release),
      "unsupported-upgrade",
    );
  }
  if (dryRun) {
    return { ok: true, dryRun: true, release: manifest.release };
  }
  const target = installerOps.stage(value, manifest, artifact);
  const state = installerOps.paths(value);
  const resume = lstatSync(state.latch, { throwIfNoEntry: false }) !== undefined ? jsonFile(state.latch) : null;
  if (resume) {
    if (resume.target !== manifest.release || resume.manifestDigest !== manifest._digest) {
      requireCondition(
        rollback && Boolean(old) && Array.isArray(old!.rollbackTo) && old!.rollbackTo.includes(manifest.release),
        "different-update-pending",
      );
      resume.target = manifest.release;
      resume.manifestDigest = manifest._digest;
    }
  }
  if (!old) {
    prepare(value, target);
  } else {
    const lockInfo = lstatSync(state.lock, { throwIfNoEntry: false });
    requireCondition(lockInfo !== undefined && lockInfo.isFile() && !lockInfo.isSymbolicLink(), "missing-lifecycle-ownership");
  }
  if (!resume && old && old.manifestDigest === manifest._digest) {
    const current = await status(value);
    if (current.ready) {
      return { ok: true, unchanged: true, ...current };
    }
  }

  fetchRuntime(value);
  lifecycle(value, target, "preflight");
  command([join(target, "bin/node"), join(target, "native/proxy.ts"), "--check-tls", String(value._file)]);
  recovery(value, target, { op: "probe" });

  let record: Record<string, any>;
  if (resume) {
    record = resume;
  } else if (old) {
    const before = await maintenance(value);
    const blockers = (before.blockers as { kind: string; id: string }[]).filter(b => b.kind !== "admission_open");
    if (blockers.length > 0) throw new Refused("maintenance-blocked", blockers);
    requireCondition(before.acknowledged && before.chain !== null, "maintenance-blocked");
    const runner = jsonFile(value.runnerConfig);
    const db = new DatabaseSync(join(String(runner.controller.dir), "controller.db"), {readOnly:true});
    try { requireCondition(pendingBatches(db).length === 0, "maintenance-blocked"); }
    finally { db.close(); }
    await pause(value);
    const after = await maintenance(value);
    requireCondition(after.paused && after.ready && after.blockers.length === 0 && after.acknowledged, "maintenance-blocked");
    record = {
      version: 1,
      phase: "stopping",
      target: manifest.release,
      manifestDigest: manifest._digest,
      priorPaused: before.paused,
      reviewCount: before.reviewCount,
      checkpoint: null,
    };
  } else {
    record = {
      version: 1,
      phase: "stopping",
      target: manifest.release,
      manifestDigest: manifest._digest,
      priorPaused: true,
      reviewCount: 0,
      checkpoint: null,
    };
  }
  atomicJson(state.latch, record);

  let ownership: number | null = null;
  try {
    control(value, "stop");
    stopped(value);
    ownership = acquire(state.lock, { exclusive: true });
    command(["/usr/bin/systemctl", "mask", "--runtime", unit(value, "subs")]);
    requireCondition(
      command(["/usr/bin/systemctl", "show", unit(value, "subs"), "--property=LoadState", "--value"]).toString("utf8").trim() === "masked",
      "subs-restart-not-fenced",
    );
    record.phase = "checkpointing";
    atomicJson(state.latch, record);
    if (old && !record.checkpoint) {
      const name = `${Date.now()}-update-${randomBytes(4).toString("hex")}`;
      record.checkpoint = await checkpoint(value, target, name);
      atomicJson(state.latch, record);
    }
    if (!old) {
      recovery(value, target, {
        op: "snapshot-put",
        snapshot: `onboarding-${value.installation}`,
        kind: "wallet-backups",
        directory: value.walletBackupDirectory,
      });
    }
    prepare(value, target);
    select(value, target);
    atomicJson(state.receipt, {
      version: 1,
      installation: value.installation,
      release: manifest.release,
      manifestDigest: manifest._digest,
      schemas: manifest.schemas,
      reviewCount: record.reviewCount,
      rollbackTo: manifest.rollbackTo,
      priorPaused: record.priorPaused,
      checkpoint: record.checkpoint,
    });
    record.phase = "starting-paused";
    atomicJson(state.latch, record);

    unlinkSync(state.latch);
    syncDirectory(dirname(state.latch));
    closeSync(ownership);
    ownership = null;

    command(["/usr/bin/systemctl", "unmask", "--runtime", unit(value, "subs")]);
    control(value, "start", ["subs"]);
    const runtime = jsonFile(value.storeConfig);
    if (!existsSync(String(runtime.database))) {
      control(value, "start", ["store"]);
      const deadline = performance.now() + 30_000;
      while (true) {
        try {
          const initial = await maintenance(value);
          requireCondition(initial.paused && initial.acknowledged, "fresh-store-not-paused");
          break;
        } catch {
          requireCondition(performance.now() < deadline, "fresh-store-not-ready");
          await sleep(100);
        }
      }
      control(value, "stop", ["store"]);
    }
    lifecycle(value, target, "reconcile");
    control(value, "start", ["store"]);

    let report: Record<string, any>;
    {
      const deadline = performance.now() + 30_000;
      while (true) {
        try {
          report = await liveReady(value, target, record.reviewCount);
          break;
        } catch {
          requireCondition(performance.now() < deadline, "replacement-not-ready");
          await sleep(100);
        }
      }
    }

    control(value, "start", ["proxy"]);
    {
      const deadline = performance.now() + 30_000;
      while (true) {
        try {
          command([join(target, "bin/node"), join(target, "native/proxy.ts"), "--check-live", String(value._file)]);
          break;
        } catch {
          requireCondition(performance.now() < deadline, "https-not-ready");
          await sleep(100);
        }
      }
    }

    const unknown = await unknownInvoiceCount(value);
    const shouldResume = resumeAdmission(record, report, unknown);
    if (shouldResume) {
      await pause(value, false);
    }
    const remainPaused = !shouldResume;
    command(["/usr/bin/systemctl", "enable", ...(["store", "subs", "proxy"] as const).map(r => unit(value, r))]);
    return {
      ok: true,
      ready: true,
      release: manifest.release,
      paused: remainPaused,
      manifestDigest: manifest._digest,
      reviewCount: report.reviewCount,
      unknownInvoiceCount: unknown,
      reviewRequired: unknown > 0 || report.reviewCount !== record.reviewCount || Boolean(report.waitingSellerSetup),
      productionReady: report.productionReady ?? true,
      waitingSellerSetup: report.waitingSellerSetup ?? false,
    };
  } catch (error) {
    record.phase = "failed-paused";
    record.diagnostic = error instanceof Refused ? error.code : "maintenance-failed";
    atomicJson(state.latch, record);
    try { await pause(value); } catch { /* best-effort */ }
    try { control(value, "stop"); } catch { /* best-effort */ }
    throw error;
  } finally {
    if (ownership !== null) closeSync(ownership);
  }
}

export async function apply(
  value: Record<string, any>,
  manifestFile: string,
  signature: string,
  artifact: string,
  options: { dryRun?: boolean; rollback?: boolean } = {},
): Promise<Record<string, any>> {
  capabilities(value);
  if (options.dryRun) {
    return await applyUnlocked(value, manifestFile, signature, artifact, {
      dryRun: true,
      ...(options.rollback !== undefined ? { rollback: options.rollback } : {}),
    });
  }
  const directory = dirname(paths(value).lock);
  publicDirectory(directory, { parents: true, existOk: true });
  const dirInfo = lstatSync(directory);
  requireCondition(
    !dirInfo.isSymbolicLink() && statSync(directory).uid === 0 && (statSync(directory).mode & 0o022) === 0,
    "unsafe-lifecycle-directory",
  );
  const fd = openSync(join(directory, "updater.lock"), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    requireCondition(info.nlink === 1 && info.uid === 0 && (info.mode & 0o077) === 0, "unsafe-updater-lock");
    const flockRes = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
      timeout: 5_000,
    });
    requireCondition(flockRes.status === 0 && !flockRes.error, "installation-update-busy");
    return await applyUnlocked(value, manifestFile, signature, artifact, options);
  } finally {
    closeSync(fd);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  try {
    let configFile: string | undefined;
    let i = 0;
    if (argv[0] === "--config" && argv[1]) {
      configFile = argv[1];
      i = 2;
    } else {
      throw new Refused("invalid-configuration");
    }
    const operation = argv[i++];
    const value = config(configFile);
    let result: Record<string, any>;
    if (operation === "status") {
      requireCondition(i === argv.length);
      result = await status(value);
    } else if (operation === "recover") {
      let confirm: string | undefined;
      let attended = false;
      while (i < argv.length) {
        if (argv[i] === "--confirm" && argv[i + 1]) {
          confirm = argv[++i];
        } else if (argv[i] === "--attended-credentials") {
          attended = true;
        } else {
          throw new Refused("invalid-configuration");
        }
        i++;
      }
      requireCondition(typeof confirm === "string");
      const { recover } = await import("./recover.ts");
      result = await recover(value, confirm, attended);
    } else if (operation === "apply") {
      let manifestFile: string | undefined;
      let signature: string | undefined;
      let artifact: string | undefined;
      let dryRun = false;
      let rollback = false;
      while (i < argv.length) {
        if (argv[i] === "--manifest" && argv[i + 1]) manifestFile = argv[++i];
        else if (argv[i] === "--signature" && argv[i + 1]) signature = argv[++i];
        else if (argv[i] === "--artifact" && argv[i + 1]) artifact = argv[++i];
        else if (argv[i] === "--dry-run") dryRun = true;
        else if (argv[i] === "--rollback") rollback = true;
        else throw new Refused("invalid-configuration");
        i++;
      }
      requireCondition(Boolean(manifestFile && signature && artifact));
      result = await apply(value, manifestFile!, signature!, artifact!, { dryRun, rollback });
    } else {
      throw new Refused("invalid-configuration");
    }
    process.stdout.write(canonicalJson(result) + "\n");
  } catch (error) {
    const out: Record<string, unknown> = {
      ok: false,
      paused: true,
      code: error instanceof Refused ? error.code : "installation-refused",
    };
    if (error instanceof Refused && error.code === "maintenance-blocked" && error.details !== null) {
      out.blockers = error.details;
    }
    process.stdout.write(JSON.stringify(out) + "\n");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void main();
}
