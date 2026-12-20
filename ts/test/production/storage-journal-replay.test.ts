import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import type { StorageConfig } from "../../src/storage/store.ts";
import { FileJournal, type Journal } from "../../src/storage/journal.ts";
import { decode, entry, type Entry } from "../../src/storage/codec.ts";
import { fixture, use, name, FailingJournal } from "./storage-test-fixture.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
const storeUrl = new URL("../../src/storage/store.ts", import.meta.url).href;
const journalUrl = new URL("../../src/storage/journal.ts", import.meta.url).href;
async function seed(config: StorageConfig): Promise<void> {
  await use(config, store => store.commit([name(1_000)]));
}
function crashWriter(config: StorageConfig) {
  const script = `
    import { Effect } from "effect";
    import { DurableStore } from ${JSON.stringify(storeUrl)};
    import { FileJournal } from ${JSON.stringify(journalUrl)};
    class Crash extends FileJournal {
      append(entry) { super.append(entry); process.kill(process.pid, "SIGKILL"); }
    }
    Effect.runSync(Effect.scoped(Effect.gen(function* () {
      const store = yield* DurableStore.open({ database: process.argv[1], journalDirectory: process.argv[2],
        makeJournal: () => new Crash(process.argv[2]) });
      yield* store.commit([{ kind: "order", key: "o1", value: { address: "mock-payment-address" } }]);
    })));
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script, config.database,
    config.journalDirectory], { cwd: project, encoding: "utf8", timeout: 10_000 });
}

test("Z1: SQLite records and journal receipts survive restart", async (t) => {
  const config = fixture(t);
  await use(config, store => Effect.gen(function* () {
    assert.deepEqual(yield* store.commit([name(1_000), { kind: "order", key: "o1", value: { status: "quoted" } }]),
      { seq: 1, acknowledged: true });
    assert.equal((yield* store.get("name", "one@space"))?.acknowledged, true);
  }));
  await use(config, store => Effect.gen(function* () {
    assert.deepEqual((yield* store.get("name", "one@space"))?.value, { price: 1_000 });
    assert.deepEqual(yield* store.commit([name(2_000)]), { seq: 2, acknowledged: true });
    assert.deepEqual(yield* store.status(), { seq: 2, acknowledged: 2, restoreRequired: false, journalFailure: null });
  }));
  assert.equal(new FileJournal(config.journalDirectory).read().length, 2);
  assert.equal(statSync(config.database).mode & 0o777, 0o600);
});

test("Z2: journal outage keeps the local transaction pending and retries on restart", async (t) => {
  const config = fixture(t);
  const journal = new FailingJournal(config.journalDirectory);
  await use({ ...config, makeJournal: () => journal }, store => Effect.gen(function* () {
    journal.down = true;
    assert.deepEqual(yield* store.commit([name(1_000)]), { seq: 1, acknowledged: false });
    assert.equal((yield* store.get("name", "one@space"))?.acknowledged, false);
    assert.equal(readdirSync(config.journalDirectory).length, 0);
    assert.equal((yield* store.status()).journalFailure, "simulated journal outage");
  }));
  await use(config, store => Effect.gen(function* () {
    assert.equal((yield* store.get("name", "one@space"))?.acknowledged, true);
    assert.deepEqual(yield* store.status(), { seq: 1, acknowledged: 1, restoreRequired: false, journalFailure: null });
  }));
  assert.equal(new FileJournal(config.journalDirectory).read().length, 1);
});

test("Z3: lost acknowledgment and process death replay the published entry once", async (t) => {
  const config = fixture(t);
  const journal = new FailingJournal(config.journalDirectory); journal.lostAnswer = true;
  await use({ ...config, makeJournal: () => journal }, store => Effect.gen(function* () {
    assert.equal((yield* store.commit([name(1_000)])).acknowledged, false);
    journal.lostAnswer = false;
    assert.equal(yield* store.flush(), true);
  }));
  const saved = new FileJournal(config.journalDirectory);
  assert.equal(saved.read().length, 1);
  const first = saved.read()[0]!;
  const path = join(config.journalDirectory, "0000000000000001.json");
  const before = readFileSync(path);
  assert.throws(() => saved.append(entry(first.store, 1, null, [name(9_000)])), /retry differs/);
  assert.deepEqual(readFileSync(path), before);
  const crashed = fixture(t);
  const child = crashWriter(crashed);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  await use(crashed, store => Effect.gen(function* () {
    assert.deepEqual((yield* store.get("order", "o1"))?.value, { address: "mock-payment-address" });
    assert.equal((yield* store.get("order", "o1"))?.acknowledged, true);
    assert.equal((yield* store.commit([name(2_000)])).seq, 2);
  }));
  assert.equal(new FileJournal(crashed.journalDirectory).read().length, 2);
});

test("Z4: corrupt, missing and foreign journal history refuse startup", async (t) => {
  for (const damage of ["checksum", "gap", "foreign", "empty"] as const) {
    const config = fixture(t); await seed(config);
    await use(config, store => store.commit([name(2_000)]));
    const before = readFileSync(config.database);
    const path = join(config.journalDirectory, "0000000000000001.json");
    if (damage === "checksum") {
      const value = JSON.parse(readFileSync(path, "utf8")) as Entry;
      writeFileSync(path, JSON.stringify({ ...value, hash: "corrupted" }));
    } else if (damage === "gap") unlinkSync(path);
    else if (damage === "empty") {
      for (const file of readdirSync(config.journalDirectory)) unlinkSync(join(config.journalDirectory, file));
    } else {
      const other = fixture(t); await seed(other);
      copyFileSync(join(other.journalDirectory, "0000000000000001.json"), path);
    }
    await assert.rejects(use(config, store => store.status()), /checksum|sequence|identity|hash-chain|missing from journal/);
    assert.deepEqual(readFileSync(config.database), before);
  }
});

test("Z5: explicit journal-only restore retains records and requires reconciliation", async (t) => {
  const config = fixture(t);
  await use(config, store => store.commit([
    name(1_000), { kind: "order", key: "o1", value: { address: "mock-address", status: "fulfilled" } },
    { kind: "certificate", key: "o1", value: "mock-certificate" },
    { kind: "committed", key: "one@space", value: { root: "mock-root" } },
  ]));
  const restored = { ...config, database: join(config.root, "restored.db") };
  await assert.rejects(use(restored, store => store.status()), /restore required/);
  assert.equal(existsSync(restored.database), false);
  writeFileSync(restored.database, "");
  await assert.rejects(use(restored, store => store.status()), /restore required/);
  unlinkSync(restored.database);
  await use({ ...restored, restore: true }, store => Effect.gen(function* () {
    assert.equal((yield* store.status()).restoreRequired, true);
    assert.equal((yield* store.get("certificate", "o1"))?.value, "mock-certificate");
    assert.deepEqual((yield* store.get("committed", "one@space"))?.value, { root: "mock-root" });
    assert.equal((yield* store.commit([name(2_000)])).seq, 2);
  }));
  assert.equal(existsSync(restored.database + ".restoring"), false);
  await assert.rejects(use({ ...restored, restore: true }, store => store.status()), /never overwrites/);
});

test("Z6: failed SQLite transaction changes neither records, outbox nor journal", async (t) => {
  const config = fixture(t); await seed(config);
  await use(config, store => Effect.gen(function* () {
    const injection = new DatabaseSync(config.database);
    injection.exec("create trigger fail before insert on records when new.key='explode' " +
      "begin select raise(abort,'injected transaction failure'); end;");
    injection.close();
    yield* Effect.promise(async () => {
      await assert.rejects(Effect.runPromise(store.commit([
        name(2_000), { kind: "order", key: "explode", value: "fail" },
      ])), /injected transaction failure/);
    });
    assert.deepEqual((yield* store.get("name", "one@space"))?.value, { price: 1_000 });
    assert.equal((yield* store.status()).seq, 1);
    assert.equal(new FileJournal(config.journalDirectory).read().length, 1);
  }));
});

test("Z8: interrupted restore publishes no partial serving database and resumes", async (t) => {
  const config = fixture(t); await seed(config);
  const restored = join(config.root, "restored.db");
  const script = `
    import { Effect } from "effect";
    import { DatabaseSync } from "node:sqlite";
    import { DurableStore } from ${JSON.stringify(storeUrl)};
    const exec = DatabaseSync.prototype.exec;
    let begins = 0;
    DatabaseSync.prototype.exec = function(sql) {
      const result = exec.call(this, sql);
      if (sql === "begin immediate" && ++begins === 2) process.kill(process.pid, "SIGKILL");
      return result;
    };
    Effect.runSync(Effect.scoped(DurableStore.open({ database: process.argv[1],
      journalDirectory: process.argv[2], restore: true })));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script,
    restored, config.journalDirectory], { cwd: project, encoding: "utf8", timeout: 10_000 });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.equal(existsSync(restored), false);
  assert.equal(existsSync(restored + ".restoring"), true);
  await use({ ...config, database: restored, restore: true }, store => Effect.gen(function* () {
    assert.equal((yield* store.status()).restoreRequired, true);
    assert.deepEqual((yield* store.get("name", "one@space"))?.value, { price: 1_000 });
  }));
});

