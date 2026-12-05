import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { servePending } from "../../src/application/pending-http.ts";
import { HttpKernelAdapter, kernelHttpPorts } from "../../src/controller/kernel-adapters.ts";
import { payment, use } from "./application-fixture.ts";
import { nativeServer, readNative } from "./controller-preparation-native.ts";
import { preparationKernel, pendingCredential } from "./controller-preparation-fixture.ts";
import { local, using } from "./controller-port-fixture.ts";
import { RecordingNative, scripts } from "./controller-rebuild-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { sendingFixture } from "./refund-sending-fixture.ts";

const tipHash = "b".repeat(64);

async function listen(t: TestContext, server: Server): Promise<string> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A destination that would accept anything: it answers every request with a
 * usable broadcast reply, so a followed redirect would look like a send. */
async function trap(t: TestContext) {
  const requests: string[] = [];
  const url = await listen(t, createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ txid: "c".repeat(64), outpoint: "c".repeat(64) + ":0", height: 1, hash: tipHash }));
    });
  }));
  return { url, requests };
}

async function redirector(t: TestContext, status: 307 | 308, target: string) {
  const requests: string[] = [];
  const url = await listen(t, createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(status, { location: new URL(request.url ?? "/", target).href });
      response.end();
    });
  }));
  return { url, requests };
}

for (const status of [307, 308] as const) {
  test(`attended broadcast refuses an HTTP ${status} redirect, sends nothing to its target and stays uncertain`, async (t) => {
    const f = sendingFixture(t);
    f.node.tip = 210;
    f.adapters.snapshot = () => Effect.sync(() => ({ tip: f.node.tip, tipHash, outputs: structuredClone(f.node.outputs) }));
    f.adapters.certificateChain = () => Effect.succeed(true);
    await use(f, store => Effect.gen(function* () {
      const keys = scripts(2);
      yield* store.pause(false);
      for (const [i, key] of keys.entries()) {
        const handle = "n" + i + "@space";
        yield* store.listName(handle, 10_000);
        const order = yield* store.request({ handle, script_pubkey: key });
        yield* store.quote(order.token);
      }
      f.node.outputs = keys.map((_, i) => ({ ...payment(i + 1, 10_000), outpoint: String(i + 1).padStart(64, "0") + ":0" }));
      yield* store.observe();
      const operator = yield* serveOperator(store, Effect.succeed(credential));
      const pending = yield* servePending(store, Effect.succeed(pendingCredential));
      return yield* Effect.promise(async () => {
        const native = await nativeServer(t, f.root, pending.url, pendingCredential);
        const original = preparationKernel(f, operator.url, native.url);
        const destination = await trap(t), front = await redirector(t, status, destination.url);
        const http = kernelHttpPorts(native.url), redirected = kernelHttpPorts(front.url);
        const snapshot = { directory: original.directory, objects: 3, storeJournal: { sequence: 1, hash: null }, controllerJournal: { sequence: 1, hash: null } };
        let sends = 0;
        const k = { ...original, ports: { ...original.ports, ...http, release: new RecordingNative(f.root), checkpoint: { snapshot: () => Effect.succeed(snapshot) },
          broadcast: (space: string, rate: number) => { sends++; return redirected.broadcast(space, rate); } } };
        const { batch } = await using(k, c => c.prepare("@space"));
        assert.equal(batch.state, "checkpointed");

        const issued = await using(k, c => c.issue("b1"));
        assert.equal(issued.state, "broadcast_uncertain");
        assert.equal(issued.txid ?? null, null);
        assert.equal(sends, 1);
        assert.deepEqual(front.requests, ["POST /spaces/%40space/broadcast"]);
        assert.deepEqual(destination.requests, []);
        assert.equal(readNative(f.root).spaces["@space"]?.txid ?? null, null);
        assert.equal(local(k.database).state, "broadcast_uncertain");
        await assert.rejects(using(k, c => c.resume("b1")), /no unattempted/);
        assert.equal(sends, 1);
        assert.deepEqual(destination.requests, []);
      });
    }));
  });
}

test("kernel adapter GET, POST and byte requests refuse redirects without contacting the target", async (t) => {
  const destination = await trap(t), front = await redirector(t, 307, destination.url);
  const adapter = new HttpKernelAdapter(front.url);
  const outcomes: Exit.Exit<unknown, unknown>[] = await Promise.all([
    Effect.runPromiseExit(adapter.height()),
    Effect.runPromiseExit(adapter.publication().publish("@space", ["one"])),
    Effect.runPromiseExit(adapter.certificates().message("one@space")),
    Effect.runPromiseExit(adapter.broadcast("@space", 2)),
  ]);
  for (const outcome of outcomes) {
    assert.ok(Exit.isFailure(outcome));
    assert.match(String(outcome.cause), /unavailable/);
  }
  assert.equal(front.requests.length, 4);
  assert.deepEqual(destination.requests, []);
});
