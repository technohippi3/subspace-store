import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");

/** Names the exact commit only for a verified clean checkout of this
 * repository. A dirty or foreign tree, or a CI-provided GITHUB_SHA that
 * differs from HEAD, yields "uncommitted", which the release gate rejects. */
function checkoutRevision(): { revision: string; reason: string | null } {
  const repository = realpathSync(resolve(root, ".."));
  const git = (...args: string[]) => spawnSync("git", ["-C", repository, ...args], { encoding: "utf8" });
  const top = git("rev-parse", "--show-toplevel"), head = git("rev-parse", "--verify", "HEAD^{commit}");
  if (top.status !== 0 || head.status !== 0) return { revision: "uncommitted", reason: "no git checkout" };
  if (realpathSync(top.stdout.trim()) !== repository) return { revision: "uncommitted", reason: "tests are not at the checkout root" };
  const status = git("status", "--porcelain=v1", "--untracked-files=normal");
  if (status.status !== 0 || status.stdout !== "") return { revision: "uncommitted", reason: "working tree differs from HEAD" };
  const revision = head.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) return { revision: "uncommitted", reason: "HEAD is not a 40-digit commit" };
  const ci = process.env.GITHUB_SHA;
  if (ci !== undefined && ci !== revision) return { revision: "uncommitted", reason: "GITHUB_SHA differs from HEAD" };
  return { revision, reason: null };
}

let explicitOutput: string | undefined;
const rawArgs = process.argv.slice(2);
const requestedFiles: string[] = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === "--output" && rawArgs[i + 1]) {
    explicitOutput = resolve(rawArgs[++i]!);
  } else if (rawArgs[i]!.startsWith("--output=")) {
    explicitOutput = resolve(rawArgs[i]!.slice("--output=".length));
  } else {
    requestedFiles.push(rawArgs[i]!);
  }
}

const before = checkoutRevision();
const repository = realpathSync(resolve(root, ".."));
const deploy = join(repository, "deploy");
const manifest = JSON.parse(readFileSync(join(root, "test/python-free-manifest.json"), "utf8")) as string[];
const files = requestedFiles.length ? requestedFiles : manifest;
if (!files.length || new Set(files).size !== files.length) throw Error("python-free test manifest must contain unique nonempty entries");
for (const file of files) if (!existsSync(join(root, file))) throw Error(`python-free test missing: ${file}`);
for (const required of ["/usr/bin/bwrap", "/usr/bin/flock", "/usr/bin/openssl"]) {
  if (!existsSync(required)) throw Error(`python-free prerequisite missing: ${required}`);
}

const innerNode = "/node";
const scratch = mkdtempSync(join(tmpdir(), "python-free-tests-"));
const npmCache = join(scratch, "npm-cache");
const launcherFile = "test/production/native-service-launch.test.ts";
const subsStartupFile = "test/production/native-subs-start.test.ts";
const sellerCommandFile = "test/production/native-seller-command.test.ts";
const profileGenerateFile = "test/production/native-profile-generate.test.ts";
const nativePackageFile = "test/production/native-package.test.ts";
const launcherFixtureId = `python-free-${process.pid}`;
const launcherFixtureUsed = files.includes(launcherFile) || files.includes(subsStartupFile) || files.includes(sellerCommandFile);
const profileFixtureUsed = files.includes(profileGenerateFile);
const exportFixtureUsed = files.includes("test/production/certificate-export.test.ts");
const packageFixtureUsed = files.includes(nativePackageFile);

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
  "--ro-bind", "/usr/bin/openssl", "/usr/bin/openssl",
];
if (existsSync("/usr/lib64")) base.push("--ro-bind", "/usr/lib64", "/usr/lib64");
base.push("--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--dir", "/etc");
if (existsSync("/etc/ld.so.cache")) base.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
base.push("--ro-bind", process.execPath, innerNode, "--dir", "/workspace");
if (existsSync(deploy)) base.push("--ro-bind", deploy, "/workspace/deploy");
base.push(
  "--ro-bind", root, "/workspace/ts", "--chdir", "/workspace/ts",
  "--bind", scratch, "/tmp", "--setenv", "PATH", "/tmp/no-python-path", "--setenv", "TMPDIR", "/tmp", "--setenv", "HOME", "/tmp",
  "--setenv", "SUBSPACE_LAUNCH_FIXTURE_ID", launcherFixtureId, "--setenv", "SUBSPACE_PYTHON_FREE", "1",
);

