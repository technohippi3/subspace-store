/** Run the shipped seller CLI with fresh maintenance-role references. */
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { maintenanceView } from "./maintenance-view.ts";
import { installationConfig, require } from "./service-launch.ts";

async function runCaptured(argumentsList: string[], cwd: string | undefined, timeout: number): Promise<Buffer> {
  require(argumentsList.length > 0 && argumentsList.every(argument => !argument.includes("\0") && argument.length <= 4096));
  const child = spawn("/usr/bin/prlimit", ["--fsize=4194304:4194304", "--", argumentsList[0]!, ...argumentsList.slice(1)], {
    cwd, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  const chunks: Buffer[] = [];
  let oversized = false, expired = false, spawnError: Error | undefined, written = 0;
  child.stdout.on("data", part => {
    if (written + part.length > 4 * 1024 * 1024) {
      oversized = true;
      child.kill("SIGKILL");
      return;
    }
    chunks.push(part);
    written += part.length;
  });
  const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, timeout);
  const result = await new Promise<{ status: number | null }>(resolveResult => {
    child.once("error", error => { spawnError = error; resolveResult({ status: null }); });
    child.once("close", status => resolveResult({ status }));
  });
  clearTimeout(timer);
  require(!spawnError && !oversized && !expired && result.status === 0);
  return Buffer.concat(chunks);
}

function argumentsConfig(argv: string[]): { config: string; rest: string[] } {
  require(argv.length >= 2 && argv[0] === "--config" && typeof argv[1] === "string" && argv[1].length > 0);
  return { config: argv[1], rest: argv.slice(2) };
}

async function main(): Promise<void> {
  try {
    const args = argumentsConfig(process.argv.slice(2));
    const config = installationConfig(args.config);
    const release = realpathSync(config.currentPath);
    await runCaptured(["/usr/bin/systemctl", "start", `subspace-secrets-${config.installation}-maintenance.service`], undefined, 35000);
    const view = maintenanceView(config as unknown as Record<string, unknown>, release);
    let result: Buffer;
    try {
      result = await runCaptured([join(release, "bin/node"), join(release, "app/ts/src/seller.ts"), view.storeFile, ...args.rest], join(release, "app/ts"), 60000);
    } finally { view.close(); }
    process.stdout.write(result);
  } catch {
    process.stderr.write("seller command unavailable; inspect private host diagnostics\n");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void main();