test("Z9: adoption retries directory durability before acknowledging a crashed publication", async (t) => {
  const config = fixture(t);
  const script = `
    import { Effect } from "effect";
    import { readdirSync } from "node:fs";
    import { DurableStore } from ${JSON.stringify(storeUrl)};
    import { FileJournal } from ${JSON.stringify(journalUrl)};
    const original = FileJournal.prototype.syncDirectory;
    FileJournal.prototype.syncDirectory = function() {
      if (readdirSync(this.directory).some(name => name.endsWith(".json"))) {
        if (process.argv[3] === "crash") process.kill(process.pid, "SIGKILL");
        throw Error("injected adoption sync failure");
      }
      return original.call(this);
    };
    const work = Effect.scoped(Effect.gen(function* () {
      const store = yield* DurableStore.open({database:process.argv[1],journalDirectory:process.argv[2]});
      yield* store.commit([{kind:"order",key:"o1",value:{address:"mock-address"}}]);
    }));
    Effect.runSync(work);
  `;
  const run = (mode: string) => spawnSync(process.execPath,
    ["--input-type=module", "-e", script, config.database, config.journalDirectory, mode],
    { cwd: project, encoding: "utf8", timeout: 10_000 });
  assert.equal(run("crash").signal, "SIGKILL");
  const failure = run("fail");
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /injected adoption sync failure/);
  const before = new DatabaseSync(config.database, { readOnly: true });
  assert.equal(before.prepare("select acknowledged from outbox where seq=1").get()?.acknowledged, 0);
  before.close();
  await use(config, store => Effect.gen(function* () {
    assert.equal((yield* store.get("order", "o1"))?.acknowledged, true);
    assert.equal((yield* store.status()).seq, 1);
  }));
});


