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
const result = await runControllerRecovery(hostFile, config, inventory);
console.log(JSON.stringify({ result }));
