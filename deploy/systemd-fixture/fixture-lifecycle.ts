#!/usr/bin/env node
/** Bounded fake upstream receipts for actual package/systemd tests. */
import { closeSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { config, jsonFile, paths } = (await import(pathToFileURL(join(HERE, "native/common.ts")).href)) as {
  config: (path: string) => Record<string, any>;
  jsonFile: (path: string) => Record<string, any>;
  paths: (value: Record<string, any>) => { lock: string; latch: string };
};
const { acquire } = (await import(pathToFileURL(join(HERE, "native/fence.ts")).href)) as {
  acquire: (path: string, opts: { latch: string }) => number;
};
const [operation, file] = process.argv.slice(2);
if (!operation || !file) throw Error("usage: fixture-lifecycle.ts <operation> <config>");

const value = config(file);
const runtime = jsonFile(value.storeConfig);

if (operation === "preflight") {
  process.stdout.write(JSON.stringify({ ready: true, network: value.network }) + "\n");
} else {
  const owner = acquire(paths(value).lock, { latch: paths(value).latch });
  try {
    const release = JSON.parse(readFileSync(join(HERE, "fixture-version.json"), "utf8")) as { fail?: boolean };
    if (release.fail) {
      process.stdout.write(JSON.stringify({ ready: false, acknowledged: false }) + "\n");
      process.exitCode = 2;
    } else {
      let ready = false;
      {
        const db = new DatabaseSync(String(runtime.database));
        try {
          if (operation === "reconcile") {
            db.exec("update fixture_settings set reconciled=1");
          }
          const row = db.prepare("select reconciled from fixture_settings").get() as { reconciled?: number } | undefined;
          ready = row?.reconciled === 1;
        } finally {
          db.close();
        }
      }
      const runner = jsonFile(value.runnerConfig);
      mkdirSync(String(runner.controller.dir), { recursive: true, mode: 0o700 });
      {
        const cdb = new DatabaseSync(join(String(runner.controller.dir), "controller.db"));
        try {
          cdb.exec(`
            create table if not exists batches (
              bid text primary key, space text not null, members text not null,
              digest text not null, state text not null, prior_root text, root text,
              delegate_in text, fee_rate integer, txid text, mined_height integer,
              intent integer not null default 0, attempted integer not null default 0,
              supersedes text, answer text, raw text, recovery_paused integer not null default 0,
              ancestors text, entry_key text, release_failed text
            );
            create table if not exists alerts (n integer primary key, kind text, bid text, detail text);
            create table if not exists recoveries (
              n integer primary key, snapshot text, restored_at real not null, subs_at real,
              replayed_at real, reconciled_at real, ready_at real,
              journal_seq integer, journal_sha256 text
            );
          `);
        } finally {
          cdb.close();
        }
      }
      process.stdout.write(JSON.stringify({ ready, acknowledged: ready }) + "\n");
    }
  } finally {
    closeSync(owner);
  }
}
