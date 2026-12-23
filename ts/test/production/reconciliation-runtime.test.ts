import { submitProof } from "../../src/controller/prover.ts";
import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {execFile,spawn} from "node:child_process";
import {promisify} from "node:util";
import {once} from "node:events";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {writeFileSync,appendFileSync,unlinkSync,mkdirSync,readFileSync} from "node:fs";
import {frameRecord} from "../../src/controller/journal-protocol.ts";
import {FileControllerJournal,journalEvidence,latest} from "../../src/controller/journal.ts";
import {BatchDatabase} from "../../src/controller/database.ts";
import {batch as validControllerBatch} from "../../src/controller/records.ts";
import {runControllerRecovery} from "../../src/runtime/controller-recovery.ts";
import type {RecoveryInventory,RecoveryStatement} from "../../src/application/reconciliation-records.ts";
import {Effect} from "effect";
import {runtimeFixture,until} from "./runtime-fixture.ts";
import {fixture,setup,invoice,use} from "./application-fixture.ts";
import {recorded} from "./core-fixture.ts";
import {recoveryHost} from "./reconciliation-host-fixture.ts";
import {controllerRecovery} from "../../src/runtime/reconciliation.ts";
import {proofHash,type ControllerReceipt} from "../../src/application/reconciliation-records.ts";



function writeRecoverySnapshot(journalRoot:string,name:string,store:string):void{
  const snapshot=join(journalRoot,"snapshots",name);mkdirSync(join(snapshot,"subs"),{recursive:true});
  writeFileSync(join(snapshot,"subs","state"),"restored subs state\n",{mode:0o600});
  const registryDb=new DatabaseSync(join(snapshot,"registry.db"));
  registryDb.exec("create table store_meta(id integer primary key, store text not null)");
  registryDb.prepare("insert into store_meta(id,store) values(1,?)").run(store);registryDb.close();
  const digest=(path:string)=>createHash("sha256").update(readFileSync(path)).digest("hex");
  writeFileSync(join(snapshot,"manifest.json"),JSON.stringify({files:{"registry.db":digest(join(snapshot,"registry.db")),"subs/state":digest(join(snapshot,"subs","state"))},
    store_journal:1,controller_journal:1}),{mode:0o600});
}
function emptyRecoveryInventory(core:Awaited<ReturnType<typeof runtimeFixture>>):RecoveryInventory{
  return {version:1,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,tipHeight:core.state.height,tipHash:core.state.hash,
    orders:[],spaces:[],entries:[]};
}
async function recoveryProcess(core:Awaited<ReturnType<typeof runtimeFixture>>,inventory:RecoveryInventory){
  const configFile=join(core.root,"runtime-config.json"),inventoryFile=join(core.root,"inventory.json");
  writeFileSync(configFile,JSON.stringify(core.config),{mode:0o600});writeFileSync(inventoryFile,JSON.stringify(inventory),{mode:0o600});
  return {configFile,inventoryFile,helper:join(process.cwd(),"test/production/controller-recovery-process.ts")};
}
function frozenBatchFixture(core:Awaited<ReturnType<typeof runtimeFixture>>,journalDirectory:string){
  const seed=new BatchDatabase(join(core.root,"seed-controller.db"));
  const batch=seed.freeze("@space",["o1"],"digest-1",null);seed.close();
  const protocol=frameRecord({seq:1,kind:"controller_protocol",version:3,requires:["preparation_abort_v1"]});
  writeFileSync(join(journalDirectory,"runner.jsonl"),protocol+"\n"+frameRecord({seq:2,kind:"batch",batch})+"\n",{mode:0o600});
  return {batch,evidence:journalEvidence(new FileControllerJournal(journalDirectory,"runner").entries())};
}

test("O93: shipped offline reconciliation completes one controller proof and starts only a paused normal runtime",async(t)=>{
  const f=fixture(t),core=await runtimeFixture(t);f.adapters.newDestination=Effect.succeed(recorded);
  await use(f,store=>Effect.gen(function*(){yield*setup(store);yield*invoice(store);}));
  const config={...core.config,database:join(f.root,"restored.db"),journalDirectory:f.config.journalDirectory};
  const host=await recoveryHost(t,core,config),file=join(f.root,"runtime.json");writeFileSync(file,JSON.stringify(config));core.state.txids=[];
  const command=async(mode:string)=>JSON.parse((await promisify(execFile)(process.execPath,["src/main.ts",mode,file,...(mode==="reconcile"?[host.file]:[])],{timeout:20000})).stdout) as {ready:boolean;acknowledged:boolean;sales_paused:boolean};
  await command("restore");const result=await command("reconcile");assert.equal(result.ready,true);assert.equal(result.acknowledged,true);assert.equal(result.sales_paused,true);
  let output="",stderr="";const child=spawn(process.execPath,["src/main.ts",file],{stdio:["ignore","pipe","pipe"]});
  child.stdout.on("data",data=>{output+=String(data);});child.stderr.on("data",data=>{stderr+=String(data);});
  let exit:{code:number|null;signal:NodeJS.Signals|null}|undefined;
  const exited=once(child,"exit").then(([code,signal])=>{exit={code,signal};return exit;});
  try{
    const deadline=Date.now()+10_000;
    for(;;){
      if(/"event":"ready"/.test(output))break;
      if(exit)throw Error(`runtime exited before readiness code=${String(exit.code)} signal=${String(exit.signal)} stderr=${stderr.slice(-2000)}`);
      if(Date.now()>deadline)throw Error(`runtime readiness timed out with the child still running; stderr=${stderr.slice(-2000)}`);
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    const response=await core.api(`http://127.0.0.1:${config.listen.operator}`,"/operator/status",core.operator);
    assert.equal(response.value.paused,true);assert.equal((response.value.application_recovery as {required:boolean}).required,false);
    assert.equal(core.calls.some(c=>/send|sign|fund|import|createwallet|getnewaddress/.test(c.method)),false);
  }finally{if(!exit){child.kill("SIGTERM");assert.equal((await exited).code,0);}}
});
test("O95: recovery independently verifies exact Core transactions, operator-wallet history and fresh Spaces/subs roots",async(t)=>{
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);core.state.conf=11;
  h.state.root=h.state.chainRoot="a".repeat(64);h.state.txid="c".repeat(64);h.state.walletIds=[h.state.txid];
  const statement={version:1 as const,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,tipHeight:100,tipHash:core.state.hash,
    entries:[{entry:"1".repeat(32),root:"a".repeat(64),space:"@space",oids:["o1"],delegate:"d".repeat(64)+":0",mode:"observed" as const,walletTxid:h.state.txid,
      observation:{txid:h.state.txid,tipHeight:100,tipHash:core.state.hash,minedHeight:90,rootHeight:90,anchorHeight:100}}],
    spaces:[{space:"@space",subsRoot:h.state.root,chainRoot:h.state.chainRoot,subsTxid:h.state.txid,ahead:null}]};
  const receipt:ControllerReceipt={statement,position:1,proofHash:proofHash(statement)},verify=controllerRecovery(core.config,h.file).verify;
  await Effect.runPromise(verify(receipt));
  for(const key of ["input","txRoot","transactionId"] as const){const saved=h.state[key];h.state[key]="9".repeat(64);await assert.rejects(Effect.runPromise(verify(receipt)));h.state[key]=saved;}
  h.state.transactions[h.state.txid]={txid:h.state.txid,input:h.state.input,vout:0,script:"6a20"+h.state.txRoot};
  await assert.rejects(Effect.runPromise(verify(receipt)));
  h.state.transactions[h.state.txid]={txid:h.state.txid,input:h.state.input,vout:0,outputs:["6a5200","6a5220"+h.state.txRoot]};
  await assert.rejects(Effect.runPromise(verify(receipt)));
  h.state.transactions[h.state.txid]={txid:h.state.txid,input:h.state.input,vout:0,outputs:["6a20"+h.state.txRoot,"6a5220"+h.state.txRoot]};
  await Effect.runPromise(verify(receipt));delete h.state.transactions[h.state.txid];
  h.state.walletIds=[];await assert.rejects(Effect.runPromise(verify(receipt)));h.state.walletIds=[h.state.txid];
  h.state.walletTip--;await assert.rejects(Effect.runPromise(verify(receipt)));h.state.walletTip++;
  h.state.chainRoot="9".repeat(64);await assert.rejects(Effect.runPromise(verify(receipt)));h.state.chainRoot=h.state.root;
  h.state.root="8".repeat(64);await assert.rejects(Effect.runPromise(verify(receipt)));
  assert.equal(core.calls.some(c=>/send|sign|fund|import|createwallet|getnewaddress/.test(c.method)),false);
});
test("O96: controller completion requires the exact latest live journal record and matching canonical digest",async(t)=>{
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  const statement={version:1 as const,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,
    tipHeight:100,tipHash:core.state.hash,entries:[],spaces:[]};
  const receipt:ControllerReceipt={statement,position:1,proofHash:proofHash(statement)},file=join(h.journal,"runner.jsonl"),down=join(h.journal,"runner.down");
  const row={seq:1,kind:"store_reconciliation",...receipt};delete (row as {position?:number}).position;
  const reset=()=>writeFileSync(file,JSON.stringify(row)+"\n");
  const confirm=()=>Effect.runPromise(controllerRecovery(core.config,h.file).confirm(receipt));
  reset();await confirm();
  writeFileSync(down,"");await assert.rejects(confirm());unlinkSync(down);
  appendFileSync(file,JSON.stringify({seq:2,kind:"another-controller-write"})+"\n");await assert.rejects(confirm());
  reset();writeFileSync(file,JSON.stringify({...row,statement:{...statement,store:"foreign-store"}})+"\n");await assert.rejects(confirm());
  writeFileSync(file,"");await assert.rejects(confirm());
  reset();await confirm();
  const floor=frameRecord({seq:1,kind:"controller_protocol",version:3,requires:["preparation_abort_v1"]});
  const framedReceipt={...receipt,position:2};
  writeFileSync(file,floor+"\n"+JSON.stringify({...row,seq:2})+"\n");
  await Effect.runPromise(controllerRecovery(core.config,h.file).confirm(framedReceipt));
  writeFileSync(file,floor.replace('"version":3','"version":4')+"\n"+JSON.stringify({...row,seq:2})+"\n");
  await assert.rejects(Effect.runPromise(controllerRecovery(core.config,h.file).confirm(framedReceipt)));
});


