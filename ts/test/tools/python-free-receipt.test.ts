import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("pilot execution credit includes only named cases that ran and passed", (t) => {
  const checkout = resolve(import.meta.dirname, "../../..");
  const root = mkdtempSync(join(tmpdir(), "pilot-receipt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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

  const revision = "1".repeat(40);
  const receipt = join(root, "receipt.json");
  // Start an independent Node test run with its own TAP reporter.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [generator], {
    cwd: root, encoding: "utf8",
    env: { ...env, TMPDIR: root, GITHUB_SHA: revision, SUBSPACE_PYTHON_FREE_RESULT: receipt },
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^ok \d+ - P2: .*# SKIP\b/m);
  assert.match(run.stdout, /^ok \d+ - P3: .*# TODO\b/m);
  assert.doesNotMatch(run.stdout, /P4:/);
  assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")).cases, { [file]: ["P1"] });

  const gate = spawnSync("python3", [checker, "--release", "pilot",
    "--expected-revision", revision, "--python-free-receipt", receipt], { cwd: root, encoding: "utf8" });
  assert.ifError(gate.error);
  assert.equal(gate.status, 1, gate.stdout + gate.stderr);
  assert.match(gate.stdout, /^pilot production cases: 4, without production tests: 0$/m);
  assert.deepEqual(gate.stdout.split("\n").filter(line => line.startsWith("release blocked:")), [
    "release blocked: credited cases absent from Python-free execution receipt: P2 P3 P4",
  ]);
});