function buildSandboxArgs(file: string): string[] {
  if (file !== nativePackageFile) {
    return [...base, innerNode, "--test", "--test-reporter=tap", file];
  }
  const nodeExec = realpathSync(process.execPath);
  const nodeDir = dirname(nodeExec);
  const pkgArgs = [...base];
  // Bind non-Python host qualification tools into /usr/bin (no python or python3 binary is bound anywhere)
  const hostTools = [
    "/usr/bin/docker",
    "/usr/bin/qemu-system-x86_64",
    "/usr/bin/qemu-img",
    "/usr/bin/genisoimage",
    "/usr/bin/gpgv",
    "/usr/bin/ssh",
    "/usr/bin/scp",
    "/usr/bin/ssh-keygen",
    "/usr/bin/git",
    "/usr/bin/tar",
    "/usr/bin/gzip",
    "/usr/bin/timeout",
    "/usr/bin/mkfifo",
    "/usr/bin/sync",
    "/usr/bin/env",
  ];
  for (const tool of hostTools) {
    if (existsSync(tool)) pkgArgs.push("--ro-bind", tool, tool);
  }
  const shSource = existsSync("/usr/bin/sh") ? "/usr/bin/sh" : "/bin/sh";
  if (existsSync(shSource)) pkgArgs.push("--ro-bind", realpathSync(shSource), "/usr/bin/sh");
  pkgArgs.push("--symlink", "usr/bin", "/bin");
  if (existsSync("/dev/kvm")) pkgArgs.push("--dev-bind", "/dev/kvm", "/dev/kvm");
  if (existsSync("/usr/share")) pkgArgs.push("--ro-bind", "/usr/share", "/usr/share");
  for (const etcItem of ["/etc/passwd", "/etc/group", "/etc/resolv.conf", "/etc/hosts", "/etc/ssl", "/etc/ca-certificates"]) {
    if (existsSync(etcItem)) pkgArgs.push("--ro-bind", etcItem, etcItem);
  }
  if (existsSync("/var/run/docker.sock")) {
    pkgArgs.push("--dir", "/var", "--dir", "/var/run", "--bind", "/var/run/docker.sock", "/var/run/docker.sock");
  }
  if (existsSync("/run/docker.sock")) {
    pkgArgs.push("--dir", "/run", "--bind", "/run/docker.sock", "/run/docker.sock");
  }
  // npm writes to its cache even when every package is already in it. Give it
  // an empty one in scratch, and never mount the host's cache. npm reads the
  // variable in either case, so an inherited uppercase one could win.
  mkdirSync(npmCache, { recursive: true, mode: 0o700 });
  pkgArgs.push("--unsetenv", "NPM_CONFIG_CACHE", "--setenv", "npm_config_cache", npmCache);
  const cachedVmImage = process.env.SUBSPACE_PACKAGE_VM_IMAGE;
  if (cachedVmImage && existsSync(cachedVmImage)) {
    const realImg = realpathSync(cachedVmImage);
    pkgArgs.push("--ro-bind", realImg, realImg, "--setenv", "SUBSPACE_PACKAGE_VM_IMAGE", realImg);
  }
  for (const envVar of ["SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY", "SUBSPACE_PACKAGE_DIAGNOSTICS_DIRECTORY"] as const) {
    const dir = process.env[envVar];
    if (dir) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const realDir = realpathSync(dir);
      pkgArgs.push("--bind", realDir, realDir, "--setenv", envVar, realDir);
    }
  }
  const nodePrefix = dirname(nodeDir);
  const nodeBind = nodePrefix !== "/" && nodePrefix !== "/usr" ? nodePrefix : nodeDir;
  // Bind scratch and repository at their exact host paths so host dockerd resolves bind mounts cleanly
  pkgArgs.push(
    "--ro-bind", nodeBind, nodeBind,
    "--ro-bind", repository, repository,
    "--bind", scratch, scratch,
    "--setenv", "PATH", `${nodeDir}:/usr/bin:/bin`,
    "--setenv", "TMPDIR", scratch,
    "--setenv", "SUBSPACE_PACKAGE_SOURCE_ROOT", repository,
    nodeExec, "--test", "--test-reporter=tap", file,
  );
  return pkgArgs;
}

const started = new Date().toISOString(), began = Date.now();
const cases: Record<string, string[]> = {}, outputs: string[] = [], errors: string[] = [];
let exitCode: number | null = 0, signal: NodeJS.Signals | null = null, spawnError: string | null = null;
try {
  for (const file of files) {
    const result = spawnSync("/usr/bin/bwrap", buildSandboxArgs(file), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const stdout = result.stdout ?? "", stderr = result.stderr ?? "";
    process.stdout.write(stdout); process.stderr.write(stderr); outputs.push(stdout); errors.push(stderr);
    cases[file] = [...new Set([...stdout.matchAll(/^ok \d+ - (?!.*#\s*(?:SKIP|skip|TODO|todo))([A-Z]\d+):/gm)].flatMap(match => match[1] ? [match[1]] : []))].sort();
    if (result.error) { spawnError = result.error.message; exitCode = null; break; }
    if (result.status !== 0 || result.signal) { exitCode = result.status; signal = result.signal; break; }
  }
} finally {
  rmSync(npmCache, { recursive: true, force: true });
}
const after = checkoutRevision();
const revision = before.revision === after.revision ? before.revision : "uncommitted";
const revisionReason = before.reason ?? after.reason ?? (revision === before.revision ? null : "checkout changed during the run");
if (revisionReason) console.error(`python-free revision: uncommitted (${revisionReason})`);
const record = {
  schema: 1, revision, started, duration_ms: Date.now() - began,
  files, cases, exit_code: exitCode, signal, error: spawnError,
  setup: [
    ...exportFixtureUsed ? ["The pinned native exporter and its build manifest are copied into the test scratch directory before sandbox entry"] : [],
    ...launcherFixtureUsed ? ["launcher fixture units and Python-free test services are generated and executed inside the Python-free sandbox"] : [],
    ...profileFixtureUsed ? ["O141 reads SHA-256-pinned reference bytes and compares the TypeScript generator output and file modes inside the sandbox"] : [],
    ...packageFixtureUsed ? ["native package, SSH container, and KVM systemd-255 guest fixtures execute inside the Python-free sandbox with Python absent on host, container, and guest",
      "npm installs the package fixtures' locked dependencies through an empty cache in test scratch; the host's npm cache is not mounted"] : [],
  ],
  boundary: "bwrap: tmpfs root, invalid PATH, no Python executable bind; --share-net shares the host network namespace and does not enforce loopback-only access",
  stdout: outputs.join("").slice(-200000), stderr: errors.join("").slice(-200000),
};
const output = explicitOutput ?? process.env.SUBSPACE_PYTHON_FREE_RESULT ?? join(tmpdir(), `python-free-tests-${process.pid}.json`);
mkdirSync(dirname(output), { recursive: true }); writeFileSync(output, JSON.stringify(record, null, 2) + "\n");
console.error(`python-free result: ${output}`);
process.exit(exitCode ?? 1);
