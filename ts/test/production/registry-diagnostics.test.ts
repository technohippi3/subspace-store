import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Cause, Effect, Exit } from "effect";
import { ControllerError } from "../../src/controller/errors.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { credential } from "./entry-http-fixture.ts";
import { recordRegistryFailures, REGISTRY_TRACE_FILE, traceFixtureHttp, type RegistryFailureRow } from "./fixture-http-diagnostics.ts";

type Row = RegistryFailureRow;
const listen = (server: Server) => new Promise<number>(done => server.listen(0, "127.0.0.1", () => {
  const address = server.address(); assert(address && typeof address !== "string"); done(address.port);
}));
const close = (server: Server) => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
async function refusedPort() { const server = createServer(); const port = await listen(server); await close(server); return port; }

async function failure<A>(effect: Effect.Effect<A, ControllerError>) {
  const exit = await Effect.runPromiseExit(effect);
  assert(Exit.isFailure(exit)); const error = Cause.squash(exit.cause);
  assert(error instanceof ControllerError);
  // The public error is unchanged by the diagnostic.
  assert.equal(error.code, "unavailable"); assert.equal(error.message, "controller registry response unavailable");
}
function recording() {
  const rows: Row[] = []; const stop = recordRegistryFailures("parent", row => rows.push(row));
  return { rows, stop };
}
function assertSanitized(rows: readonly Row[], port: number, ...absent: string[]) {
  const text = JSON.stringify(rows);
  for (const value of [credential, "127.0.0.1", "localhost", "http:", `:${port}`, "Bearer", ...absent]) assert(!text.includes(value), `record exposes ${value}`);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["cause", "code", "elapsedMs", "error", "loopStallMs", "phase", "registryUnavailable", "route", "status"]);
}

test("registry diagnostics distinguish a refused connection from a response interrupted after its headers", async (t) => {
  const { rows, stop } = recording(); t.after(stop);
  const refused = await refusedPort();
  await failure(new HttpRegistry(`http://127.0.0.1:${refused}`, Effect.succeed(credential)).converted());

  const body = '{"observed":true,"private-body-marker":';
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": "4096" });
    response.write(body, () => setTimeout(() => response.socket?.destroy(), 20));
  });
  const interrupted = await listen(server); t.after(() => close(server));
  await failure(new HttpRegistry(`http://127.0.0.1:${interrupted}`, Effect.succeed(credential)).converted());

  assert.equal(rows.length, 2);
  const [first, second] = rows as [Row, Row];
  assert.deepEqual({ ...first, elapsedMs: 0, loopStallMs: 0 }, { registryUnavailable: "parent", route: "/operator/observe", phase: "request", elapsedMs: 0,
    status: null, error: "TypeError", cause: first.cause, code: "ECONNREFUSED", loopStallMs: 0 });
  assert.equal(second.route, "/operator/observe"); assert.equal(second.phase, "body"); assert.equal(second.status, 200);
  assert.notEqual(second.code, "ECONNREFUSED"); assert.match(second.code ?? "", /^UND_ERR_/);
  for (const row of rows) assert(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0 && Number.isSafeInteger(row.loopStallMs) && row.loopStallMs >= 0);
  assertSanitized(rows, refused, body, "private-body-marker");
  assertSanitized(rows, interrupted);
});

test("registry diagnostics report an event-loop stall since the previous completed response", async (t) => {
  const { rows, stop } = recording(); t.after(stop);
  const server = createServer((request, response) => {
    if (request.url === "/operator/observe") { response.writeHead(200, { "Content-Type": "application/json" }); response.end('{"observed":true}'); return; }
    response.socket?.destroy();
  });
  const port = await listen(server), refused = await refusedPort(); t.after(() => close(server));
  // The observation completes, then the list request is cut off: no stall yet.
  await failure(new HttpRegistry(`http://127.0.0.1:${port}`, Effect.succeed(credential)).converted());
  assert.equal(rows.length, 1); assert.equal(rows[0]!.route, "/operator/orders");
  assert(rows[0]!.loopStallMs < 400, `unexpected stall ${rows[0]!.loopStallMs}`);
  // A synchronous stall, as a slow fsync would cause, right after a completed response and
  // with no loop turn before the next request fails.
  const end = Date.now() + 450; while (Date.now() < end) { /* stall */ }
  await failure(new HttpRegistry(`http://127.0.0.1:${refused}`, Effect.succeed(credential)).converted());
  assert.equal(rows.length, 2); assert(rows[1]!.loopStallMs >= 400, `stall not recorded: ${rows[1]!.loopStallMs}`);
});

