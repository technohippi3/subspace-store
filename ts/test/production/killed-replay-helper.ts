import { join } from "node:path";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { RecoveryHostController } from "../../src/controller/recovery-host.ts";

const root = process.argv[2];
if (!root) throw Error("missing root argument");

const inserted: string[] = [];
const controller = new RecoveryHostController({
  databasePath: join(root, "controller.db"),
  journal: new FileControllerJournal(join(root, "offhost"), "runner"),
  store: { order: () => ({ name: "unused@a", status: "converted", recipient_spk: "5120" + "1".repeat(64) }) },
  btc: { call: () => ({}) },
  spaced: { call: () => ({}) },
  subs: { get: () => ({}), post: () => ({}) },
  subsRead: { get: () => ({}), post: () => ({}) },
  operatorWallet: "made-up-wallet",
  snapshotDir: join(root, "offhost", "snapshots"),
  onInsertReplayRow: row => {
    inserted.push(row.bid);
    if (inserted.length === 2) process.exit(9);
  },
});

await controller.restoreFromJournal();
