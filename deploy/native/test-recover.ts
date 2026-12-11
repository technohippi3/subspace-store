import assert from "node:assert/strict";
import {
  chmodSync,
  chownSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { lookupPasswdUser, Refused } from "./common.ts";
import { adoptStore, privateTree, recoverOps, resetFailedSecrets } from "./recover.ts";

function makeFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "subspace-recover-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const user = lookupPasswdUser("recovery") ?? lookupPasswdUser("nobody") ?? { name: "self", uid: process.geteuid?.() ?? 0, gid: process.getegid?.() ?? 0 };
  return { root, user };
}

test("recovery resets only failed credential units and keeps unloaded oneshots valid", () => {
  const selected = { secretsConfig: "/fixture/secrets.json" };
  const value = { installation: "fixture" };
  const origJson = recoverOps.jsonFile;
  const origCmd = recoverOps.command;
  const calls: string[][] = [];
  const outputs = [Buffer.from("inactive\n"), Buffer.from("failed\n"), Buffer.from("")];
  try {
    recoverOps.jsonFile = () => ({ roles: { store: {}, maintenance: {} } });
    recoverOps.command = args => {
      calls.push(args);
      return outputs.shift()!;
    };
    resetFailedSecrets(value, selected);
  } finally {
    recoverOps.jsonFile = origJson;
    recoverOps.command = origCmd;
  }
  assert.deepEqual(calls[0], ["/usr/bin/systemctl", "show", "subspace-secrets-fixture-store.service", "--property=ActiveState", "--value"]);
  assert.deepEqual(calls[2], ["/usr/bin/systemctl", "reset-failed", "subspace-secrets-fixture-maintenance.service"]);
  assert.equal(calls.length, 3);
});

test("private restored tree adopts only root-owned private regular objects and rejects links or foreign owner", t => {
  const f = makeFixture(t);
  const data = join(f.root, "subs");
  mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(data, "state"), "fixture");
  chmodSync(join(data, "state"), 0o600);
  const outside = join(f.root, "core-wallet");
  writeFileSync(outside, "unchanged fixture");
  chmodSync(outside, 0o600);

  privateTree(data, f.user.uid, f.user.gid);
  assert.equal(statSync(join(data, "state")).uid, f.user.uid);
  assert.equal(statSync(data).uid, f.user.uid);
  assert.equal(readFileSync(outside, "utf8"), "unchanged fixture");
  if ((process.geteuid?.() ?? -1) === 0) {
    assert.equal(statSync(outside).uid, 0);
  }

  const kinds = ["symlink", "hardlink", ...((process.geteuid?.() ?? -1) === 0 ? ["foreign"] : [])];
  for (const kind of kinds) {
    const dir = join(f.root, kind);
    mkdirSync(dir, { mode: 0o700 });
    const first = join(dir, "first");
    writeFileSync(first, "first");
    chmodSync(first, 0o600);
    const ext = join(f.root, `${kind}-outside`);
    writeFileSync(ext, "outside");
    chmodSync(ext, 0o600);
    const bad = join(dir, "bad");
    if (kind === "symlink") symlinkSync(ext, bad);
    else if (kind === "hardlink") linkSync(ext, bad);
    else {
      writeFileSync(bad, "foreign");
      chmodSync(bad, 0o600);
      chownSync(bad, 65534, 65534);
    }
    assert.throws(() => privateTree(dir, f.user.uid, f.user.gid), Refused);
    if ((process.geteuid?.() ?? -1) === 0) {
      assert.equal(statSync(first).uid, 0);
      assert.equal(statSync(ext).uid, 0);
    }
  }
});

test("store identity and exact prefix proof precede bounded owner adoption", t => {
  const f = makeFixture(t);
  const app = join(f.root, "application");
  mkdirSync(app, { mode: 0o700 });
  const dbPath = join(app, "store.db");
  const identity = { version: 1, network: "main", wallet: "store", genesis: "a".repeat(64), descriptorHash: "b".repeat(64) };
  {
    const db = new DatabaseSync(dbPath);
    db.exec("create table records(kind text,key text,value text)");
    db.prepare("insert into records values(?,?,?)").run("installation_identity", "global", JSON.stringify(identity));
    db.close();
  }
  chmodSync(dbPath, 0o600);
  const runtime = {
    version: 2,
    database: dbPath,
    network: "main",
    core: { wallet: "store" },
    installation: { genesis: "a".repeat(64), descriptorHash: "b".repeat(64) },
  };
  const file = join(f.root, "runtime.json");
  writeFileSync(file, JSON.stringify(runtime));
  chmodSync(file, 0o644);
  const value = { storeConfig: file, services: { store: { user: f.user.name } } };

  const origPrefix = recoverOps.storePrefix;
  try {
    recoverOps.storePrefix = () => {
      throw new Refused("fixture-prefix-refused");
    };
    assert.throws(() => adoptStore(value, "/release"), Refused);
    if ((process.geteuid?.() ?? -1) === 0) {
      assert.equal(statSync(dbPath).uid, 0);
    }
    let proofCalls = 0;
    recoverOps.storePrefix = () => {
      proofCalls++;
      return 0;
    };
    adoptStore(value, "/release");
    assert.equal(proofCalls, 1);
    assert.equal(statSync(dbPath).uid, f.user.uid);
  } finally {
    recoverOps.storePrefix = origPrefix;
  }
});