test("Z2: an asynchronous backend cannot manufacture a synchronous acknowledgment", async (t) => {
  const config = fixture(t);
  const wrongBackend = { read: () => [], append: async () => {} } as unknown as Journal;
  await use({ ...config, makeJournal: () => wrongBackend }, store => Effect.gen(function* () {
    assert.equal((yield* store.commit([name(1_000)])).acknowledged, false);
    assert.equal((yield* store.get("name", "one@space"))?.acknowledged, false);
    assert.equal((yield* store.status()).journalFailure, "journal backend must acknowledge synchronously");
  }));
  await use(config, store => Effect.gen(function* () {
    assert.equal((yield* store.get("name", "one@space"))?.acknowledged, true);
  }));
});

test("Z2: historical acknowledgment is not a live journal confirmation", async (t) => {
  const config = fixture(t);
  await use(config, store => Effect.gen(function* () {
    const receipt = yield* store.commit([name(1_000)]);
    assert.equal(yield* store.confirm(receipt.seq), true);
    renameSync(config.journalDirectory, config.journalDirectory + "-offline");
    assert.equal((yield* store.get("name", "one@space"))?.acknowledged, true);
    assert.equal(yield* store.confirm(receipt.seq), false);
    renameSync(config.journalDirectory + "-offline", config.journalDirectory);
    assert.equal(yield* store.confirm(receipt.seq), true);
    assert.equal(yield* store.confirm(999), false);
  }));
});