async function interruptedAttemptFixture(t:TestContext){
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  const root="a".repeat(64),txid="c".repeat(64),entry="1".repeat(32),delegate=h.state.input+":0";
  h.state.root=root;h.state.chainRoot=null;h.state.txid=txid;h.state.transactionId=txid;h.state.txRoot=root;h.state.mined=false;
  mkdirSync(h.host.controller.dir,{recursive:true});
  const db=new BatchDatabase(join(h.host.controller.dir,"controller.db"));
  const frozen=db.freeze("@space",["o1"],"digest-1",null);
  const batch=db.patch(frozen.bid,{state:"issuing",root,prior_root:null,entry_key:entry,delegate_in:delegate,fee_rate:1,intent:1});
  db.patch(batch.bid,{attempted:1});db.close();
  const protocol=frameRecord({seq:1,kind:"controller_protocol",version:3,requires:["preparation_abort_v1"]});
  const journalFile=join(h.journal,"runner.jsonl");
  writeFileSync(journalFile,protocol+"\n"+frameRecord({seq:2,kind:"batch",batch})+"\n",{mode:0o600});
  const inventory:RecoveryInventory={version:1,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,tipHeight:core.state.height,tipHash:core.state.hash,
    orders:[{id:"o1",handle:"one@space",recipient:"51",status:"issuing"}],spaces:["@space"],
    entries:[{entry,root,space:"@space",oids:["o1"],delegate,closed:false,superseded:false,txid:null,conflictTxid:null,revision:0}]};
  return {core,h,root,txid,batch,inventory,journalFile};
}
async function assertInterruptedAttemptQuarantined(x:Awaited<ReturnType<typeof interruptedAttemptFixture>>,pattern:RegExp){
  const before=readFileSync(x.journalFile);
  await assert.rejects(runControllerRecovery(x.h.file,x.core.config,x.inventory),pattern);
  assert.equal(Buffer.compare(readFileSync(x.journalFile),before),0);
  const reopened=new BatchDatabase(join(x.h.host.controller.dir,"controller.db"));
  const local=reopened.get(x.batch.bid);reopened.close();
  assert.equal(local.state,"issuing");assert.equal(local.attempted,1);assert.equal(local.txid,null);assert.equal(local.answer,null);
  assert.equal(x.core.calls.some(call=>call.method==="gettxspendingprevout"),true);
  assert.equal(x.core.calls.some(call=>call.method==="getrawmempool"),false);
  assert.equal(x.core.calls.some(call=>call.method==="walletlisttransactions"),true);
  assert.equal(x.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
}

async function assertAttemptAdopted(x:Awaited<ReturnType<typeof interruptedAttemptFixture>>){
  const result=await runControllerRecovery(x.h.file,x.core.config,x.inventory) as {statement:RecoveryStatement;position:number;proofHash:string};
  assert.equal(result.statement.entries[0]!.observation?.txid,x.txid);
  assert.equal(result.statement.entries[0]!.observation?.minedHeight,null);
  assert.equal(result.statement.entries[0]!.walletTxid,x.txid);
  const reopened=new BatchDatabase(join(x.h.host.controller.dir,"controller.db"));
  const adopted=reopened.get(x.batch.bid);reopened.close();
  assert.equal(adopted.state,"broadcast");assert.equal(adopted.txid,x.txid);assert.equal(adopted.answer,JSON.stringify({adopted:x.txid}));
  const expectedAncestors=JSON.stringify([[x.h.state.input,"aa"]]);
  assert.equal(adopted.raw,"aa");assert.equal(adopted.ancestors,expectedAncestors);assert.equal(adopted.attempted,1);
  const recoveryDb=new BatchDatabase(join(x.h.host.controller.dir,"controller.db"));
  assert.equal(recoveryDb.pendingRecovery(),undefined);recoveryDb.close();
  const journalText=readFileSync(x.journalFile,"utf8");
  assert.match(journalText,/store_reconciliation/);assert.equal((journalText.match(/"kind":"batch"/g)||[]).length>=3,true);
  const journaled=latest(new FileControllerJournal(x.h.journal,"runner").entries()).get(x.batch.bid);
  assert.equal(journaled?.attempted,1);assert.equal(journaled?.raw,"aa");assert.equal(journaled?.ancestors,expectedAncestors);
  assert.equal(x.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
}

test("O98: a lost commitment broadcast reply is adopted from positive mempool evidence without another broadcast",async(t)=>{
  const positive=await interruptedAttemptFixture(t);
  positive.h.state.walletIds=[positive.txid];positive.h.state.mempool=[positive.txid];
  await assertAttemptAdopted(positive);

  const consistent=await interruptedAttemptFixture(t);
  const consistentDb=new BatchDatabase(join(consistent.h.host.controller.dir,"controller.db"));
  consistentDb.patch(consistent.batch.bid,{attempted:0});consistentDb.close();
  consistent.h.state.walletIds=[consistent.txid];consistent.h.state.mempool=[consistent.txid];
  await assertAttemptAdopted(consistent);

  const ordered=await interruptedAttemptFixture(t);
  ordered.h.state.walletIds=[ordered.txid];ordered.h.state.mempool=[ordered.txid];
  ordered.h.state.transactions[ordered.txid]={txid:ordered.txid,input:ordered.h.state.input,vout:0,outputs:["6a20"+ordered.root,"6a5220"+ordered.root]};
  await assertAttemptAdopted(ordered);

  const storeKnown=await interruptedAttemptFixture(t);
  const storeKnownDb=new BatchDatabase(join(storeKnown.h.host.controller.dir,"controller.db"));
  storeKnownDb.patch(storeKnown.batch.bid,{attempted:0});storeKnownDb.close();
  storeKnown.inventory.entries[0]!.txid=storeKnown.txid;
  storeKnown.h.state.walletIds=[storeKnown.txid];storeKnown.h.state.mempool=[storeKnown.txid];
  await assertAttemptAdopted(storeKnown);

  const parentMissing=await interruptedAttemptFixture(t);
  parentMissing.h.state.walletIds=[parentMissing.txid];parentMissing.h.state.mempool=[parentMissing.txid];
  parentMissing.h.state.transactions[parentMissing.h.state.input]={absent:true};
  const parentBefore=readFileSync(parentMissing.journalFile);
  await assert.rejects(runControllerRecovery(parentMissing.h.file,parentMissing.core.config,parentMissing.inventory),/commitment ancestor bytes unavailable/);
  const parentDb=new BatchDatabase(join(parentMissing.h.host.controller.dir,"controller.db"));
  const retained=parentDb.get(parentMissing.batch.bid);parentDb.close();
  assert.equal(retained.state,"broadcast");assert.equal(retained.txid,parentMissing.txid);assert.equal(retained.raw,null);assert.equal(retained.ancestors,null);
  assert.equal(readFileSync(parentMissing.journalFile,"utf8").includes("store_reconciliation"),false);
  assert.notEqual(Buffer.compare(readFileSync(parentMissing.journalFile),parentBefore),0);
  delete parentMissing.h.state.transactions[parentMissing.h.state.input];
  await assertAttemptAdopted(parentMissing);

  const orphanParent=await interruptedAttemptFixture(t);
  orphanParent.h.state.walletIds=[orphanParent.txid];orphanParent.h.state.mempool=[orphanParent.txid];
  orphanParent.h.state.transactions[orphanParent.h.state.input]={txid:orphanParent.h.state.input,mined:true};
  orphanParent.core.state.conf=-1;
  await assert.rejects(runControllerRecovery(orphanParent.h.file,orphanParent.core.config,orphanParent.inventory),/commitment ancestor chain status unavailable/);
  const orphanDb=new BatchDatabase(join(orphanParent.h.host.controller.dir,"controller.db"));
  const orphanRetained=orphanDb.get(orphanParent.batch.bid);orphanDb.close();
  assert.equal(orphanRetained.state,"broadcast");assert.equal(orphanRetained.txid,orphanParent.txid);assert.equal(orphanRetained.raw,null);assert.equal(orphanRetained.ancestors,null);
  assert.equal(readFileSync(orphanParent.journalFile,"utf8").includes("store_reconciliation"),false);
  delete orphanParent.h.state.transactions[orphanParent.h.state.input];orphanParent.core.state.conf=2;
  await assertAttemptAdopted(orphanParent);

  const partialArchive=await interruptedAttemptFixture(t);
  const partialDb=new BatchDatabase(join(partialArchive.h.host.controller.dir,"controller.db"));
  const partialRow=partialDb.patch(partialArchive.batch.bid,{state:"broadcast",txid:partialArchive.txid,answer:JSON.stringify({adopted:partialArchive.txid}),attempted:1,raw:"aa",ancestors:null});
  partialDb.close();new FileControllerJournal(partialArchive.h.journal,"runner").append(partialRow);
  partialArchive.h.state.walletIds=[partialArchive.txid];partialArchive.h.state.mempool=[partialArchive.txid];
  await assertAttemptAdopted(partialArchive);

  const conflictingIds=await interruptedAttemptFixture(t);
  const conflictDb=new BatchDatabase(join(conflictingIds.h.host.controller.dir,"controller.db"));
  const conflictRow=conflictDb.patch(conflictingIds.batch.bid,{state:"broadcast",txid:conflictingIds.txid,answer:JSON.stringify({adopted:conflictingIds.txid}),attempted:1});
  conflictDb.close();new FileControllerJournal(conflictingIds.h.journal,"runner").append(conflictRow);
  conflictingIds.inventory.entries[0]!.txid="e".repeat(64);
  const conflictBefore=readFileSync(conflictingIds.journalFile);
  await assert.rejects(runControllerRecovery(conflictingIds.h.file,conflictingIds.core.config,conflictingIds.inventory),/controller\/store transaction differs/);
  assert.equal(Buffer.compare(readFileSync(conflictingIds.journalFile),conflictBefore),0);
  const unchangedDb=new BatchDatabase(join(conflictingIds.h.host.controller.dir,"controller.db"));
  const unchanged=unchangedDb.get(conflictingIds.batch.bid);unchangedDb.close();
  assert.equal(unchanged.txid,conflictingIds.txid);assert.equal(unchanged.raw,null);assert.equal(unchanged.ancestors,null);
  assert.equal(conflictingIds.core.calls.some(call=>call.method==="getrawmempool"||call.method==="gettxspendingprevout"),false);
  assert.equal(conflictingIds.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);

  const mined=await interruptedAttemptFixture(t);
  mined.core.state.conf=11;mined.h.state.mined=true;mined.h.state.chainRoot=mined.root;mined.h.state.walletIds=[mined.txid];
  const minedResult=await runControllerRecovery(mined.h.file,mined.core.config,mined.inventory) as {statement:RecoveryStatement;position:number;proofHash:string};
  assert.equal(minedResult.statement.entries[0]!.observation?.txid,mined.txid);
  assert.equal(minedResult.statement.entries[0]!.observation?.minedHeight,90);
  assert.equal(minedResult.statement.entries[0]!.observation?.rootHeight,90);
  const minedDb=new BatchDatabase(join(mined.h.host.controller.dir,"controller.db"));
  const minedBatch=minedDb.get(mined.batch.bid);minedDb.close();
  assert.equal(minedBatch.state,"mined");assert.equal(minedBatch.txid,mined.txid);assert.equal(minedBatch.attempted,1);assert.equal(minedBatch.raw,"aa");
  assert.equal(mined.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);

  const absent=await interruptedAttemptFixture(t);
  await assertInterruptedAttemptQuarantined(absent,/armed transaction unknown/);

  const conflict=await interruptedAttemptFixture(t),conflicting="e".repeat(64);
  conflict.h.state.mempool=[conflict.txid];conflict.h.state.walletIds=[conflicting];
  conflict.h.state.transactions[conflicting]={txid:conflicting,input:conflict.h.state.input,vout:0,root:conflict.root,mined:true};
  await assertInterruptedAttemptQuarantined(conflict,/conflicting positive broadcast readback evidence/);

  const wrongOutput=await interruptedAttemptFixture(t);
  wrongOutput.h.state.mempool=[wrongOutput.txid];wrongOutput.h.state.walletIds=[wrongOutput.txid];
  wrongOutput.h.state.transactions[wrongOutput.txid]={txid:wrongOutput.txid,input:wrongOutput.h.state.input,vout:0,script:"6a20"+wrongOutput.root};
  await assertInterruptedAttemptQuarantined(wrongOutput,/armed transaction unknown/);

  const multiRoot=await interruptedAttemptFixture(t);
  multiRoot.h.state.mempool=[multiRoot.txid];multiRoot.h.state.walletIds=[multiRoot.txid];
  multiRoot.h.state.transactions[multiRoot.txid]={txid:multiRoot.txid,input:multiRoot.h.state.input,vout:0,script:"6a5240"+multiRoot.root+"f".repeat(64)};
  await assertInterruptedAttemptQuarantined(multiRoot,/armed transaction unknown/);

  const firstRecognized=await interruptedAttemptFixture(t);
  firstRecognized.h.state.mempool=[firstRecognized.txid];firstRecognized.h.state.walletIds=[firstRecognized.txid];
  firstRecognized.h.state.transactions[firstRecognized.txid]={txid:firstRecognized.txid,input:firstRecognized.h.state.input,vout:0,outputs:["6a5200","6a5220"+firstRecognized.root]};
  await assertInterruptedAttemptQuarantined(firstRecognized,/armed transaction unknown/);

  const wrongDelegate=await interruptedAttemptFixture(t);
  wrongDelegate.h.state.mempool=[wrongDelegate.txid];wrongDelegate.h.state.walletIds=[wrongDelegate.txid];
  wrongDelegate.h.state.transactions[wrongDelegate.txid]={txid:wrongDelegate.txid,input:"9".repeat(64),vout:0,root:wrongDelegate.root};
  await assertInterruptedAttemptQuarantined(wrongDelegate,/armed transaction unknown/);

  const inactive=await interruptedAttemptFixture(t);
  inactive.h.state.walletIds=[inactive.txid];inactive.core.state.conf=-1;
  inactive.h.state.transactions[inactive.txid]={txid:inactive.txid,input:inactive.h.state.input,vout:0,root:inactive.root,mined:true};
  await assertInterruptedAttemptQuarantined(inactive,/armed transaction unknown/);

  const dropped=await interruptedAttemptFixture(t);
  dropped.h.state.walletIds=[dropped.txid];dropped.h.state.mined=false;
  await assertInterruptedAttemptQuarantined(dropped,/armed transaction unknown/);
});

async function interruptAfterJournalAdoption(t:TestContext,attempted:0|1=1){
  const x=await interruptedAttemptFixture(t);
  if(attempted===0){
    const db=new BatchDatabase(join(x.h.host.controller.dir,"controller.db"));db.patch(x.batch.bid,{attempted:0});db.close();
  }
  x.h.state.walletIds=[x.txid];x.h.state.mempool=[x.txid];x.h.state.holdWallet=true;
  const input=await recoveryProcess(x.core,x.inventory),database=join(x.h.host.controller.dir,"controller.db"),lock=new DatabaseSync(database);
  const first=promisify(execFile)(process.execPath,[input.helper,input.configFile,x.h.file,input.inventoryFile],{timeout:20000});
  await until(async()=>{assert.equal(x.h.state.walletWaiting,true);});
  lock.exec("begin immediate");x.h.state.releaseWallet!();
  await assert.rejects(first,/database is locked/);
  lock.exec("rollback");lock.close();
  const journalBefore=readFileSync(x.journalFile);
  const journaled=latest(new FileControllerJournal(x.h.journal,"runner").entries()).get(x.batch.bid);
  assert.equal(journaled?.state,"broadcast");assert.equal(journaled?.txid,x.txid);assert.equal(journaled?.answer,JSON.stringify({adopted:x.txid}));
  const localDb=new BatchDatabase(database),local=localDb.get(x.batch.bid);localDb.close();
  assert.equal(local.state,"issuing");assert.equal(local.attempted,attempted);assert.equal(local.txid,null);assert.equal(local.raw,null);
  return {x,input,journalBefore};
}
async function assertRestartProcessProof(x:Awaited<ReturnType<typeof interruptedAttemptFixture>>,input:Awaited<ReturnType<typeof recoveryProcess>>){
  x.core.calls.length=0;
  const completed=await promisify(execFile)(process.execPath,[input.helper,input.configFile,x.h.file,input.inventoryFile],{timeout:20000});
  const output=JSON.parse(completed.stdout) as {result:{proofHash:string;statement:RecoveryStatement}};
  assert.match(output.result.proofHash,/^[0-9a-f]{64}$/);assert.equal(output.result.statement.entries[0]!.observation?.txid,x.txid);
  const expectedAncestors=JSON.stringify([[x.h.state.input,"aa"]]);
  const db=new BatchDatabase(join(x.h.host.controller.dir,"controller.db")),batch=db.get(x.batch.bid);db.close();
  assert.equal(batch.state,"broadcast");assert.equal(batch.txid,x.txid);assert.equal(batch.attempted,1);assert.equal(batch.raw,"aa");assert.equal(batch.ancestors,expectedAncestors);
  const journaled=latest(new FileControllerJournal(x.h.journal,"runner").entries()).get(x.batch.bid);
  assert.equal(journaled?.raw,"aa");assert.equal(journaled?.ancestors,expectedAncestors);
  assert.equal(x.core.calls.some(call=>call.method==="gettxspendingprevout"),true);
  assert.equal(x.core.calls.some(call=>call.method==="getrawmempool"),false);
  assert.equal(x.core.calls.some(call=>call.method==="walletlisttransactions"),true);
  assert.equal(x.core.calls.some(call=>call.method==="getrawtransaction"&&call.params[0]===x.txid),true);
  assert.equal(x.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
}
function assertQuarantinedAfterFailedRestart(x:Awaited<ReturnType<typeof interruptedAttemptFixture>>,journalBefore:Buffer,state:"issuing"|"broadcast"){
  const journalAfter=readFileSync(x.journalFile);assert.equal(Buffer.compare(journalAfter,journalBefore),0);
  const db=new BatchDatabase(join(x.h.host.controller.dir,"controller.db")),batch=db.get(x.batch.bid);db.close();
  assert.equal(batch.state,state);assert.equal(batch.attempted,1);assert.equal(batch.raw,null);assert.equal(batch.ancestors,null);
  if(state==="issuing"){assert.equal(batch.txid,null);assert.equal(batch.answer,null);}
  else{assert.equal(batch.txid,x.txid);assert.equal(batch.answer,JSON.stringify({adopted:x.txid}));}
  assert.equal(x.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
}

async function interruptedUncertainAdoptionFixture(t:TestContext){
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  const root="a".repeat(64),txid="c".repeat(64),entry="1".repeat(32),delegate=h.state.input+":0";
  h.state.root=root;h.state.chainRoot=null;h.state.txid=txid;h.state.transactionId=txid;h.state.txRoot=root;
  h.state.walletIds=[txid];h.state.mempool=[txid];h.state.mined=false;h.state.holdWallet=true;
  mkdirSync(h.host.controller.dir,{recursive:true});
  const seed=new BatchDatabase(join(core.root,"seed-controller.db"));
  const frozen=seed.freeze("@space",["o1"],"digest-1",null);
  const batch=seed.patch(frozen.bid,{state:"issuing",root,prior_root:null,entry_key:entry,delegate_in:delegate,fee_rate:1,intent:1});
  seed.close();
  const protocol=frameRecord({seq:1,kind:"controller_protocol",version:3,requires:["preparation_abort_v1"]});
  writeFileSync(join(h.journal,"runner.jsonl"),protocol+"\n"+frameRecord({seq:2,kind:"batch",batch})+"\n",{mode:0o600});
  const evidence=journalEvidence(new FileControllerJournal(h.journal,"runner").entries());
  const recovered=new BatchDatabase(join(h.host.controller.dir,"controller.db"));
  const recovery=recovered.beginRecovery(evidence);recovered.markSubsRestored(recovery,"001-b1");recovered.close();
  writeRecoverySnapshot(h.journal,"001-b1","11111111-1111-1111-1111-111111111111");
  const inventory:RecoveryInventory={version:1,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,tipHeight:core.state.height,tipHash:core.state.hash,
    orders:[{id:"o1",handle:"one@space",recipient:"51",status:"issuing"}],spaces:["@space"],
    entries:[{entry,root,space:"@space",oids:["o1"],delegate,closed:false,superseded:false,txid:null,conflictTxid:null,revision:0}]};
  const input=await recoveryProcess(core,inventory),database=join(h.host.controller.dir,"controller.db"),lock=new DatabaseSync(database);
  const first=promisify(execFile)(process.execPath,[input.helper,input.configFile,h.file,input.inventoryFile],{timeout:20000});
  await until(async()=>{assert.equal(h.state.walletWaiting,true);});
  lock.exec("begin immediate");h.state.releaseWallet!();
  await assert.rejects(first,/database is locked/);
  lock.exec("rollback");lock.close();
  const journalFile=join(h.journal,"runner.jsonl"),journalBefore=readFileSync(journalFile);
  const entries=new FileControllerJournal(h.journal,"runner").entries(),frames=entries.filter(row=>row.kind==="batch").map(row=>validControllerBatch(row.batch));
  const journaled=frames.at(-1),uncertain=frames.at(-2);
  assert.equal(journaled?.state,"broadcast");assert.equal(journaled?.txid,txid);assert.equal(journaled?.answer,JSON.stringify({adopted:txid}));
  assert.equal(uncertain?.state,"broadcast_uncertain");assert.equal(uncertain?.answer,"restored journaled intent without an answer");
  const localDb=new BatchDatabase(database),local=localDb.get(batch.bid);localDb.close();
  assert.equal(local.state,"broadcast_uncertain");assert.equal(local.txid,null);assert.equal(local.answer,uncertain?.answer);
  assert.equal(local.raw,null);assert.equal(local.ancestors,null);
  return {core,h,root,txid,batch,inventory,journalFile,input,journalBefore};
}
function assertUncertainQuarantined(x:Awaited<ReturnType<typeof interruptedUncertainAdoptionFixture>>){
  assert.equal(Buffer.compare(readFileSync(x.journalFile),x.journalBefore),0);
  const db=new BatchDatabase(join(x.h.host.controller.dir,"controller.db")),batch=db.get(x.batch.bid);
  assert.equal(batch.state,"broadcast_uncertain");assert.equal(batch.txid,null);assert.equal(batch.raw,null);assert.equal(batch.ancestors,null);
  assert.throws(()=>db.requireRecoveryReady(),/recovery is not ready/);db.close();
  assert.equal(x.core.calls.some(call=>call.method==="gettxspendingprevout"),true);
  assert.equal(x.core.calls.some(call=>call.method==="getrawmempool"),false);
  assert.equal(x.core.calls.some(call=>call.method==="walletlisttransactions"),true);
  assert.equal(x.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
}

test("interrupted host recovery resumes a journaled adoption after replay uncertainty and completes its archive without another broadcast",async(t)=>{
  const positive=await interruptedUncertainAdoptionFixture(t);
  await assertRestartProcessProof(positive,positive.input);
  const ready=new BatchDatabase(join(positive.h.host.controller.dir,"controller.db"));ready.requireRecoveryReady();ready.close();
  const adoptionFrames=new FileControllerJournal(positive.h.journal,"runner").entries()
    .filter(entry=>entry.kind==="batch").map(entry=>validControllerBatch(entry.batch))
    .filter(batch=>batch.state==="broadcast"&&batch.raw===null);
  assert.equal(adoptionFrames.length,1);

  const missing=await interruptedUncertainAdoptionFixture(t);
  missing.h.state.mempool=[];missing.h.state.walletIds=[];missing.core.calls.length=0;
  await assert.rejects(promisify(execFile)(process.execPath,[missing.input.helper,missing.input.configFile,missing.h.file,missing.input.inventoryFile],{timeout:20000}),/armed transaction unknown/);
  assertUncertainQuarantined(missing);

  const conflict=await interruptedUncertainAdoptionFixture(t),conflicting="e".repeat(64);
  conflict.h.state.mempool=[conflict.txid];conflict.h.state.walletIds=[conflicting];conflict.core.calls.length=0;
  conflict.h.state.transactions[conflicting]={txid:conflicting,input:conflict.h.state.input,vout:0,root:conflict.root,mined:true};
  await assert.rejects(promisify(execFile)(process.execPath,[conflict.input.helper,conflict.input.configFile,conflict.h.file,conflict.input.inventoryFile],{timeout:20000}),/conflicting positive broadcast readback evidence/);
  assertUncertainQuarantined(conflict);

  const different=await interruptedUncertainAdoptionFixture(t),replacement="f".repeat(64);
  different.h.state.mempool=[replacement];different.h.state.walletIds=[replacement];different.core.calls.length=0;
  different.h.state.transactions[replacement]={txid:replacement,input:different.h.state.input,vout:0,root:different.root};
  await assert.rejects(promisify(execFile)(process.execPath,[different.input.helper,different.input.configFile,different.h.file,different.input.inventoryFile],{timeout:20000}),/journaled broadcast adoption differs from positive readback evidence/);
  assertUncertainQuarantined(different);

  for(const patch of [{answer:"locally altered uncertainty"},{state:"issuing" as const,answer:null}]){
    const mismatched=await interruptedUncertainAdoptionFixture(t);
    const mismatchedDb=new BatchDatabase(join(mismatched.h.host.controller.dir,"controller.db"));
    mismatchedDb.patch(mismatched.batch.bid,patch);mismatchedDb.close();mismatched.core.calls.length=0;
    await assert.rejects(promisify(execFile)(process.execPath,[mismatched.input.helper,mismatched.input.configFile,mismatched.h.file,mismatched.input.inventoryFile],{timeout:20000}),/controller database does not agree/);
    assert.equal(Buffer.compare(readFileSync(mismatched.journalFile),mismatched.journalBefore),0);
    assert.equal(mismatched.core.calls.some(call=>call.method==="getrawmempool"||call.method==="gettxspendingprevout"),false);
    assert.equal(mismatched.core.calls.some(call=>call.method==="walletlisttransactions"),false);
    assert.equal(mismatched.core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
  }
});

test("interrupted host recovery resumes a journaled adoption and completes its archive without another broadcast",async(t)=>{
  const positive=await interruptAfterJournalAdoption(t);
  await assertRestartProcessProof(positive.x,positive.input);
  const zeroAttempt=await interruptAfterJournalAdoption(t,0);
  await assertRestartProcessProof(zeroAttempt.x,zeroAttempt.input);
  for(const candidate of [positive,zeroAttempt]){
    const adoptionFrames=new FileControllerJournal(candidate.x.h.journal,"runner").entries()
      .filter(entry=>entry.kind==="batch").map(entry=>validControllerBatch(entry.batch))
      .filter(batch=>batch.state==="broadcast"&&batch.raw===null);
    assert.equal(adoptionFrames.length,1);
  }

  const missing=await interruptAfterJournalAdoption(t);
  missing.x.h.state.mempool=[];missing.x.h.state.walletIds=[];
  await assert.rejects(promisify(execFile)(process.execPath,[missing.input.helper,missing.input.configFile,missing.x.h.file,missing.input.inventoryFile],{timeout:20000}),/armed transaction unknown/);
  assertQuarantinedAfterFailedRestart(missing.x,missing.journalBefore,"issuing");

  const conflict=await interruptAfterJournalAdoption(t),conflicting="e".repeat(64);
  conflict.x.h.state.mempool=[conflict.x.txid];conflict.x.h.state.walletIds=[conflicting];
  conflict.x.h.state.transactions[conflicting]={txid:conflicting,input:conflict.x.h.state.input,vout:0,root:conflict.x.root,mined:true};
  await assert.rejects(promisify(execFile)(process.execPath,[conflict.input.helper,conflict.input.configFile,conflict.x.h.file,conflict.input.inventoryFile],{timeout:20000}),/conflicting positive broadcast readback evidence/);
  assertQuarantinedAfterFailedRestart(conflict.x,conflict.journalBefore,"issuing");
});

async function interruptBeforeCapture(t:TestContext){
  const x=await interruptedAttemptFixture(t);
  x.h.state.walletIds=[x.txid];x.h.state.mempool=[x.txid];x.h.state.holdRaw=true;
  const input=await recoveryProcess(x.core,x.inventory);
  const first=spawn(process.execPath,[input.helper,input.configFile,x.h.file,input.inventoryFile],{stdio:["ignore","pipe","pipe"]});
  first.stdout.resume();first.stderr.resume();
  await until(async()=>{assert.equal(x.core.calls.some(call=>call.method==="getrawtransaction"&&call.params[1]===false),true);});
  const firstExit=once(first,"exit");first.kill("SIGKILL");const [,signal]=await firstExit;assert.equal(signal,"SIGKILL");
  const journalBefore=readFileSync(x.journalFile);
  const db=new BatchDatabase(join(x.h.host.controller.dir,"controller.db")),local=db.get(x.batch.bid);db.close();
  assert.equal(local.state,"broadcast");assert.equal(local.txid,x.txid);assert.equal(local.attempted,1);assert.equal(local.raw,null);assert.equal(local.ancestors,null);
  return {x,input,journalBefore};
}

test("interrupted host recovery completes signed-byte capture after local adoption without another broadcast",async(t)=>{
  const positive=await interruptBeforeCapture(t);
  await assertRestartProcessProof(positive.x,positive.input);

  const missing=await interruptBeforeCapture(t);
  missing.x.h.state.mempool=[];missing.x.h.state.walletIds=[];
  await assert.rejects(promisify(execFile)(process.execPath,[missing.input.helper,missing.input.configFile,missing.x.h.file,missing.input.inventoryFile],{timeout:20000}),/adopted transaction evidence unavailable/);
  assertQuarantinedAfterFailedRestart(missing.x,missing.journalBefore,"broadcast");

  const conflict=await interruptBeforeCapture(t),conflicting="e".repeat(64);
  conflict.x.h.state.mempool=[conflict.x.txid];conflict.x.h.state.walletIds=[conflicting];
  conflict.x.h.state.transactions[conflicting]={txid:conflicting,input:conflict.x.h.state.input,vout:0,root:conflict.x.root,mined:true};
  await assert.rejects(promisify(execFile)(process.execPath,[conflict.input.helper,conflict.input.configFile,conflict.x.h.file,conflict.input.inventoryFile],{timeout:20000}),/conflicting positive broadcast readback evidence/);
  assertQuarantinedAfterFailedRestart(conflict.x,conflict.journalBefore,"broadcast");
});

test("interrupted host recovery resumes completed replay and reaches readiness without another broadcast",async(t)=>{
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  const root="a".repeat(64),txid="c".repeat(64),entry="1".repeat(32),delegate=h.state.input+":0";
  h.state.root=root;h.state.chainRoot=null;h.state.txid=txid;h.state.transactionId=txid;h.state.txRoot=root;
  h.state.walletIds=[txid];h.state.mempool=[txid];h.state.mined=false;h.state.pausePipeline=true;h.state.holdWallet=true;
  mkdirSync(h.host.controller.dir,{recursive:true});
  const seed=new BatchDatabase(join(core.root,"seed-controller.db"));
  const frozen=seed.freeze("@space",["o1"],"digest-1",null);
  const batch=seed.patch(frozen.bid,{state:"issuing",root,prior_root:null,entry_key:entry,delegate_in:delegate,fee_rate:1,intent:1});
  seed.close();
  const protocol=frameRecord({seq:1,kind:"controller_protocol",version:3,requires:["preparation_abort_v1"]});
  writeFileSync(join(h.journal,"runner.jsonl"),protocol+"\n"+frameRecord({seq:2,kind:"batch",batch})+"\n",{mode:0o600});
  const evidence=journalEvidence(new FileControllerJournal(h.journal,"runner").entries());
  const recovered=new BatchDatabase(join(h.host.controller.dir,"controller.db"));
  const recovery=recovered.beginRecovery(evidence);recovered.markSubsRestored(recovery,"001-b1");recovered.close();

  const snapshot=join(h.journal,"snapshots","001-b1");mkdirSync(join(snapshot,"subs"),{recursive:true});
  writeFileSync(join(snapshot,"subs","state"),"restored subs state\n",{mode:0o600});
  const registryDb=new DatabaseSync(join(snapshot,"registry.db"));
  registryDb.exec("create table store_meta(id integer primary key, store text not null)");
  registryDb.prepare("insert into store_meta(id,store) values(1,?)").run("11111111-1111-1111-1111-111111111111");registryDb.close();
  const digest=(path:string)=>createHash("sha256").update(readFileSync(path)).digest("hex");
  writeFileSync(join(snapshot,"manifest.json"),JSON.stringify({files:{"registry.db":digest(join(snapshot,"registry.db")),"subs/state":digest(join(snapshot,"subs","state"))},
    store_journal:1,controller_journal:1}),{mode:0o600});

  const inventory:RecoveryInventory={version:1,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,tipHeight:core.state.height,tipHash:core.state.hash,
    orders:[{id:"o1",handle:"one@space",recipient:"51",status:"issuing"}],spaces:["@space"],
    entries:[{entry,root,space:"@space",oids:["o1"],delegate,closed:false,superseded:false,txid:null,conflictTxid:null,revision:0}]};
  const configFile=join(core.root,"runtime-config.json"),inventoryFile=join(core.root,"inventory.json");
  writeFileSync(configFile,JSON.stringify(core.config),{mode:0o600});writeFileSync(inventoryFile,JSON.stringify(inventory),{mode:0o600});
  const helper=join(process.cwd(),"test/production/controller-recovery-process.ts");
  const first=spawn(process.execPath,[helper,configFile,h.file,inventoryFile],{stdio:["ignore","pipe","pipe"]});
  first.stdout.resume();first.stderr.resume();
  await until(async()=>{
    assert.equal(h.state.walletWaiting,true);
    const db=new DatabaseSync(join(h.host.controller.dir,"controller.db"),{readOnly:true});
    try{const row=db.prepare("select replayed_at,reconciled_at from recoveries order by n desc limit 1").get() as {replayed_at:number|null;reconciled_at:number|null}|undefined;
      assert.ok(row?.replayed_at);assert.ok(row.reconciled_at);}finally{db.close();}
  });
  const firstExit=once(first,"exit");first.kill("SIGKILL");const [,firstSignal]=await firstExit;
  assert.equal(firstSignal,"SIGKILL");h.state.releaseWallet?.();h.state.pausePipeline=false;

  const journalFile=join(h.journal,"runner.jsonl"),preserved=readFileSync(journalFile);
  const lines=preserved.toString("utf8").split("\n");
  const altered=JSON.parse(lines[1]!) as {batch:{fee_rate?:number}};
  altered.batch.fee_rate=2;lines[1]=JSON.stringify(altered);
  writeFileSync(journalFile,lines.join("\n"));
  await assert.rejects(promisify(execFile)(process.execPath,[helper,configFile,h.file,inventoryFile],{timeout:20000}),
    (failure:unknown)=>{assert.match(String((failure as {stderr?:unknown}).stderr??failure),/controller journal no longer contains the restore prefix/);return true;});
  writeFileSync(journalFile,preserved);

  const second=await promisify(execFile)(process.execPath,[helper,configFile,h.file,inventoryFile],{timeout:20000});
  const output=JSON.parse(second.stdout) as {result:{proofHash:string;position:number}};
  assert.match(output.result.proofHash,/^[0-9a-f]{64}$/);assert.ok(output.result.position>2);
  const db=new DatabaseSync(join(h.host.controller.dir,"controller.db"),{readOnly:true});
  try{
    const rows=db.prepare("select replayed_at,reconciled_at,ready_at from recoveries order by n").all() as {replayed_at:number|null;reconciled_at:number|null;ready_at:number|null}[];
    assert.equal(rows.length,1);assert.ok(rows[0]!.replayed_at);assert.ok(rows[0]!.reconciled_at);assert.ok(rows[0]!.ready_at);
  }finally{db.close();}
  assert.equal(core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
});


test("completed host recovery refuses batch state newer than its replay",async(t)=>{
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  mkdirSync(h.host.controller.dir,{recursive:true});
  const {batch,evidence}=frozenBatchFixture(core,h.journal);writeRecoverySnapshot(h.journal,"001-b1",emptyRecoveryInventory(core).store);
  const recovered=new BatchDatabase(join(h.host.controller.dir,"controller.db"));
  const recovery=recovered.beginRecovery(evidence);recovered.markSubsRestored(recovery,"001-b1");
  recovered.replay([batch],recovery,evidence);recovered.markReconciled(recovery);recovered.close();
  new FileControllerJournal(h.journal,"runner").append({...batch,state:"staged"});
  const inventory=emptyRecoveryInventory(core),input=await recoveryProcess(core,inventory);
  await assert.rejects(promisify(execFile)(process.execPath,[input.helper,input.configFile,h.file,input.inventoryFile],{timeout:20000}),
    (failure:unknown)=>{assert.match(String((failure as {stderr?:unknown}).stderr??failure),/latest journaled batch state/);return true;});
  const db=new DatabaseSync(join(h.host.controller.dir,"controller.db"),{readOnly:true});
  try{const recovery=db.prepare("select ready_at from recoveries").get() as {ready_at:number|null};
    const stored=db.prepare("select state from batches where bid=?").get(batch.bid) as {state:string};
    assert.equal(recovery.ready_at,null);assert.equal(stored.state,"frozen");}finally{db.close();}
  const blocked=new BatchDatabase(join(h.host.controller.dir,"controller.db"));
  assert.throws(()=>blocked.requireRecoveryReady(),/recovery is not ready/);blocked.close();
  assert.equal(core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
});

test("host recovery withholds then completes readiness for every validated pending recovery row",async(t)=>{
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  mkdirSync(h.host.controller.dir,{recursive:true});
  const {batch,evidence}=frozenBatchFixture(core,h.journal);writeRecoverySnapshot(h.journal,"001-b1",emptyRecoveryInventory(core).store);
  const controllerFile=join(h.host.controller.dir,"controller.db"),recovered=new BatchDatabase(controllerFile);
  const first=recovered.beginRecovery(evidence);recovered.markSubsRestored(first,"001-b1");
  recovered.replay([batch],first,evidence);recovered.markReconciled(first);
  const secondRecovery=recovered.beginRecovery(evidence);recovered.markSubsRestored(secondRecovery,"001-b1");
  recovered.replay([batch],secondRecovery,evidence);recovered.markReconciled(secondRecovery);recovered.close();
  assert.notEqual(first,secondRecovery);
  const direct=new DatabaseSync(controllerFile);direct.prepare("update recoveries set reconciled_at=null where n=?").run(first);direct.close();
  const inventory=emptyRecoveryInventory(core),input=await recoveryProcess(core,inventory);
  await assert.rejects(promisify(execFile)(process.execPath,[input.helper,input.configFile,h.file,input.inventoryFile],{timeout:20000}),
    (failure:unknown)=>{assert.match(String((failure as {stderr?:unknown}).stderr??failure),/controller replay is not complete/);return true;});
  const repair=new BatchDatabase(controllerFile);repair.markReconciled(first);repair.close();
  const result=await promisify(execFile)(process.execPath,[input.helper,input.configFile,h.file,input.inventoryFile],{timeout:20000});
  const output=JSON.parse(result.stdout) as {result:{proofHash:string}};assert.match(output.result.proofHash,/^[0-9a-f]{64}$/);
  const db=new DatabaseSync(controllerFile,{readOnly:true});
  try{const rows=db.prepare("select ready_at from recoveries order by n").all() as {ready_at:number|null}[];
    assert.equal(rows.length,2);assert.ok(rows[0]!.ready_at);assert.ok(rows[1]!.ready_at);}finally{db.close();}
  const ready=new BatchDatabase(controllerFile);ready.requireRecoveryReady();ready.close();
  assert.equal(core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
});


test("completed host recovery refuses before stale broadcast state can overwrite journaled transaction bytes",async(t)=>{
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  const root="a".repeat(64),txid="c".repeat(64),entry="1".repeat(32),delegate=h.state.input+":0";
  core.state.conf=11;
  h.state.root=root;h.state.chainRoot=root;h.state.txid=txid;h.state.transactionId=txid;h.state.txRoot=root;
  h.state.walletIds=[txid];h.state.mined=true;
  mkdirSync(h.host.controller.dir,{recursive:true});
  const seed=new BatchDatabase(join(core.root,"seed-controller.db"));
  const frozen=seed.freeze("@space",["o1"],"digest-1",null);
  const armed=seed.patch(frozen.bid,{state:"broadcast",root,prior_root:null,entry_key:entry,delegate_in:delegate,fee_rate:1,txid,
    intent:1,attempted:1,answer:JSON.stringify({txid}),raw:"aa",ancestors:JSON.stringify([["e".repeat(64),"bb"]])});
  seed.close();
  const protocol=frameRecord({seq:1,kind:"controller_protocol",version:3,requires:["preparation_abort_v1"]});
  const journalFile=join(h.journal,"runner.jsonl");
  writeFileSync(journalFile,protocol+"\n"+frameRecord({seq:2,kind:"batch",batch:armed})+"\n",{mode:0o600});
  const evidence=journalEvidence(new FileControllerJournal(h.journal,"runner").entries());
  writeRecoverySnapshot(h.journal,"001-b1","11111111-1111-1111-1111-111111111111");
  const controllerFile=join(h.host.controller.dir,"controller.db"),recovered=new BatchDatabase(controllerFile);
  const recovery=recovered.beginRecovery(evidence);recovered.markSubsRestored(recovery,"001-b1");
  recovered.replay([{...armed,raw:null,ancestors:null}],recovery,evidence);recovered.markReconciled(recovery);recovered.close();
  const inventory:RecoveryInventory={version:1,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,tipHeight:core.state.height,tipHash:core.state.hash,
    orders:[{id:"o1",handle:"one@space",recipient:"51",status:"issuing"}],spaces:["@space"],
    entries:[{entry,root,space:"@space",oids:["o1"],delegate,closed:false,superseded:false,txid,conflictTxid:null,revision:0}]};
  const input=await recoveryProcess(core,inventory),before=readFileSync(journalFile);
  await assert.rejects(promisify(execFile)(process.execPath,[input.helper,input.configFile,h.file,input.inventoryFile],{timeout:20000}),
    (failure:unknown)=>{assert.match(String((failure as {stderr?:unknown}).stderr??failure),/latest journaled batch state/);return true;});
  assert.equal(Buffer.compare(readFileSync(journalFile),before),0);
  const db=new DatabaseSync(controllerFile,{readOnly:true});
  try{const row=db.prepare("select ready_at from recoveries").get() as {ready_at:number|null};assert.equal(row.ready_at,null);}finally{db.close();}
  const blocked=new BatchDatabase(controllerFile);assert.throws(()=>blocked.requireRecoveryReady(),/recovery is not ready/);blocked.close();
  assert.equal(core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
});


test("closed controller backup without a pending recovery row refuses before stale broadcast state can overwrite journaled transaction bytes",async(t)=>{
  const core=await runtimeFixture(t),h=await recoveryHost(t,core,core.config);
  const root="a".repeat(64),txid="c".repeat(64),entry="1".repeat(32),delegate=h.state.input+":0";
  core.state.conf=11;
  h.state.root=root;h.state.chainRoot=root;h.state.txid=txid;h.state.transactionId=txid;h.state.txRoot=root;
  h.state.walletIds=[txid];h.state.mined=true;
  mkdirSync(h.host.controller.dir,{recursive:true});
  const seed=new BatchDatabase(join(core.root,"seed-controller.db"));
  const frozen=seed.freeze("@space",["o1"],"digest-1",null);
  const ancestors=JSON.stringify([["e".repeat(64),"bb"]]);
  const armed=seed.patch(frozen.bid,{state:"broadcast",root,prior_root:null,entry_key:entry,delegate_in:delegate,fee_rate:1,txid,
    intent:1,attempted:1,answer:JSON.stringify({txid}),raw:"aa",ancestors});
  seed.close();
  const protocol=frameRecord({seq:1,kind:"controller_protocol",version:3,requires:["preparation_abort_v1"]});
  const journalFile=join(h.journal,"runner.jsonl");
  writeFileSync(journalFile,protocol+"\n"+frameRecord({seq:2,kind:"batch",batch:armed})+"\n",{mode:0o600});
  const controllerFile=join(h.host.controller.dir,"controller.db"),backup=new BatchDatabase(controllerFile);
  const backupFrozen=backup.freeze("@space",["o1"],"digest-1",null);
  const stale=backup.patch(backupFrozen.bid,{state:"broadcast",root,prior_root:null,entry_key:entry,delegate_in:delegate,fee_rate:1,txid,
    intent:1,attempted:1,answer:JSON.stringify({txid}),raw:null,ancestors:null});
  assert.equal(stale.bid,armed.bid);backup.close();
  const initial=new DatabaseSync(controllerFile,{readOnly:true});
  try{assert.equal((initial.prepare("select n from recoveries").all() as unknown[]).length,0);}finally{initial.close();}
  const inventory:RecoveryInventory={version:1,store:"11111111-1111-1111-1111-111111111111",sourceSequence:1,sequence:2,tipHeight:core.state.height,tipHash:core.state.hash,
    orders:[{id:"o1",handle:"one@space",recipient:"51",status:"issuing"}],spaces:["@space"],
    entries:[{entry,root,space:"@space",oids:["o1"],delegate,closed:false,superseded:false,txid,conflictTxid:null,revision:0}]};
  const input=await recoveryProcess(core,inventory),before=readFileSync(journalFile);
  await assert.rejects(promisify(execFile)(process.execPath,[input.helper,input.configFile,h.file,input.inventoryFile],{timeout:20000}),
    (failure:unknown)=>{assert.match(String((failure as {stderr?:unknown}).stderr??failure),/latest journaled batch state/);return true;});
  assert.equal(Buffer.compare(readFileSync(journalFile),before),0);
  const journaled=latest(new FileControllerJournal(h.journal,"runner").entries()).get(armed.bid);
  assert.equal(journaled?.raw,"aa");assert.equal(journaled?.ancestors,ancestors);
  assert.equal(readFileSync(journalFile,"utf8").includes('"kind":"store_reconciliation"'),false);
  const db=new DatabaseSync(controllerFile,{readOnly:true});
  try{const row=db.prepare("select raw,ancestors from batches where bid=?").get(armed.bid) as {raw:string|null;ancestors:string|null};
    assert.equal(row.raw,null);assert.equal(row.ancestors,null);}finally{db.close();}
  assert.equal(core.calls.filter(call=>/sendrawtransaction|sendtoaddress|broadcast/.test(call.method)).length,0);
});

async function recordUncertainProof(journal: FileControllerJournal, directory: string, bid: string, root: string, previous: string) {
  const input = Buffer.from("simulated proving input");
  const uncertain = await submitProof(journal, {
    async submit() { throw Error("lost reply"); },
    async job() { throw Error("unexpected poll"); },
    async receipt() { throw Error("unexpected receipt pull"); },
  }, { space: "@space", commitment: root, kind: "step", endpoint: "https://provider.invalid",
    inputDigest: createHash("sha256").update(input).digest("hex"), jobIdFormat: "input-sha256",
    billing: { bid: bid, initial: previous, previous, id: "1".repeat(16), index: 1 } },
  input, join(directory, "billing.lock"));
  assert.equal(uncertain.uncertain, true);
}

test("O202: the shipped reconcile command leaves an orphaned proof in startup quarantine", async (t) => {
  const f = fixture(t), core = await runtimeFixture(t);
  f.adapters.newDestination = Effect.succeed(recorded);
  await use(f, store => Effect.gen(function* () { yield* setup(store); yield* invoice(store); }));
  const config = { ...core.config, database: join(f.root, "restored.db"), journalDirectory: f.config.journalDirectory };
  const host = await recoveryHost(t, core, config), file = join(f.root, "runtime.json");
  writeFileSync(file, JSON.stringify(config));
  core.state.txids = [];
  const journal = new FileControllerJournal(host.journal, "runner");
  await recordUncertainProof(journal, core.root, "b1", "a".repeat(64), "c".repeat(64));
  const before = journalEvidence(journal.entries());
  const run = promisify(execFile);
  await run(process.execPath, ["src/main.ts", "restore", file], { timeout: 20000 });
  await assert.rejects(run(process.execPath, ["src/main.ts", "reconcile", file, host.file], { timeout: 20000 }),
    /store runtime failed/);
  const db = new DatabaseSync(config.database, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT restored FROM store_meta WHERE id=1").get()?.restored, 1);
  } finally { db.close(); }
  assert.deepEqual(journalEvidence(journal.entries()), before);
  assert(!core.calls.some(call => /sendrawtransaction|sendtoaddress|broadcast/.test(call.method)));
});

test("O202: offline recovery cannot clear preparation ownership or uncertain proof history", async (t) => {
  for (const mode of ["orphan", "push", "owner", "commit", "retired"] as const) {
    const core = await runtimeFixture(t), h = await recoveryHost(t, core, core.config);
    const inventory = emptyRecoveryInventory(core);
    const journal = new FileControllerJournal(h.journal, "runner");
    const root = "a".repeat(64), previous = "c".repeat(64);
    const controllerFile = join(h.host.controller.dir, "controller.db");
    mkdirSync(h.host.controller.dir, { recursive: true });
    if (mode === "owner") {
      journal.appendEvent("preparation_pending", { version: 1, bid: "b1", space: "@space",
        members: ["o1"], digest: "a".repeat(64), phase: "owned" });
    } else if (mode === "commit") {
      journal.appendEvent("commit_local_intent", { bid: "b1", space: "@space" });
    } else if (mode === "push") {
      journal.appendEvent("proof_push_intent", { version: 1, bid: "b1", space: "@space", root, proof_index: 1 });
    } else {
      const seed = new BatchDatabase(join(core.root, "seed.db"));
      const frozen = seed.freeze("@space", ["o1"], "fixture", previous);
      const committed = seed.patch(frozen.bid, { root, state: "committed_local" });
      if (mode === "retired") journal.append(committed);
      await recordUncertainProof(journal, core.root, committed.bid, root, previous);
      if (mode === "retired") {
        // Older controllers could retire a locally committed batch with a lost prover reply.
        const entry = "1".repeat(32);
        const parent = seed.patch(committed.bid, { state: "rebuilt", release_failed: '["o1"]', entry_key: entry });
        journal.append(parent);
        inventory.spaces.push("@space");
        inventory.orders.push({ id: "o1", handle: "one@space", recipient: "51", status: "converted" });
        inventory.entries.push({ entry, root, space: "@space", oids: ["o1"], delegate: null, closed: true,
          superseded: false, txid: null, conflictTxid: null, revision: 0 });
        h.state.root = h.state.chainRoot = previous;
        writeRecoverySnapshot(h.journal, "001-b1", inventory.store);
        const evidence = journalEvidence(journal.entries()), db = new BatchDatabase(controllerFile);
        const recovery = db.beginRecovery(evidence);
        db.markSubsRestored(recovery, "001-b1");
        db.replay([parent], recovery, evidence);
        db.markReconciled(recovery);
        db.close();
      }
      seed.close();
    }
    const before = journal.entries();
    const pattern = { owner: /pending owner/, commit: /commitment outcome/, push: /no corresponding local batch/,
      orphan: /no corresponding batch or operation/, retired: /prover submission or receipt uncertain/ }[mode];
    await assert.rejects(runControllerRecovery(h.file, core.config, inventory), pattern);
    assert.deepEqual(journal.entries(), before);
    const db = new BatchDatabase(controllerFile);
    try {
      if (mode === "retired") assert.equal(db.pendingRecovery()?.ready_at, null);
    } finally { db.close(); }
    assert.equal(core.calls.some(call => /send|sign|fund|import|createwallet|getnewaddress/.test(call.method)), false);
  }
});

test("O205: interrupted native placement preserves exact data, reestablishes the stop fence and rotates the credential", async (t) => {
  const { existsSync, readdirSync, statSync, renameSync } = await import("node:fs");
  const { randomUUID } = await import("node:crypto");
  const { prepareConfig } = await import("../../../deploy/native/subs-start.ts");
  const core = await runtimeFixture(t), h = await recoveryHost(t, core, core.config);
  const inventory = emptyRecoveryInventory(core);
  const { helper, configFile, inventoryFile } = await recoveryProcess(core, inventory);
  frozenBatchFixture(core, h.journal);
  const name = "001-b1", source = join(h.journal, "snapshots", name), data = h.host.subs.data_dir;
  const trace = join(core.root, "fence-log"), tokenFile = join(core.root, "registry-token");
  const writeToken = () => writeFileSync(tokenFile, randomUUID(), { mode: 0o600 });
  const prepare = (dir: string) => {
    writeFileSync(join(dir, "writer.lock"), "", { mode: 0o600 });
    prepareConfig(configFile, dir, core.root);
  };
  writeRecoverySnapshot(h.journal, name, inventory.store);
  writeToken();
  prepare(join(source, "subs"));
  const manifest = join(source, "manifest.json"), snapshot = JSON.parse(readFileSync(manifest, "utf8"));
  for (const file of ["config.db", "writer.lock"]) {
    snapshot.files["subs/" + file] = createHash("sha256").update(readFileSync(join(source, "subs", file))).digest("hex");
  }
  writeFileSync(manifest, JSON.stringify(snapshot));
  writeToken();
  const url = h.host.subs.url;
  h.host.subs.url = "http://127.0.0.1:" + core.config.listen.operator;
  const log = (op: string) => [process.execPath, "-e",
    'require("node:fs").appendFileSync(process.argv[1],process.argv[2])', trace, op];
  h.host.subs.stop_command = log("stop ");
  // A lost start reply after a real config write must leave the recorded
  // snapshot usable, although the bytes now include the rotated credential.
  h.host.subs.start_command = [process.execPath, "--input-type=module", "-e", `
    import { prepareConfig } from ${JSON.stringify(new URL("../../../deploy/native/subs-start.ts", import.meta.url).href)};
    import { appendFileSync } from "node:fs";
    prepareConfig(process.argv[1], process.argv[2], process.argv[3]);
    appendFileSync(process.argv[4], "start ");
    process.exit(17);
  `, configFile, data, core.root, trace];
  const run = () => runControllerRecovery(h.file, core.config, inventory);
  const crash = async (phase: string) => {
    await assert.rejects(promisify(execFile)(process.execPath, [helper, configFile, h.file, inventoryFile, phase],
      { timeout: 20_000 }), { signal: "SIGKILL" });
  };
  const pending = () => {
    const db = new BatchDatabase(join(h.host.controller.dir, "controller.db"));
    try { return db.pendingRecovery(); } finally { db.close(); }
  };
  writeFileSync(h.file, JSON.stringify(h.host));
  mkdirSync(data, { mode: 0o700 });
  prepare(data);
  const before = readFileSync(join(data, "config.db"));
  await assert.rejects(run(), /directory is not empty/);
  assert.deepEqual(readFileSync(join(data, "config.db")), before);
  assert.equal(existsSync(trace), false);
  renameSync(data, data + ".prestarted");
  mkdirSync(data, { mode: 0o700 });
  await crash("before-rename");
  assert.deepEqual(readdirSync(data), []);
  await crash("before-marker");
  assert.equal(pending()?.subs_at, null);
  const inode = statSync(join(data, "state")).ino;
  assert.deepEqual(readFileSync(join(data, "config.db")), readFileSync(join(source, "subs/config.db")));
  await crash("after-marker");
  assert.equal(pending()?.snapshot, name);
  assert.ok(pending()?.subs_at);
  assert.equal(statSync(join(data, "state")).ino, inode);
  renameSync(data, data + ".placed");
  await assert.rejects(run(), /restored subs data directory is missing/);
  renameSync(data + ".placed", data);
  const local = new DatabaseSync(join(h.host.controller.dir, "controller.db"));
  try {
    local.exec("update recoveries set snapshot=null");
    await assert.rejects(run(), /inconsistent native snapshot placement marker/);
    local.prepare("update recoveries set snapshot=?").run(name);
  } finally { local.close(); }
  for (let i = 0; i < 2; ++i) {
    writeToken();
    await assert.rejects(run(), { code: 17 });
    assert.equal(statSync(join(data, "state")).ino, inode);
    const db = new DatabaseSync(join(data, "config.db"), { readOnly: true });
    try {
      const rows = Object.fromEntries(db.prepare("select key,value from config").all().map(r => [r.key, r.value]));
      assert.equal(rows.registry_auth_token, readFileSync(tokenFile, "utf8"));
      assert.equal(rows.registry_auto_sync, "0");
      assert.equal(Object.keys(rows).some(k => /^(prover_|job:)/.test(k)), false);
    } finally { db.close(); }
  }
  assert.equal(readFileSync(trace, "utf8"), "stop stop stop stop start stop start ");
  h.host.subs.url = url;
  writeFileSync(h.file, JSON.stringify(h.host));
  await run();
  assert.equal(pending(), undefined);
  assert.equal(core.calls.some(c => /send|sign|fund|import|createwallet|getnewaddress/.test(c.method)), false);
});

async function assertPredecessorPreserved(t: TestContext, state: "committed_local" | "proved" | "checkpointed", unarmed: boolean) {
  const x = await interruptedAttemptFixture(t);
  x.h.state.walletIds = [x.txid];
  x.h.state.mempool = [x.txid];
  const path = join(x.h.host.controller.dir, "controller.db");
  const journal = new FileControllerJournal(x.h.journal, "runner");
  const db = new BatchDatabase(path);
  try {
    const prior = db.patch(x.batch.bid, { state: "final", mined_height: 1, txid: x.txid, raw: "aa", ancestors: "[]" });
    journal.append(prior);
    const next = db.freeze(prior.space, ["o2"], "digest-2", prior.root);
    journal.append(next);
    journal.append(db.patch(next.bid, { state, root: "f".repeat(64), entry_key: state === "checkpointed" ? "2".repeat(32) : null }));
  } finally { db.close(); }
  x.inventory.orders.push({ id: "o2", handle: "two@space", recipient: "52", status: "converted" });
  if (unarmed) x.inventory.entries.push({
    entry: "2".repeat(32), root: "f".repeat(64), space: "@space", oids: ["o2"], delegate: null,
    closed: false, superseded: false, txid: null, conflictTxid: null, revision: 0,
  });
  const before = readFileSync(x.journalFile);
  await assert.rejects(runControllerRecovery(x.h.file, x.core.config, x.inventory),
    unarmed ? /missing local tree/ : /controller batch has no bound store entry/);
  const reopened = new BatchDatabase(path);
  try { assert.deepEqual(reopened.batches().map(b => b.state), ["final", state]); }
  finally { reopened.close(); }
  assert.deepEqual(readFileSync(x.journalFile), before);
  assert.equal(x.core.calls.some(c => /getrawmempool|gettxspendingprevout|walletlisttransactions|send|sign|fund/.test(c.method)), false);
}

test("O207: a later unbound commitment cannot regress a final batch before refusing recovery", async (t) => {
  for (const state of ["committed_local", "proved", "checkpointed"] as const)
    await assertPredecessorPreserved(t, state, false);
});

test("O208: an unarmed entry missing its native tree cannot regress an earlier final batch", async (t) => {
  await assertPredecessorPreserved(t, "checkpointed", true);
});

import { script as memberScript } from "./application-fixture.ts";
import { statement as validatePrepared } from "../../src/application/reconciliation-records.ts";
import { successorDigest } from "../../src/controller/rebuild-records.ts";
import { preparedHistory, preparedPipeline, excludePreparedSpend, snapshotCommitment } from "../../src/runtime/prepared-recovery.ts";
import type { ControllerEvent } from "../../src/controller/journal.ts";
import type { Batch } from "../../src/controller/records.ts";

function preparedFixture(state: "proved" | "checkpointed" = "checkpointed", entryKey: string | null = null) {
  const root = "2".repeat(64), space = "@space", tipHash = "a".repeat(64);
  const orders = (["converted","cancelled"] as const).map((status, i) => ({
    id:"o"+(i+1), handle:"item"+i+space, recipient:memberScript, status }));
  const digest = successorDigest(orders.map(o => ({oid:o.id, name:o.handle, recipient_spk:o.recipient, status:o.status})));
  const input:RecoveryInventory = { version:1, store:"store", sourceSequence:30, sequence:31, tipHash, tipHeight:500,
    spaces:[space], orders, entries:[], closures:[], pending:[], preparedBlocked:false, openIncidents:[], restoredDeliveries:[] };
  const b:Batch = { bid:"b2", space, root, digest, state, members:["o1","o2"], entry_key:entryKey, prior_root:null,
    attempted:0, intent:0, recovery_paused:0, txid:null, delegate_in:null, fee_rate:null, raw:null, ancestors:null,
    supersedes:null, release_failed:null, mined_height:null, answer:null };
  const binding = { version:1, space, bid:b.bid, digest, members:b.members };
  const batch = (phase:string) => ({kind:"batch",batch:{...b,state:phase,entry_key:phase==="checkpointed"?entryKey:null,
    root:phase==="frozen"||phase==="staged"?null:root}});
  const clear = {kind:"preparation_effect",...binding,operation:"pending_clear",labels:[]};
  const history = [batch("frozen"), { kind:"preparation_pending", ...binding, phase:"owned" },
    {...clear,phase:"intent",acknowledged:null}, {...clear,phase:"confirmed",acknowledged:true},
    {kind:"preparation_pending",...binding,phase:"cleared"}, batch("staged"),
    {kind:"commit_local_intent",bid:b.bid,space}, batch("committed_local"),batch("proved"),
    ...(state==="checkpointed"?[batch(state)]:[])].map((event,i)=>({...event,seq:i+1})) as ControllerEvent[];
  const snapshot = {name:"123-remote",store:27,controller:9,digest:"7".repeat(64)};
  function observe() {
    const prepared = { ...preparedHistory(b,input,history,snapshot), index:b.prior_root?1:0 };
    const statement: RecoveryStatement = {version:2,prepared,closures:structuredClone(input.closures!),store:input.store,
      sourceSequence:30,sequence:31,tipHeight:500,tipHash,entries:[],spaces:[{space,subsRoot:root,
        chainRoot:b.prior_root,subsTxid:null,ahead:null}]};
    return statement;
  }
  function validate(s: RecoveryStatement = observe()) {
    return validatePrepared({statement:s,proofHash:proofHash(s),position:history.length+1},input);
  }
  return { input,b,history,snapshot,observe,validate };
}

test("O209: exact snapshot before checkpoint or key publication binds the original unsent batch", () => {
  for (const state of ["proved","checkpointed"] as const) for (const key of state==="proved"?[null]:[null,"5".repeat(32)]) {
    const f = preparedFixture(state,key), before = structuredClone(f.history);
    const proof = f.validate().statement;
    assert(proof.version === 2);
    assert.equal(proof.prepared.entryKey,key);
    assert.equal(proof.prepared.state,state);
    assert.deepEqual(proof.entries,[]);
    assert.equal(proof.spaces[0]!.ahead,null);
    assert.deepEqual(f.history,before);
    assert.equal(proof.prepared.prefix.sha256,journalEvidence(f.history).sha256);
    assert.equal(proof.prepared.snapshot.controller,9);
    f.history.push({kind:"store_reconciliation",seq:f.history.length+1,statement:JSON.parse(JSON.stringify(proof)),proofHash:proofHash(proof)});
    assert.equal(f.validate().position,f.history.length+1);
  }
});

test("O210: conflicting closures, older snapshots, historical sends and false member bindings veto preparation", () => {
  const key = "5".repeat(32);
  assert.throws(()=>preparedFixture("proved",key).validate());
  for (const change of [{intent:1},{attempted:1},{state:"issuing"},{entry_key:key},{recovery_paused:1},
    {delegate_in:"1".repeat(64)+":0"},{raw:"00"},{ancestors:"[]"},{fee_rate:1},{answer:"uncertain"},
    {release_failed:"[]"},{txid:"4".repeat(64)},{digest:"3".repeat(64)},{root:"7".repeat(64)}]) {
    const f=preparedFixture("checkpointed",key);
    Object.assign(f.history[7]!.batch as object, change);
    assert.throws(()=>f.validate());
  }
  for(const kind of ["preparation_abort","entry_rollback_intent","recovery_attach_txid","delivery","proof_push_intent"]) {
    const f=preparedFixture();
    f.history.push({kind,bid:f.b.bid,seq:f.history.length+1});
    assert.throws(()=>f.validate());
  }
  for (const controller of [0,7,8,11]) {
    const f=preparedFixture(); f.snapshot.controller=controller; assert.throws(()=>f.validate());
  }
  for(const status of ["requested","quoted","refund_due","issuing","ready","fulfilled"]) {
    const f=preparedFixture(), s=f.observe(); f.input.orders[0]!.status=status;
    assert.throws(()=>f.validate(s));
  }
  for(const change of [{digest:"9".repeat(64)}, {oids:["o1","o1"]}, {index:1}, {state:"committed_local"},
    {entryKey:"invalid"},{prefix:{sequence:4,sha256:"0".repeat(64)}}]) {
    const f=preparedFixture(), s=f.observe();Object.assign(s.prepared,change);
    assert.throws(()=>f.validate(s));
  }
  for(const change of [{chainRoot:"2".repeat(64)},{ahead:key},{subsTxid:"7".repeat(64)},{subsRoot:null}]) {
    const f=preparedFixture(), s=f.observe();Object.assign(s.spaces[0]!,change);
    assert.throws(()=>f.validate(s));
  }
  for (const entry of [key, "3".repeat(32)]) {
    const f=preparedFixture("checkpointed",key), s=f.observe();
    const binding={entry,root:f.b.root!,space:f.b.space,oids:[...f.b.members]};
    f.input.closures!.push(binding);
    assert.throws(()=>f.validate(s));
    s.closures.push(binding);
    assert.throws(()=>f.validate(s));
    assert.throws(()=>f.validate());
    f.input.closures=[];
    for(const closed of [false,true]) for(const superseded of [false,true]) {
      f.input.entries=[{...binding,closed,superseded,revision:0,delegate:null,txid:null,conflictTxid:null}];
      assert.throws(()=>f.validate());
    }
  }
  const f=preparedFixture(), s=f.observe();
  f.input.orders[0]!.handle="other@space";
  assert.throws(()=>f.validate(s));
});

test("O211: the prepared root must be absent from the chain, wallet and mempool with a live unspent delegate", async () => {
  const {input,observe}=preparedFixture(), p=observe().prepared, id="6".repeat(64);
  const pipe = { has_pending:true, staged_count:0, commitment_idx:0, root:p.root, txid:null,
    pending_proofs:0, proving_job_active:false, prover_configured:false, proof_index:null, proof_total:null,
    steps:{local:"complete",proving:"skipped",broadcast:"pending",confirmed:"pending",finalized:"pending",published:"pending"} };
  preparedPipeline(p,pipe);
  for(const change of [{txid:id},{pending_proofs:1},{has_pending:false},{proving_job_active:true},{prover_configured:true},
    {commitment_idx:1},{proof_index:1},{steps:{...pipe.steps,proving:"pending"}}]) {
    assert.throws(()=>preparedPipeline(p,{...pipe,...change}));
  }
  for (const defect of ["none","churn","wallet","mempool","mempool_outage","mempool_malformed","mempool_blockhash","chain","delegate","outage","stale","malformed","spent","missing","null","numeric","string"]) {
    const rpc={call(method:string,...args:unknown[]){
      if(method==="getcommitment")return defect==="chain"&&args.length===2?{state_root:p.root}:null;
      if(method==="getdelegation")return "num";
      if(method==="getnum")return defect==="missing" ? {txid:id,n:0} : {
        txid:id,n:0,spent:defect==="null"?null:defect==="numeric"?0:defect==="string"?"false":defect==="spent"
      };
      if(method==="gettxspendingprevout"){
        assert.deepEqual(args,[ [{txid:id,vout:0}], {mempool_only:true} ]);
        if(defect==="mempool_outage")throw Error("unavailable");
        if(defect==="mempool_malformed")return [];
        if(defect==="mempool_blockhash")return [{txid:id,vout:0,blockhash:input.tipHash}];
        return [{txid:id,vout:0,...(defect==="mempool"?{spendingtxid:"7".repeat(64)}:{})}];
      }
      if(method==="gettxout")return defect==="delegate"?null:{bestblock:defect==="stale"?id:input.tipHash};
      if(method==="getblockchaininfo")return {bestblockhash:input.tipHash};
      if(method==="getrawtransaction"){
        if(defect==="outage")throw Error("unavailable");
        return {txid:id,vin:[{txid:"2".repeat(64),vout:1}],vout:[{scriptPubKey:{hex:"6a5220"+id}},{scriptPubKey:{
          hex:defect==="wallet"?"6a5220"+p.root:defect==="malformed"?"bad":"00"}}]};
      }
      throw Error("unexpected call");
    }};
    const check=excludePreparedSpend(p,rpc,rpc,new Set(defect==="mempool"||defect==="churn"?[]:[id]), {
      transactions:ids => Effect.sync(() => ids.map(id => rpc.call("getrawtransaction",id,true))) });
    if(defect==="none"||defect==="churn")await check;else await assert.rejects(check,/unavailable|evidence|invalid/,defect);
  }
});

test("O209: the snapshot itself holds the exact initial native commitment even when no receipt is needed", (t) => {
  const {input,observe} = preparedFixture(), p = observe().prepared;
  const {root} = fixture(t), dir = join(root,p.space);
  mkdirSync(dir);
  assert.throws(()=>snapshotCommitment(root,p,input));
  const db = new DatabaseSync(join(dir,"subs.db"));
  try {
    db.exec("create table commitments(idx,root,prev_root,commit_txid); create table handles(name,script_pubkey,commitment_idx,commitment_root,parked)");
    db.prepare("insert into commitments values(0,?,null,null)").run(p.root);
    for (const order of input.orders)
      db.prepare("insert into handles values(?,?,0,?,0)").run(order.handle.split("@")[0]!,Buffer.from(order.recipient,"hex"),p.root);
    snapshotCommitment(root,p,input);
    for (const sql of ["update commitments set idx=1","update commitments set commit_txid='sent'",
        "update commitments set prev_root='other'","update commitments set root='different'",
        "update handles set parked=1","update handles set commitment_idx=1","update handles set script_pubkey=x'00'",
        "insert into handles select 'stray',script_pubkey,0,commitment_root,0 from handles limit 1","delete from handles"]) {
      db.exec("begin;"+sql+";commit");
      assert.throws(()=>snapshotCommitment(root,p,input), /incomplete/, sql);
      db.exec("delete from commitments;delete from handles");
      db.prepare("insert into commitments values(0,?,null,null)").run(p.root);
      for(const order of input.orders) db.prepare("insert into handles values(?,?,0,?,0)")
        .run(order.handle.split("@")[0]!,Buffer.from(order.recipient,"hex"),p.root);
    }
  } finally { db.close(); }
});

import { completeInventory as recoveryInventory } from "../../src/application/reconciliation-records.ts";
import type { State as RecoveryState } from "../../src/application/records.ts";

test("O213: a standalone closure needs its exact retired predecessor and cannot close the pending key", () => {
  const f = preparedFixture(), id="a".repeat(32), root="8".repeat(64);
  const value = recoveryInventory({ recovery:{version:1,required:true,sourceSequence:1}, settings:{tip:500},
    orders:f.input.orders.map(o=>({...o,grants:[]})), refundSends:[], closures:[{version:1,id,root,oids:["o1"]}], listings:[{space:"space"}],
    pending:[], entries:[], arms:[], commitments:[], supersessions:[], incidents:[], fulfillments:[], certificates:[] } as unknown as RecoveryState, "store",31,f.input.tipHash);
  assert.deepEqual(value.closures,[{entry:id,root,space:f.b.space,oids:["o1"]}]);
  f.input.closures=value.closures!;
  assert.throws(()=>f.validate());
  const old={...f.b,bid:"b1",state:"rebuilt",members:["o1"],entry_key:id,root};
  f.history.unshift({kind:"batch",seq:1,batch:old});
  f.history.forEach((row,i)=>Object.assign(row,{seq:i+1}));
  f.snapshot.controller++;
  const s=f.validate().statement;
  assert.equal(s.version,2);
  Object.assign(old,{state:"rebuilding"}); assert.throws(()=>f.validate());
  Object.assign(old,{state:"rebuilt",root:f.b.root}); assert.throws(()=>f.validate());
  Object.assign(old,{root:null,entry_key:null}); assert.throws(()=>f.validate());
  f.input.closures=[]; f.validate();
  Object.assign(old,{intent:1}); assert.throws(()=>f.validate());
});

test("O213: a disjoint final predecessor must be covered and completely delivered before prepared recovery", () => {
  const f = preparedFixture();
  const entry = "6".repeat(32), root = "7".repeat(64), txid = "8".repeat(64), delegate = "9".repeat(64)+":0";
  f.b.prior_root = root;
  for (const event of f.history) if (event.kind === "batch") Object.assign(event.batch as object,{prior_root:root});
  const old = {...f.b,bid:"b1",state:"final",members:["o3"],entry_key:entry,root,prior_root:null,
    txid,delegate_in:delegate,attempted:1,intent:1,mined_height:300};
  f.history.unshift({kind:"batch",seq:1,batch:old});
  f.history.forEach((row,i)=>Object.assign(row,{seq:i+1}));
  f.snapshot.controller++;
  const order = {id:"o3",handle:"earlier@space",recipient:memberScript,status:"fulfilled",grants:[]};
  const observation = {txid,tipHeight:500,tipHash:f.input.tipHash,minedHeight:300,rootHeight:300,anchorHeight:460};
  const state = {recovery:{version:1,required:true,sourceSequence:30},settings:{tip:500},pending:[],
    orders:[...f.input.orders.map(o=>({...o,grants:[]})),order], closures:[], listings:[{space:"space"}],
    entries:[{id:entry,root,bindings:[order]}],arms:[{id:entry,delegate}],commitments:[{entry,revision:1,observation}],
    certificates:[],incidents:[],fulfillments:[{entry,oid:"o3"}],supersessions:[],refundSends:[]} as unknown as RecoveryState;
  const read = () => Object.assign(f.input, recoveryInventory(state,"store",31,f.input.tipHash));
  read();
  const s = f.observe();
  s.entries.push({entry,root,space:f.b.space,oids:["o3"],delegate,mode:"observed",walletTxid:txid,observation});
  f.validate(s);
  order.status="issuing"; read(); assert.throws(()=>f.validate(s));
  order.status="fulfilled"; state.fulfillments=[]; read(); assert.throws(()=>f.validate(s));
  state.fulfillments=[{oid:"o3",entry} as RecoveryState["fulfillments"][number]];
  state.incidents=[{oid:"o3",resolution:null} as RecoveryState["incidents"][number]];
  read(); assert.throws(()=>f.validate(s));
  state.incidents=[]; read(); f.validate(s);
  observation.anchorHeight=410; assert.throws(()=>f.validate(s));
  observation.anchorHeight=460; order.handle="item0@space"; read(); assert.throws(()=>f.validate(s));
});

test("O215: controller and store both require a complete incident inventory without affected members", () => {
  const f = preparedFixture(), proof = f.observe();
  const before = structuredClone(f.history);
  for (const id of ["o3","o4"]) f.input.orders.push({ ...f.input.orders[0]!, id, handle:id+"@space" });
  f.input.openIncidents = ["o3"];
  f.validate();
  delete f.input.openIncidents;
  for (const ids of [undefined, ["o1"], ["o2"], ["o5"], ["o3", "o3"], ["o4", "o3"]]) {
    if (ids) f.input.openIncidents = ids;
    assert.throws(() => f.observe(), /incident/);
    assert.throws(() => f.validate(proof), /incident/);
  }
  assert.deepEqual(f.history, before);
});

test("O217: replacement independently verifies later relay roots and current anchor coverage",async (t)=>{
  const core = await runtimeFixture(t);
  core.state.height = 300;
  core.state.conf = 211;
  const h = await recoveryHost(t,core,core.config);
  const root = "a".repeat(64), txid = "c".repeat(64), later = "2".repeat(64), entry = "1".repeat(32);
  h.state.root = h.state.chainRoot = h.state.txRoot = root;
  h.state.txid = txid;
  h.state.walletIds = [txid];
  const statement:RecoveryStatement = {version:1,store:"delivery",sourceSequence:1,sequence:2,tipHeight:300,tipHash:core.state.hash,
    entries:[{entry,root,space:"@space",oids:["o1"],delegate:"d".repeat(64)+":0",mode:"observed",walletTxid:txid,
      observation:{txid,tipHeight:300,tipHash:core.state.hash,minedHeight:90,rootHeight:90,anchorHeight:300}}],
    spaces:[{space:"@space",subsRoot:root,chainRoot:root,subsTxid:txid,ahead:null}]};
  const receipt = {statement,position:1,proofHash:proofHash(statement)};
  const verify = controllerRecovery(core.config,h.file).verify;
  const member = {oid:"o1",batchHeight:90,relayHeight:140,relayRoot:later,digest:"d".repeat(64)};
  const check = () => Effect.runPromise(verify(receipt,[{entry,members:[member]}]));
  const respond=core.state.mutate!;
  let retries=0, height=140, relay:string|null=later, anchor=300;
  core.state.mutate=call=>{
    if (call.method==="getrootanchors") {
      if (++retries===1) return {code:-1,message:"Could not read anchors file"};
      return {result:[{block:{height:anchor}}]};
    }
    if (call.method==="getcommitment" && call.params[1]===later)
      return {result:relay===null ? null : {state_root:relay,block_height:height}};
    return respond(call);
  };
  await check();
  assert.equal(retries,2);
  relay=null; await assert.rejects(check());
  relay=root; await assert.rejects(check());
  relay=later; height=139; await assert.rejects(check());
  height=140; anchor=299; await assert.rejects(check());
  assert(!core.calls.some(c=>/send|sign|fund|import|createwallet|getnewaddress/.test(c.method)));
});

test("O219: interrupted controller work retains the installation fence until the native promise settles", async (t) => {
  const { ownConfiguredInstallation, ownInstallationExclusive } = await import("../../src/runtime/installation-fence.ts");
  for (const phase of ["run", "verify"] as const) {
    const core = await runtimeFixture(t), h = await recoveryHost(t, core, core.config);
    const lock = join(core.root, "maintenance.lock");
    writeFileSync(lock, "", {mode:0o600});
    const bridge = controllerRecovery(core.config, h.file);
    const input = emptyRecoveryInventory(core);
    const statement = { ...input, entries:[], spaces:[] };
    const receipt = {statement, position:1, proofHash:proofHash(statement)};
    h.state.holdWallet = true;
    const abort = new AbortController();
    const action = Effect.scoped(Effect.gen(function*() {
      yield* ownConfiguredInstallation(lock, "recovery");
      if (phase === "run") yield* bridge.run(input);
      else yield* bridge.verify(receipt);
    }));
    let done = false;
    const pending = Effect.runPromiseExit(action, {signal:abort.signal}).finally(() => { done = true; });
    try {
      await until(async () => assert(h.state.walletWaiting && !done));
      abort.abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.throws(() => ownInstallationExclusive(lock)(), /ownership|maintenance/, phase);
      assert(!done);
    } finally {
      h.state.releaseWallet?.();
      const exit = await pending;
      assert.equal(exit._tag, "Failure");
    }
    ownInstallationExclusive(lock)();
  }
});

test("O219: the offline CLI reports interruption and a fresh invocation can reconcile", async (t) => {
  const f = fixture(t), core = await runtimeFixture(t);
  f.adapters.newDestination = Effect.succeed(recorded);
  await use(f, store => Effect.gen(function* () { yield* setup(store); yield* invoice(store); }));
  const config = { ...core.config, database: join(f.root, "restored.db"), journalDirectory: f.config.journalDirectory };
  const host = await recoveryHost(t, core, config), file = join(f.root, "runtime.json");
  writeFileSync(file, JSON.stringify(config));
  core.state.txids = [];
  const cli = (args: string[]) => promisify(execFile)(process.execPath, ["src/main.ts", ...args], { timeout: 20_000 });
  await cli(["restore", file]);
  const args = ["reconcile", file, host.file];
  host.state.holdWallet = true;
  const child = spawn(process.execPath, ["src/main.ts", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", diagnostic = "";
  child.stdout.on("data", data => { output += String(data); });
  child.stderr.on("data", data => { diagnostic += String(data); });
  const closed = once(child, "close");
  try {
    await until(async () => assert(host.state.walletWaiting && child.exitCode === null));
    assert(child.kill("SIGTERM"));
    host.state.holdWallet = false;
    host.state.releaseWallet?.();
    assert.deepEqual(await closed, [1, null]);
    assert.equal(output, "");
    assert.match(diagnostic, /recovery interrupted/);
  } finally {
    host.state.releaseWallet?.();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  const result = JSON.parse((await cli(args)).stdout);
  assert(result.ready && result.sales_paused && result.acknowledged);
});

import { proofReadback as readProofState } from "../../src/controller/prover-http.ts";

test("O222: the pending step and fold require matching receipt columns at the native head in the live WAL", (t) => {
  const { root } = fixture(t), space = "@space", dir = join(root, space);
  mkdirSync(dir);
  const db = new DatabaseSync(join(dir,"subs.db"));
  t.after(() => db.close());
  db.exec("pragma journal_mode=wal; pragma wal_autocheckpoint=0; " +
    "create table commitments(id,idx,root,prev_root,commit_txid,step_receipt_id,aggregate_receipt_id); " +
    "create table receipts(id,kind,data)");
  const endpoint = "https://provider.invalid", commitment = "2".repeat(64), previous = "1".repeat(64);
  const read = readProofState({endpoint,token_file:"/unused",auth:"bearer",jobIdFormat:"input-sha256",verifier:"/unused"},root);
  const step = {endpoint,space,commitment,kind:"step" as const,inputDigest:"4".repeat(64),
    billing:{bid:"b2",id:"0200000000000000",index:2,previous,initial:previous}};
  const fold = {...step,kind:"fold" as const};
  db.prepare("insert into commitments values(2,2,?,?,null,null,null)").run(commitment,previous);
  assert(read.pending!(step));
  assert(!read.pending!(fold));
  const bytes = Buffer.from("saved step");
  db.prepare("insert into receipts values(1,'step',?)").run(bytes);
  db.exec("update commitments set step_receipt_id=1");
  assert(!read.pending!(step));
  assert(read.pending!(fold) && read.applied(step,bytes));
  db.exec("insert into commitments values(7,2,'another','previous',null,null,null)");
  assert(!read.pending!(fold) && !read.applied(step,bytes));
  db.exec("delete from commitments where id=7");
  assert(!read.pending!({...fold,billing:{...fold.billing,id:"0300000000000000"}}));
  assert(!read.pending!({...fold,billing:{...fold.billing,index:1}}));
  assert(!read.pending!({...fold,commitment:previous}));
  db.exec("update receipts set data=x'01'");
  assert(!read.applied(step,bytes));
  db.exec("update commitments set aggregate_receipt_id=2");
  assert(!read.pending!(step) && !read.pending!(fold));
  db.exec("update commitments set aggregate_receipt_id=null,commit_txid='sent'");
  assert(!read.pending!(fold));
  db.exec("update commitments set commit_txid=null;insert into commitments values(3,3,null,null,null,null,null)");
  assert(!read.pending!(fold));
});

test("O223: the store rejects mismatched proof snapshot fields and a pending proof disguised as a completed preparation", () => {
  const f = preparedFixture("proved");
  f.b.prior_root = "1".repeat(64);
  f.b.state = "committed_local";
  f.history.pop();
  for (const e of f.history) if (e.kind === "batch") Object.assign(e.batch!,{prior_root:f.b.prior_root});
  const inputDigest = "a".repeat(64);
  f.snapshot.name = "123-prove-"+inputDigest;
  f.snapshot.controller = f.history.length;
  const s = f.observe();
  s.version = 3;
  const p = s.prepared;
  p.proving = {kind:"step",operation:"3".repeat(64),inputDigest,jobId:inputDigest,nativeId:"0200000000000000",
    stepDigest:null,receiptDigest:null};
  f.validate(s);
  const raw = {has_pending:true,root:p.root,commitment_idx:1,txid:null,staged_count:0,prover_configured:false,
    proof_index:1,proof_total:1,pending_proofs:1,proving_job_active:false,
    steps:{local:"complete",proving:"in_progress",broadcast:"pending",confirmed:"pending",finalized:"pending",published:"pending"}};
  preparedPipeline(p,raw);
  for (const mismatch of [{proof_index:2},{proving_job_active:true},{prover_configured:true},
    {pending_proofs:0},{steps:{...raw.steps,proving:"complete"}}]) assert.throws(()=>preparedPipeline(p,{...raw,...mismatch}));
  assert.throws(()=>f.validate({...s,version:2}));
  for (const change of [{proving:undefined},{state:"proved"},{entryKey:"8".repeat(32)},{priorRoot:null},{index:0},
    {snapshot:{...p.snapshot,name:"123-checkpoint"}},{snapshot:{...p.snapshot,controller:20}}]) {
    const test = structuredClone(s);
    Object.assign(test.prepared,change);
    assert.throws(()=>f.validate(test));
  }
  for (const change of [{nativeId:"1"},{operation:null},{inputDigest:"8".repeat(64)},{jobId:"8".repeat(64)},
    {jobId:null,receiptDigest:"1".repeat(64)},{kind:"fold",stepDigest:"4".repeat(64)},{stepDigest:inputDigest},
    {extra:true}]) {
    const test = structuredClone(s);
    Object.assign(test.prepared.proving!,change);
    assert.throws(()=>f.validate(test));
  }
});

import { BitcoinRpc as ScanRpc } from "../../src/bitcoin/rpc.ts";
import { rpcFixture as scanFixture } from "./core-fixture.ts";

test("O211: targeted delegate mempool check and bounded operator-wallet scan exclude prepared spends", async (t) => {
  const f = preparedFixture(), p = f.observe().prepared, tip = f.input.tipHash;
  const ids = Array.from({length: 81}, (_, i) => (i+1).toString(16).padStart(64,"0"));
  const wallet = new Set(ids), delegate = "e".repeat(64);
  let defect = "", final = 0, mempoolChecks = 0;
  const peer = { call(method:string,...args:unknown[]) {
    if (method === "getcommitment") return null;
    if (method === "getdelegation") return "fixture";
    if (method === "getnum") return {txid:delegate,n:0,spent:false};
    if (method === "gettxspendingprevout") {
      mempoolChecks++;
      assert.deepEqual(args, [[{ txid: delegate, vout: 0 }], { mempool_only: true }]);
      return [{ txid: delegate, vout: 0, ...(defect === "mempool_spend" ? { spendingtxid: ids[0] } : {}) }];
    }
    if (method === "gettxout") { final++; return {bestblock:tip}; }
    if (method === "getblockchaininfo") return {bestblockhash:tip};
    throw Error("unexpected single RPC " + method);
  }};
  const http = await scanFixture(t,call => {
    assert.equal(call.method,"getrawtransaction");
    assert.equal(call.params[1],true);
    const id = call.params[0], last = id === ids.at(-1);
    if (defect === "missing" && last) return {code:-5};
    return {result:{ txid:defect === "identity" && last ? ids[0] : id,
      vin:id === ids[0] ? [{coinbase:"0100"}] : [{txid:defect === "spend" && last ? delegate : tip,vout:0}],
      vout:[{scriptPubKey:{hex: defect === "commit" && last ? "6a5220"+p.root : "51"}}] }};
  });
  const read = (maximumBytes?: number) => excludePreparedSpend(p,peer,peer,wallet,
    new ScanRpc({...http.config,...(maximumBytes && {maximumBytes})}));
  for (let pass=0; pass<2; ++pass) {
    const first = http.calls.length;
    await read();
    assert.deepEqual(http.calls.slice(first).map(c=>c.params[0]),ids);
    assert.deepEqual(http.batches.slice(-3),[32,32,17]);
    assert.equal(final,pass+1);
    assert.equal(mempoolChecks,pass+1);
  }
  for (defect of ["mempool_spend","missing","identity","spend","commit"]) await assert.rejects(read());
  defect="";
  assert.equal(final,2);
  const reversed = http.batch.transform;
  http.batch.transform = rows => [rows[0],...rows.slice(0,-1)];
  await assert.rejects(read(),/protocol/);
  http.batch.transform = reversed;
  // Deliberately make whole groups too large, then a single item.
  const attempts = http.batches.length;
  await read(3000);
  assert.equal(final,3);
  assert(http.batches.length-attempts>3);
  await assert.rejects(read(100),/protocol/);
  assert.equal(final,3);
  assert(http.authentication.every(Boolean));
});
