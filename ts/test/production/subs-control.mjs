import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, url, action] = process.argv.slice(2);
if (!root || !url || !["stop", "start"].includes(action)) process.exit(2);
writeFileSync(join(root, "subs-control"), action);
appendFileSync(join(root, "subs-control-log"), `${action}\n`);
const deadline = Date.now() + 5000;
async function answers() {
  try { return (await fetch(url + "/status", { signal: AbortSignal.timeout(500) })).ok; }
  catch { return false; }
}
while (Date.now() < deadline) {
  const up = await answers();
  if (action === "stop" && !up || action === "start" && up) process.exit(0);
  await new Promise(done => setTimeout(done, 20));
}
process.exit(1);