test("Z7: a pinned Python live-store backup replays the newer acknowledged journal", async (t) => {
  const f = fixture(t);
  const reference = new URL("../fixtures/z7-reference.sqlite.fixture", import.meta.url);
  assert.equal(createHash("sha256").update(readFileSync(reference)).digest("hex"), "c0b29759da75833bb01c58125c8ddb8558370d99dfa41c7ea9ad8f605aac9a69");
  const saved = join(f.root, "backup.db");
  copyFileSync(reference, saved);
  const reader = new DatabaseSync(saved, { readOnly: true });
  const journal = new FileJournal(f.journalDirectory);
  try {
    const frames = reader.prepare("select seq, payload, acknowledged from outbox order by seq").all();
    assert.equal(frames.length, 1); assert.equal(frames[0]!.seq, 1); assert.equal(frames[0]!.acknowledged, 1);
    const first = decode(String(frames[0]!.payload));
    assert.deepEqual(first.changes, [name(1_000)]);
    journal.append(first);
  } finally { reader.close(); }
  copyFileSync(reference, f.database);
  await use(f, store => Effect.gen(function* () {
    assert.equal((yield* store.status()).acknowledged, 1);
    yield* store.commit([name(2_000)]);
  }));
  await use({ ...f, database: saved }, store => Effect.gen(function* () {
    assert.deepEqual((yield* store.get("name", "one@space"))?.value, { price: 2_000 });
    assert.equal((yield* store.status()).acknowledged, 2);
  }));
  assert.equal(new FileJournal(f.journalDirectory).read().length, 2);
});

test("Z5: replay projects the last write per key and retains every outbox entry including a pending tail", async (t) => {
  const f = fixture(t), journal = new FailingJournal(f.journalDirectory);
  const config = { ...f, makeJournal: () => journal };
  const different = { kind: "order", key: "one@space", value: null };
  await use(config, store => Effect.gen(function* () {
    yield* store.commit([name(1), different]);
    yield* store.commit([name(2)]);
    journal.down = true;
    assert.deepEqual(yield* store.commit([name(3)]), { seq: 3, acknowledged: false });
  }));
  await use(config, store => Effect.gen(function* () {
    assert.deepEqual(yield* store.get("name", "one@space"), { seq: 3, acknowledged: false, value: { price: 3 } });
    assert.deepEqual(yield* store.get("order", "one@space"), { seq: 1, acknowledged: true, value: null });
    assert.equal((yield* store.status()).acknowledged, 2);
  }));
  journal.down = false;
  await use(config, store => Effect.gen(function* () {
    assert.equal((yield* store.status()).acknowledged, 3);
    assert.equal(yield* store.confirmAll([1, 2, 3]), true);
  }));
  const replay = journal.read();
  assert.deepEqual(replay.map(item => item.changes[0]!.value), [{ price: 1 }, { price: 2 }, { price: 3 }]);
  const db = new DatabaseSync(f.database, { readOnly: true });
  try {
    const saved = db.prepare("SELECT payload FROM outbox ORDER BY seq").all();
    assert.deepEqual(saved.map(row => decode(String(row.payload))), replay);
  } finally { db.close(); }
  // Even a superseded, no-longer-visible change must pass verification.
  const broken: Journal = { read: () => [{ ...replay[0]!, changes: [name(99)] }, ...replay.slice(1)], append: () => undefined };
  await assert.rejects(use({ ...config, makeJournal: () => broken }, store => store.status()), /checksum/);
});
