import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkpointOps, controllerPrefix, controllerRecord } from "./checkpoint.ts";
import { config, publicDirectory, Refused, sharedLock } from "./common.ts";
import { resumeAdmission } from "./installer.ts";
import { maintenanceView } from "./maintenance-view.ts";
import { generate } from "./profile.ts";
import { verifyInstalledRelease } from "./release.ts";
import { prepareConfig } from "./subs-start.ts";

const PROFILE = "existing-native-linux-x86_64-systemd255";
const HERE = dirname(fileURLToPath(import.meta.url));

function makeProfileFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "subspace-profile-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input: Record<string, any> = {
    profile: PROFILE,
    installation: "fixture",
    network: "regtest",
    publicOrigin: "https://store.fixture.test",
    tlsCAFile: "/etc/subspace-store/ca.pem",
    core: {
      url: "http://127.0.0.1:18443",
      cookiePath: "/native/core.cookie",
      wallet: "store",
      genesis: "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206",
      descriptorHash: "a".repeat(64),
    },
    spaced: {
      url: "http://127.0.0.1:7224",
      cookiePath: "/native/spaced.cookie",
      operatorWallet: "operator",
      space: "space",
    },
    proverUrl: "http://127.0.0.1:18111",
    relayUrl: "http://127.0.0.1:18112",
    ports: { buyer: 18951, operator: 18952, registry: 18949, subs: 7777, https: 443 },
    limits: { windowSeconds: 3600, maximumRequests: 120, maximumOrders: 10000 },
    minimumFeeRateSatVb: 2,
    maximumFeeRateSatVb: 20,
    riskBudgetSats: 100000,
    refundPolicy: {
      minimumRate: 1000,
      maximumRate: 100000,
      fallbackRate: 2000,
      buyerFeeCeiling: 300,
      confirmationTarget: 6,
      maximumFee: 10000,
      maximumRefund: 100000,
    },
    merchantDestinations: [],
    recovery: {
      host: "recovery.fixture.test",
      port: 22,
      user: "recovery",
      knownHostsFile: "/etc/subspace-store/recovery-known-hosts",
    },
    secrets: {
      endpoint: "https://app.infisical.com",
      projectId: "fixture-project",
      environment: "fixture",
      path: "/installation",
      caFile: "/etc/ssl/certs/ca-certificates.crt",
    },
    certificateTTLSeconds: 3600,
  };
  const make = () => {
    const p = join(root, "input.json");
    writeFileSync(p, JSON.stringify(input));
    chmodSync(p, 0o600);
    const out = join(root, "generated");
    generate(p, out);
    return out;
  };
  return { root, input, make };
}

test("generated public configuration ignores restrictive umask", t => {
  const f = makeProfileFixture(t);
  const prev = process.umask(0o077);
  let out: string;
  try {
    out = f.make();
  } finally {
    process.umask(prev);
  }
  assert.equal(statSync(out).mode & 0o777, 0o755);
  for (const name of ["installation", "store", "runner", "secrets", "recovery-store", "recovery-maintenance"]) {
    assert.equal(statSync(join(out, `${name}.json`)).mode & 0o777, 0o644);
  }
  assert.equal(statSync(join(f.root, "input.json")).mode & 0o777, 0o600);
});

test("shared lifecycle lock normalizes only safe regular root files", t => {
  const f = makeProfileFixture(t);
  const safe = join(f.root, "safe.lock");
  writeFileSync(safe, "");
  chmodSync(safe, 0o600);
  sharedLock(safe);
  assert.equal(statSync(safe).mode & 0o777, 0o644);

  const kinds = ["hardlink", "writable", "fifo", "symlink", ...((process.geteuid?.() ?? -1) === 0 ? ["foreign"] : [])];
  for (const kind of kinds) {
    const p = join(f.root, `${kind}.lock`);
    if (kind === "hardlink") linkSync(safe, p);
    else if (kind === "fifo") assert.equal(spawnSync("/usr/bin/mkfifo", ["-m", "600", p]).status, 0);
    else if (kind === "symlink") symlinkSync(safe, p);
    else {
      writeFileSync(p, "private fixture");
      chmodSync(p, kind === "writable" ? 0o666 : 0o600);
      if (kind === "foreign") chownSync(p, 65534, 65534);
    }
    const before = lstatSync(p).mode;
    assert.throws(() => sharedLock(p));
    assert.equal(lstatSync(p).mode, before);
    unlinkSync(p);
  }
});

