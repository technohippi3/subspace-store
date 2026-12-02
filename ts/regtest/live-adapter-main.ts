import { readFileSync } from "node:fs";
import { startLiveAdapter, type LiveAdapterConfig } from "./live-adapter.ts";

if (!process.argv[2]) throw Error("live adapter configuration required");
const config = JSON.parse(readFileSync(process.argv[2], "utf8")) as LiveAdapterConfig;
const adapter = await startLiveAdapter(config);
process.stdout.write(JSON.stringify({ url: adapter.url }) + "\n");
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  if (closing) return;
  closing = true;
  void adapter.close().then(() => { process.exitCode = 0; });
});
