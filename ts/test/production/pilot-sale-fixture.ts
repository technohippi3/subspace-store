import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { SalesStore } from "../../src/application/store.ts";
import { serveOperator } from "../../src/application/operator-http.ts";
import { servePending } from "../../src/application/pending-http.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { payment, use } from "./application-fixture.ts";
import { pendingCredential } from "./controller-preparation-fixture.ts";
import { nativeServer } from "./controller-preparation-native.ts";
import { batches, scripts } from "./controller-rebuild-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";
import { sendingFixture, tipHash } from "./refund-sending-fixture.ts";

const execute = promisify(execFile);
const file = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
function commands(root: string, operatorUrl: string, nativeUrl: string, f: ReturnType<typeof sendingFixture>) {
  const journalDirectory = join(root, "controller-journal"), snapshots = join(root, "snapshots");
  mkdirSync(journalDirectory); mkdirSync(snapshots);
  const token = join(root, "operator-token"), path = join(root, "controller-config.json");
  writeFileSync(token, credential, { mode: 0o600 });
  const config = { version: 1, space: "space", minimumFeeRateSatVb: 1, maximumFeeRateSatVb: 4,
    store: { url: operatorUrl, operatorTokenPath: token, database: f.config.database, journalDirectory: f.config.journalDirectory },
    controller: { database: join(root, "controller.db"), journalDirectory, journalName: "controller" },
    subs: { url: nativeUrl, statusUrl: nativeUrl, dataDirectory: join(root, "subs-data") }, chain: { url: nativeUrl },
    checkpoint: { snapshotDirectory: snapshots,
      stopCommand: [process.execPath, file("./subs-control.mjs"), root, nativeUrl, "stop"],
      startCommand: [process.execPath, file("./subs-control.mjs"), root, nativeUrl, "start"],
      commandTimeoutMilliseconds: 8000, readyTimeoutMilliseconds: 8000 } };
  const save = () => writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  save();
  async function invoke(relative: string, args: string[], fault?: string) {
    const prefix = fault ? ["--import", new URL("./pilot-sale-stop.ts", import.meta.url).href] : [];
    try {
      const { stdout } = await execute(process.execPath, [...prefix, file(relative), path, ...args],
        { timeout: 35_000, env: { ...process.env, PILOT_TEST_STOP: fault ?? "" } });
      return JSON.parse(stdout);
    } catch (error) {
      const child = error as { stderr?: string; code?: number };
      if (child.code === 9 && fault) return { stopped: true };
      throw Error(child.stderr || String(error));
    }
  }
  const cli = (args: string[], fault?: string) => invoke("../../src/controller.ts", args, fault);
  const step = (op: string, bid = "b1", fault?: string, extra?: string) =>
    invoke("./pilot-sale-controller.ts", extra !== undefined ? [op, bid, extra] : [op, bid], fault);
  const confirm = (op: string, bid = "b1", fault?: string) => cli([op, bid, ...(op === "issue" ? ["--fee-rate", "1"] : []), "--confirm", bid], fault);
  return { config, save, cli, step, confirm, prepare: () => cli(["prepare", "--confirm", "@space"]),
    batch: (bid = "b1") => { const b = batches(config.controller.database).find(b => b.bid === bid); assert(b); return b; },
    journal: new FileControllerJournal(journalDirectory) };
}
type World = ReturnType<typeof commands> & { f: ReturnType<typeof sendingFixture>; store: SalesStore; tokens: string[];
  proxy: Awaited<ReturnType<typeof faultProxy>>; native: Awaited<ReturnType<typeof nativeServer>>; calls: string[];
  supersessionValid: { value: boolean };
  facts: { height: number | null; rootHeight: number | null; anchor: number | null;
    transform?: (path: string, value: unknown) => unknown } };
export async function sale(t: TestContext, run: (w: World) => Promise<void>) {
  const f = sendingFixture(t);
  f.node.tip = 210;
  f.adapters.certificateChain = () => Effect.succeed(true);
  const supersessionValid = { value: true };
  f.adapters.supersessionChain = () => Effect.sync(() => supersessionValid.value);
  await use(f, store => Effect.gen(function* () {
    yield* store.pause(false);
    const tokens: string[] = [];
    for (const [i, key] of scripts(2).entries()) {
      const handle = 'n' + i + '@space';
      yield* store.listName(handle, 10_000);
      const order = yield* store.request({ handle, script_pubkey: key }); tokens.push(order.token);
      yield* store.quote(order.token);
    }
    f.node.outputs = tokens.map((_, i) => ({ ...payment(i + 1, 10_000, 6), outpoint: String(i+1).padStart(64, "0") + ":0" }));
    yield* store.observe();
    const operator = yield* serveOperator(store, Effect.succeed(credential)), pending = yield* servePending(store, Effect.succeed(pendingCredential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, operator.url), native = await nativeServer(t, f.root, pending.url, pendingCredential);
      const facts: World["facts"] = { height: 50, rootHeight: 50, anchor: 210 };
      const calls: string[] = [];
      native.control.after = path => { calls.push(path); };
      native.control.transform = (path, value) => {
        if (path === "/chain/tip") value = { height: f.node.tip, hash: tipHash };
        if (path === "/chain/spaced-tip") value = { hash: tipHash };
        if (path === "/chain/newest-root-anchor") value = { height: facts.anchor };
        if (path.startsWith("/chain/transactions/")) value = facts.height === null ? null : { height: facts.height, depth: f.node.tip - facts.height };
        if (path.includes("/roots/") && value !== null) value = facts.rootHeight === null ? null : { root: path.split("/").at(-1), height: facts.rootHeight };
        return facts.transform ? facts.transform(path, value) : value;
      };
      await run({ ...commands(f.root, proxy.url, native.url, f), f, store, tokens, proxy, native, facts, calls, supersessionValid });
    });
  }));
}
export const sends = (w: World) => w.calls.filter(path => path.endsWith("/broadcast")).length;
export const publications = (w: World) => w.calls.filter(path => path.endsWith("/publish")).length;
