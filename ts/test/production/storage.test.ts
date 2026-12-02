import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { DurableStore } from "../../src/storage/store.ts";
import { FileJournal } from "../../src/storage/journal.ts";
import { fixture, use, name, FailingJournal } from "./storage-test-fixture.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
const repository = fileURLToPath(new URL("../../../", import.meta.url));
const storeUrl = new URL("../../src/storage/store.ts", import.meta.url).href;

test("O87: live confirmation refuses a missing acknowledged tail even for an older matching prefix", async (t) => {
  const config = fixture(t), journal = new FileJournal(config.journalDirectory);
  await use({ ...config, makeJournal: () => journal }, store => Effect.gen(function* () {
    yield* store.commit([name(1000)]); yield* store.commit([name(2000)]);
    const read = journal.read.bind(journal);
    journal.read = () => read().slice(0, -1);
    assert.equal(yield* store.confirm(1), false);
    journal.read = read; assert.equal(yield* store.confirm(1), true);
  }));
});

test("Z7: a Python SQLite snapshot catches up from the newer store journal", async (t) => {
  const config = fixture(t);
  const snapshot = join(config.root, "snapshot.db");
  await use(config, store => Effect.gen(function* () {
    yield* store.commit([name(1_000)]);
    execFileSync("python3", ["-c", `import sqlite3, sys
sys.path.insert(0, sys.argv[4])
from runner.store import Store
store = Store('http://unused', '/unused-token', sys.argv[1], sys.argv[3])
assert store.journal.position() == 1
source = store.db
target = sqlite3.connect(sys.argv[2])
source.backup(target)
target.close()
source.close()`, config.database, snapshot, config.journalDirectory, repository]);
    yield* store.commit([name(2_000)]);
  }));
  await use({ ...config, database: snapshot }, store => Effect.gen(function* () {
    assert.deepEqual((yield* store.get("name", "one@space"))?.value, { price: 2_000 });
    assert.equal((yield* store.status()).acknowledged, 2);
  }));
  assert.equal(new FileJournal(config.journalDirectory).read().length, 2);
});

test("H12: TypeScript ownership interoperates with Python and precedes journal access", async (t) => {
  const config = fixture(t);
  await use(config, store => Effect.gen(function* () {
    let touched = false;
    yield* Effect.promise(async () => {
      await assert.rejects(use({ ...config, makeJournal: () => {
        touched = true; throw Error("journal touched");
      } }, other => other.status()), /store busy/);
    });
    assert.equal(touched, false);
    const result = spawnSync("python3", ["-c", `import sys
from service.locking import Ownership, StoreBusy
try:
    Ownership(sys.argv[1])
except StoreBusy:
    raise SystemExit(3)
raise SystemExit(4)`, config.database], { cwd: repository, encoding: "utf8" });
    assert.equal(result.status, 3, result.stderr);
    assert.equal((yield* store.status()).seq, 0);
  }));
  const node = `import {Effect} from "effect"; import {DurableStore} from ${JSON.stringify(storeUrl)};
    try { Effect.runSync(Effect.scoped(DurableStore.open({database:process.argv[1],
      journalDirectory:process.argv[2], makeJournal:()=>{throw Error("journal touched")}}))); }
    catch(e) { if(String(e).includes("store busy")) process.exit(3); throw e; }`;
  const opposite = spawnSync("python3", ["-c", `import fcntl, subprocess, sys
with open(sys.argv[1]+'.lock', 'a+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    result = subprocess.run([sys.argv[2], '--input-type=module', '-e', sys.argv[3], sys.argv[1], sys.argv[4]], capture_output=True, text=True)
    assert result.returncode == 3, result.stderr`, config.database, process.execPath, node,
    config.journalDirectory], { cwd: project, encoding: "utf8", timeout: 10_000 });
  assert.equal(opposite.status, 0, opposite.stderr);
  await use(config, store => store.status());
  const missing = { ...config, journalDirectory: join(config.root, "missing") };
  await assert.rejects(use(missing, store => store.status()), /ENOENT/);
  await use(config, store => store.status());
});


test("H12: Effect failure and interruption release the store ownership scope", async (t) => {
  const config = fixture(t);
  await assert.rejects(use(config, () => Effect.fail(new Error("caller failed"))), /caller failed/);
  await use(config, store => store.status());
  let ready!: () => void;
  const acquired = new Promise<void>(resolve => { ready = resolve; });
  const controller = new AbortController();
  const running = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* DurableStore.open(config);
    ready();
    yield* Effect.never;
  })), { signal: controller.signal });
  await acquired;
  controller.abort();
  await assert.rejects(running);
  await use(config, store => store.status());
});


test("acknowledged projection preserves JSON values and ignores newer pending changes", async (t) => {
  const config = fixture(t), journal = new FailingJournal(config.journalDirectory);
  await use({ ...config, makeJournal: () => journal }, store => Effect.gen(function* () {
    const values = ["text", false, 0, null, [1, "two"], { nested: true }];
    for (const [index, value] of values.entries()) yield* store.commit([{ kind: "sample", key: `k${index}`, value }]);
    for (const [index, value] of values.entries())
      assert.deepEqual((yield* store.acknowledged("sample", `k${index}`))?.value, value);
    journal.down = true;
    yield* store.commit([{ kind: "sample", key: "k0", value: "pending" }]);
    assert.equal((yield* store.get("sample", "k0"))?.value, "pending");
    assert.equal((yield* store.acknowledged("sample", "k0"))?.value, "text");
    assert.equal(yield* store.acknowledged("sample", "absent"), null);
    journal.down = false; yield* store.flush();
    assert.equal((yield* store.acknowledged("sample", "k0"))?.value, "pending");
  }));
});
