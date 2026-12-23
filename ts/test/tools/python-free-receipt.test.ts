import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("pilot execution credit includes only named cases that ran and passed", (t) => {
  const checkout = resolve(import.meta.dirname, "../../..");
  const root = mkdtempSync(join(tmpdir(), "pilot-receipt-"));
  const outside = mkdtempSync(join(tmpdir(), "pilot-receipt-scratch-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  for (const dir of ["ts/tools", "ts/test/production", "docs/spec", "tools"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const generator = "ts/tools/run-python-free-tests.ts";
  const checker = "tools/case_coverage.py";
  for (const script of [generator, checker]) {
    copyFileSync(join(checkout, script), join(root, script));
  }

  const file = "test/production/outcomes.test.ts";
  writeFileSync(join(root, "ts/test/python-free-manifest.json"), JSON.stringify([file]));
  writeFileSync(join(root, "docs/spec/TYPESCRIPT-CASE-MAP.md"), "");
  writeFileSync(join(root, "docs/spec/PAYMENT-SPEC.md"), `| P1 | pass |
| P2 | runtime skip |
| P3 | runtime TODO |
| P4 | never registered |
`);
  writeFileSync(join(root, "ts", file), `import test from "node:test";
test("P1: passes", () => {});
test("P2: skipped at runtime", (t) => { t.skip("fixture"); });
test("P3: pending at runtime", (t) => { t.todo("fixture"); });
if (false) {
  test("P4: never registered", () => {});
}
`);

  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "-C", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  const revision = git("rev-parse", "HEAD");
  assert.match(revision, /^[0-9a-f]{40}$/);

  // Start an independent Node test run with its own TAP reporter.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.GITHUB_SHA;
  const generate = (name: string, extra: Record<string, string> = {}) => {
    const receipt = join(outside, name);
    const run = spawnSync(process.execPath, [join(root, generator)], {
      cwd: root, encoding: "utf8",
      env: { ...env, TMPDIR: outside, SUBSPACE_PYTHON_FREE_RESULT: receipt, ...extra },
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return { run, receipt, value: JSON.parse(readFileSync(receipt, "utf8")) as { revision: string; cases: unknown } };
  };
  const { run, receipt, value } = generate("receipt.json");
  assert.match(run.stdout, /^ok \d+ - P2: .*# SKIP\b/m);
  assert.match(run.stdout, /^ok \d+ - P3: .*# TODO\b/m);
  assert.doesNotMatch(run.stdout, /P4:/);
  assert.deepEqual(value.cases, { [file]: ["P1"] });
  assert.equal(value.revision, revision);
  assert.equal(generate("matching-ci.json", { GITHUB_SHA: revision }).value.revision, revision);
  const mismatched = generate("mismatched-ci.json", { GITHUB_SHA: "1".repeat(40) });
  assert.equal(mismatched.value.revision, "uncommitted");
  assert.match(mismatched.run.stderr, /GITHUB_SHA differs from HEAD/);
  writeFileSync(join(root, "ts", file), readFileSync(join(root, "ts", file), "utf8") + "\n");
  const dirty = generate("dirty.json", { GITHUB_SHA: revision });
  assert.equal(dirty.value.revision, "uncommitted");
  assert.match(dirty.run.stderr, /working tree differs from HEAD/);

  const gate = spawnSync("python3", [checker, "--release", "pilot",
    "--expected-revision", revision, "--python-free-receipt", receipt], { cwd: root, encoding: "utf8" });
  assert.ifError(gate.error);
  assert.equal(gate.status, 1, gate.stdout + gate.stderr);
  assert.match(gate.stdout, /^pilot production cases: 4, without production tests: 0$/m);
  assert.deepEqual(gate.stdout.split("\n").filter(line => line.startsWith("release blocked:")), [
    "release blocked: credited cases absent from Python-free execution receipt: P2 P3 P4",
  ]);
});

test("the package fixture gives npm a private writable cache and leaves the host cache unmounted", (t) => {
  const checkout = resolve(import.meta.dirname, "../../..");
  const root = mkdtempSync(join(tmpdir(), "pilot-npm-cache-"));
  const outside = mkdtempSync(join(tmpdir(), "pilot-npm-cache-scratch-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  for (const dir of ["ts/tools", "ts/test/production"]) mkdirSync(join(root, dir), { recursive: true });
  const generator = "ts/tools/run-python-free-tests.ts", file = "test/production/native-package.test.ts";
  copyFileSync(join(checkout, generator), join(root, generator));
  writeFileSync(join(root, "ts/test/python-free-manifest.json"), JSON.stringify([file]));
  // A populated developer cache, which a run must neither read nor change.
  const home = join(outside, "home"), hostCache = join(home, ".npm");
  mkdirSync(join(hostCache, "_cacache"), { recursive: true });
  writeFileSync(join(hostCache, "host-only"), "unchanged");
  // `npm cache verify` writes to the cache without using the network.
  writeFileSync(join(root, "ts", file), `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
test("P1: npm can write its cache", () => {
  const cache = process.env.npm_config_cache;
  assert.ok(cache);
  assert.deepEqual(readdirSync(cache), []);
  const npm = spawnSync(join(dirname(process.execPath), "npm"), ["cache", "verify"], { encoding: "utf8" });
  assert.equal(npm.status, 0, npm.stdout + npm.stderr);
  assert.ok(existsSync(join(cache, "_cacache")));
  writeFileSync(join(process.env.TMPDIR!, "used-cache"), cache);
  for (const path of [cache, join(homedir(), ".npm"), ${JSON.stringify(hostCache)}]) assert.equal(existsSync(join(path, "host-only")), false);
});
`);

  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TMPDIR: outside, NPM_CONFIG_CACHE: hostCache,
    SUBSPACE_PYTHON_FREE_RESULT: join(outside, "receipt.json") };
  delete env.NODE_TEST_CONTEXT;
  delete env.npm_config_cache;
  const run = spawnSync(process.execPath, [join(root, generator)], { cwd: root, encoding: "utf8", env });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const scratch = readdirSync(outside).filter(name => name.startsWith("python-free-tests-"));
  assert.equal(scratch.length, 1);
  const used = readFileSync(join(outside, scratch[0]!, "used-cache"), "utf8");
  assert.equal(used, join(outside, scratch[0]!, "npm-cache"));
  assert.equal(existsSync(used), false, "the private cache outlived the run");
  assert.deepEqual(readdirSync(hostCache).sort(), ["_cacache", "host-only"]);
  assert.deepEqual(readdirSync(join(hostCache, "_cacache")), []);
  assert.equal(readFileSync(join(hostCache, "host-only"), "utf8"), "unchanged");
});
