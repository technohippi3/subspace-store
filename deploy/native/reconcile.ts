#!/usr/bin/env node
/** One shipped offline maintenance or full-restore reconciliation command. */
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { command, config, jsonFile, requireCondition } from "./common.ts";
import { maintenanceView } from "./maintenance-view.ts";

function main(): void {
  const argv = process.argv.slice(2);
  try {
    requireCondition(argv.length === 2 && argv[0] === "--config" && Boolean(argv[1]));
    const value = config(argv[1]!);
    const release = realpathSync(String(value.currentPath));
    const runtime = jsonFile(value.storeConfig);
    let mode: "reconcile" | "maintain";
    const db = new DatabaseSync(resolve(String(runtime.database)), { readOnly: true });
    try {
      const row = db.prepare("select version,restored from store_meta where id=1").get() as
        | { version?: number; restored?: number }
        | undefined;
      requireCondition(
        row !== undefined && row.version === 1 && (row.restored === 0 || row.restored === 1),
        "unrecognized-store-schema",
      );
      mode = row.restored ? "reconcile" : "maintain";
    } finally {
      db.close();
    }
    command(["/usr/bin/systemctl", "start", `subspace-secrets-${value.installation}-maintenance.service`], { timeout: 35 });
    const view = maintenanceView(value, release);
    let result: Record<string, any>;
    try {
      const raw = command(
        [join(release, "bin/node"), join(release, "app/ts/src/main.ts"), mode, view.storeFile, view.runnerFile],
        { cwd: join(release, "app/ts"), timeout: 300 },
      );
      result = JSON.parse(raw.toString("utf8")) as Record<string, any>;
    } finally {
      view.close();
    }
    requireCondition(
      result?.ready === true && result?.acknowledged === true && result?.sales_paused === true,
      "paused-reconciliation-not-ready",
    );
    process.stdout.write(JSON.stringify({ ...result, mode }) + "\n");
  } catch {
    process.stdout.write(
      JSON.stringify({ ready: false, acknowledged: false, sales_paused: true, code: "paused-reconciliation-refused" }) + "\n",
    );
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