test("explicit profile has shipped commands, remote-only refs, trusted export origin and refuses invalid inputs", t => {
  const f = makeProfileFixture(t);
  const out = f.make();
  const host = config(join(out, "installation.json"));
  const runtime = JSON.parse(readFileSync(join(out, "store.json"), "utf8"));
  const runner = JSON.parse(readFileSync(join(out, "runner.json"), "utf8"));
  assert.equal(runtime.certificateExport.trustedOrigin, host.publicOrigin);
  assert.equal("operatorEmail" in runtime, false);
  assert.deepEqual(Object.keys(runtime.recoveryBackend).sort(), ["client", "config", "node", "version"]);
  assert.deepEqual(Object.keys(runner.recovery_backend).sort(), ["client", "config", "node", "version"]);
  assert.ok(Object.hasOwn(host.services.store, "externalCredentials"));
  assert.ok(String(runner.subs.stop_command[1]).includes("subs-fence.ts"));
  assert.deepEqual(host.services.subs.command.slice(0, 2), ["bin/node", "native/subs-start.ts"]);
  assert.equal(host.commands.reconcile[1], "native/reconcile.ts");
  assert.throws(() => generate(join(f.root, "input.json"), out));

  rmSync(out, { recursive: true, force: true });
  f.input.operatorEmail = "ops@store.fixture.test";
  const withEmailOut = f.make();
  assert.equal(JSON.parse(readFileSync(join(withEmailOut, "store.json"), "utf8")).operatorEmail, "ops@store.fixture.test");
  rmSync(withEmailOut, { recursive: true, force: true });
  for (const badEmail of ["", "ops@localhost", "ops@store.test?subject=x", "ops@store..test", 42]) {
    f.input.operatorEmail = badEmail;
    assert.throws(() => f.make());
    assert.equal(existsSync(join(f.root, "generated")), false);
  }
  delete f.input.operatorEmail;
  const endpoint = f.input.proverUrl;
  f.input.proverUrl = "http://provider.invalid";
  assert.throws(() => f.make());
  f.input.proverUrl = endpoint;
  f.input.limits.maximumOrders = 10001;
  assert.throws(() => f.make());
  f.input.limits.maximumOrders = 10000;

  const original = { ...f.input.recovery };
  for (const changed of [
    { ...original, password: "fixture-inline-value" },
    { ...original, privateKey: "fixture-inline-value" },
    { ...original, host: "user:fixture-inline-value@host" },
    { ...original, user: "-option" },
    { ...original, port: true },
    { ...original, knownHostsFile: "relative" },
  ]) {
    f.input.recovery = changed;
    assert.throws(() => f.make());
    assert.equal(existsSync(join(f.root, "generated")), false);
  }
});

