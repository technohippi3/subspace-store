import { closeSync, lstatSync, fstatSync, openSync, readSync, realpathSync, constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { ApplicationError } from "../application/records.ts";

const applicationPath = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
function recoveryAllowed(marker: string, stopping = false): boolean {
  const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
        ![0, process.geteuid!()].includes(info.uid) || info.size > 65_536) return false;
    const bytes = Buffer.alloc(65_537), size = readSync(fd, bytes);
    if (size > 65_536) return false;
    const value: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"));
    const named = lstatSync(marker);
    return named.dev === info.dev && named.ino === info.ino && !!value && typeof value === "object" &&
      !Array.isArray(value) && (value as {version?:unknown}).version === 1 &&
      (value as {applicationPath?:unknown}).applicationPath === applicationPath &&
      (!stopping || (value as {phase?:unknown}).phase === "recovery-stopping");
  } finally { closeSync(fd); }
}

export class InstallationBusyError extends Error {
  constructor(message = "installation maintenance is active or ownership unavailable") {
    super(message);
    this.name = "InstallationBusy";
  }
}

/** Only the protected installed recovery marker authorizes starting a
 * dormant service when there is no controller snapshot to place. */
export function replacingHost(lock?: string): boolean {
  if (!lock) return false;
  const marker = join(dirname(lock), "recovery.json");
  if (!lstatSync(marker, { throwIfNoEntry: false })) return false;
  if (!recoveryAllowed(marker, true)) throw new InstallationBusyError("invalid replacement marker");
  return true;
}

/** Call before storage/journal initialization; keep the returned closure in the runtime scope. */
export function ownInstallation(path: string, latch?: string, purpose: "ordinary" | "recovery" | "exclusive" = "ordinary"): () => void {
  const exclusive = purpose === "exclusive";
  const marker = join(dirname(path), "recovery.json");
  const latched = () => !exclusive && ((latch !== undefined && lstatSync(latch, { throwIfNoEntry: false }) !== undefined) ||
    lstatSync(marker, { throwIfNoEntry: false }) !== undefined && (purpose !== "recovery" || !recoveryAllowed(marker)));
  if (latched()) throw new InstallationBusyError("installation maintenance is active");
  const fd = openSync(path, (exclusive ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o022) !== 0 || ![0, process.geteuid!()].includes(info.uid))
      throw Error('invalid installation ownership file');
    const modeFlag = exclusive ? '--exclusive' : '--shared';
    const child = spawnSync('/usr/bin/flock', [modeFlag, '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 });
    const named = lstatSync(path);
    if (child.error || child.status !== 0 || named.dev !== info.dev || named.ino !== info.ino || latched())
      throw new InstallationBusyError("installation maintenance is active");
  } catch (error) { closeSync(fd); throw error; }
  let closed = false;
  return () => { if (!closed) { closed = true; closeSync(fd); } };
}

/** Exclusive updater/maintenance fence over the shared installation lock. */
export function ownInstallationExclusive(path: string): () => void {
  return ownInstallation(path, undefined, "exclusive");
}

/** Version 2 runner/controller entrypoints require the package-created fence; legacy fixtures opt in. */
export function ownConfiguredRunnerInstallation(config: Readonly<Record<string, unknown>>, recovery = false): () => void {
  const path = config.maintenance_lock;
  if (path === undefined && config.version !== 2) return () => {};
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || path.length > 4096)
    throw new InstallationBusyError("an explicit installation maintenance lock is required");
  try {
    return ownInstallation(path, join(dirname(path), "maintenance.json"), recovery ? "recovery" : "ordinary");
  } catch {
    throw new InstallationBusyError("installation maintenance is active or ownership unavailable");
  }
}

/** The package creates the protected file; runtimes never create or unlink it. */
export function ownConfiguredInstallation(path?: string, purpose: "ordinary" | "recovery" = "ordinary") {
  return Effect.acquireRelease(Effect.try({try: () => path ? ownInstallation(path, join(dirname(path), "maintenance.json"), purpose) : () => {},
    catch: () => new ApplicationError({code:"unavailable",message:"installation maintenance is active or ownership unavailable"})}),
    release => Effect.sync(release));
}
