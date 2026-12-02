import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { fixture } from "./application-fixture.ts";
import { kernel, txid } from "./controller-port-fixture.ts";

const exec = promisify(execFile);
function child(root: string, origin: string, mode: string, broadcastOrigin: string, bid = "b1") {
  return exec(process.execPath, ["test/production/controller-port-process.ts", root, origin, mode, broadcastOrigin, bid],
    { timeout: 30_000 });
}
function live(t: test.TestContext, root: string, origin: string, mode: string, broadcastOrigin: string) {
  const process = spawn(globalThis.process.execPath, ["test/production/controller-port-process.ts", root, origin, mode, broadcastOrigin, "b1"],
    { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  process.stdout.on("data", chunk => { stdout += chunk; });
  process.stderr.on("data", chunk => { stderr += chunk; });
  const done = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>(resolve =>
    process.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })));
  t.after(async () => {
    if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
    await done;
  });
  return { process, done };
}
function snapshot(database: string, journal: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return {
      batches: JSON.parse(JSON.stringify(db.prepare("select * from batches order by rowid").all())),
      alerts: JSON.parse(JSON.stringify(db.prepare("select * from alerts order by n").all())),
      journal: readFileSync(journal),
    };
  } finally { db.close(); }
}
async function registry(t: test.TestContext, holdBroadcast: boolean) {
  let entry: { entry: string; root: string; oids: string[] } | undefined, delegate: string | null = null, phase = "open";
  let broadcasts = 0, wake = () => {}, release = () => {};
  const seen = new Promise<void>(done => { wake = done; }), gate = new Promise<void>(done => { release = done; });
  const receipt = (granted?: boolean) => ({ found: true, entry: entry!.entry, root: entry!.root, oids: entry!.oids, phase,
    delegate, acknowledged: true, batchable: phase === "open", ...(granted === undefined ? {} : { granted }) });
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => void (async () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const answer = (value: unknown) => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
      if (request.url === "/operator/observe") return answer({ observed: true });
      if (request.url?.startsWith("/operator/orders/") && request.url.endsWith("/batch-entry")) return answer({ batch_entry: true, issuing_recheck: true });
      if (request.url === "/operator/orders/o1") return answer({ oid: "o1", name: "n0@space", recipient_spk: "5120" + "1".padStart(64, "0"), status: "issuing" });
      if (request.url === "/operator/orders/o2") return answer({ oid: "o2", name: "n1@space", recipient_spk: "5120" + "2".padStart(64, "0"), status: "issuing" });
      if (request.url === "/operator/issuance-entries/lookup") return answer(entry ? receipt() : { found: false });
      if (request.url === "/operator/issuance-entries") {
        entry = { entry: body.entry, root: body.root, oids: body.oids }; phase = "open"; delegate = null; return answer(receipt());
      }
      if (request.url === "/operator/issuance-entries/arm") {
        entry = { entry: body.entry, root: body.root, oids: body.oids }; phase = "armed"; delegate = body.delegate; return answer(receipt(true));
      }
      if (request.url === "/spaces/@space/broadcast" || request.url === `/spaces/${encodeURIComponent("@space")}/broadcast`) {
        broadcasts++; wake(); if (holdBroadcast) await gate;
        return answer({ txid });
      }
      response.writeHead(404); response.end();
    })().catch(() => { response.writeHead(500); response.end(); }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
  const address = server.address(); assert(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, seen, release, get broadcasts() { return broadcasts; } };
}

async function broadcastSeen(server: { seen: Promise<void> }, owner: ReturnType<typeof live>): Promise<void> {
  const early = owner.done.then(result => {
    throw Error(`owner exited before the broadcast wait: code ${result.code} signal ${result.signal}; stderr: ${result.stderr}`);
  });
  const timeout = new Promise<void>((_, reject) => {
    const timer = setTimeout(() => reject(Error("timed out waiting for the fixture broadcast")), 5_000); timer.unref();
  });
  await Promise.race([server.seen, early, timeout]);
}

test("A23: controller ownership refuses status while a broadcast waits and releases on close, startup failure and death", async (t) => {
  {
    const f = fixture(t), k = kernel(f.root), server = await registry(t, true);
    const first = live(t, f.root, server.url, "normal", server.url);
    await broadcastSeen(server, first);
    const waiting = snapshot(k.database, k.journal.path);
    await assert.rejects(child(f.root, server.url, "status", server.url), /controller busy/);
    assert.deepEqual(snapshot(k.database, k.journal.path), waiting);
    server.release();
    const completed = await first.done;
    assert.equal(completed.code, 0, completed.stderr);
    const issued = JSON.parse(completed.stdout) as { state: string; attempted: number; error: string | null };
    assert.equal(issued.state, "broadcast"); assert.equal(issued.attempted, 1); assert.equal(issued.error, null);
    assert.equal(server.broadcasts, 1);
    const opened = JSON.parse((await child(f.root, server.url, "status", server.url)).stdout) as {
      batch: { state: string; attempted: number }; alerts: unknown[] };
    assert.equal(opened.batch.state, "broadcast"); assert.equal(opened.batch.attempted, 1); assert.deepEqual(opened.alerts, []);
    const broadcastEntries = readFileSync(k.journal.path, "utf8").trim().split("\n")
      .filter(line => JSON.parse(line).batch?.state === "broadcast");
    assert.equal(broadcastEntries.length, 1); assert.equal(server.broadcasts, 1);
  }

  {
    const f = fixture(t), k = kernel(f.root), before = snapshot(k.database, k.journal.path);
    await assert.rejects(child(f.root, "http://127.0.0.1:1", "fail-startup", ""), /simulated startup failure|open unavailable/);
    const opened = JSON.parse((await child(f.root, "http://127.0.0.1:1", "status", "")).stdout) as {
      batch: { state: string }; alerts: unknown[] };
    assert.equal(opened.batch.state, "checkpointed"); assert.deepEqual(opened.alerts, []);
    assert.deepEqual(snapshot(k.database, k.journal.path), before);
  }

  {
    const f = fixture(t), k = kernel(f.root), server = await registry(t, true);
    const dying = live(t, f.root, server.url, "normal", server.url);
    await broadcastSeen(server, dying);
    dying.process.kill("SIGKILL");
    const death = await dying.done;
    assert.equal(death.signal, "SIGKILL"); server.release();
    assert.equal(server.broadcasts, 1);
    const once = JSON.parse((await child(f.root, server.url, "status", server.url)).stdout) as {
      batch: { state: string; attempted: number }; alerts: { kind: string }[] };
    assert.equal(once.batch.state, "broadcast_uncertain"); assert.equal(once.batch.attempted, 1);
    assert.deepEqual(once.alerts.map(row => row.kind), ["broadcast_uncertain"]);
    const twice = JSON.parse((await child(f.root, server.url, "status", server.url)).stdout) as {
      batch: { state: string; attempted: number }; alerts: { kind: string }[] };
    assert.equal(twice.batch.state, "broadcast_uncertain"); assert.equal(twice.batch.attempted, 1);
    assert.deepEqual(twice.alerts, once.alerts);
    const uncertainEntries = readFileSync(k.journal.path, "utf8").trim().split("\n")
      .filter(line => JSON.parse(line).batch?.state === "broadcast_uncertain");
    assert.equal(uncertainEntries.length, 1); assert.equal(server.broadcasts, 1);
  }
});
