/** Actual helper process tests; no host services or remote credentials. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { dispatch, encoded, journal, snapshot } from "./helper.ts";
import { directory, filename, journalPage, MAX_OBJECT, MAX_REQUEST, openRoot, publish, storageOps } from "./storage.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function makeHelperFixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), "subspace-helper-test-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "offhost");
  mkdirSync(root, { mode: 0o700 });
  const command = [
    process.execPath,
    join(HERE, "helper.ts"),
    "--root",
    root,
    "--installation",
    "fixture-installation",
  ];

  const request = (
    operation: string,
    values: Record<string, unknown> = {},
    accepted = true,
  ): Record<string, any> => {
    const payload = { version: 1, op: operation, ...values };
    const proc = spawnSync(command[0]!, command.slice(1), {
      input: Buffer.from(JSON.stringify(payload)),
      timeout: 60_000,
    });
    assert.equal(proc.status, accepted ? 0 : 2, proc.stdout?.toString());
    assert.equal(proc.stderr?.toString() ?? "", "");
    const result = JSON.parse(proc.stdout.toString("utf8")) as Record<string, any>;
    assert.equal(result.ok, accepted);
    return result;
  };

  const append = (
    sequence: number,
    data: Buffer = Buffer.from('{"entry":"fixture"}'),
    stream = "store",
    accepted = true,
  ) =>
    request(
      "journal-append",
      { stream, sequence, sha256: sha(data), data: data.toString("base64") },
      accepted,
    );

  const upload = (data: Buffer) =>
    request("blob-put", { sha256: sha(data), data: data.toString("base64") });

  const makeManifest = () => {
    append(1);
    append(1, Buffer.from('{"entry":"fixture"}'), "controller");
    const files: Record<string, { size: number; sha256: string; chunks: string[] }> = {};
    const sample: Record<string, Buffer> = {
      "registry.db": Buffer.from("store database"),
      "controller.db": Buffer.from("controller database"),
      "manifest.json": Buffer.from("{}"),
      "subs/state": Buffer.from("native state"),
      "subs/@test10000/@test10000.sdb": Buffer.from("native tree fixture"),
      "subs/@test10000/@test10000.8192.hidx.sqlite": Buffer.from("native index fixture"),
      "subs/@test10000/subs.db": Buffer.from("native database fixture"),
    };
    for (const [path, data] of Object.entries(sample)) {
      upload(data);
      files[path] = { size: data.length, sha256: sha(data), chunks: [sha(data)] };
    }
    const entryHash = sha(Buffer.from('{"entry":"fixture"}'));
    return {
      format: 1,
      kind: "checkpoint",
      authentication: "fixture-authentication",
      installation: "fixture-installation",
      snapshot: "001-checkpoint",
      journals: {
        store: { sequence: 1, sha256: entryHash },
        controller: { sequence: 1, sha256: entryHash },
      },
      files,
    };
  };

  return { temp, root, command, request, append, upload, makeManifest };
}

test("parallel store replay preserves ordering, aligned witnesses, the byte cutoff and the real head", async t => {
  const { root, request } = makeHelperFixture(t);
  const store = join(root, "store");
  mkdirSync(store, { mode: 0o700 });
  for (let n = 1; n <= 1400; n++) {
    writeFileSync(join(store, filename(n)), Buffer.from("entry-" + n), { mode: 0o600 });
  }
  const page = { stream: "store", after: 3, limit: 1280 };
  const result = request("journal-read", page);
  assert.equal(result.head, 1400);
  assert.equal(result.entries.length, page.limit);
  for (const [i, item] of result.entries.entries()) {
    const n = page.after + i + 1, data = Buffer.from("entry-" + n);
    assert.deepEqual(item, { sequence: n, sha256: sha(data), data: data.toString("base64") });
  }
  const witnesses = () => readdirSync(root).filter(name => name.startsWith(".durable-")).sort();
  const markers = witnesses();
  assert.deepEqual(markers, [257, 513, 769, 1025].map(n => ".durable-v1-store-" + filename(n)));
  // A worker must refuse changed content. A partial page must still check the
  // true head, even if it lies beyond the range computed by the last worker.
  const path = join(store, filename(264));
  writeFileSync(path, "tampered");
  request("journal-read", page, false);
  writeFileSync(path, "entry-264");
  chmodSync(join(store, filename(1400)), 0o644);
  request("journal-read", page, false);
  chmodSync(join(store, filename(1400)), 0o600);
  assert.deepEqual(request("journal-read", page).entries, result.entries);
  assert.deepEqual(witnesses(), markers);

  const second = makeHelperFixture(t);
  mkdirSync(join(second.root, "store"), { mode: 0o700 });
  const bytes = Buffer.alloc(8000, 17);
  for (let n = 1; n <= 1050; n++) writeFileSync(join(second.root, "store", filename(n)), bytes, { mode: 0o600 });
  const fd = openRoot(second.root);
  try {
    const query = { version: 1, op: "journal-read", stream: "store", limit: 8192 };
    const first = await dispatch(fd, { ...query, after: 0 }, "fixture-installation");
    const items = first.entries as {sequence: number; data: string}[];
    assert.equal(items.length, 1024);
    assert.equal(items.at(-1)!.sequence, 1024);
    assert.equal(first.head, 1050);
    const rest = await dispatch(fd, { ...query, after: items.length }, "fixture-installation");
    assert.equal((rest.entries as unknown[]).length, 26);
  } finally { closeSync(fd); }
});

test("both journals acknowledge exact retries and page", (t) => {
  const f = makeHelperFixture(t);
  for (const stream of ["store", "controller"]) {
    f.append(1, Buffer.from('{"entry":"fixture"}'), stream);
    f.append(1, Buffer.from('{"entry":"fixture"}'), stream);
    f.append(2, Buffer.from("second"), stream);
    const result = f.request("journal-read", { stream, after: 0, limit: 1 });
    assert.equal(result.head, 2);
    assert.deepEqual(Buffer.from(result.entries[0].data, "base64"), Buffer.from('{"entry":"fixture"}'));
    assert.equal(f.request("journal-head", { stream }).sha256, sha(Buffer.from("second")));
    assert.equal(readdirSync(join(f.root, stream)).filter(n => n.endsWith(".json")).length, 2);
  }
});

test("conflict, gap and digest failure preserve bytes", (t) => {
  const f = makeHelperFixture(t);
  f.append(1, Buffer.from("original"));
  assert.equal(f.append(1, Buffer.from("replacement"), "store", false).code, "immutable-conflict");
  assert.equal(f.append(3, Buffer.from('{"entry":"fixture"}'), "store", false).code, "journal-gap");
  f.request("journal-append", {
    stream: "store",
    sequence: 2,
    sha256: "0".repeat(64),
    data: Buffer.from("payload").toString("base64"),
  }, false);
  assert.deepEqual(readFileSync(join(f.root, "store", filename(1))), Buffer.from("original"));
  assert.equal(existsSync(join(f.root, "store", filename(2))), false);
});

test("truncated, duplicate or oversize request fails without payload output", (t) => {
  const f = makeHelperFixture(t);
  for (const data of [
    Buffer.from('{"version":1,"op":"probe",'),
    Buffer.from('{"version":1,"op":"probe","op":"secret-payload"}'),
    Buffer.alloc(MAX_REQUEST + 1, "x"),
  ]) {
    const proc = spawnSync(f.command[0]!, f.command.slice(1), { input: data, timeout: 5_000 });
    assert.equal(proc.status, 2);
    assert.equal(proc.stderr.length, 0);
    assert.equal(proc.stdout.includes(Buffer.from("secret-payload")), false);
    assert(proc.stdout.length < 100);
  }
});

test("payload and pagination are bounded", (t) => {
  const f = makeHelperFixture(t);
  f.append(1, Buffer.alloc(MAX_OBJECT, "x"));
  f.append(2, Buffer.alloc(MAX_OBJECT + 1, "x"), "store", false);
  f.request("journal-read", { stream: "store", after: 0, limit: 8193 }, false);
  f.request("journal-read", { stream: "store", after: true, limit: 1 }, false);
});

test("root, stream, file, blob and lock symlinks refuse", (t) => {
  const f = makeHelperFixture(t);
  const outside = join(f.temp, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "sentinel"), Buffer.from("must survive"));
  symlinkSync(outside, join(f.root, "store"), "dir");
  f.append(1, Buffer.from('{"entry":"fixture"}'), "store", false);
  unlinkSync(join(f.root, "store"));
  f.append(1);

  const target = join(f.root, "store", filename(1));
  unlinkSync(target);
  symlinkSync(join(outside, "sentinel"), target);
  f.request("journal-read", { stream: "store", after: 0, limit: 1 }, false);

  symlinkSync(outside, join(f.root, "blobs"), "dir");
  f.request("blob-get", { sha256: "0".repeat(64) }, false);

  unlinkSync(join(f.root, ".protocol.lock"));
  symlinkSync(join(outside, "sentinel"), join(f.root, ".protocol.lock"));
  f.request("probe", {}, false);

  assert.deepEqual(readFileSync(join(outside, "sentinel")), Buffer.from("must survive"));
  assert.deepEqual(readdirSync(outside).sort(), ["sentinel"]);

  const rootLink = join(f.temp, "root-link");
  symlinkSync(f.root, rootLink, "dir");
  f.command[f.command.indexOf("--root") + 1] = rootLink;
  f.request("probe", {}, false);
});

test("hardlink, fifo and corrupt sequence refuse without hanging", (t) => {
  const f = makeHelperFixture(t);
  f.append(1);
  const target = join(f.root, "store", filename(1));
  linkSync(target, join(f.root, "extra-link"));
  f.request("journal-head", { stream: "store" }, false);
  unlinkSync(join(f.root, "extra-link"));

  unlinkSync(target);
  assert.equal(spawnSync("/usr/bin/mkfifo", [target]).status, 0);
  f.request("journal-head", { stream: "store" }, false);
  unlinkSync(target);

  writeFileSync(join(f.root, "store", filename(2)), Buffer.from("gap"));
  f.request("journal-read", { stream: "store", after: 0, limit: 1 }, false);
});

test("competing helper refuses while owner holds lock and transient contention serializes both streams", async (t) => {
  const f = makeHelperFixture(t);
  f.request("probe");

  // 1. Hold exclusive lock beyond 2s deadline -> storage-busy
  const lockFd = openSync(join(f.root, ".protocol.lock"), constants.O_RDONLY);
  try {
    assert.equal(spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", lockFd] }).status, 0);
    const began = performance.now();
    assert.equal(f.append(1, Buffer.from('{"entry":"fixture"}'), "store", false).code, "storage-busy");
    const elapsed = (performance.now() - began) / 1000;
    assert(elapsed >= 1.9 && elapsed < 5);
    assert.equal(existsSync(join(f.root, "store")), false);
  } finally {
    closeSync(lockFd);
  }
  f.append(1);

  // 2. Transient contention serializes both streams before publication
  const f2 = makeHelperFixture(t);
  f2.request("probe");
  const holdFd = openSync(join(f2.root, ".protocol.lock"), constants.O_RDONLY);
  assert.equal(spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", holdFd] }).status, 0);
  const children: { child: ReturnType<typeof spawn>; stream: string; data: Buffer; done: Promise<{ code: number | null; out: Buffer; err: Buffer }> }[] = [];
  try {
    for (const stream of ["store", "controller"]) {
      const data = Buffer.from(`original-${stream}`);
      const req = { version: 1, op: "journal-append", stream, sequence: 1, sha256: sha(data), data: data.toString("base64") };
      const child = spawn(f2.command[0]!, f2.command.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
      const outChunks: Buffer[] = [], errChunks: Buffer[] = [];
      child.stdout.on("data", c => outChunks.push(Buffer.from(c)));
      child.stderr.on("data", c => errChunks.push(Buffer.from(c)));
      const done = new Promise<{ code: number | null; out: Buffer; err: Buffer }>(resolve => {
        child.on("close", code => resolve({ code, out: Buffer.concat(outChunks), err: Buffer.concat(errChunks) }));
      });
      child.stdin.end(Buffer.from(JSON.stringify(req)));
      children.push({ child, stream, data, done });
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const { child, stream } of children) {
      assert.equal(child.exitCode, null, stream);
      assert.equal(existsSync(join(f2.root, stream)), false);
    }
    closeSync(holdFd);
    for (const { stream, data, done } of children) {
      const res = await done;
      assert.equal(res.code, 0, res.out.toString());
      assert.equal(res.err.length, 0);
      assert.equal(JSON.parse(res.out.toString("utf8")).ok, true);
      assert.deepEqual(readFileSync(join(f2.root, stream, filename(1))), data);
    }
  } finally {
    try { closeSync(holdFd); } catch { /* already closed */ }
    for (const { child } of children) if (child.exitCode === null) child.kill();
  }
});

