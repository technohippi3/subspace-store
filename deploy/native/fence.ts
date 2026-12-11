/** Shared and exclusive host installation lifecycle locks via Linux flock. */
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { Refused, requireCondition } from "./common.ts";

export function acquire(
  path: string,
  options: { exclusive?: boolean; latch?: string } = {},
): number {
  const { exclusive = false, latch } = options;
  const latched = () => latch !== undefined && lstatSync(latch, { throwIfNoEntry: false }) !== undefined;
  if (latched()) throw new Refused("installation-maintenance-active");
  const flags = (exclusive ? constants.O_RDWR | constants.O_CREAT : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  try {
    fd = openSync(path, flags, 0o644);
  } catch {
    throw new Refused("installation-maintenance-active");
  }
  try {
    const info = fstatSync(fd);
    const uid = process.geteuid?.() ?? 0;
    requireCondition(
      info.isFile() && info.nlink === 1 && (info.mode & 0o022) === 0 && (info.uid === 0 || info.uid === uid),
      "unsafe-lifecycle-lock",
    );
    const modeFlag = exclusive ? "--exclusive" : "--shared";
    const child = spawnSync("/usr/bin/flock", [modeFlag, "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
      timeout: 5_000,
    });
    const named = lstatSync(path);
    if (child.error || child.status !== 0 || named.dev !== info.dev || named.ino !== info.ino || latched()) {
      throw new Refused(exclusive ? "installation-writers-active" : "installation-maintenance-active");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
