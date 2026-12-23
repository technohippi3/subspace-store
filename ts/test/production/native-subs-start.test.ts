import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { get as getHttp } from "node:http";
import test from "node:test";

type Outcome = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

function fixtureSubs(node: string): string {
  return `#!${node}
const http=require("node:http"),fs=require("node:fs"),sqlite=require("node:sqlite");
const args=process.argv.slice(2),value=name=>args[args.indexOf(name)+1];
const data=value("--data-dir"),port=Number(value("--port"));
const db=new sqlite.DatabaseSync(data+"/config.db",{readOnly:true});
const rows=Object.fromEntries(db.prepare("select key,value from config").all().map(row=>[row.key,row.value]));db.close();
const wrong=process.env.FIXTURE_SUBS_MODE==="wrong";
const server=http.createServer((request,response)=>{
 if(request.url==="/stop"){response.end();setImmediate(()=>process.exit(0));return;}
 if(request.url!=="/config"){response.statusCode=404;response.end();return;}
 response.setHeader("content-type","application/json");
 response.end(JSON.stringify({prover_endpoint:rows.prover_endpoint??null,prover_auth_token_set:!!rows.prover_auth_token,registry_auth_token_set:rows.registry_auth_token?.length>0,registry_endpoint:wrong?"http://127.0.0.1:1":rows.registry_endpoint,registry_auto_sync:rows.registry_auto_sync!=="0"}));
 if(process.env.FIXTURE_SUBS_EXIT_AFTER_CONFIG)setImmediate(()=>process.exit(Number(process.env.FIXTURE_SUBS_EXIT_AFTER_CONFIG)));
});
process.on("SIGTERM",()=>{server.close();process.exit(0)});
const descriptors=fs.readdirSync("/proc/self/fd").map(fd=>{try{return fs.readlinkSync("/proc/self/fd/"+fd)}catch{return null}}).filter(Boolean);
fs.writeFileSync(process.env.FIXTURE_SUBS_RECEIPT,JSON.stringify({pid:process.pid,args,data,port,rows,descriptors}));
if(process.env.FIXTURE_SUBS_EXIT_IMMEDIATELY)process.exit(0);
server.listen(port,"127.0.0.1");
`;
}