test("no delete, overwrite or arbitrary path operation", (t) => {
  const f = makeHelperFixture(t);
  f.append(1);
  for (const op of ["delete", "journal-delete", "snapshot-delete", "shell"]) {
    f.request(op, {}, false);
  }
  for (const stream of ["../outside", "/tmp/outside", "store/../../outside"]) {
    f.append(2, Buffer.from('{"entry":"fixture"}'), stream, false);
  }
  assert.deepEqual(readFileSync(join(f.root, "store", filename(1))), Buffer.from('{"entry":"fixture"}'));
});

test("snapshot commits, validates paths/digests/multichunk/identity, and enforces installation/permissions", (t) => {
  const f = makeHelperFixture(t);
  const manifest = f.makeManifest();
  const result = f.request("snapshot-commit", { snapshot: "001-checkpoint", manifest });
  const again = f.request("snapshot-commit", { snapshot: "001-checkpoint", manifest });
  assert.deepEqual(result, again);
  assert.deepEqual(f.request("snapshot-get", { snapshot: "001-checkpoint" }), result);
  assert.deepEqual(f.request("snapshot-list").snapshots, ["001-checkpoint"]);
  assert.equal(result.sha256, sha(encoded(manifest)));

  // Mutations never publish
  for (const mutation of ["missing", "digest", "path", "journal", "identity"] as const) {
    const fMut = makeHelperFixture(t);
    const m = fMut.makeManifest() as Record<string, any>;
    if (mutation === "missing") m.files["subs/state"].chunks = ["0".repeat(64)];
    if (mutation === "digest") m.files["subs/state"].sha256 = "0".repeat(64);
    if (mutation === "path") { m.files["subs/../escape"] = m.files["subs/state"]; delete m.files["subs/state"]; }
    if (mutation === "journal") m.journals.store.sha256 = "0".repeat(64);
    if (mutation === "identity") m.installation = "foreign";
    fMut.request("snapshot-commit", { snapshot: "001-checkpoint", manifest: m }, false);
    assert.deepEqual(fMut.request("snapshot-list").snapshots, []);
  }

  // Native @space path allowance vs strict traversal/length/identifier guards
  {
    const fPath = makeHelperFixture(t);
    const baseManifest = fPath.makeManifest();
    const item = baseManifest.files["subs/state"]!;
    for (const badPath of [
      "subs/@space/../escape", "subs/@space/./state", "/subs/@space/state",
      "subs//state", "subs/@@space/state", "subs/space@other/state", "subs/@../state",
      "subs/%2e%2e/state", "subs/space\\escape/state", "subs/@é/state",
      "subs/space\n", "subs/@space\r", "subs/space\u2028", "subs/@space\u2029",
      "subs/" + "a".repeat(101), "subs/@" + "a".repeat(100), "@registry.db", "@subs/state",
    ]) {
      const changed = { ...baseManifest, files: { ...baseManifest.files, [badPath]: item } };
      const res = fPath.request("snapshot-commit", { snapshot: "001-checkpoint", manifest: changed }, false);
      assert.equal(res.code, "unsafe-path", badPath);
      assert.deepEqual(fPath.request("snapshot-list").snapshots, []);
    }
    fPath.request("snapshot-commit", { snapshot: "@snapshot", manifest: { ...baseManifest, snapshot: "@snapshot" } }, false);
    const origInst = fPath.command[fPath.command.length - 1]!;
    fPath.command[fPath.command.length - 1] = "@installation";
    fPath.request("probe", {}, false);
    fPath.command[fPath.command.length - 1] = origInst;
    fPath.request("snapshot-commit", { snapshot: "001-checkpoint", manifest: baseManifest });
  }

  // Multi-chunk + immutable snapshot
  {
    const fMulti = makeHelperFixture(t);
    const m = fMulti.makeManifest();
    const data = Buffer.concat([Buffer.alloc(MAX_OBJECT, "x"), Buffer.from("tail")]);
    fMulti.upload(data.subarray(0, MAX_OBJECT));
    fMulti.upload(data.subarray(MAX_OBJECT));
    m.files["subs/large"] = {
      size: data.length,
      sha256: sha(data),
      chunks: [sha(data.subarray(0, MAX_OBJECT)), sha(Buffer.from("tail"))],
    };
    fMulti.request("snapshot-commit", { snapshot: "001-checkpoint", manifest: m });
    delete m.files["subs/large"];
    fMulti.request("snapshot-commit", { snapshot: "001-checkpoint", manifest: m }, false);
  }

  // Installation binding & shared permissions
  {
    const fInst = makeHelperFixture(t);
    fInst.request("probe");
    fInst.command[fInst.command.length - 1] = "another-installation";
    fInst.request("probe", {}, false);
    fInst.command[fInst.command.length - 1] = "fixture-installation";
    chmodSync(fInst.root, 0o755);
    fInst.request("probe", {}, false);
    chmodSync(fInst.root, 0o700);
    fInst.append(1);
    chmodSync(join(fInst.root, "store", filename(1)), 0o640);
    fInst.request("journal-head", { stream: "store" }, false);
  }
});