test("owner review after tenth conversion is preserved, offline view cleans up, and checkpoint validates protocol", async t => {
  assert.equal(resumeAdmission({ priorPaused: false, reviewCount: 10 }, { reviewCount: 10 }, 0), true);
  assert.equal(resumeAdmission({ priorPaused: false, reviewCount: 9 }, { reviewCount: 10 }, 0), false);
  assert.equal(resumeAdmission({ priorPaused: true, reviewCount: 10 }, { reviewCount: 10 }, 0), false);
  assert.equal(resumeAdmission({ priorPaused: false, reviewCount: 10 }, { reviewCount: 10 }, 1), false);
  assert.equal(resumeAdmission({ priorPaused: false, reviewCount: 10 }, { reviewCount: 10, productionReady: false }, 0), false);

  const f = makeProfileFixture(t);
  if ((process.geteuid?.() ?? -1) === 0) {
    const out = f.make();
    const host = config(join(out, "installation.json"));
    host.storeConfig = join(out, "store.json");
    host.runnerConfig = join(out, "runner.json");
    host.secretsConfig = join(out, "secrets.json");
    host.recoveryConfig = join(out, "recovery-maintenance.json");
    host.runtimeDirectory = join(f.root, "run");
    for (const name of ["core", "spaced"]) {
      const p = join(f.root, `${name}.cookie`);
      writeFileSync(p, "fixture:credential");
      chmodSync(p, 0o600);
      host.nativeRpc[name].cookiePath = p;
    }
    const view = maintenanceView(host, "/release");
    let viewDir: string;
    try {
      const s = JSON.parse(readFileSync(view.storeFile, "utf8"));
      const r = JSON.parse(readFileSync(view.runnerFile, "utf8"));
      assert.deepEqual(s.recoveryBackend, r.recovery_backend);
      assert.ok(!String(s.core.cookiePath).includes("/run/credentials/"));
      assert.equal(readFileSync(s.core.cookiePath, "utf8"), "fixture:credential");
      viewDir = dirname(view.storeFile);
    } finally {
      view.close();
    }
    assert.equal(existsSync(viewDir!), false);
  }

  // Controller checkpoint prefix validation
  const release = join(f.root, "release");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("create table batches(bid text,members text,state text)");
  db.prepare("insert into batches values(?,?,?)").run("b1", "[]", "proved");
  const value = { seq: 1, kind: "batch", batch: { bid: "b1", members: [], state: "proved" } };
  const raw = Buffer.from(JSON.stringify(value));
  const page = {
    head: 1,
    entries: [{ sequence: 1, data: raw.toString("base64"), sha256: createHash("sha256").update(raw).digest("hex") }],
  };
  const origRecovery = checkpointOps.recovery;
  try {
    checkpointOps.recovery = () => page;
    assert.equal(controllerPrefix(db, {}, release), 1);

    const frame = Buffer.from('SSCJ3 {"kind":"controller_protocol","requires":["preparation_abort_v1"],"seq":2,"version":3}');
    const item = (buf: Buffer, sequence: number) => ({
      sequence,
      data: buf.toString("base64"),
      sha256: createHash("sha256").update(buf).digest("hex"),
    });
    const first = { head: 2, entries: page.entries };
    const second = { head: 2, entries: [item(frame, 2)] };
    let seqIdx = 0;
    checkpointOps.recovery = () => [first, second][seqIdx++]!;
    assert.equal(controllerPrefix(db, {}, release), 2);

    for (const fault of [
      "version", "feature", "duplicate", "unframed", "digest", "sequence",
      "gap", "changed-head", "incomplete", "past-head", "count", "page-bytes",
    ]) {
      const tail: any = JSON.parse(JSON.stringify(second));
      let mutated = frame;
      if (fault === "version") mutated = Buffer.from(frame.toString().replace('"version":3', '"version":4'));
      else if (fault === "feature") mutated = Buffer.from(frame.toString().replace("preparation_abort_v1", "unknown"));
      else if (fault === "duplicate") mutated = Buffer.from(frame.toString().slice(0, -1) + ',"version":3}');
      else if (fault === "unframed") mutated = frame.subarray(6);
      else if (fault === "sequence") mutated = Buffer.from(frame.toString().replace('"seq":2', '"seq":3'));
      else if (fault === "page-bytes") mutated = Buffer.concat([Buffer.alloc(16 * 1024 * 1024, 0x20), frame]);
      tail.entries = [item(mutated, 2)];
      if (fault === "digest") tail.entries[0].sha256 = "0".repeat(64);
      else if (fault === "gap") tail.entries[0].sequence = 3;
      else if (fault === "changed-head") tail.head = 3;
      else if (fault === "incomplete") tail.entries = [];
      else if (fault === "past-head") tail.entries.push(item(Buffer.from('{"kind":"diagnostic","seq":3}'), 3));
      else if (fault === "count") tail.entries = Array.from({ length: 8193 }, () => tail.entries[0]);
      let idx = 0;
      checkpointOps.recovery = () => [first, tail][idx++]!;
      assert.throws(() => controllerPrefix(db, {}, release), fault);
    }

    db.exec("update batches set state='checkpointed'");
    checkpointOps.recovery = () => page;
    assert.throws(() => controllerPrefix(db, {}, release), Refused);
  } finally {
    checkpointOps.recovery = origRecovery;
  }

  // Bootstrap and controller agree on mandatory protocol data
  const appRoot = process.env.SUBSPACE_PACKAGE_APPLICATION_SOURCE ?? resolve(HERE, "../..");
  const { decodeRecord } = await import(pathToFileURL(join(appRoot, "ts/src/controller/journal-protocol.ts")).href);
  const protocol = { seq: 1, kind: "controller_protocol", version: 3, requires: ["preparation_abort_v1"] };
  const valid = [JSON.stringify({ seq: 1, kind: "diagnostic" }), "SSCJ3 " + JSON.stringify(protocol)];
  const invalid = [
    JSON.stringify(protocol),
    "SSCJ3 []",
    "SSCJ3 " + JSON.stringify({ ...protocol, seq: true }),
    "SSCJ3 " + JSON.stringify({ ...protocol, version: 4 }),
    "SSCJ3 " + JSON.stringify({ ...protocol, requires: ["unknown"] }),
    "SSCJ3 " + JSON.stringify({ ...protocol, extra: true }),
    "SSCJ3 " + JSON.stringify(protocol).slice(0, -1) + ',"version":3}',
  ];
  for (const r of valid) assert.deepEqual(controllerRecord(r), decodeRecord(r));
  for (const r of invalid) {
    assert.throws(() => controllerRecord(r));
    assert.throws(() => decodeRecord(r));
  }

  // Foreign-owned signed file refusal when running as root
  const relDir = join(f.root, "release-inv");
  publicDirectory(relDir);
  const relFile = join(relDir, "application.txt");
  writeFileSync(relFile, "fixture");
  chmodSync(relFile, 0o644);
  const manifest = {
    files: {
      "application.txt": {
        size: 7,
        sha256: createHash("sha256").update("fixture").digest("hex"),
        executable: false,
      },
    },
  };
  verifyInstalledRelease(relDir, manifest);
  if ((process.geteuid?.() ?? -1) === 0) {
    chownSync(relFile, 65534, 65534);
    assert.throws(() => verifyInstalledRelease(relDir, manifest), Refused);
  }

  // subs prepareConfig disables auto publish and preserves other values
  const runtimeFile = join(f.root, "store.json");
  writeFileSync(runtimeFile, JSON.stringify({ listen: { subs: 18949 } }));
  chmodSync(runtimeFile, 0o644);
  const subsData = join(f.root, "subs");
  mkdirSync(subsData);
  const creds = join(f.root, "credentials");
  mkdirSync(creds);
  const token = join(creds, "registry-token");
  writeFileSync(token, "fixture-token-32-bytes-credential-value");
  chmodSync(token, 0o600);
  {
    const cdb = new DatabaseSync(join(subsData, "config.db"));
    cdb.exec("create table config(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    cdb.prepare("insert into config values(?,?)").run("registry_auto_sync", "1");
    cdb.prepare("insert into config values(?,?)").run("retained-setting", "retain");
    cdb.prepare("insert into config values(?,?)").run("prover_endpoint", "http://127.0.0.1:18111");
    cdb.prepare("insert into config values(?,?)").run("prover_auth_token", "obsolete");
    cdb.close();
  }
  prepareConfig(runtimeFile, subsData, creds);
  {
    const cdb = new DatabaseSync(join(subsData, "config.db"));
    const rows = Object.fromEntries(
      (cdb.prepare("select key, value from config").all() as { key: string; value: string }[]).map(r => [r.key, r.value]),
    );
    assert.equal(rows.registry_auto_sync, "0");
    assert.equal(rows["retained-setting"], "retain");
    assert(!("prover_endpoint" in rows) && !("prover_auth_token" in rows));
    cdb.prepare("insert into config values(?,?)").run("job:fixture", "outstanding");
    assert.throws(() => prepareConfig(runtimeFile, subsData, creds));
    assert(cdb.prepare("select 1 from config where key='job:fixture'").get());
    cdb.exec("delete from config where key='job:fixture'");
    cdb.exec("alter table config add column unsupported text");
    cdb.close();
  }
  assert.throws(() => prepareConfig(runtimeFile, subsData, creds));
});