function run(command: string, env: NodeJS.ProcessEnv): { child: ChildProcess; done: Promise<Outcome> } {
  const parts = command.split(" ");
  const child = spawn(parts[0]!, parts.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  return { child, done: new Promise(resolveDone => child.once("close", (code, signal) => resolveDone({ code, signal, stdout, stderr }))) };
}

async function receipt(path: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw Error("subs stand-in did not write its receipt");
}

async function startupReceipt(active: { done: Promise<Outcome> }, path: string): Promise<Record<string, unknown>> {
  return await Promise.race([
    receipt(path),
    active.done.then(outcome => { throw Error(`launcher exited before subs receipt: code ${outcome.code} stdout ${outcome.stdout} stderr ${outcome.stderr}`); }),
  ]);
}

function exclusive(path: string): number | null {
  return spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", path, process.execPath, "-e", ""], { encoding: "utf8" }).status;
}

test("O126: native subs startup binds the registry before accepting the service", async () => {
  const repository = resolve(import.meta.dirname, "../../..");
  assert.match(readFileSync(join(repository, "deploy/native/profile.py"), "utf8"), /services\['subs'\]\.update\(command=\['bin\/node','native\/subs-start\.ts'/);
  const fixtureId = process.env.SUBSPACE_LAUNCH_FIXTURE_ID ?? `direct-${process.pid}`;
  const artifact = join(tmpdir(), `launcher-fixture-${fixtureId}`);
  if (!existsSync(join(artifact, "installation.json"))) {
    const rendered = spawnSync(process.execPath, [join(repository, "ts/tools/render-launcher-fixture.ts"), fixtureId, artifact], { encoding: "utf8" });
    assert.equal(rendered.status, 0, rendered.stderr + rendered.stdout);
  }
  const installation = join(tmpdir(), `subspace-native-launcher-${fixtureId}`);
  const release = join(installation, "release"), current = join(installation, "current"), etc = join(installation, "etc");
  const base = join(installation, "base"), lifecycle = join(base, "lifecycle"), data = join(base, "subs"), credentials = join(installation, "credentials");
  const running: ChildProcess[] = [];
  try {
    rmSync(installation, { recursive: true, force: true });
    for (const directory of [join(release, "bin"), join(release, "native"), etc, lifecycle, data, credentials]) mkdirSync(directory, { recursive: true });
    const node = join(release, "bin/node");
    copyFileSync(process.execPath, node); chmodSync(node, 0o755);
    assert.equal(spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim(), "v24.14.0");
    for (const name of ["service-launch.ts", "subs-start.ts", "fetch-secrets.ts", "package.json"]) copyFileSync(join(repository, "deploy/native", name), join(release, "native", name));
    writeFileSync(join(release, "bin/subs"), fixtureSubs(node), { mode: 0o755 });
    symlinkSync(release, current, "dir");
    const config = JSON.parse(readFileSync(join(artifact, "installation.json"), "utf8")) as Record<string, any>;
    for (const [key, value] of Object.entries({ baseDirectory: base, currentPath: current, storeConfig: join(etc, "store.json"), runnerConfig: join(etc, "runner.json") })) config[key] = value;
    (config.services as any).subs.command = ["bin/node", "native/subs-start.ts", "--config", join(etc, "installation.json")];
    writeFileSync(join(etc, "installation.json"), JSON.stringify(config), { mode: 0o644 });
    writeFileSync(join(etc, "store.json"), JSON.stringify({ listen: { subs: 18949 } }), { mode: 0o644 });
    writeFileSync(join(etc, "runner.json"), JSON.stringify({
      controller: { operator_wallet: "operator" }, spaced: { url: "http://127.0.0.1:7224" }, relay: { url: "http://127.0.0.1:18112" },
      subs: { url: "http://127.0.0.1:17777", data_dir: data },
    }), { mode: 0o644 });
    writeFileSync(join(credentials, "registry-token"), "fixture-token-32-bytes-credential-value", { mode: 0o600 });
    writeFileSync(join(credentials, "spaced-cookie"), "fixture:cookie", { mode: 0o600 });
    writeFileSync(join(lifecycle, "maintenance.lock"), "", { mode: 0o644 });
    writeFileSync(join(lifecycle, "subs.lock"), "", { mode: 0o644 });

    const unit = readFileSync(join(artifact, "units", "subspace-fixture-subs.service"), "utf8");
    const command = /^ExecStart=(.+)$/m.exec(unit)?.[1];
    assert.ok(command);
    console.log(`O126 rendered subs startup command: ${command}`);
    const writerLock = join(data, "writer.lock");
    const env = { PATH: "/tmp/no-python-path", TMPDIR: "/tmp", HOME: "/tmp", CREDENTIALS_DIRECTORY: credentials, FIXTURE_SUBS_RECEIPT: join(installation, "started.json") };
    const startedRun = run(command, env);
    running.push(startedRun.child);
    const started = await startupReceipt(startedRun, join(installation, "started.json"));
    assert.equal((started.rows as Record<string, string>).registry_endpoint, "http://127.0.0.1:18949");
    assert.equal((started.rows as Record<string, string>).registry_auto_sync, "0");
    assert(!Object.hasOwn(started.rows as object, "prover_endpoint"));
    assert(!Object.hasOwn(started.rows as object, "prover_auth_token"));
    assert.deepEqual((started.args as string[]).slice(0, 2), ["--port", "17777"]);
    assert.ok((started.descriptors as string[]).includes(writerLock));
    assert.ok((started.descriptors as string[]).includes(join(lifecycle, "maintenance.lock")));
    assert.ok((started.descriptors as string[]).includes(join(lifecycle, "subs.lock")));
    assert.notEqual(exclusive(writerLock), 0);
    console.log("O126 subs writer lock while service alive: unavailable");
    await new Promise(resolveWait => setTimeout(resolveWait, 500));
    assert.equal(startedRun.child.exitCode, null);
    await new Promise<void>((resolveStop, rejectStop) => getHttp("http://127.0.0.1:17777/stop", response => response.resume() && response.on("end", resolveStop)).on("error", rejectStop));
    const stopped = await startedRun.done;
    running.splice(running.indexOf(startedRun.child), 1);
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
    assert.equal(exclusive(writerLock), 0);
    console.log("O126 subs writer lock after service exit: acquired");

    rmSync(join(installation, "started.json"), { force: true });
    const exiting = run(command, { ...env, FIXTURE_SUBS_EXIT_AFTER_CONFIG: "23" });
    running.push(exiting.child);
    const exitOutcome = await exiting.done;
    running.splice(running.indexOf(exiting.child), 1);
    assert.equal(exitOutcome.code, 23, exitOutcome.stdout + exitOutcome.stderr);
    console.log("O126 subs exit status after binding: 23");

    const runnerPath = join(etc, "runner.json");
    const runnerText = readFileSync(runnerPath, "utf8");
    writeFileSync(runnerPath, runnerText.replace('"url":"http://127.0.0.1:17777"', '"url":"http://127.0.0.1"'), { mode: 0o644 });
    rmSync(join(installation, "started.json"), { force: true });
    const port80 = run(command, { ...env, FIXTURE_SUBS_RECEIPT: join(installation, "started.json"), FIXTURE_SUBS_EXIT_IMMEDIATELY: "1" });
    running.push(port80.child);
    const port80Started = await startupReceipt(port80, join(installation, "started.json"));
    assert.deepEqual((port80Started.args as string[]).slice(0, 2), ["--port", "80"]);
    console.log("O126 native command boundary default HTTP port: 80");
    const port80Outcome = await port80.done;
    running.splice(running.indexOf(port80.child), 1);
    assert.notEqual(port80Outcome.code, null);
    writeFileSync(runnerPath, runnerText, { mode: 0o644 });

    rmSync(join(installation, "started.json"), { force: true });
    const wrong = run(command, { ...env, FIXTURE_SUBS_MODE: "wrong" });
    running.push(wrong.child);
    const wrongStarted = await startupReceipt(wrong, join(installation, "started.json"));
    const refused = await wrong.done;
    running.splice(running.indexOf(wrong.child), 1);
    assert.equal(refused.code, 75, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /subs startup refused during registry readback/);
    assert.doesNotMatch(refused.stderr, /fixture-token|fixture:cookie/);
    assert.throws(() => process.kill(wrongStarted.pid as number, 0), /ESRCH/);
    assert.equal(exclusive(writerLock), 0);
    console.log("O126 failed registry binding stopped the subs child");
  } finally {
    for (const child of running.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(installation, { recursive: true, force: true });
  }
});
