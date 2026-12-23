#!/usr/bin/env node
/** Persistent restart fencing for one attended controller checkpoint. */
import { spawnSync } from "node:child_process";
import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  atomicJson,
  command,
  config,
  jsonFile,
  paths,
  Refused,
  requireCondition,
  requirePasswdUser,
  syncDirectory,
} from "./common.ts";
import { acquire } from "./fence.ts";
import { maintenance } from "./host.ts";
import { privateTree } from "./recover-tree.ts";
import { unit } from "./unit-control.ts";

export interface ProcessFingerprint {
  pid: number;
  uid: number;
  start: string;
  boot: string;
}

export function fingerprint(pid: number): ProcessFingerprint {
  const procDir = `/proc/${pid}`;
  const statText = readFileSync(`${procDir}/stat`, "utf8");
  const afterComm = statText.slice(statText.lastIndexOf(")") + 2).trim().split(/\s+/);
  const start = afterComm[19];
  if (!start) throw Error("missing process start ticks");
  return {
    pid,
    uid: statSync(procDir).uid,
    start,
    boot: readFileSync("/proc/sys/kernel/random/boot_id", "ascii").trim(),
  };
}

function sameFingerprint(a: unknown, b: ProcessFingerprint): boolean {
  if (!a || typeof a !== "object") return false;
  const obj = a as Record<string, unknown>;
  return obj.pid === b.pid && obj.uid === b.uid && obj.start === b.start && obj.boot === b.boot;
}

function controllerOwner(value: Record<string, any>, replacement: boolean): ProcessFingerprint {
  requireCondition((process.geteuid?.() ?? -1) === 0, "root-required");
  const pid = process.ppid;
  const owner = fingerprint(pid);
  const rawCmdline = readFileSync(`/proc/${pid}/cmdline`);
  requireCondition(rawCmdline.length <= 16384, "unsupported-controller-owner");
  const args = rawCmdline.toString("utf8").split("\0").filter(Boolean);
  const currentReal = realpathSync(String(value.currentPath));
  const parentCwd = realpathSync(`/proc/${pid}/cwd`);
  const parentExe = realpathSync(`/proc/${pid}/exe`);
  const selfExe = realpathSync(process.execPath);
  const expectedAppTs = join(currentReal, "app/ts");
  const expectedApp = join(currentReal, "app");
  const scriptArg = args[1] ?? "";
  const validScript =
    scriptArg === "src/runner.ts" ||
    scriptArg === "src/main.ts" ||
    scriptArg === join(expectedAppTs, "src/runner.ts") ||
    scriptArg === join(expectedAppTs, "src/main.ts") ||
    scriptArg === "runner/checkpoint.ts" ||
    scriptArg === join(expectedApp, "runner/checkpoint.ts");
  requireCondition(
    owner.uid === 0 &&
      validScript &&
      (!replacement || (parentCwd === expectedAppTs && scriptArg === join(expectedAppTs, "src/main.ts") &&
        (args[2] === "maintain" || args[2] === "reconcile"))) &&
      (parentCwd === expectedAppTs || parentCwd === expectedApp) &&
      parentExe === selfExe,
    "unsupported-controller-owner",
  );
  return owner;
}

