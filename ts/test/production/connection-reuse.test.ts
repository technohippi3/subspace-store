import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Effect } from "effect";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { credential } from "./entry-http-fixture.ts";

/** A server in its own process that closes a connection idle for 100 ms. */
async function idleClosingServer(t: TestContext) {
  const child = spawn(process.execPath, ["test/production/idle-closing-server.mjs", "100"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { child.kill(); });
  const port = await new Promise<string>((done, fail) => { child.once("error", fail); child.stdout.once("data", data => done(String(data).trim())); });
  return `http://127.0.0.1:${port}`;
}
/** The connection goes idle in the pool, then this process stalls, as a slow
 * synchronous write would, while the server closes that connection. */
async function stallWhileServerClosesIdleConnection() {
  await new Promise(done => setTimeout(done, 20));
  const end = Date.now() + 300; while (Date.now() < end) { /* stalled */ }
}

test("a pooled request after a stall past the server's idle timeout is sent on the closed connection and fails", async (t) => {
  // The hazard: without single-use connections, this request is lost unanswered.
  const origin = await idleClosingServer(t);
  const post = () => fetch(origin + "/operator/pending", { method: "POST", body: "{}" }).then(response => response.text());
  assert.equal(await post(), '{"acknowledged":true}');
  await stallWhileServerClosesIdleConnection();
  await assert.rejects(post(), (error: Error & { cause?: { code?: string } }) => /^(UND_ERR_SOCKET|ECONNRESET)$/.test(String(error.cause?.code)));
});

test("registry requests use single-use connections and survive a stall past the server's idle timeout", async (t) => {
  const registry = new HttpRegistry(await idleClosingServer(t), Effect.succeed(credential));
  assert.equal(await Effect.runPromise(registry.pending(["o1"])), true);
  await stallWhileServerClosesIdleConnection();
  assert.equal(await Effect.runPromise(registry.pending(["o1"])), true);
});
