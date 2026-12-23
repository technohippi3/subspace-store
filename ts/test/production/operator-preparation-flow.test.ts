import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import { serve } from "../../src/application/http.ts";
import { serveOperator } from "../../src/application/operator-http.ts";
import { servePending } from "../../src/application/pending-http.ts";
import { fixture, payment, script, use } from "./application-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { nativeServer, readNative, saveNative } from "./controller-preparation-native.ts";
import { pendingCredential } from "./controller-preparation-fixture.ts";

const execute = promisify(execFile);
const tsDirectory = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const bubblewrap = "/usr/bin/bwrap";
function controllerCommand(root: string, emptyPath: string, config: string, args: readonly string[]) {
  const namespace = ["--unshare-all", "--share-net", "--die-with-parent", "--tmpfs", "/", "--dev", "/dev", "--proc", "/proc",
    "--dir", "/usr", "--ro-bind", "/usr/lib", "/usr/lib", "--dir", "/usr/bin", "--ro-bind", "/usr/bin/flock", "/usr/bin/flock"];
  if (existsSync("/usr/lib64")) namespace.push("--ro-bind", "/usr/lib64", "/usr/lib64");
  namespace.push("--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--dir", "/etc");
  if (existsSync("/etc/ld.so.cache")) namespace.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  namespace.push("--ro-bind", process.execPath, process.execPath, "--ro-bind", tsDirectory, tsDirectory,
    "--bind", root, root, "--setenv", "PATH", emptyPath, "--setenv", "TMPDIR", root, process.execPath,
    "src/controller.ts", config, ...args);
  return execute(bubblewrap, namespace, { cwd: tsDirectory, env: { PATH: emptyPath }, timeout: 30_000, maxBuffer: 1024 * 1024 });
}
async function controller(root: string, emptyPath: string, config: string, ...args: string[]) {
  const result = await controllerCommand(root, emptyPath, config, args);
  return JSON.parse(result.stdout) as { [key: string]: unknown };
}
async function controllerFailure(root: string, emptyPath: string, config: string, ...args: string[]) {
  try {
    await controllerCommand(root, emptyPath, config, args);
    throw Error("controller command unexpectedly succeeded");
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message: string };
    return failure.stderr || failure.stdout || failure.message;
  }
}
test("O185: a paid checkout reaches a restartable checkpoint through the shipped controller command and commitment disappearance is refused", async (t) => {
  const f = fixture(t), emptyPath = join(f.root, "empty-path"), controllerJournal = join(f.root, "controller-journal");
  const snapshots = join(f.root, "snapshots"), operatorCredential = join(f.root, "operator-credential"), configuration = join(f.root, "controller-runtime.json");
  mkdirSync(emptyPath); mkdirSync(controllerJournal); mkdirSync(snapshots); writeFileSync(operatorCredential, credential, { mode: 0o600 });
  const controlScript = fileURLToPath(new URL("./subs-control.mjs", import.meta.url));
  let buyerPort = 0, nativeUrl = "", nativeControl: Awaited<ReturnType<typeof nativeServer>>["control"] | null = null;
  const writeConfiguration = (operatorUrl: string) => writeFileSync(configuration, JSON.stringify({
    version: 1, space: "space", minimumFeeRateSatVb: 1, maximumFeeRateSatVb: 4,
    store: { url: operatorUrl, operatorTokenPath: operatorCredential, database: f.config.database, journalDirectory: f.config.journalDirectory },
    controller: { database: join(f.root, "controller.db"), journalDirectory: controllerJournal, journalName: "controller" },
    subs: { url: nativeUrl, dataDirectory: join(f.root, "subs-data") },
    chain: { url: nativeUrl },
    checkpoint: { snapshotDirectory: snapshots,
      stopCommand: [process.execPath, controlScript, f.root, nativeUrl, "stop"],
      startCommand: [process.execPath, controlScript, f.root, nativeUrl, "start"],
      commandTimeoutMilliseconds: 8000, readyTimeoutMilliseconds: 8000 },
  }), { mode: 0o600 });
  const buyer = async (path: string, value?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${buyerPort}${path}`, { method: value === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    return { code: response.status, value: await response.json() as { [key: string]: unknown } };
  };

  let prepared: { [key: string]: unknown } = {}, buyerToken = "";
  f.node.tip = 210;
  const snapshot = f.adapters.snapshot;
  f.adapters.snapshot = () => snapshot([]).pipe(Effect.map(value => ({ ...value, tip: 210, tipHash: "b".repeat(64) })));
  f.adapters.certificateChain = () => Effect.succeed(true);
  await use(f, store => Effect.gen(function* () {
    yield* store.listName("n0@space", 1000); yield* store.pause(false);
    const buyerListener = yield* serve(store), operator = yield* serveOperator(store, Effect.succeed(credential));
    buyerPort = Number(new URL(buyerListener.url).port);
    const pending = yield* servePending(store, Effect.succeed(pendingCredential));
    const native = yield* Effect.promise(() => nativeServer(t, f.root, pending.url, pendingCredential));
    nativeUrl = native.url; nativeControl = native.control; writeConfiguration(operator.url);
    yield* Effect.promise(async () => {
      const request = await buyer("/requests", { handle: "n0@space", script_pubkey: script }); assert.equal(request.code, 201);
      const token = String(request.value.token), orderPath = `/orders/${token}`; buyerToken = token;
      assert.equal((await buyer(`${orderPath}/quote`, {})).code, 200);
      f.node.outputs = [payment(1, 1000, 3)];
      prepared = await controller(f.root, emptyPath, configuration, "prepare", "--confirm", "@space");
      assert.equal(prepared.bid, "b1"); assert.equal(prepared.state, "checkpointed"); assert.equal(prepared.space, "@space");
      assert.deepEqual(prepared.members, ["o1"]); assert.match(String(prepared.root), /^[0-9a-f]{64}$/);
      const nativeState = readNative(f.root), space = nativeState.spaces["@space"]!;
      assert.equal(space.root, prepared.root); assert.equal(space.pending, true);
      assert.equal(space.handles.length, 1); assert.equal(space.handles[0]!.name, "n0"); assert.equal(space.handles[0]!.script_pubkey, script);
      assert.equal(space.handles[0]!.commitment_root, prepared.root); assert.equal(nativeState.syncs, 1); assert.equal(nativeState.commits, 1);
      assert.equal(readFileSync(join(f.root, "subs-control-log"), "utf8"), "stop\nstart\n");
      const snapshot = prepared.snapshot as { directory: string; objects: number; controllerJournal: { sequence: number; hash: string | null }; storeJournal: { sequence: number; hash: string | null } };
      assert.equal(snapshot.objects >= 3, true); assert.equal(snapshot.controllerJournal.sequence > 0, true); assert.equal(snapshot.storeJournal.sequence > 0, true);
      assert(existsSync(join(snapshot.directory, "registry.db"))); assert(existsSync(join(snapshot.directory, "controller.db")));
      assert(existsSync(join(snapshot.directory, "subs", "preparation-native.json"))); assert(existsSync(join(snapshot.directory, "manifest.json")));
    });
  }));
  assert(nativeControl);

  await use(f, store => Effect.gen(function* () {
    const operator = yield* serveOperator(store, Effect.succeed(credential)); writeConfiguration(operator.url);
    const buyerListener = yield* serve(store); buyerPort = Number(new URL(buyerListener.url).port);
    yield* Effect.promise(async () => {
      const inspected = await controller(f.root, emptyPath, configuration, "inspect", "b1");
      for (const key of ["bid", "space", "state", "root", "prior_root", "digest"]) assert.equal(inspected[key], prepared[key]);
      assert.deepEqual(inspected.members, prepared.members);
      const repeated = await controller(f.root, emptyPath, configuration, "continue", "b1", "--confirm", "b1");
      assert.equal(repeated.alreadyCheckpointed, true); assert.equal(repeated.root, prepared.root);
      const intact = readNative(f.root), missing = structuredClone(intact);
      missing.spaces["@space"]!.root = null; missing.spaces["@space"]!.txid = null; missing.spaces["@space"]!.pending = false;
      saveNative(f.root, missing);
      assert.match(await controllerFailure(f.root, emptyPath, configuration, "inspect", "b1"), /differs|reconciliation|invalid|restore_required/);
      assert.match(await controllerFailure(f.root, emptyPath, configuration, "continue", "b1", "--confirm", "b1"), /differs|reconciliation|invalid|restore_required/);
      saveNative(f.root, intact);
      const restored = await controller(f.root, emptyPath, configuration, "inspect", "b1");
      assert.equal(restored.state, "checkpointed"); assert.equal(restored.root, prepared.root);
      const issued = await controller(f.root, emptyPath, configuration, "issue", "b1", "--fee-rate", "1", "--confirm", "b1");
      assert.equal(issued.state, "broadcast"); assert.match(String(issued.txid), /^[0-9a-f]{64}$/); assert.equal(issued.attempted, 1);
      const certified = await controller(f.root, emptyPath, configuration, "certify", "b1", "--confirm", "b1");
      assert.equal(certified.state, "final");
      assert.deepEqual(certified.certificates, { o1: { handle: "n0@space", ok: true, stored: true } });
      const downloaded = await fetch(`http://127.0.0.1:${buyerPort}/orders/${buyerToken}/certificate`);
      assert.equal(downloaded.status, 200);
      const bytes = Buffer.from(await downloaded.arrayBuffer());
      assert(bytes.length > 0);
      const verified = readNative(f.root).verified ?? [];
      assert.equal(verified.length, 1);
      assert.deepEqual(bytes, Buffer.from(verified[0]!, "base64"));
    });
  }));

  await use(f, store => Effect.gen(function* () {
    const operator = yield* serveOperator(store, Effect.succeed(credential)); writeConfiguration(operator.url);
    yield* Effect.promise(async () => {
      const inspected = await controllerFailure(f.root, emptyPath, configuration, "inspect", "b1");
      assert.match(inspected, /not an available checkpoint/);
    });
  }));

});
