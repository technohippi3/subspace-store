// SQLite probes and child preloads are scoped to the measured restore.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

type PeerTiming = { pages: { sshMs: number }[]; decryptMs: number; otherSshMs: number };
export function startRestoreTiming(directory: string) {
  const file = join(directory, "client-times.jsonl");
  writeFileSync(file, "", { mode: 0o600 });
  const previousOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [previousOptions, "--import=" + new URL("./client-timing.mts", import.meta.url).href].filter(Boolean).join(" ");
  process.env.SUBSPACE_REPLAY_CLIENT_TIMES = file;

  let databaseWriteMs = 0;
  const run = StatementSync.prototype.run, exec = DatabaseSync.prototype.exec;
  StatementSync.prototype.run = function (...args: unknown[]) {
    const start = performance.now();
    try { return Reflect.apply(run, this, args); } finally { databaseWriteMs += performance.now() - start; }
  };
  DatabaseSync.prototype.exec = function (sql: string) {
    const start = performance.now();
    try { return exec.call(this, sql); } finally { databaseWriteMs += performance.now() - start; }
  };
  return () => {
    DatabaseSync.prototype.exec = exec;
    StatementSync.prototype.run = run;
    if (previousOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousOptions;
    delete process.env.SUBSPACE_REPLAY_CLIENT_TIMES;
    const children: PeerTiming[] = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(row => JSON.parse(row));
    const pages = children.flatMap(child => child.pages);
    return { pages, sshPageMs: pages.reduce((sum, page) => sum + page.sshMs, 0),
      otherSshMs: children.reduce((sum, child) => sum + child.otherSshMs, 0),
      decryptionMs: children.reduce((sum, child) => sum + child.decryptMs, 0), databaseWriteMs };
  };
}
