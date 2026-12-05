import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, url, action] = process.argv.slice(2);
if (!root || !url || !["stop", "start"].includes(action)) process.exit(2);
writeFileSync(join(root, "subs-control"), action);
appendFileSync(join(root, "subs-control-log"), `${action}\n`);
const deadline = Date.now() + 5000;
// The same rule as the checkpoint's shutdown check: only a refused
// connection is stopped. A slow or reset reply means the stand-in may still
// be listening, so stop keeps waiting instead of reporting success early.
async function state() {
  try { return (await fetch(url + "/status", { signal: AbortSignal.timeout(500) })).ok ? "up" : "unknown"; }
  catch (error) { return error?.cause?.code === "ECONNREFUSED" ? "down" : "unknown"; }
}
while (Date.now() < deadline) {
  const now = await state();
  if (action === "stop" && now === "down" || action === "start" && now === "up") process.exit(0);
  await new Promise(done => setTimeout(done, 20));
}
process.exit(1);
