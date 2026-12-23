import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { DurableStore } from "../../src/storage/store.ts";
import { ownDatabase } from "../../src/storage/ownership.ts";
import { recoveryCommand } from "../../src/runtime/recovery.ts";
import { fixture, use, name } from "./storage-test-fixture.ts";
import { runtimeFixture } from "./runtime-fixture.ts";

const storeUrl = new URL("../../src/storage/store.ts", import.meta.url).href;
const mainPath = new URL("../../src/main.ts", import.meta.url).pathname;

function journalSnapshot(directory: string): string {
  return readdirSync(directory).sort().map(entry => `${entry}:${readFileSync(join(directory, entry), "utf8")}`).join("\n");
}

test("H12: live store ownership covers canonical path aliases, blocks serve and restore before database or journal access, and releases on close, startup failure and process death", async (t) => {
  const config = fixture(t);
  const realDir = join(config.root, "real-data");
  mkdirSync(realDir, { recursive: true });
  const aliasDir = join(config.root, "alias-data");
  symlinkSync(realDir, aliasDir);
  const realDb = join(realDir, "store.db");
  const aliasDb = join(aliasDir, "store.db");

  await use({ ...config, database: realDb }, store => Effect.gen(function* () {
    yield* store.commit([name(1_000)]);
    const dbBytesBefore = readFileSync(realDb);
    const journalBefore = journalSnapshot(config.journalDirectory);

    // In-process contention through both direct path and symlink alias refuses before journal access.
    for (const candidateDb of [realDb, aliasDb]) {
      let touched = false;
      yield* Effect.promise(async () => {
        await assert.rejects(
          use({ ...config, database: candidateDb, makeJournal: () => {
            touched = true;
            throw Error("journal touched");
          } }, other => other.status()),
          /store busy/,
        );
      });
      assert.equal(touched, false);
    }

    // Separate OS process attempting open through direct path or alias refuses with store busy before journal access.
    const childProbe = [
      `import { Effect } from "effect";`,
      `import { DurableStore } from ${JSON.stringify(storeUrl)};`,
      `try {`,
      `  Effect.runSync(Effect.scoped(DurableStore.open({`,
      `    database: process.argv[1],`,
      `    journalDirectory: process.argv[2],`,
      `    makeJournal: () => { throw Error("journal touched"); },`,
      `  })));`,
      `  process.exit(4);`,
      `} catch (e) {`,
      `  if (String(e).includes("store busy")) process.exit(3);`,
      `  throw e;`,
      `}`,
    ].join("\n");
    for (const candidateDb of [realDb, aliasDb]) {
      const probe = spawnSync(process.execPath, ["--input-type=module", "-e", childProbe, candidateDb, config.journalDirectory], {
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(probe.status, 3, probe.stderr || probe.stdout);
    }

    // Separate runtime serve and restore entrypoints also refuse against an owned path/alias without mutating DB or journal.
    yield* Effect.promise(async () => {
      const rf = await runtimeFixture(t);
      for (const candidateDb of [realDb, aliasDb]) {
        const cfgPath = join(config.root, candidateDb === realDb ? "runtime-real.json" : "runtime-alias.json");
        writeFileSync(cfgPath, JSON.stringify({ ...rf.config, database: candidateDb, journalDirectory: config.journalDirectory }), { mode: 0o600 });
        const serveAttempt = spawnSync(process.execPath, [mainPath, cfgPath], { encoding: "utf8", timeout: 10_000 });
        assert.notEqual(serveAttempt.status, 0);
        assert.equal(rf.calls.length, 0);
        await assert.rejects(
          Effect.runPromise(Effect.scoped(recoveryCommand("restore", { ...rf.config, database: candidateDb, journalDirectory: config.journalDirectory }))),
          /store busy|already exists|refused/,
        );
      }
    });

    assert.equal(Buffer.compare(readFileSync(realDb), dbBytesBefore), 0);
    assert.equal(journalSnapshot(config.journalDirectory), journalBefore);
    assert.equal((yield* store.status()).seq, 1);
  }));

  // Normal close released ownership; lock file remains on disk.
  assert.equal(existsSync(realDb + ".lock"), true);
  await use({ ...config, database: aliasDb }, store => Effect.gen(function* () {
    assert.equal((yield* store.status()).seq, 1);
  }));

  // Direct low-level ownership release.
  const directRelease = ownDatabase(aliasDb);
  assert.throws(() => ownDatabase(realDb), /store busy/);
  directRelease();
  assert.equal(existsSync(realDb + ".lock"), true);

  // Failed startup releases ownership immediately.
  const missingJournal = { ...config, database: realDb, journalDirectory: join(config.root, "missing-journal") };
  await assert.rejects(use(missingJournal, store => store.status()), /ENOENT/);
  await use({ ...config, database: realDb }, store => store.status());

  // Effect failure and AbortController interruption release ownership.
  await assert.rejects(use({ ...config, database: realDb }, () => Effect.fail(new Error("caller failed"))), /caller failed/);
  const abortController = new AbortController();
  let acquiredResolve!: () => void;
  const acquired = new Promise<void>(resolve => { acquiredResolve = resolve; });
  const interrupted = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* DurableStore.open({ ...config, database: realDb });
    acquiredResolve();
    yield* Effect.never;
  })), { signal: abortController.signal });
  await acquired;
  abortController.abort();
  await assert.rejects(interrupted);
  await use({ ...config, database: realDb }, store => store.status());

  // Sudden OS process death (SIGKILL) releases Linux flock ownership while leaving the lock file intact.
  const holderScript = [
    `import { Effect } from "effect";`,
    `import { DurableStore } from ${JSON.stringify(storeUrl)};`,
    `Effect.runPromise(Effect.scoped(Effect.gen(function* () {`,
    `  yield* DurableStore.open({ database: process.argv[1], journalDirectory: process.argv[2] });`,
    // Effect.never alone leaves Node free to exit before the parent sends SIGKILL.
    `  setTimeout(() => process.exit(3), 60_000);`,
    `  process.stdout.write("owned\\n");`,
    `  yield* Effect.never;`,
    `})));`,
  ].join("\n");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript, aliasDb, config.journalDirectory], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(holder, "exit");
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
    await exited;
  });
  const readyLine = (await Promise.race([
    once(holder.stdout, "data"),
    exited.then(() => { throw Error("holder exited before reporting ownership"); }),
  ]))[0].toString("utf8").trim();
  assert.equal(readyLine, "owned");
  assert.throws(() => ownDatabase(realDb), /store busy/);
  assert.equal(holder.kill("SIGKILL"), true);
  const [, signal] = await exited;
  assert.equal(signal, "SIGKILL");
  assert.equal(existsSync(realDb + ".lock"), true);
  await use({ ...config, database: realDb }, store => Effect.gen(function* () {
    assert.equal((yield* store.status()).seq, 1);
  }));
});