test("fixture HTTP traces show whether a failed request reused a pooled connection and how long it was idle", async (t) => {
  const lines: string[] = [], cleanups: (() => void)[] = [];
  traceFixtureHttp({ name: "probe", diagnostic: (line: string) => lines.push(line), after: (f: () => void) => cleanups.push(f) } as unknown as TestContext);
  t.after(() => { for (const f of cleanups) f(); });
  let served = 0;
  const server = createServer((request, response) => {
    request.resume(); served += 1;
    // The first request on each connection is answered and kept alive; the second is cut off.
    if ((request.socket as { served?: number }).served) { request.socket.destroy(); return; }
    (request.socket as { served?: number }).served = 1;
    request.on("end", () => { response.writeHead(200, { "Content-Type": "application/json" }); response.end('{"acknowledged":true}'); });
  });
  const port = await listen(server), refused = await refusedPort(); t.after(() => close(server));
  // A pooled client, unlike the registry client: the first request is answered;
  // after a pause the pooled connection is reused and cut off.
  const post = () => fetch(`http://127.0.0.1:${port}/operator/pending`, { method: "POST", body: "{}" });
  assert.equal((await (await post()).text()), '{"acknowledged":true}');
  await new Promise(done => setTimeout(done, 50));
  await assert.rejects(post());
  await failure(new HttpRegistry(`http://127.0.0.1:${refused}`, Effect.succeed(credential)).batchable("o9182736455"));
  const rows = lines.map(line => JSON.parse(line) as Record<string, unknown>).filter(row => "fixtureHttp" in row);
  assert.equal(served, 2); assert.equal(rows.length, 2);
  const [reused, unconnected] = rows as [Record<string, unknown>, Record<string, unknown>];
  assert.equal(reused.path, "/operator/pending"); assert.equal(reused.socketRequest, 2);
  assert(typeof reused.socketIdleMs === "number" && reused.socketIdleMs >= 40); assert(typeof reused.socketAgeMs === "number");
  assert.equal(unconnected.path, "/operator/orders/:order/batch-entry"); assert.equal(unconnected.code, "ECONNREFUSED");
  assert.equal(unconnected.socketRequest, null); assert.equal(unconnected.socketIdleMs, null);
  const text = lines.join("\n");
  for (const value of [credential, "127.0.0.1", `:${port}`, "o9182736455", "acknowledged"]) assert(!text.includes(value), `trace exposes ${value}`);
});

test("registry diagnostics mask order identifiers and drop queries", async (t) => {
  const { rows, stop } = recording(); t.after(stop);
  const refused = await refusedPort();
  await failure(new HttpRegistry(`http://127.0.0.1:${refused}`, Effect.succeed(credential)).batchable("o9182736455"));
  assert.equal(rows.length, 1); assert.equal(rows[0]!.route, "/operator/orders/:order/batch-entry");
  assertSanitized(rows, refused, "o9182736455");
});

test("registry diagnostics are silent without a subscriber and for refusals the controller already reports", async (t) => {
  const refused = await refusedPort();
  await failure(new HttpRegistry(`http://127.0.0.1:${refused}`, Effect.succeed(credential)).converted());
  const { rows, stop } = recording(); t.after(stop);
  const server = createServer((_request, response) => { response.writeHead(503); response.end("{}"); });
  const port = await listen(server); t.after(() => close(server));
  const exit = await Effect.runPromiseExit(new HttpRegistry(`http://127.0.0.1:${port}`, Effect.succeed(credential)).converted());
  assert(Exit.isFailure(exit)); assert.equal((Cause.squash(exit.cause) as ControllerError).message, "controller registry operation refused");
  assert.deepEqual(rows, []);
});

test("a child controller process records its registry failure to the trace file and keeps stdout machine-readable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "registry-diagnostics-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "controller-journal"));
  const operator = await refusedPort(), native = await refusedPort(), trace = join(root, "trace.jsonl");
  const { stdout } = await promisify(execFile)(process.execPath, ["test/production/controller-preparation-process.ts", root,
    `http://127.0.0.1:${operator}`, `http://127.0.0.1:${native}`, "freeze", "continue", "b1"],
    { timeout: 30_000, env: { ...process.env, [REGISTRY_TRACE_FILE]: trace } });
  const output = JSON.parse(stdout) as { error: string | null };
  assert.equal(output.error, "controller registry response unavailable");
  const rows = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  assert(rows.length >= 1);
  assert.equal(rows[0]!.registryUnavailable, "child:freeze:continue"); assert.equal(rows[0]!.phase, "request"); assert.equal(rows[0]!.code, "ECONNREFUSED");
  assertSanitized(rows, operator);
});
