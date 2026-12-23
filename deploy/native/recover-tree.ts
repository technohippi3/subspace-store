/** Private restored-directory ownership validation and adoption. */
import { chownSync, closeSync, constants, fsyncSync, lstatSync, openSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { requireCondition } from "./common.ts";

export function privateTree(directoryInput: string, uid: number, gid: number): void {
  const directory = resolve(directoryInput);
  const rootInfo = lstatSync(directory, { throwIfNoEntry: false });
  requireCondition(rootInfo !== undefined && rootInfo.isDirectory() && !rootInfo.isSymbolicLink(), "unsafe-restored-directory");
  const device = statSync(directory).dev;
  const selected: string[] = [directory];
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      requireCondition(selected.length < 16384, "restored-tree-too-large");
      const full = join(cur, entry.name);
      selected.push(full);
      const info = lstatSync(full);
      if (info.isDirectory() && !info.isSymbolicLink()) walk(full);
    }
  };
  walk(directory);

  for (const p of selected) {
    const info = lstatSync(p);
    requireCondition(
      !info.isSymbolicLink() && info.dev === device && (info.uid === 0 || info.uid === uid),
      "unsafe-restored-owner",
    );
    requireCondition(info.isDirectory() || (info.isFile() && info.nlink === 1), "unsafe-restored-object");
    requireCondition((info.mode & 0o077) === 0, "unsafe-restored-permissions");
  }

  for (const p of [...selected].reverse()) {
    if (lstatSync(p).uid === 0) {
      chownSync(p, uid, gid);
    }
    const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
