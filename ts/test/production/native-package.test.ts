import assert from "node:assert/strict";
import { test } from 'node:test';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { statSync, cpSync, chmodSync, readdirSync, mkdtempSync, mkdirSync, rmSync, accessSync, constants, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { capturePlatformProgress } from './platform-progress.ts';
import { retainO149Diagnostic } from './o149-diagnostic.ts';

const execute=promisify(execFile), repository=process.env.SUBSPACE_PACKAGE_SOURCE_ROOT ?? fileURLToPath(new URL('../../../',import.meta.url));
const temporary=mkdtempSync(join(tmpdir(),'subspace-package-production-'));
const configuredEvidence=process.env.SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY;
process.once('exit', () => {
  const source = join(temporary, 'evidence');
  try {
    if (configuredEvidence && existsSync(source)) {
      mkdirSync(configuredEvidence, { recursive: true, mode: 0o700 });
      for (const name of ['O149-live-replay.json', 'O149-partial-timings.json', 'actual-v2-installed-application.json']) {
        if (existsSync(join(source, name))) cpSync(join(source, name), join(configuredEvidence, name));
      }
    }
    retainO149Diagnostic(source, [configuredEvidence, process.env.SUBSPACE_PACKAGE_DIAGNOSTICS_DIRECTORY]);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
const nodeBinDir=dirname(process.execPath);
const npmBinary=existsSync(join(nodeBinDir,'npm'))?join(nodeBinDir,'npm'):'npm';
const deployment=join(temporary,'deploy'), environment:NodeJS.ProcessEnv={...process.env,
  PATH:`${nodeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
  SUBSPACE_PACKAGE_APPLICATION_SOURCE:repository,
  SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY:join(temporary,'evidence')};
// A nested Node test runner must execute its own files, not inherit the
// parent runner's internal child context and return without running them.
delete environment.NODE_TEST_CONTEXT;
async function run(binary:string,args:string[],cwd=deployment,timeout=600000,extra:NodeJS.ProcessEnv={}){
  try {
    return await execute(binary,args,{cwd,env:{...environment,...extra},timeout,maxBuffer:16*1024*1024});
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string };
    const detail = [err.stderr, err.stdout].filter(Boolean).join("\n").slice(-8000);
    if (detail) err.message = `${err.message}\n${detail}`;
    throw err;
  }
}
async function nodeTests(file:string,minimum:number){
  const result=await run(process.execPath,['--test',join(deployment,file)]);
  const count=/\btests\s+([0-9]+)/.exec(result.stdout);
  if(!count||Number(count[1])<minimum)throw Error('nested production fixture did not execute its expected tests');
}
let prepared:Promise<void>|undefined;
function prepare(){return prepared??=(async()=>{
  mkdirSync(deployment);
  for(const name of ['native','client','recovery','alchemy','ssh-fixture','systemd-fixture','replay'])cpSync(join(repository,'deploy',name),join(deployment,name),
    {recursive:true,filter:path=>!path.split('/').some(part=>['node_modules','__pycache__','.alchemy','vm-cache','evidence'].includes(part))});
  // Bind-mounted /code inside the recovery SSH container runs as the unprivileged
  // recovery user, so copied helper sources must stay readable even under umask 077.
  const recoveryCode = join(deployment, 'recovery');
  chmodSync(recoveryCode, 0o755);
  for (const entry of readdirSync(recoveryCode, { withFileTypes: true })) {
    if (entry.isFile()) chmodSync(join(recoveryCode, entry.name), 0o644);
  }
  await Promise.all([run('docker',['build','--tag','subspace-recovery-ssh-fixture:20261112',join(deployment,'ssh-fixture')]),
    run(npmBinary,['ci','--ignore-scripts','--no-audit','--no-fund'],join(deployment,'alchemy'))]);
})();}
let platform:Promise<void>|undefined;
function qualifyPlatform(){return platform??=(async()=>{
  await prepare();
  const image=process.env.SUBSPACE_PACKAGE_VM_IMAGE ?? join(temporary,'ubuntu-24.04-minimal-cloudimg-amd64.img');
  await run(process.execPath,[join(deployment,'systemd-fixture/fetch-vm.ts'),'--output',image]);
  let accelerator=process.env.SUBSPACE_PACKAGE_VM_ACCELERATOR;
  if(!accelerator){try{accessSync('/dev/kvm',constants.R_OK|constants.W_OK);accelerator='kvm';}catch{accelerator='tcg';}}
  Object.assign(environment,{SUBSPACE_PACKAGE_VM_IMAGE:image,SUBSPACE_PACKAGE_VM_ACCELERATOR:accelerator});
  const progress=join(deployment,'evidence','platform-progress.jsonl');
  mkdirSync(join(deployment,'evidence'),{recursive:true,mode:0o700});
  writeFileSync(progress,'',{flag:'wx',mode:0o600});
  await capturePlatformProgress(()=>run(process.execPath,['--test',join(deployment,'systemd-fixture/test-package.ts')],
    join(deployment,'systemd-fixture'),900000,{SUBSPACE_PACKAGE_PROGRESS_FILE:progress}),progress,
    process.env.SUBSPACE_PACKAGE_DIAGNOSTICS_DIRECTORY);
  await run(process.execPath,['--test',join(deployment,'systemd-fixture/test-application.ts')],
    join(deployment,'systemd-fixture'),900000);
  const evidence=process.env.SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY;
  if(evidence){mkdirSync(evidence,{recursive:true});cpSync(join(deployment,'evidence'),join(mkdtempSync(join(evidence,'platform-')),'receipts'),{recursive:true});}
})();}
let release:Promise<void>|undefined;
function qualifyRelease(){return release??=(async()=>{
  await prepare();
  await nodeTests('native/test-release.ts',9);
  await nodeTests('native/test-source-provenance.ts',4);
})();}
let ssh:Promise<void>|undefined;
function qualifySsh(){return ssh??=(async()=>{await prepare();await nodeTests('client/test-ssh.ts',1);})();}
let backend:Promise<void>|undefined;
function qualifyBackend(){return backend??=(async()=>{
  await prepare();
  await nodeTests('recovery/test-helper.ts',10);
  await nodeTests('client/test-client.ts',8);
  await nodeTests('native/test-proxy.ts',1);
})();}
// Shared workers execute their real assertions once in this test process.
// No stored receipt is accepted as a substitute for any execution below.

test('O149 failure diagnostic is retained in configured output directories after the test process exits',async()=>{
 if(process.env.SUBSPACE_O149_DIAGNOSTIC_CHILD==='1'){
  mkdirSync(join(temporary,'evidence'),{recursive:true});
  if(['threshold','success'].includes(process.env.SUBSPACE_O149_DIAGNOSTIC_MODE??''))writeFileSync(join(temporary,'evidence','O149-live-replay.json'),JSON.stringify({childNode:{version:'v24.14.0'},wallMilliseconds:process.env.SUBSPACE_O149_DIAGNOSTIC_MODE==='threshold'?61000:12345,withinRestoreRequirement:process.env.SUBSPACE_O149_DIAGNOSTIC_MODE!=='threshold'})+'\n',{mode:0o600});
  else {
   writeFileSync(join(temporary,'evidence','O149-partial-timings.json'),JSON.stringify({
     timings:{sshPageMs:10},failedCommand:{operation:'journal-read',after:1024,elapsedMs:20}
   })+'\n',{mode:0o600});
   writeFileSync(join(temporary,'evidence','O149-live-replay-failure.json'),JSON.stringify({childNode:{version:'v24.14.0'},wallMilliseconds:123,
    stderrTail:'Error: off-host recovery unavailable operation=journal-read code=unsafe-credential-file\n'})+'\n',{mode:0o600});
  }
  return;
 }
 for(const mode of ['failure','threshold','success']){
  const root=mkdtempSync(join(tmpdir(),'o149-diagnostic-retention-')),evidence=join(root,'evidence'),diagnostics=join(root,'diagnostics');
  const env:NodeJS.ProcessEnv={...process.env,SUBSPACE_O149_DIAGNOSTIC_CHILD:'1',SUBSPACE_O149_DIAGNOSTIC_MODE:mode,SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY:evidence,SUBSPACE_PACKAGE_DIAGNOSTICS_DIRECTORY:diagnostics};
  delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test','--test-name-pattern','O149 failure diagnostic',fileURLToPath(import.meta.url)],{env,encoding:'utf8',timeout:30000});
  if(child.status!==0)throw Error(child.stderr||child.stdout);
  for(const output of [evidence,diagnostics]){
   const row=JSON.parse(readFileSync(join(output,'O149-diagnostic.json'),'utf8')) as Record<string,unknown>;
   const outcome=mode==='threshold'?'threshold_exceeded':mode==='success'?'success':'failure',wall=mode==='threshold'?61000:mode==='success'?12345:123;
   if(row.case!=='O149'||row.outcome!==outcome||row.childNodeVersion!=='v24.14.0'||row.wallMilliseconds!==wall)throw Error('invalid retained O149 diagnostic');
   if(mode==='failure'&&(row.operation!=='journal-read'||row.code!=='unsafe-credential-file'))throw Error('invalid retained O149 failure detail');
   if(mode!=='failure'&&(row.operation!==null||row.code!==null))throw Error('completed diagnostic carries an open-failure detail');
   if(mode==='success'&&output===evidence&&!existsSync(join(output,'O149-live-replay.json')))throw Error('measured O149 receipt was not retained');
   if(mode==='failure'&&output===evidence) {
     const partial=JSON.parse(readFileSync(join(output,'O149-partial-timings.json'),'utf8'));
     if(partial.timings.sshPageMs!==10||partial.failedCommand.after!==1024||'stderrTail' in partial)
       throw Error('invalid retained partial replay timings');
   }
   if(JSON.stringify(row).includes(root))throw Error('retained diagnostic exposes a local path');
  }
  rmSync(root,{recursive:true,force:true});
 }
});

test('O140: signed native release rejects corruption and an untrusted signer',async()=>{await qualifyRelease();});
test('O141: native install and idempotence use the same artifact as Alchemy',async()=>{await qualifyPlatform();});
test('O142: native update blocks live holds and preserves recorded address and review history',async()=>{
  await prepare();await run(process.execPath,['--test',join(repository,'ts/test/production/native-host-preflight.test.ts')],repository);await qualifyPlatform();
});
test('O143: real systemd failed update leaves raw starts fenced and paused',async()=>{await qualifyPlatform();});
test('O144: actual controller snapshot excludes a competing systemd restart through encrypted remote acknowledgment',async()=>{await qualifyPlatform();});
test("O204: installed recovery places the acknowledged snapshot before starting the native service", async () => {
  await qualifyPlatform();
  const report = JSON.parse(readFileSync(join(temporary, "evidence/actual-v2-installed-application.json"), "utf8"));
  if (report.installedSubsStartAfterSnapshot !== true || report.minedIssuancePausedAcrossRetry !== true ||
      report.remoteHostLossRecoveredWithBroadcastBatch !== true)
    throw Error("installed recovery after a journaled batch was not exercised");
});
test("O212: replacement stays paused before its first entry, including a maintenance retry and subsequent attended issue", async () => {
  await qualifyPlatform();
  const report = JSON.parse(readFileSync(join(temporary, "evidence/actual-v2-installed-application.json"), "utf8"));
  if (report.preparedPausedAcrossRetryBeforeAttendedIssue !== true)
    throw Error("installed prepared recovery was not exercised");
});
test('O145: exact scoped host secret retrieval refuses stale fallback and selects attended values explicitly',async()=>{
  await prepare();await run(process.execPath,['--test',join(repository,'ts/test/production/native-secret-fetch.test.ts')],repository);await qualifyPlatform();
});
test('O146: pinned SSH and actual Alchemy removal preserve the existing host',async()=>{await qualifySsh();await qualifyPlatform();});
test('O147: immutable encrypted journals and snapshots acknowledge only bounded durable exact bytes',async()=>{await qualifyBackend();});
test('O148: actual SSH restores encrypted history after fixture seller deletion and refuses an outage',async()=>{await qualifySsh();});
test('O181: concurrent store and controller SSH requests wait within the helper lock deadline and preserve exact history',async()=>{
  await qualifyBackend();await qualifySsh();
});
test('O182: live checkpoint copies retry only pending local acknowledgments and preserve the exact remote prefix',async()=>{
  await run(process.execPath,['--test',join(repository,'ts/test/production/recovery-backend-port.test.ts')],repository);
});
test('O183: native subs paths preserve literal space names while snapshot traversal and identifier guards remain strict',async()=>{
  await qualifyBackend();await qualifySsh();
});
test('O149: actual current application restores ten thousand validated orders over encrypted SSH within one minute',async()=>{
  await prepare();await run(process.execPath,[join(deployment,'replay/replay.ts'),'--source-root',repository],deployment,600000,{SUBSPACE_PACKAGE_NODE:process.execPath});
});
test('O150: signed rollback and explicit reviewed admission state survive native maintenance',async()=>{
  await qualifyRelease();await prepare();await run('docker',['run','--rm','--network','none',
    '--mount','type=bind,source='+join(deployment,'native')+',target=/code,readonly',
    '--mount','type=bind,source='+join(repository,'ts')+',target=/application/ts,readonly',
    '--mount','type=bind,source='+process.execPath+',target=/usr/local/bin/node,readonly',
    '--env','SUBSPACE_PACKAGE_APPLICATION_SOURCE=/application','--workdir','/code','subspace-recovery-ssh-fixture:20261112',
    '/usr/local/bin/node','--test','/code/test-profile.ts','/code/test-recover.ts']);await qualifyPlatform();
});
test('O184: actual reboot recreates private secret runtime storage and ordinary source restoration preserves the hold',async()=>{
  await qualifyPlatform();
});

test("O216: an installed replacement preserves a delivered sale through review, retry and attended resolution", async () => {
  await qualifyPlatform();
  const report = JSON.parse(readFileSync(join(temporary, "evidence/actual-v2-installed-application.json"), "utf8"));
  if (report.restoredDeliveryReviewAcrossRetry !== true) throw Error("installed delivery review was not exercised");
});

test("O218: the installed command boundary restores a journal larger than its stdout allowance", async (t) => {
  const { command } = await import("../../../deploy/native/common.ts");
  const { entry } = await import("../../src/storage/codec.ts");
  const { fixture, setup, use } = await import("./application-fixture.ts");
  const f = fixture(t);
  await use(f, store => setup(store, 1));
  const { store, seq: start, hash } = f.journal.read().at(-1)!;
  const database = join(f.root, "replacement.db");
  let previous = hash;
  const count = 120;
  for (let seq = 1; seq <= count; seq++) {
    const changes = Array.from({length: 500}, (_, n) => {
      const handle = "n" + n + "@space";
      return {kind: "listing", key: handle, value: {handle, space: "space", price: 1500 + seq}};
    });
    const row = entry(store, start + seq, previous, changes);
    f.journal.append(row);
    previous = row.hash;
  }
  const config = join(f.root, "runtime.json");
  writeFileSync(config, JSON.stringify({
    ...f.config, database, version: 1, network: "regtest", merchantDestinations: [], pollMilliseconds: 2000,
    listen: {buyer: 19051, operator: 19052, subs: 19053},
    core: {url: "http://127.0.0.1:19054", cookiePath: join(f.root, "cookie"), wallet: "store"},
    credentials: {operator: join(f.root, "operator"), subs: join(f.root, "subs")},
  }), {mode: 0o600});
  const result = JSON.parse(command([process.execPath, join(repository, "ts/src/main.ts"), "restore", config],
    {cwd: join(repository, "ts"), timeout: 300}).toString());
  assert(result.acknowledged && result.sales_paused && result.restore_required && !result.ready);
  const databaseBytes = statSync(database).size;
  assert(databaseBytes > 4 * 1024 * 1024);
  t.diagnostic("Recovered " + result.sequence + " acknowledged records in a " + databaseBytes + " byte database");
  const db = new DatabaseSync(database, {readOnly: true});
  try {
    assert.equal(db.prepare("select store from store_meta where id=1").get()?.store, store);
    assert.equal(db.prepare("select count(*) as n from outbox").get()?.n, result.sequence);
    assert.equal(db.prepare("select count(*) as n from records where kind='listing'").get()?.n, 500);
  } finally { db.close(); }
});

test("O218: the installed wrapper restores a native database larger than its reply ceiling through a retry", async () => {
  await qualifyPlatform();
  const report = JSON.parse(readFileSync(join(temporary, "evidence/actual-v2-installed-application.json"), "utf8"));
  assert(report.restoredSubsDatabaseBytes > 4 * 1024 * 1024);
  assert(report.preparedPausedAcrossRetryBeforeAttendedIssue);
});

test("O218: command and seller output ceilings still refuse oversized or failed children", async () => {
  const { command, Refused } = await import("../../../deploy/native/common.ts");
  const { runCaptured } = await import("../../../deploy/native/seller.ts");
  const output = (size: number) => [process.execPath, "-e", "process.stdout.write(Buffer.alloc(" + size + ", 97))"];
  const refused = (code: string) => (error: unknown) =>
    error instanceof Refused && error.code === code && error.details === null;
  const maximum = 4 * 1024 * 1024;
  assert.equal(command(output(maximum)).length, maximum);
  assert.throws(() => command(output(maximum + 1)), refused("oversize-response"));
  assert.equal(command(output(17), {maximum: 17}).length, 17);
  assert.throws(() => command(output(18), {maximum: 17}), refused("oversize-response"));
  assert.throws(() => command([process.execPath, "-e", "process.stdout.write('partial');process.exit(1)"]),
    refused("command-refused"));
  assert.throws(() => command([process.execPath, "-e", "setInterval(()=>{},1000)"], {timeout: 1}),
    refused("command-unavailable"));
  // An exited command with a live descendant holding stdout has no complete reply.
  const openPipe = [
    'const sub = require("node:child_process").spawn(process.execPath, ["-e","setTimeout(()=>{},1800)"],',
    '  {stdio:["ignore","inherit","ignore"]});',
    'sub.unref(); process.stdout.write("partial"); process.exit(0);',
  ].join("\n");
  assert.throws(() => command([process.execPath, "-e", openPipe], {timeout: 1}), refused("command-unavailable"));
  assert.equal((await runCaptured(output(maximum), undefined, 10_000)).length, maximum);
  await assert.rejects(runCaptured(output(maximum + 1), undefined, 10_000));
});

test("O219: installed offline workers retain updater ownership and stop the full service on timeout or process loss", async () => {
  const { secretUnitSeconds, offlineWorkerSeconds, reapSeconds, reconcileSeconds } =
    await import("../../../deploy/native/common.ts");
  assert(reconcileSeconds > secretUnitSeconds + offlineWorkerSeconds + reapSeconds);
  await qualifyPlatform();
  const report = JSON.parse(readFileSync(join(temporary, "evidence/actual-v2-installed-application.json"), "utf8"));
  assert.deepEqual(report.offlineWorkerChecks, ["timeout", "lost-worker", "lost-wrapper", "stop-on-failure", "combined-loss", "retry"]);
});

test("O225: one slow controller refusal permits a fresh full readiness check and no exception to its evidence", async () => {
  const { waitForPausedStart, lifecycle } = await import("../../../deploy/native/host.ts");
  const { Refused } = await import("../../../deploy/native/common.ts");
  const check = (body:string) => lifecycle({commands:{controllerReadiness:[process.execPath, "-e", body]}},
    process.cwd(), "controllerReadiness");
  for (const [code, reason] of [[1, "command-refused"], [2, "controller-not-ready"], [3, "recovery-prepared-unbound"]] as const) {
    const body = "process.exit(" + code + ")";
    const refusal = (expected: string) => (error: unknown) =>
      error instanceof Refused && error.code === expected && error.details === null;
    assert.throws(() => check(body), refusal(reason));
    assert.throws(() => lifecycle({commands:{preflight:[process.execPath, "-e", body]}}, process.cwd(), "preflight"),
      refusal("command-refused"));
  }
  const complete = 'process.stdout.write(JSON.stringify({ready:true,acknowledged:true,position:9}))';
  for (const first of ["process.exit(2)", 'process.stdout.write(JSON.stringify({ready:false,acknowledged:false}))']) {
    let reads = 0, elapsed = 0;
    const result = await waitForPausedStart(async () => {
      const current = ++reads;
      elapsed += 31_000;
      return {...check(current === 1 ? first : complete), current};
    }, () => "still-paused", () => elapsed);
    assert.deepEqual(result,{ready:true,acknowledged:true,position:9,current:2});
    reads = elapsed = 0;
    await assert.rejects(waitForPausedStart(async () => {
      reads++;
      elapsed += 31_000;
      return check(first);
    }, () => "still-paused", () => elapsed), /still-paused/);
    assert.equal(reads,2);
  }
  let mismatched = 0;
  await assert.rejects(waitForPausedStart(async () => {
    mismatched++;
    return check("process.exit(3)");
  }, () => "still-paused"), /recovery-prepared-unbound/);
  assert.equal(mismatched,1);
  for (const cause of ["command-unavailable","operator-unavailable","recovery-prepared-unbound",
      "recovery-issuance-unbound","invalid-lifecycle-response","command-refused"]) {
    let reads = 0;
    await assert.rejects(waitForPausedStart(async () => {
      reads++;
      throw new Refused(cause);
    }, () => "still-paused", () => reads * 31_000), cause.endsWith("unbound") ? new RegExp(cause) : /still-paused/);
    assert.equal(reads,1);
  }
});
