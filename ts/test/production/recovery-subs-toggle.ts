import { writeFileSync } from "node:fs";

const [controlFile, url, action] = process.argv.slice(2);
if (!controlFile || !url || (action !== "stop" && action !== "start")) process.exit(2);
const targetUrl = url;

writeFileSync(controlFile, action);
const deadline = Date.now() + 5_000;

async function poll(): Promise<"up" | "down" | "unknown"> {
  try {
    const res = await fetch(targetUrl.replace(/\/$/, "") + "/status", { signal: AbortSignal.timeout(500) });
    return res.ok ? "up" : "unknown";
  } catch (error) {
    return (error as { cause?: { code?: unknown } }).cause?.code === "ECONNREFUSED" ? "down" : "unknown";
  }
}

while (Date.now() < deadline) {
  const cur = await poll();
  if ((action === "stop" && cur === "down") || (action === "start" && cur === "up")) process.exit(0);
  await new Promise(resolve => setTimeout(resolve, 20));
}
process.exit(1);
