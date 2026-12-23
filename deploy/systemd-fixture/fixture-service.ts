#!/usr/bin/env node
/** Disposable package protocol fixture, not store-domain evidence. */
import { spawnSync } from "node:child_process";
import { constants, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { config, jsonFile, paths } = (await import(pathToFileURL(join(HERE, "native/common.ts")).href)) as {
  config: (path: string) => Record<string, any>;
  jsonFile: (path: string) => Record<string, any>;
  paths: (value: Record<string, any>) => { lock: string; latch: string };
};
const { acquire } = (await import(pathToFileURL(join(HERE, "native/fence.ts")).href)) as {
  acquire: (path: string, opts: { latch: string }) => number;
};

const [role, file] = process.argv.slice(2);
if (!role || !file) throw Error("usage: fixture-service.ts <role> <config>");

const value = config(file);
const state = paths(value);
// Hold shared installation lifecycle lock for the lifetime of this service process
const installationOwner = acquire(state.lock, { latch: state.latch });
void installationOwner;

const runtime = jsonFile(value.storeConfig);
const runner = jsonFile(value.runnerConfig);

let db: DatabaseSync | null = null;
let token = "";

if (role === "store") {
  const lockFd = openSync(`${runtime.database}.lock`, constants.O_CREAT | constants.O_RDWR, 0o600);
  const flockRes = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
    stdio: ["ignore", "ignore", "ignore", lockFd],
    timeout: 5_000,
  });
  if (flockRes.status !== 0) throw Error("store database lock busy");
  db = new DatabaseSync(String(runtime.database));
  db.exec(`
    pragma journal_mode=WAL;
    pragma synchronous=FULL;
    create table if not exists store_meta(id integer primary key,version integer,store text);
    insert or ignore into store_meta values(1,1,'fixture');
    create table if not exists outbox(seq integer primary key,payload text not null,acknowledged integer);
    create table if not exists records(kind text,key text,value text,seq integer,primary key(kind,key));
    create table if not exists fixture_settings(id integer primary key,paused integer,review_count integer,reconciled integer,blocker text);
    insert or ignore into fixture_settings values(1,1,7,0,null);
    create table if not exists preserved_history(address text);
    insert into preserved_history select 'fixture-historical-payment-address' where not exists(select 1 from preserved_history);
  `);
  token = readFileSync(join(String(process.env.CREDENTIALS_DIRECTORY), "operator"), "utf8").trim();
} else {
  const directory = String(runner.subs.data_dir);
  const marker = join(directory, "starts");
  const next = existsSync(marker) ? Number(readFileSync(marker, "utf8").trim()) + 1 : 1;
  writeFileSync(marker, String(next));
}

function sendJson(res: ServerResponse, body: unknown, code = 200): void {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Length", String(raw.length));
  res.end(raw);
}

function handleStore(isBuyer: boolean, req: IncomingMessage, res: ServerResponse): void {
  if (req.method === "GET") {
    if (isBuyer) {
      sendJson(res, { fixture: true, publicOrigin: value.publicOrigin });
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      sendJson(res, {}, 403);
      return;
    }
    const row = db!
      .prepare("select paused,review_count,reconciled,blocker from fixture_settings")
      .get() as { paused: number; review_count: number; reconciled: number; blocker: string | null };
    if (req.url === "/operator/status") {
      sendJson(res, {
        unknown_payment_history: 0,
        acknowledged: true,
        paused: Boolean(row.paused),
      });
      return;
    }
    const blockers: { kind: string; id: string }[] = row.paused ? [] : [{ kind: "admission_open", id: "global" }];
    if (row.blocker) blockers.push({ kind: row.blocker, id: "fixture-order" });
    if (!row.reconciled) blockers.push({ kind: "restore_quarantine", id: "global" });
    sendJson(res, {
      paused: Boolean(row.paused),
      reviewCount: row.review_count,
      blockers,
      ready: blockers.length === 0,
      acknowledged: true,
      chain: { height: 1, hash: "1".repeat(64) },
    });
    return;
  }
  if (req.method === "POST") {
    if (isBuyer || req.headers.authorization !== `Bearer ${token}` || req.url !== "/operator/pause") {
      sendJson(res, {}, 403);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { paused: boolean };
      db!.prepare("update fixture_settings set paused=?").run(body.paused ? 1 : 0);
      sendJson(res, { paused: body.paused, acknowledged: true });
    });
    return;
  }
  sendJson(res, {}, 405);
}

if (role === "store") {
  const buyerServer = createServer((req, res) => handleStore(true, req, res));
  buyerServer.listen(Number(runtime.listen.buyer), "127.0.0.1");
  const operatorServer = createServer((req, res) => handleStore(false, req, res));
  operatorServer.listen(Number(runtime.listen.operator), "127.0.0.1");
} else {
  const subsPort = Number(new URL(String(runner.subs.url)).port);
  const subsServer = createServer((_req, res) => sendJson(res, { ready: true }));
  subsServer.listen(subsPort, "127.0.0.1");
}
