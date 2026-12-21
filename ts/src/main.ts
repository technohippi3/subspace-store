import { Effect } from "effect";
import { loadConfiguration } from "./runtime/config.ts";
import { startRuntime } from "./runtime/server.ts";
import { recoveryCommand } from "./runtime/recovery.ts";

const controller = new AbortController();
const stop = () => controller.abort();
process.once("SIGINT", stop); process.once("SIGTERM", stop);
const mode = process.argv[2], recovery = mode === "restore" || mode === "recover" || mode === "reconcile" || mode === "maintain";
try {
  if (process.argv.length !== (mode==="reconcile" || mode==='maintain'?5:recovery ? 4 : 3)) throw Error("configuration required");
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const config = yield* loadConfiguration(process.argv[recovery ? 3 : 2]!);
    if (recovery) {
      const report = yield* recoveryCommand(mode, config,process.argv[4]);
      process.stdout.write(JSON.stringify(report) + "\n");
      if (!report.acknowledged) process.exitCode = 2;
      return;
    }
    yield* startRuntime(config);
    process.stdout.write(JSON.stringify({ event: "ready", network: config.network }) + "\n");
    yield* Effect.never;
  })), { signal: controller.signal });
} catch (error) {
  if (controller.signal.aborted && recovery) {
    process.stderr.write("store recovery interrupted; verify durable state before retrying\n");
    process.exitCode = 1;
  } else if (!controller.signal.aborted) {
    if (process.env.SUBSPACE_RECOVERY_DEBUG === "1") process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + "\n");
    process.stderr.write("store runtime failed; configuration, credentials or local services unavailable\n"); process.exitCode = 1;
  }
} finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
