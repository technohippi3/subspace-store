/** Disposable host-recovery process fixture. It invokes the production
 * controller recovery implementation with explicit serialized inputs. */
import { readFileSync } from "node:fs";
import { runControllerRecovery } from "../../src/runtime/controller-recovery.ts";
import type { RuntimeConfig } from "../../src/runtime/config.ts";
import type { RecoveryInventory } from "../../src/application/reconciliation-records.ts";

const [configFile, hostFile, inventoryFile] = process.argv.slice(2);
if (!configFile || !hostFile || !inventoryFile) throw Error("usage: controller-recovery-process.ts config host inventory");
const config = JSON.parse(readFileSync(configFile, "utf8")) as RuntimeConfig;
const inventory = JSON.parse(readFileSync(inventoryFile, "utf8")) as RecoveryInventory;
// Crash only this disposable process at the native-directory publication
// boundaries. Leave the production implementation and its caller untouched.
const crash = process.argv[5];
if (crash) {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { BatchDatabase } = await import("../../src/controller/database.ts");
  const kill = () => process.kill(process.pid, "SIGKILL");
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from).includes(".restoring-") && crash === "before-rename") kill();
    rename(from, to);
  };
  syncBuiltinESMExports();
  const mark = BatchDatabase.prototype.markSubsRestored;
  BatchDatabase.prototype.markSubsRestored = function (n, name) {
    if (crash === "before-marker") kill();
    mark.call(this, n, name);
    if (crash === "after-marker") kill();
  };
}
const result = await runControllerRecovery(hostFile, config, inventory);
console.log(JSON.stringify({ result }));
