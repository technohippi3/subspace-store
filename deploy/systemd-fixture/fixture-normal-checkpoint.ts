/** Drive the real product remoteCheckpoint method inside the disposable platform guest. */

import { closeSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const release = resolve(HERE, "../..");
const { Effect } = await import(pathToFileURL(join(release, "app/ts/pinned-effect.ts")).href) as typeof import("../../ts/test/fixtures/pinned-effect.ts");
const { config, jsonFile, paths } = (await import(pathToFileURL(join(release, "native/common.ts")).href)) as {
  config: (path: string) => Record<string, any>;
  jsonFile: (path: string) => Record<string, any>;
  paths: (value: Record<string, any>) => { lock: string; latch: string };
};
const { acquire } = (await import(pathToFileURL(join(release, "native/fence.ts")).href)) as {
  acquire: (path: string, opts: { latch: string }) => number;
};
const { remoteCheckpoint } = (await import(pathToFileURL(join(release, "app/ts/src/controller/checkpoint.ts")).href)) as {
  remoteCheckpoint: (opts: Record<string, unknown>) => {
    snapshot: (
      label: string,
      ctrlJournal: { sequence: number; hash: string | null },
    ) => import("../../ts/test/fixtures/pinned-effect.ts").Effect.Effect<{
      directory: string;
      objects: number;
      storeJournal: { sequence: number };
      controllerJournal: { sequence: number };
    }, Error>;
  };
};
const { RecoveryCommand } = (await import(pathToFileURL(join(release, "app/ts/src/storage/ssh-journal.ts")).href)) as {
  RecoveryCommand: new (node: string, client: string, config: string) => unknown;
};
const configPath = process.argv[2];
if (!configPath) throw Error("usage: checkpoint.ts <installation.json>");

const value = config(configPath);
const runtime = jsonFile(value.storeConfig);
const runner = jsonFile(value.runnerConfig);
const owner = acquire(paths(value).lock, { latch: paths(value).latch });

try {
  const roleDir = join(String(jsonFile(value.secretsConfig).outputRoot), "maintenance");
  const settings = jsonFile(value.recoveryConfig);
  settings.identityFile = join(roleDir, "recovery-ssh-key");
  settings.encryptionKeyFile = join(roleDir, "recovery-key");
  mkdirSync(String(value.runtimeDirectory), { recursive: true, mode: 0o700 });
  const tempDir = mkdtempSync(join(String(value.runtimeDirectory), "fixture-checkpoint-"));
  try {
    const backendFile = join(tempDir, "backend.json");
    writeFileSync(backendFile, JSON.stringify(settings), { mode: 0o600 });
    const backend = new RecoveryCommand(
      join(release, "bin/node"),
      join(release, "client/client.ts"),
      backendFile,
    );
    const fenceCommand = (op: "stop" | "start") => [
      join(release, "bin/node"),
      join(release, "native/subs-fence.ts"),
      "--config",
      String(value._file),
      op,
    ];
    const cp = remoteCheckpoint({
      snapshotDirectory: String(runner.controller.snapshot_dir),
      subsDataDirectory: String(runner.subs.data_dir),
      storeDatabase: String(runtime.database),
      controllerDatabase: join(String(runner.controller.dir), "controller.db"),
      subsUrl: String(runner.subs.url),
      stopCommand: fenceCommand("stop"),
      startCommand: fenceCommand("start"),
      backend,
      commandTimeoutMilliseconds: 30_000,
      readyTimeoutMilliseconds: 15_000,
      onSubsStopped: async () => {
        const gate = String(value.runtimeDirectory);
        writeFileSync(join(gate, "normal-snapshot.ready"), "stopped-and-masked");
        const deadline = performance.now() + 30_000;
        while (!existsSync(join(gate, "normal-snapshot.continue"))) {
          if (performance.now() > deadline) throw Error("fixture gate deadline");
          await new Promise(r => setTimeout(r, 20));
        }
      },
    });
    const result = await Effect.runPromise(cp.snapshot("ordinary-platform", { sequence: 0, hash: null }));
    const ctrlSeq = (result.controllerJournal as { sequence: number }).sequence;
    const storeSeq = (result.storeJournal as { sequence: number }).sequence;
    process.stdout.write(
      JSON.stringify({
        directory: result.directory,
        objects: result.objects,
        store_journal: storeSeq,
        controller_journal: ctrlSeq,
      }) + "\n",
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
} finally {
  closeSync(owner);
}
