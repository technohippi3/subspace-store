import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { publicDirectory, Refused } from "./common.ts";
import { applyUnlocked, installerOps, stage, status } from "./installer.ts";
import { build, extract, INSTALLED_MANIFEST, SCHEMAS, verify } from "./release.ts";

function makeFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "subspace-release-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "application.txt"), "fixture application");

  const keys = (name: string) => {
    const priv = join(root, `${name}.key`);
    const pub = join(root, `${name}.pub`);
    const r1 = spawnSync("/usr/bin/openssl", ["genpkey", "-algorithm", "ED25519", "-out", priv]);
    assert.equal(r1.status, 0);
    chmodSync(priv, 0o600);
    const r2 = spawnSync("/usr/bin/openssl", ["pkey", "-in", priv, "-pubout", "-out", pub]);
    assert.equal(r2.status, 0);
    chmodSync(pub, 0o644);
    return { priv, pub };
  };

  const { priv, pub } = keys("trusted");
  const make = (output = "release") => {
    const directory = join(root, output);
    const manifest = build(source, directory, "fixture-v1", "1".repeat(40), priv, []);
    return { directory, manifest };
  };
  const validate = (directory: string, publicKey = pub, expectedSchemas = SCHEMAS) =>
    verify(
      join(directory, "fixture-v1.manifest.json"),
      join(directory, "fixture-v1.manifest.sig"),
      join(directory, "fixture-v1.tar.gz"),
      publicKey,
      expectedSchemas,
    );
  const resign = (directory: string, manifest: Record<string, any>) => {
    const file = join(directory, "fixture-v1.manifest.json");
    const copy = { ...manifest };
    delete copy._digest;
    writeFileSync(file, JSON.stringify(copy));
    const r = spawnSync("/usr/bin/openssl", [
      "pkeyutl", "-sign", "-rawin", "-inkey", priv, "-in", file, "-out", join(directory, "fixture-v1.manifest.sig"),
    ]);
    assert.equal(r.status, 0);
  };

  return { root, source, priv, pub, keys, make, validate, resign };
}

test("signed archive extracts only verified exact bytes", t => {
  const f = makeFixture(t);
  const { directory, manifest } = f.make();
  const verified = f.validate(directory);
  const destination = join(f.root, "installed");
  extract(join(directory, "fixture-v1.tar.gz"), destination, verified);
  assert.equal(readFileSync(join(destination, "application.txt"), "utf8"), "fixture application");
  assert.deepEqual(manifest.schemas, SCHEMAS);
});

