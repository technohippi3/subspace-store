/** Guest-only process loss checks for installed offline reconciliation. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const moduleUrl = "file:///bootstrap/native/common.ts";
const { claimUpdater, offlineWorker, Refused, stopOfflineWorker }: typeof import("../native/common.ts") = await import(moduleUrl);
const mode = process.argv[2], file = process.argv[1]!;
const base = mode ? process.cwd() : mkdtempSync("/run/offline-fixture-");
const cfg = { installation:"fixture", baseDirectory:base };
const lock = join(base,"lifecycle/updater.lock");
const state = join(base,"pids");
const args = (action:string) => [process.execPath,file,action];

async function until(check: () => boolean) {
  const end = performance.now() + 10_000;
  while (!check()) {
    assert(performance.now() < end, "offline fixture deadline");
    await delay(25);
  }
}
function active(pid:number) {
  try { return !/^\d+ \(.*\) [ZX] /.test(readFileSync("/proc/" + pid + "/stat","utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
function available() {
  const fd = openSync(lock, "r+");
  try { claimUpdater(cfg,fd); return true; }
  catch (error) {
    if (error instanceof Refused && error.code === "installation-update-busy") return false;
    throw error;
  } finally { closeSync(fd); }
}

if (mode === "child") {
  process.on("SIGTERM", () => {});
  writeFileSync(state, JSON.stringify([process.ppid, process.pid]));
  await delay(30_000);
  writeFileSync("late-write", "unexpected");
} else if (mode === "worker") {
  assert.equal(readlinkSync("/proc/self/fd/0"),lock);
  process.on("SIGTERM", () => {});
  spawnSync(process.execPath,[file,"child"]);
  writeFileSync("late-write", "unexpected");
} else if (mode === "wrapper") {
  const updater = claimUpdater(cfg,3);
  writeFileSync("view", "temporary");
  try {
    offlineWorker(cfg,args("worker"),base,updater,3);
    assert.fail("unexpected result from held worker");
  } catch (error) {
    assert(error instanceof Refused && error.code === "command-refused");
    process.exitCode = 2;
  } finally { unlinkSync("view"); }
} else {
  const checks: string[] = [];
  try {
    mkdirSync(join(base,"lifecycle"));
    writeFileSync(lock,"",{mode:0o600});
    const unsafe = (error: unknown) => error instanceof Refused && error.code === "unsafe-updater-lock";
    assert.throws(() => claimUpdater(cfg, -1), unsafe);
    const wrong = openSync(join(base,"other"),"wx",0o600);
    try { assert.throws(() => claimUpdater(cfg, wrong), unsafe); } finally { closeSync(wrong); }
    chmodSync(lock,0o644);
    assert.throws(available, unsafe);
    chmodSync(lock,0o600);
    for (const action of ["timeout","lost-worker","lost-wrapper","stop-on-failure","combined-loss"]) {
      const fd = claimUpdater(cfg,openSync(lock,"r+"));
      const owner = spawn(process.execPath,[file,"wrapper"],{cwd:base,stdio:["ignore","ignore","inherit",fd]});
      const ended = once(owner,"exit");
      closeSync(fd);
      await until(() => existsSync(state) && readFileSync(state).length > 0);
      const pids = JSON.parse(readFileSync(state,"utf8")) as number[];
      assert(pids.length === 2 && pids.every(active) && !available());
      if (action === "lost-worker") process.kill(pids[0]!, "SIGKILL");
      if (action === "lost-wrapper" || action === "stop-on-failure" || action === "combined-loss") {
        const parent = owner.pid!;
        const run = Number(readFileSync(`/proc/${parent}/task/${parent}/children`,"utf8").trim());
        assert(Number.isSafeInteger(run) && run > 1 && readlinkSync("/proc/" + run + "/exe") === "/usr/bin/systemd-run");
        owner.kill("SIGKILL");
        assert.equal((await ended)[1],"SIGKILL");
        process.kill(run,"SIGKILL");
        await until(() => !active(run));
        assert(!available() && pids.every(active));
        if (action === "stop-on-failure") stopOfflineWorker(cfg);
        if (action === "combined-loss") {
          process.kill(pids[0]!, "SIGKILL");
          if (available()) assert(!active(pids[1]!));
        }
      } else {
        assert.deepEqual(await ended,[2,null]);
        assert(!existsSync(join(base,"view")));
      }
      await until(() => pids.every(pid => !active(pid)) && available());
      assert(!existsSync(join(base,"late-write")));
      unlinkSync(state);
      checks.push(action);
    }
    const fd = claimUpdater(cfg,openSync(lock,"r+"));
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const reply = offlineWorker(cfg,[process.execPath,"-e","process.stdout.write('retry')"],base,fd);
        assert.equal(reply.toString(),"retry");
      }
    } finally { closeSync(fd); }
    process.stdout.write(JSON.stringify([...checks,"retry"]));
  } finally { rmSync(base,{recursive:true,force:true}); }
}