test("fsync durability, O_NOATIME journal reads, 8192 pagination boundary and directory sync recovery", (t) => {
  // 1. fsync failure never acknowledges and retry proves durability
  {
    const f = makeHelperFixture(t);
    const parent = openRoot(f.root);
    const orig = storageOps.fsync;
    try {
      let count = 0;
      storageOps.fsync = fd => {
        count++;
        if (count === 2) throw Error("fixture unavailable");
        orig(fd);
      };
      assert.throws(() => publish(parent, "fixture", Buffer.from("durable bytes")), /fixture unavailable/);
      assert.deepEqual(readFileSync(join(f.root, "fixture")), Buffer.from("durable bytes"));

      let retryCalls = 0;
      storageOps.fsync = fd => { retryCalls++; orig(fd); };
      publish(parent, "fixture", Buffer.from("durable bytes"));
      assert(retryCalls >= 2);
      assert.deepEqual(readdirSync(f.root).filter(n => n.startsWith(".pending-")), []);
    } finally {
      storageOps.fsync = orig;
      closeSync(parent);
    }
  }

  // 2. read and head recover post-link failure only after directory sync
  {
    const f = makeHelperFixture(t);
    const parent = openRoot(f.root);
    const orig = storageOps.fsync;
    try {
      const dirFd = directory(parent, "store");
      storageOps.fsync = fd => {
        if (fstatSync(fd).isDirectory()) throw Error("fixture directory sync failed");
        orig(fd);
      };
      assert.throws(() => publish(dirFd, filename(1), Buffer.from("linked but unacknowledged")));
      closeSync(dirFd);
      for (const req of [
        { version: 1, op: "journal-head", stream: "store" },
        { version: 1, op: "journal-read", stream: "store", after: 0, limit: 1024 },
      ]) {
        assert.throws(() => journal(parent, req, "fixture-installation"));
        let syncCount = 0;
        storageOps.fsync = fd => { syncCount++; orig(fd); };
        const res = journal(parent, req, "fixture-installation");
        assert(syncCount >= 2);
        assert.equal(res.sequence ?? res.head, 1);
        storageOps.fsync = fd => {
          if (fstatSync(fd).isDirectory()) throw Error("fixture directory sync failed");
          orig(fd);
        };
      }
      assert.deepEqual(readFileSync(join(f.root, "store", filename(1))), Buffer.from("linked but unacknowledged"));
    } finally {
      storageOps.fsync = orig;
      closeSync(parent);
    }
  }

  // 3. O_NOATIME preserves access time while syncing each object and directory
  {
    const f = makeHelperFixture(t);
    f.append(1);
    f.append(2, Buffer.from("second"));
    const parent = openRoot(f.root);
    const orig = storageOps.fsync;
    try {
      const path = join(f.root, "store", filename(1));
      const before = statSync(path);
      const olderAtimeSec = Math.floor(before.mtimeMs / 1000) - 10;
      const mtimeSec = Math.floor(before.mtimeMs / 1000);
      utimesSync(path, olderAtimeSec, mtimeSec);
      const earlierNs = statSync(path, { bigint: true }).atimeNs;
      const synced: ("directory" | "object")[] = [];
      storageOps.fsync = fd => {
        synced.push(fstatSync(fd).isDirectory() ? "directory" : "object");
        orig(fd);
      };
      const res = journal(parent, { version: 1, op: "journal-read", stream: "store", after: 0, limit: 2 }, "fixture-installation");
      assert.deepEqual((res.entries as { sequence: number }[]).map(e => e.sequence), [1, 2]);
      assert.equal(synced.filter(k => k === "object").length, 2);
      assert(synced.filter(k => k === "directory").length >= 1);
      assert.equal(statSync(path, { bigint: true }).atimeNs, earlierNs);
    } finally {
      storageOps.fsync = orig;
      closeSync(parent);
    }
  }

  // 4. 8192 count boundary and snapshot directory sync check
  {
    const f = makeHelperFixture(t);
    const parent = openRoot(f.root);
    const dirFd = directory(parent, "store");
    try {
      for (let seq = 1; seq <= 8193; seq++) {
        const fd = openSync(`/proc/self/fd/${dirFd}/${filename(seq)}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try { writeSync(fd, Buffer.from("fixture bytes")); } finally { closeSync(fd); }
      }
      storageOps.fsync(dirFd);
      spawnSync("sync", ["-f", join(f.root, "store")]);
    } finally {
      closeSync(dirFd);
      closeSync(parent);
    }
    const page = f.request("journal-read", { stream: "store", after: 0, limit: 8192 });
    assert.equal(page.entries.length, 8192);
    assert.equal(page.head, 8193);
    assert.equal(f.request("journal-read", { stream: "store", after: 8192, limit: 8192 }).entries.length, 1);
    f.request("journal-read", { stream: "store", after: 0, limit: 8193 }, false);
  }

  // 5. snapshot-get and snapshot-list require directory sync on snapshots
  {
    const f = makeHelperFixture(t);
    const m = f.makeManifest();
    f.request("snapshot-commit", { snapshot: "001-checkpoint", manifest: m });
    const parent = openRoot(f.root);
    const orig = storageOps.fsync;
    const snapshotsIno = statSync(join(f.root, "snapshots")).ino;
    try {
      for (const op of ["snapshot-get", "snapshot-list"] as const) {
        const req = op === "snapshot-get" ? { version: 1, op, snapshot: "001-checkpoint" } : { version: 1, op };
        storageOps.fsync = fd => {
          if (fstatSync(fd).ino === snapshotsIno) throw Error("fixture descriptor sync failed");
          orig(fd);
        };
        assert.throws(() => snapshot(parent, req, "fixture-installation"));
        storageOps.fsync = orig;
        snapshot(parent, req, "fixture-installation");
      }
    } finally {
      storageOps.fsync = orig;
      closeSync(parent);
    }
  }
});

test("death on either side of publication leaves an absent or single-link durable retry", t => {
  for (const phase of ["before", "after"]) {
    const f = makeHelperFixture(t);
    const payload = Buffer.from("publication fixture"), sha256 = sha(payload);
    const data = payload.toString("base64");
    const crash = (file: string, message: Record<string, unknown>) => {
      // Exercise the real helper and its installation lock. Stop exactly
      // at the namespace transition, before its directory sync.
      const hook = `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (!to.endsWith("/" + ${JSON.stringify(file)})) return rename(from, to);
          if (${phase === "after"}) rename(from, to);
          process.kill(process.pid, "SIGKILL");
        };
        syncBuiltinESMExports();
      `;
      const proc = spawnSync(process.execPath,
        ["--import", "data:text/javascript," + encodeURIComponent(hook), ...f.command.slice(1)],
        { input: JSON.stringify({ version: 1, ...message }), timeout: 10_000 });
      assert.equal(proc.signal, "SIGKILL", proc.stderr?.toString());
    };
    crash(".installation", { op: "probe" });
    assert.equal(existsSync(join(f.root, ".installation")), phase === "after");
    f.request("probe");
    const manifest = f.makeManifest();
    for (const stream of ["store", "controller"]) {
      crash(filename(2), { op: "journal-append", stream, sequence: 2, sha256, data });
      const path = join(f.root, stream, filename(2));
      assert.equal(existsSync(path), phase === "after");
      if (existsSync(path)) assert.equal(statSync(path).nlink, 1);
      assert.equal(f.request("journal-head", { stream }).sequence, phase === "after" ? 2 : 1);
      f.append(2, payload, stream);
      const ino = statSync(path).ino;
      f.append(2, payload, stream);
      assert.equal(f.append(2, Buffer.from("conflict"), stream, false).code, "immutable-conflict");
      assert.equal(statSync(path).ino, ino);
      assert.equal(f.request("journal-read", { stream, after: 1, limit: 1 }).entries[0].data, data);
    }
    const blob = { sha256, data };
    crash(sha256, { op: "blob-put", ...blob });
    f.upload(payload);
    assert.equal(f.request("blob-get", { sha256 }).data, data);
    const snapshot = { snapshot: manifest.snapshot, manifest };
    crash(manifest.snapshot + ".json", { op: "snapshot-commit", ...snapshot });
    f.request("snapshot-commit", snapshot);
    assert.deepEqual(f.request("snapshot-get", { snapshot: manifest.snapshot }).manifest, manifest);
    assert.deepEqual(f.request("snapshot-list").snapshots, [manifest.snapshot]);
  }
});

test("a dangling target is never replaced by publication", t => {
  const f = makeHelperFixture(t);
  f.request("journal-head", { stream: "store" });
  const link = join(f.root, "store", filename(1));
  symlinkSync(join(f.root, "missing"), link);
  f.append(1, Buffer.from("new"), "store", false);
  assert(lstatSync(link).isSymbolicLink());
  const target = join(f.root, "blobs", sha("new"));
  mkdirSync(join(f.root, "blobs"), { mode: 0o700 });
  symlinkSync(join(f.root, "missing"), target);
  f.request("blob-put", { sha256: sha("new"), data: Buffer.from("new").toString("base64") }, false);
  assert(lstatSync(target).isSymbolicLink());
});

test("retry after failed first directory sync still requires a durable name in the recovery root", t => {
  const f = makeHelperFixture(t), root = openRoot(f.root);
  const original = storageOps.fsync;
  const bytes = Buffer.from("fixture");
  const append = () => journal(root, {
    version: 1, op: "journal-append", stream: "store", sequence: 1,
    sha256: sha(bytes), data: bytes.toString("base64"),
  }, "fixture-installation");
  try {
    storageOps.fsync = fd => {
      if (fd === root) throw Error("root sync refused");
      original(fd);
    };
    assert.throws(append, /root sync refused/);
    assert(existsSync(join(f.root, "store")));
    assert.throws(append, /root sync refused/);
    assert(!existsSync(join(f.root, "store", filename(1))));
    storageOps.fsync = original;
    assert.equal(append().sequence, 1);
  } finally {
    storageOps.fsync = original;
    closeSync(root);
  }
});

test("durable journal blocks sync before publication and verify every byte on warm reads", async t => {
  const f = makeHelperFixture(t), root = openRoot(f.root);
  const stream = directory(root, "store");
  closeSync(stream);
  const original = storageOps.fsync;
  const path = (seq: number) => join(f.root, "store", filename(seq));
  const request = { version: 1, op: "journal-read", stream: "store", after: 0, limit: 256 };
  const page = () => journal(root, request, "fixture-installation");
  const confirm = (head = 257, chunks: string[] = []) => dispatch(root, {
    version: 1, op: "journal-confirm", stream: "store", head, chunks, nonce: "a".repeat(64)
  }, "fixture-installation");
  const marker = join(f.root, ".durable-v1-store-" + filename(1));
  try {
    for (let i = 1; i <= 257; i++) writeFileSync(path(i), Buffer.from("record-" + i), { mode: 0o600 });
    const cold = directory(root, "store");
    try {
      assert.throws(() => journalPage(root, cold, "store", Array.from({ length: 256 }, (_, i) => filename(i + 1)),
        0, 256, "fixture-installation", () => {}, 0n), /storage-busy/);
      assert(!existsSync(marker));
    } finally { closeSync(cold); }
    const storeInode = statSync(join(f.root, "store")).ino;
    const rootInode = fstatSync(root).ino;
    let stopAt: number | undefined = statSync(path(99)).ino;
    let synced = new Set<number>();
    storageOps.fsync = fd => {
      const inode = fstatSync(fd).ino;
      // Exercise a lost acknowledgment after the marker rename, past the earlier root sync.
      if (inode === stopAt && (inode !== rootInode || existsSync(marker))) throw Error("sync refused");
      synced.add(inode);
      original(fd);
    };
    assert.throws(page, /sync refused/);
    assert(!existsSync(marker));
    stopAt = storeInode;
    assert.throws(page, /sync refused/);
    assert(!existsSync(marker));
    stopAt = rootInode;
    assert.throws(page, /sync refused/);
    assert(existsSync(marker));
    assert.throws(page, /sync refused/);
    stopAt = undefined;
    synced = new Set();
    const warm = page();
    assert.equal(warm.head, 257);
    assert.equal((warm.entries as unknown[]).length, 256);
    assert(synced.has(storeInode) && synced.has(rootInode) && synced.has(statSync(marker).ino));
    assert(synced.has(statSync(path(257)).ino));
    assert(!synced.has(statSync(path(99)).ino));
    assert(synced.size < 10);
    assert.equal((await confirm()).head, 257);
    await assert.rejects(() => confirm(256), /journal-changed/);
    await assert.rejects(() => confirm(0));
    await assert.rejects(() => confirm(257, ["b".repeat(64), "b".repeat(64)]), /invalid-request/);
    stopAt = statSync(marker).ino;
    assert.throws(page, /sync refused/);
    stopAt = statSync(path(99)).ino;
    assert.throws(() => journal(root, request, "other-installation"), /sync refused/);
    assert.throws(() => journal(root, { ...request, after: 1 }, "fixture-installation"), /sync refused/);
    stopAt = statSync(path(257)).ino;
    assert.throws(page, /sync refused/);
    await assert.rejects(() => confirm(), /sync refused/);
    const held = openSync(path(99), "r");
    t.after(() => closeSync(held));
    unlinkSync(path(99));
    assert.throws(page, /journal-gap/);
    writeFileSync(path(99), "record-99", { mode: 0o600 });
    stopAt = statSync(path(99)).ino;
    assert.throws(page, /sync refused/);
    stopAt = undefined;
    assert.deepEqual(page(), warm);
    chmodSync(path(99), 0o644);
    assert.throws(page, /unsafe-object/);
    chmodSync(path(99), 0o600);
    writeFileSync(path(99), "different");
    assert.throws(page, /journal-marker-conflict/);
    await assert.rejects(() => confirm(), /journal-marker-conflict/);
    writeFileSync(marker, "truncated");
    assert.throws(page, /journal-marker-invalid/);
    await assert.rejects(() => confirm(), /journal-marker-invalid/);
    unlinkSync(marker);
    symlinkSync(path(99), marker);
    assert.throws(page);
    unlinkSync(marker);
    linkSync(path(99), marker);
    assert.throws(page, /unsafe-object/);
    unlinkSync(marker);
    writeFileSync(marker, Buffer.alloc(256 * 64 + 1), { mode: 0o600 });
    assert.throws(page, /unsafe-object/);
    unlinkSync(marker);
    stopAt = statSync(path(42)).ino;
    assert.throws(page, /sync refused/);
    stopAt = undefined;
    for (let i = 1; i <= 9; i++) writeFileSync(path(i), Buffer.alloc(MAX_OBJECT));
    assert.equal((page().entries as unknown[]).length, 8);
    assert(!existsSync(marker));
  } finally {
    storageOps.fsync = original;
    closeSync(root);
  }
});

test("parallel live confirmation covers each range in order and refuses damage outside the main thread", t => {
  const f = makeHelperFixture(t), root = openRoot(f.root);
  const dir = directory(root, "store"), head = 8193, nonce = "c".repeat(64);
  const names = Array.from({ length: head }, (_, i) => filename(i + 1));
  const prefix = createHash("sha256").update(JSON.stringify(["store-confirm-v1", "fixture-installation", nonce, head, 0]));
  const path = (index: number) => join(f.root, "store", names[index]!);
  try {
    for (let i = 0; i < head; i++) {
      const bytes = Buffer.from("fixture-" + i);
      writeFileSync(path(i), bytes, { mode: 0o600 });
      prefix.update(sha(bytes), "hex");
    }
    journalPage(root, dir, "store", names, 0, head, "fixture-installation");
  } finally {
    closeSync(dir);
    closeSync(root);
  }
  const params = { stream: "store", head, nonce, chunks: [] };
  const result = f.request("journal-confirm", params);
  assert.equal(result.proof, prefix.digest("hex"));
  assert.equal(result.data, readFileSync(path(head - 1)).toString("base64"));
  writeFileSync(path(6200), "changed");
  f.request("journal-confirm", params, false);
  writeFileSync(path(6200), "fixture-6200");
  assert.equal(f.request("journal-confirm", params).proof, result.proof);
});