test("cached stage rejects unsigned codec before any payload execution", t => {
  const f = makeFixture(t);
  const { directory } = f.make();
  const manifest = f.validate(directory);
  const value = { releaseDirectory: join(f.root, "releases") };
  const artifact = join(directory, "fixture-v1.tar.gz");
  const target = stage(value, manifest, artifact);
  assert.equal(stage(value, manifest, artifact), target);
  const codec = join(target, "app/ts/src/controller/journal-protocol.ts");
  mkdirSync(join(target, "app/ts/src/controller"), { recursive: true });
  const marker = join(f.root, "unsigned-code-executed");
  writeFileSync(codec, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  assert.throws(() => stage(value, manifest, artifact), Refused);
  assert.equal(existsSync(marker), false);
});

test("status rejects unsigned content before calling payload readiness", async t => {
  const f = makeFixture(t);
  const { directory } = f.make();
  const manifest = f.validate(directory);
  const value = {
    releaseDirectory: join(f.root, "releases"),
    baseDirectory: join(f.root, "state"),
    currentPath: join(f.root, "current"),
  };
  const target = stage(value, manifest, join(directory, "fixture-v1.tar.gz"));
  symlinkSync(target, value.currentPath);
  writeFileSync(join(target, "unsigned.ts"), "throw new Error('unsigned');\n");
  const receipt = { release: manifest.release, manifestDigest: manifest._digest, schemas: manifest.schemas };
  const origReceipt = installerOps.currentReceipt;
  const origLifecycle = installerOps.lifecycle;
  const origMaintenance = installerOps.maintenance;
  let called = 0;
  try {
    installerOps.currentReceipt = () => receipt;
    installerOps.lifecycle = () => { called++; return {}; };
    installerOps.maintenance = async () => { called++; return {}; };
    const result = await status(value);
    assert.equal(result.ready, false);
    assert.equal(result.paused, true);
    assert.equal(called, 0);
  } finally {
    installerOps.currentReceipt = origReceipt;
    installerOps.lifecycle = origLifecycle;
    installerOps.maintenance = origMaintenance;
  }
});

test("cached stage rejects import caches, missing bytes, links and unsafe permissions", t => {
  const f = makeFixture(t);
  mkdirSync(join(f.source, "app"));
  writeFileSync(join(f.source, "app/module.ts"), "export const value = 1;\n");
  const { directory } = f.make();
  const manifest = f.validate(directory);
  const artifact = join(directory, "fixture-v1.tar.gz");
  for (const fault of [
    "extra-file", "bytecode", "extra-directory", "missing", "changed", "executable",
    "writable-file", "writable-directory", "symlink-file", "symlink-directory", "hardlink", "fifo",
  ]) {
    const value = { releaseDirectory: join(f.root, fault) };
    const target = stage(value, manifest, artifact);
    const file = join(target, "application.txt");
    if (fault === "extra-file") writeFileSync(join(target, "unsigned.ts"), "throw new Error();\n");
    else if (fault === "bytecode") {
      mkdirSync(join(target, "app/__pycache__"));
      writeFileSync(join(target, "app/__pycache__/module.cpython-312.pyc"), "unsigned");
    } else if (fault === "extra-directory") mkdirSync(join(target, "unsigned"));
    else if (fault === "missing") unlinkSync(file);
    else if (fault === "changed") writeFileSync(file, "changed application");
    else if (fault === "executable") chmodSync(file, 0o755);
    else if (fault === "writable-file") chmodSync(file, 0o666);
    else if (fault === "writable-directory") chmodSync(join(target, "app"), 0o777);
    else if (fault === "symlink-directory") {
      const outside = join(f.root, "outside-app");
      renameSync(join(target, "app"), outside);
      symlinkSync(outside, join(target, "app"));
    } else {
      const outside = join(f.root, `outside-${fault}`);
      renameSync(file, outside);
      if (fault === "symlink-file") symlinkSync(outside, file);
      else if (fault === "hardlink") linkSync(outside, file);
      else if (fault === "fifo") assert.equal(spawnSync("/usr/bin/mkfifo", [file]).status, 0);
    }
    assert.throws(() => stage(value, manifest, artifact));
  }
});

test("release cache rejects writable or symlinked ancestors", t => {
  const f = makeFixture(t);
  const { directory } = f.make();
  const manifest = f.validate(directory);
  const artifact = join(directory, "fixture-v1.tar.gz");
  const real = join(f.root, "real");
  mkdirSync(real);
  const link = join(f.root, "link");
  symlinkSync(real, link);
  for (const parent of [join(link, "releases"), join(real, "releases")]) {
    if (parent === join(real, "releases")) chmodSync(real, 0o777);
    assert.throws(() => stage({ releaseDirectory: parent }, manifest, artifact), Refused);
    assert.equal(existsSync(join(real, "releases")), false);
  }
});

test("installer metadata cannot be a signed payload file", t => {
  const f = makeFixture(t);
  const { directory, manifest } = f.make();
  manifest.files[INSTALLED_MANIFEST] = { ...manifest.files["application.txt"] };
  f.resign(directory, manifest);
  assert.throws(() => f.validate(directory), (err: any) => err instanceof Refused && err.code === "reserved-release-path");
  writeFileSync(join(f.source, INSTALLED_MANIFEST), "{}");
  assert.throws(() => f.make("reserved"), (err: any) => err instanceof Refused && err.code === "reserved-release-path");
});

test("signed legacy journal release cannot be verified as a current release", t => {
  const f = makeFixture(t);
  const { directory, manifest } = f.make();
  manifest.schemas.controllerJournal = 2;
  f.resign(directory, manifest);
  assert.throws(() => f.validate(directory), (err: any) => err instanceof Refused && err.code === "unsupported-release-schema");
});

test("a signed epoch 2 application cannot return via an explicit rollback target", async t => {
  const f = makeFixture(t);
  assert.equal(SCHEMAS.applicationRecords, 3);
  const { directory, manifest } = f.make();
  manifest.schemas.applicationRecords = 2;
  f.resign(directory, manifest);
  const orig = installerOps.currentReceipt;
  try {
    installerOps.currentReceipt = () => ({
      schemas: SCHEMAS, manifestDigest: "0".repeat(64), release: "current", rollbackTo: [manifest.release],
    });
    await assert.rejects(applyUnlocked(
      { trustKey: f.pub }, join(directory, "fixture-v1.manifest.json"),
      join(directory, "fixture-v1.manifest.sig"), join(directory, "fixture-v1.tar.gz"),
      { dryRun: true, rollback: true },
    ), (err: any) => err instanceof Refused && err.code === "unsupported-release-schema");
  } finally { installerOps.currentReceipt = orig; }
});

test("forward upgrades from either epoch 2 are explicit and rollback cannot cross epochs", async t => {
  const f = makeFixture(t);
  const { directory, manifest } = f.make();
  manifest.upgradeFrom = ["legacy-v1"];
  f.resign(directory, manifest);
  const origCap = installerOps.capabilities;
  const origReceipt = installerOps.currentReceipt;
  const origPaths = installerOps.paths;
  const origStage = installerOps.stage;
  let stageCalls = 0;
  try {
    installerOps.capabilities = () => {};
    installerOps.paths = () => ({
      lock: join(f.root, "ownership"),
      latch: join(f.root, "latch"),
      receipt: join(f.root, "receipt"),
      checkpoints: join(f.root, "checkpoints"),
      subsLock: join(f.root, "subs.lock"),
      subsLatch: join(f.root, "subs.latch"),
    });
    installerOps.stage = () => { stageCalls++; return ""; };
    for (const oldSchemas of [
      { ...SCHEMAS, controllerJournal: 2 },
      { ...SCHEMAS, controllerJournal: 3 },
      { ...SCHEMAS, applicationRecords: 2 },
      { ...SCHEMAS, controllerJournal: 2, applicationRecords: 2 },
    ]) {
      installerOps.currentReceipt = () => ({
        schemas: oldSchemas,
        manifestDigest: "0".repeat(64),
        release: "legacy-v1",
        rollbackTo: ["fixture-v1"],
      });
      const forward = await applyUnlocked(
        { trustKey: f.pub },
        join(directory, "fixture-v1.manifest.json"),
        join(directory, "fixture-v1.manifest.sig"),
        join(directory, "fixture-v1.tar.gz"),
        { dryRun: true },
      );
      assert.equal(forward.dryRun, true);
      assert.equal(stageCalls, 0);

      await assert.rejects(
        () =>
          applyUnlocked(
            { trustKey: f.pub },
            join(directory, "fixture-v1.manifest.json"),
            join(directory, "fixture-v1.manifest.sig"),
            join(directory, "fixture-v1.tar.gz"),
            { dryRun: true, rollback: true },
          ),
        (err: any) => err instanceof Refused && err.code === "incompatible-schema",
      );
    }
    installerOps.currentReceipt = () => ({
      schemas: SCHEMAS,
      manifestDigest: "0".repeat(64),
      release: "current-v2",
      rollbackTo: ["fixture-v1"],
    });
    const validRollback = await applyUnlocked(
      { trustKey: f.pub },
      join(directory, "fixture-v1.manifest.json"),
      join(directory, "fixture-v1.manifest.sig"),
      join(directory, "fixture-v1.tar.gz"),
      { dryRun: true, rollback: true },
    );
    assert.equal(validRollback.dryRun, true);
    assert.equal(stageCalls, 0);
  } finally {
    installerOps.capabilities = origCap;
    installerOps.currentReceipt = origReceipt;
    installerOps.paths = origPaths;
    installerOps.stage = origStage;
  }
});

test("corrupt archive, wrong signature and unknown signer refuse", t => {
  const f = makeFixture(t);
  const { directory } = f.make();
  const artifact = join(directory, "fixture-v1.tar.gz");
  const original = readFileSync(artifact);
  const flipped = Buffer.from(original);
  flipped[flipped.length - 1]! ^= 1;
  writeFileSync(artifact, flipped);
  assert.throws(() => f.validate(directory), Refused);
  writeFileSync(artifact, original);
  const { pub: other } = f.keys("unknown");
  assert.throws(() => f.validate(directory, other), Refused);
  const manifestFile = join(directory, "fixture-v1.manifest.json");
  writeFileSync(manifestFile, readFileSync(manifestFile, "utf8").replace("fixture-v1", "fixture-v2"));
  assert.throws(() => f.validate(directory), Refused);
});

test("restrictive umask preserves public release traversal and private ancestors", t => {
  const f = makeFixture(t);
  mkdirSync(join(f.source, "native/nested"), { recursive: true });
  writeFileSync(join(f.source, "native/nested/public.ts"), "export const x = 1;\n");
  const { directory } = f.make();
  const verified = f.validate(directory);
  chmodSync(f.root, 0o700);
  const previous = process.umask(0o077);
  let destination: string;
  try {
    publicDirectory(join(f.root, "new/releases"), { parents: true });
    destination = join(f.root, "new/releases/installed");
    extract(join(directory, "fixture-v1.tar.gz"), destination, verified);
  } finally {
    process.umask(previous);
  }
  assert.equal(statSync(f.root).mode & 0o777, 0o700);
  for (const p of [join(f.root, "new"), join(f.root, "new/releases"), destination, join(destination, "native"), join(destination, "native/nested")]) {
    assert.equal(statSync(p).mode & 0o777, 0o755);
  }
  assert.equal(statSync(join(destination, "native/nested/public.ts")).mode & 0o777, 0o644);
  const priv = join(f.root, "private");
  mkdirSync(priv, { mode: 0o700 });
  publicDirectory(priv, { existOk: true });
  assert.equal(statSync(priv).mode & 0o777, 0o700);
  const link = join(f.root, "link");
  symlinkSync(priv, link);
  assert.throws(() => publicDirectory(link, { existOk: true }), Refused);
});

test("extraction rejects manifest path escape and builder rejects symlinks or private state", t => {
  const f = makeFixture(t);
  const { directory } = f.make();
  const manifest = f.validate(directory);
  manifest.files["../escape"] = manifest.files["application.txt"];
  assert.throws(() => extract(join(directory, "fixture-v1.tar.gz"), join(f.root, "incomplete"), manifest), Refused);
  assert.equal(existsSync(join(f.root, "escape")), false);

  symlinkSync(f.priv, join(f.source, "outside"));
  assert.throws(() => f.make("symlink-src"), Refused);
  unlinkSync(join(f.source, "outside"));
  writeFileSync(join(f.source, "wallet.db"), "fixture");
  assert.throws(() => f.make("another"), Refused);
  unlinkSync(join(f.source, "wallet.db"));

  const first = f.make("first").manifest;
  const second = f.make("second").manifest;
  assert.deepEqual(first.artifact, second.artifact);
});
