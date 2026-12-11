/** Run isolated Bitcoin Core regtest qualification inside a loopback-only network namespace without shell wrappers. */
import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const TS_DIR = resolve(fileURLToPath(new URL("../", import.meta.url)));

function runChild(binary: string, args: string[], env: NodeJS.ProcessEnv = process.env): number {
  const result = spawnSync(binary, args, {
    cwd: TS_DIR,
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function main(): void {
  const argv = process.argv.slice(2);

  if (argv[0] === "--inner") {
    execFileSync("ip", ["link", "set", "lo", "up"], { stdio: "inherit" });
    process.exitCode = runChild(
      process.execPath,
      ["--test", ...argv.slice(1)],
      { ...process.env, SUBSPACE_CORE_REGTEST_ISOLATED: "1" },
    );
    return;
  }

  if (argv[0] === "--inner-ci") {
    const uid = argv[1];
    const gid = argv[2];
    const testFiles = argv.slice(3);
    if (!uid || !gid || !/^\d+$/.test(uid) || !/^\d+$/.test(gid)) {
      throw Error("invalid caller uid/gid for CI network namespace");
    }
    execFileSync("ip", ["link", "set", "lo", "up"], { stdio: "inherit" });
    process.exitCode = runChild("setpriv", [
      "--reuid",
      uid,
      "--regid",
      gid,
      "--clear-groups",
      "--no-new-privs",
      "--reset-env",
      "env",
      "SUBSPACE_CORE_REGTEST_ISOLATED=1",
      process.execPath,
      "--test",
      ...testFiles,
    ]);
    return;
  }

  const ciMode = argv[0] === "--ci";
  const targets = (ciMode ? argv.slice(1) : argv);
  const testFiles = targets.length > 0 ? targets : ["regtest/core.test.ts"];

  if (ciMode) {
    if (process.env.CI !== "true" || process.env.GITHUB_ACTIONS !== "true") {
      throw Error("use npm run test:core outside hosted GitHub Actions CI");
    }
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined || uid === 0) {
      throw Error("start CI qualification as an unprivileged caller");
    }
    process.exitCode = runChild("sudo", [
      "-n",
      "--",
      "unshare",
      "--net",
      "--",
      process.execPath,
      SELF,
      "--inner-ci",
      String(uid),
      String(gid),
      ...testFiles,
    ]);
    return;
  }

  process.exitCode = runChild("unshare", [
    "-rn",
    process.execPath,
    SELF,
    "--inner",
    ...testFiles,
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