export async function controlSubsFence(
  value: Record<string, any>,
  operation: "stop" | "start" | "recover",
  confirm?: string,
): Promise<void> {
  requireCondition((process.geteuid?.() ?? -1) === 0, "root-required");
  const state = paths(value);
  requireCondition(lstatSync(state.latch, { throwIfNoEntry: false }) === undefined, "installation-maintenance-active");
  const controlLockPath = state.subsLock.replace(/\.lock$/, ".control");
  const fd = openSync(controlLockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const flockRes = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
      timeout: 5_000,
    });
    requireCondition(flockRes.status === 0 && !flockRes.error, "subs-checkpoint-fence-busy");

    const recoveryFile = join(dirname(state.lock), "recovery.json");
    const marker = lstatSync(recoveryFile, { throwIfNoEntry: false });
    const replacement = marker !== undefined;
    if (replacement) {
      const record = jsonFile(recoveryFile, 65536, true);
      requireCondition(operation !== "recover" && marker.uid === 0 && (marker.mode & 0o777) === 0o600 &&
        record?.version === 1 && record.phase === "recovery-stopping" &&
        record.applicationPath === join(realpathSync(String(value.currentPath)), "app"), "invalid-recovery-owner");
    }

    if (operation === "stop") {
      const owner = controllerOwner(value, replacement);
      if (lstatSync(state.subsLatch, { throwIfNoEntry: false }) !== undefined) {
        requireCondition(sameFingerprint(jsonFile(state.subsLatch).owner, owner), "subs-checkpoint-owned");
      }
      atomicJson(state.subsLatch, { version: 1, owner, phase: "stopping" });
      if (!replacement) command(["/usr/bin/systemctl", "mask", "--runtime", unit(value, "subs")]);
      command(["/usr/bin/systemctl", "stop", unit(value, "subs")], { timeout: 35 });
      requireCondition(
        command(["/usr/bin/systemctl", "show", unit(value, "subs"), "--property=MainPID", "--value"]).toString("utf8").trim() === "0",
        "subs-still-active",
      );
      const lock = acquire(state.subsLock, { exclusive: true });
      closeSync(lock);
      requireCondition(
        command(["/usr/bin/systemctl", "show", unit(value, "subs"), "--property=LoadState", "--value"]).toString("utf8").trim() === "masked",
        "subs-not-masked",
      );
      atomicJson(state.subsLatch, { version: 1, owner, phase: "stopped" });
    } else {
      const old = jsonFile(state.subsLatch);
      requireCondition(old?.version === 1 && old?.phase === "stopped", "subs-stop-not-established");
      if (operation === "start") {
        requireCondition(sameFingerprint(old.owner, controllerOwner(value, replacement)), "subs-checkpoint-owner-changed");
      } else {
        requireCondition(confirm === value.installation, "explicit-installation-confirmation-required");
        let alive = false;
        try {
          alive = sameFingerprint(old.owner, fingerprint(Number(old.owner?.pid)));
        } catch {
          alive = false;
        }
        requireCondition(!alive, "subs-checkpoint-owner-still-live");
        const report = await maintenance(value);
        requireCondition(report.paused && report.acknowledged && report.chain !== null, "paused-owner-review-required");
      }
      const lock = acquire(state.subsLock, { exclusive: true });
      try {
        if (operation === "start") {
          const runner = jsonFile(value.runnerConfig);
          if (lstatSync(String(runner.subs.data_dir), { throwIfNoEntry: false }) !== undefined) {
            const user = requirePasswdUser(value.services.subs.user);
            privateTree(String(runner.subs.data_dir), user.uid, user.gid);
          }
        }
        // An ordinary checkpoint can remove only its runtime mask. During
        // replacement the same offline owner must have placed the tree first.
        if (replacement) command(["/usr/bin/systemctl", "unmask", unit(value, "subs")]);
        unlinkSync(state.subsLatch);
        syncDirectory(dirname(state.subsLatch));
      } finally {
        closeSync(lock);
      }
      try {
        command(["/usr/bin/systemctl", "unmask", "--runtime", unit(value, "subs")]);
        command(["/usr/bin/systemctl", "start", unit(value, "subs")], { timeout: 35 });
      } catch (error) {
        atomicJson(state.subsLatch, old);
        throw error;
      }
    }
  } finally {
    closeSync(fd);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let cfgPath: string | undefined;
  let confirm: string | undefined;
  let op: "stop" | "start" | "recover" | undefined;
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "--config" && argv[i + 1]) cfgPath = argv[++i];
      else if (a === "--confirm" && argv[i + 1]) confirm = argv[++i];
      else if ((a === "stop" || a === "start" || a === "recover") && !op) op = a;
      else throw new Refused("subs-checkpoint-fence-refused");
    }
    requireCondition(cfgPath && op, "subs-checkpoint-fence-refused");
    await controlSubsFence(config(cfgPath), op, confirm);
  } catch (error) {
    process.stderr.write((error instanceof Refused ? error.code : "subs-checkpoint-fence-refused") + "\n");
    process.exitCode = 75;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
