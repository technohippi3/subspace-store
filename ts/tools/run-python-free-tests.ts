import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const deploy = join(resolve(root, ".."), "deploy");
const manifest = JSON.parse(readFileSync(join(root, "test/python-free-manifest.json"), "utf8")) as string[];
const files = process.argv.slice(2).length ? process.argv.slice(2) : manifest;
if (!files.length || new Set(files).size !== files.length) throw Error("python-free test manifest must contain unique nonempty entries");
for (const file of files) if (!existsSync(join(root, file))) throw Error(`python-free test missing: ${file}`);
for (const required of ["/usr/bin/bwrap", "/usr/bin/flock", "/usr/bin/prlimit", "/usr/bin/openssl"]) if (!existsSync(required)) throw Error(`python-free prerequisite missing: ${required}`);
const innerNode = "/node", scratch = join(tmpdir(), `python-free-tests-${process.pid}`); mkdirSync(scratch, { recursive: true });
const launcherFile = "test/production/native-service-launch.test.ts";
const subsStartupFile = "test/production/native-subs-start.test.ts";
const sellerCommandFile = "test/production/native-seller-command.test.ts";
const profileGenerateFile = "test/production/native-profile-generate.test.ts";
const launcherFixtureId = `python-free-${process.pid}`;
const launcherFixtureUsed = files.includes(launcherFile) || files.includes(subsStartupFile) || files.includes(sellerCommandFile);
const profileFixtureUsed = files.includes(profileGenerateFile);
const exportFixtureUsed = files.includes("test/production/certificate-export.test.ts");
if (exportFixtureUsed) {
  const source = resolve(root, "../native/export/target"), destination = join(scratch, "native-export");
  mkdirSync(join(destination, "release"), { recursive: true });
  for (const file of ["release/subspace-certificate-tools", "native-artifact.json"]) {
    copyFileSync(join(source, file), join(destination, file));
  }
}
const base = [
  "--unshare-all", "--share-net", "--die-with-parent", "--tmpfs", "/", "--dev", "/dev", "--proc", "/proc",
  "--dir", "/usr", "--ro-bind", "/usr/lib", "/usr/lib", "--dir", "/usr/bin",
  "--ro-bind", "/usr/bin/flock", "/usr/bin/flock", "--ro-bind", "/usr/bin/bwrap", "/usr/bin/bwrap",
    "--ro-bind", "/usr/bin/prlimit", "/usr/bin/prlimit", "--ro-bind", "/usr/bin/openssl", "/usr/bin/openssl",
];
if (existsSync("/usr/lib64")) base.push("--ro-bind", "/usr/lib64", "/usr/lib64");
base.push("--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--dir", "/etc");
if (existsSync("/etc/ld.so.cache")) base.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
base.push(
  "--ro-bind", process.execPath, innerNode,
  "--dir", "/workspace",
);
if (existsSync(deploy)) base.push("--ro-bind", deploy, "/workspace/deploy");
base.push(
  "--ro-bind", root, "/workspace/ts", "--chdir", "/workspace/ts",
  "--bind", scratch, "/tmp", "--setenv", "PATH", "/tmp/no-python-path", "--setenv", "TMPDIR", "/tmp", "--setenv", "HOME", "/tmp",
  "--setenv", "SUBSPACE_LAUNCH_FIXTURE_ID", launcherFixtureId, "--setenv", "SUBSPACE_PYTHON_FREE", "1",
);
const started = new Date().toISOString(), began = Date.now();
const cases: Record<string, string[]> = {}, outputs: string[] = [], errors: string[] = [];
let exitCode: number | null = 0, signal: NodeJS.Signals | null = null, spawnError: string | null = null;
for (const file of files) {
  const result = spawnSync("/usr/bin/bwrap", [...base, innerNode, "--test", "--test-reporter=tap", file], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const stdout = result.stdout ?? "", stderr = result.stderr ?? "";
  process.stdout.write(stdout); process.stderr.write(stderr); outputs.push(stdout); errors.push(stderr);
  cases[file] = [...new Set([...stdout.matchAll(/^ok \d+ - (?!.*#\s*(?:SKIP|skip|TODO|todo))([A-Z]\d+):/gm)].flatMap(match => match[1] ? [match[1]] : []))].sort();
  if (result.error) { spawnError = result.error.message; exitCode = null; break; }
  if (result.status !== 0 || result.signal) { exitCode = result.status; signal = result.signal; break; }
}
const record = {
  schema: 1, revision: process.env.GITHUB_SHA ?? "uncommitted", started, duration_ms: Date.now() - began,
  files, cases, exit_code: exitCode, signal, error: spawnError,
  setup: [
    ...exportFixtureUsed ? ["The pinned native exporter and its build manifest are copied into the test scratch directory before sandbox entry"] : [],
    ...launcherFixtureUsed ? ["launcher fixture units and Python-free test services are generated and executed inside the Python-free sandbox"] : [],
    ...profileFixtureUsed ? ["O141 reads SHA-256-pinned reference bytes and compares the TypeScript generator output and file modes inside the sandbox"] : [],
  ],
  boundary: "bwrap: tmpfs root, invalid PATH, no Python executable bind; --share-net shares the host network namespace and does not enforce loopback-only access",
  stdout: outputs.join("").slice(-200000), stderr: errors.join("").slice(-200000),
};
const output = process.env.SUBSPACE_PYTHON_FREE_RESULT ?? join(tmpdir(), `python-free-tests-${process.pid}.json`);
mkdirSync(dirname(output), { recursive: true }); writeFileSync(output, JSON.stringify(record, null, 2) + "\n");
console.error(`python-free result: ${output}`);
process.exit(exitCode ?? 1);
