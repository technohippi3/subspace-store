import {test} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {Effect} from "effect";
import {SalesStore} from "../../src/application/store.ts";
import {restoreApplication} from "../../src/application/recovery.ts";
import {fixture,setup,invoice,use} from "./application-fixture.ts";
import {certificateFixture} from "./certificate-fixture.ts";
import {recovered} from "./recovery-fixture.ts";
import {controllerFixture} from "./reconciliation-fixture.ts";

const run=<A,E>(value:Effect.Effect<A,E,import("effect").Scope.Scope>)=>Effect.runPromise(Effect.scoped(value));
test("O88: complete known recovery histories permit paused startup without another arm, certificate or financial effect",async(t)=>{
  const f=certificateFixture(t);await use(f,store=>f.prepare(store));
  const config={...f.config,database:join(f.root,"restored.db")};await run(restoreApplication(config));
  const c=controllerFixture(),before=await recovered(config),draws=f.node.draws;
  const result=await run(SalesStore.reconcileRecovery(config,f.adapters,c.controller));assert.equal(result.ready,true);assert.equal(result.sales_paused,true);
  await use({...f,config},store=>Effect.gen(function*(){
    const status=yield* store.operatorStatus();assert.equal(status.paused,true);assert.equal(status.application_recovery!.required,false);
    assert.equal((yield* store.inspectionOrder("o1")).status,"issuing");assert.equal((yield* store.inspectionOrder("o1")).price_reserve,1000);
  }));
  assert.equal(f.node.draws,draws);assert.equal(before.state.arms.length,1);
});
test("O89: omitted, changed, duplicate and foreign entry/space statements refuse with all locks retained",async(t)=>{
  for(const alter of [(s:import("../../src/application/reconciliation-records.ts").RecoveryStatement)=>{s.entries=[];},
    (s:import("../../src/application/reconciliation-records.ts").RecoveryStatement)=>{s.entries[0]!.root="9".repeat(64);},
    (s:import("../../src/application/reconciliation-records.ts").RecoveryStatement)=>{s.entries.push(s.entries[0]!);},
    (s:import("../../src/application/reconciliation-records.ts").RecoveryStatement)=>{s.spaces=[];},
    (s:import("../../src/application/reconciliation-records.ts").RecoveryStatement)=>{s.sourceSequence++;}]){
    const f=certificateFixture(t);await use(f,store=>f.prepare(store));const config={...f.config,database:join(f.root,"restored.db")};await run(restoreApplication(config));
    const c=controllerFixture();c.control.alter=alter;await assert.rejects(run(SalesStore.reconcileRecovery(config,f.adapters,c.controller)));
    const state=await recovered(config);assert.equal(state.status.restoreRequired,true);assert.equal(state.state.recovery!.required,true);assert.equal(state.state.orders[0]!.status,"issuing");
  }
});
test("O90: unknown proofs, controller journal loss and store acknowledgment loss never release the local startup latch",async(t)=>{
  for(const fault of ["verify","controller","store"]){
    const f=fixture(t);f.adapters.snapshot=()=>Effect.succeed({tip:10,tipHash:"a".repeat(64),outputs:[]});await use(f,store=>Effect.gen(function*(){yield*setup(store);yield*invoice(store);}));
    const config={...f.config,database:join(f.root,"restored.db")};await run(restoreApplication(config));const c=controllerFixture();
    if(fault==="verify")c.control.valid=false;if(fault==="controller")c.control.down=true;
    if(fault==="store")c.control.after=()=>{f.journal.down=true;};
    if(fault==="store")assert.equal((await run(SalesStore.reconcileRecovery(config,f.adapters,c.controller))).acknowledged,false);
    else await assert.rejects(run(SalesStore.reconcileRecovery(config,f.adapters,c.controller)));
    f.journal.down=false;assert.equal((await recovered(config)).status.restoreRequired,true);
    await assert.rejects(run(SalesStore.open(config,f.adapters)),/controller and chain reconciliation/);
    c.control.valid=true;c.control.down=false;c.control.after=null;
    assert.equal((await run(SalesStore.reconcileRecovery(config,f.adapters,c.controller))).ready,true);
  }
});
test("O91: a new journal restore re-quarantines a previously completed installation",async(t)=>{
  const f=fixture(t);f.adapters.snapshot=()=>Effect.succeed({tip:10,tipHash:"a".repeat(64),outputs:[]});await use(f,store=>setup(store));
  const config={...f.config,database:join(f.root,"restored.db")};await run(restoreApplication(config));const c=controllerFixture();await run(SalesStore.reconcileRecovery(config,f.adapters,c.controller));
  const next={...config,database:join(f.root,"again.db")};await run(restoreApplication(next));
  const result=await recovered(next);assert.equal(result.status.restoreRequired,true);assert.equal(result.state.recovery!.required,true);
  await assert.rejects(run(SalesStore.open(next,f.adapters)),/controller and chain reconciliation/);
});
test("O92: payment/entry inventory or chain movement during controller inspection requires a fresh proof",async(t)=>{
  const f=certificateFixture(t);await use(f,store=>f.prepare(store));const config={...f.config,database:join(f.root,"restored.db")};await run(restoreApplication(config));
  const c=controllerFixture();c.control.after=()=>{f.node.tip++;f.chain.hash="c".repeat(64);};
  await assert.rejects(run(SalesStore.reconcileRecovery(config,f.adapters,c.controller)),/inventory or tip changed/);
  assert.equal((await recovered(config)).status.restoreRequired,true);
});

import { paidPair } from "./entry-fixture.ts";
import { mockStatement } from "./reconciliation-fixture.ts";
import { proofHash } from "../../src/application/reconciliation-records.ts";
import type { RecoveryController } from "../../src/application/reconciliation.ts";
import { successorDigest } from "../../src/controller/rebuild-records.ts";

test("O214: prepared replay completes only after final store and controller acknowledgment", async (t) => {
  for (const fault of ["tip","first","second","store","final","completion","missing"]) {
    const f = fixture(t);
    let tipHash = "a".repeat(64), count = 0, finishes = 0, calls = 0, sequence = 7, stop = true;
    f.adapters.snapshot = () => Effect.succeed({tip:10,tipHash,outputs:structuredClone(f.node.outputs)});
    await use(f,store => paidPair(store,f));
    const config = {...f.config,database:join(f.root,"restored.db")};
    await run(restoreApplication(config));
    const controller: RecoveryController = {
      run: (input, extra) => Effect.sync(() => {
        assert.deepEqual(Object.keys(input).sort(), "entries orders sequence sourceSequence spaces store tipHash tipHeight version".split(" "));
        assert(extra && !extra.preparedBlocked);
        const digest = successorDigest(input.orders.map(o => ({oid:o.id,name:o.handle,recipient_spk:o.recipient,status:"converted"})));
        const prepared = {bid:"b1",state:"checkpointed",entryKey:"2".repeat(32),root:"1".repeat(64),priorRoot:null,
          oids:["o1","o2"],space:"@space",digest,index:0,prefix:{sequence,sha256:"3".repeat(64)},
          snapshot:{name:"1-observed",digest:"5".repeat(64),store:1,controller:7}};
        const statement = {...mockStatement(input),version:2,prepared,closures:extra.closures,
          spaces:[{space:prepared.space,subsRoot:prepared.root,chainRoot:null,subsTxid:null,ahead:null}]};
        return {statement,proofHash:proofHash(statement),position:++sequence};
      }),
      verify: () => Effect.sync(() => { if (stop && fault === "tip") tipHash = "b".repeat(64); }),
      confirm: () => Effect.sync(() => {
        count++;
        if (stop && ["first","second","final"][count-1] === fault) throw Error("injected head change");
        if (stop && fault === "store" && count === 2) f.journal.down = true;
      }),
    };
    const complete = () => Effect.sync(() => {
      assert.equal(count,3);
      calls++;
      if (stop && fault === "completion") throw Error("injected completion failure");
      finishes++;
    });
    if (fault !== "missing") controller.completePrepared = complete;
    const call = () => run(SalesStore.reconcileRecovery(config,f.adapters,controller));
    if (fault === "store") assert.equal((await call()).acknowledged,false);
    else await assert.rejects(call());
    f.journal.down = false;
    assert.equal(finishes,0);
    assert.equal(calls,Number(fault === "completion"));
    const check = await recovered(config);
    assert(check.status.restoreRequired && check.state.settings.paused);
    assert(!check.state.entries.length && !check.state.arms.length && check.state.orders.every(o => o.status === "converted"));
    await assert.rejects(run(SalesStore.open(config,f.adapters)),/controller and chain reconciliation/);
    stop = false; count = 0;
    controller.completePrepared = complete;
    const reply = await call();
    assert(reply.ready && "prepared_pending" in reply && reply.prepared_pending && reply.sales_paused);
    assert.equal(finishes,1);
    assert.equal(sequence,9);
  }
});

import { supersessionFixture } from "./supersession-fixture.ts";
import { armed } from "./commitment-fixture.ts";

test("O215: a second supersession leaves open reversal incidents after the unarmed successor closes", async (t) => {
  const f = supersessionFixture(t);
  await use(f, store => Effect.gen(function* () {
    const p = yield* f.prepare(store);
    yield* store.registry.supersessions.accept(p.input);
    const next = { entry:"8".repeat(32), root:"9".repeat(64), oids:["o1","o2"] };
    yield* store.registry.entries.enter(next);
    f.control.valid = false;
    yield* store.observe();
    yield* store.registry.entries.close(next);
    f.control.valid = true;
    f.node.tip = 301;
    f.chain.hash = "e".repeat(64);
    const report = yield* store.registry.commitments.observe({ ...armed, expectedRevision:2, observation:f.facts(null,null,301) });
    yield* store.registry.supersessions.accept({ ...p.input, revision:report.revision, tipHeight:301, tipHash:f.chain.hash });
    const order = yield* store.order(p.tokens[0]!);
    assert.equal(order.status, "converted");
    assert(order.recovery_incident?.open);
  }));
  const config = { ...f.config, database:join(f.root,"restored.db") };
  await run(restoreApplication(config));
  const { controller, control } = controllerFixture();
  controller.run = (input, extra) => Effect.sync(() => {
    assert(!("openIncidents" in input));
    assert(extra && !extra.preparedBlocked);
    assert.deepEqual(extra.openIncidents, ["o1","o2"]);
    // Return otherwise consistent evidence to exercise the store's own veto.
    const digest = successorDigest(input.orders.map(o => ({oid:o.id,name:o.handle,recipient_spk:o.recipient,status:"converted"})));
    const prepared = {bid:"b3",state:"checkpointed",entryKey:null,root:"4".repeat(64),priorRoot:null,
      oids:["o1","o2"],space:"@space",digest,index:0,prefix:{sequence:8,sha256:"3".repeat(64)},
      snapshot:{name:"1-observed",digest:"5".repeat(64),store:1,controller:7}};
    const statement = {...mockStatement(input),version:2,prepared,closures:extra.closures,
      spaces:[{space:prepared.space,subsRoot:prepared.root,chainRoot:null,subsTxid:null,ahead:null}]};
    return {statement,proofHash:proofHash(statement),position:9};
  });
  await assert.rejects(run(SalesStore.reconcileRecovery(config,f.adapters,controller)), /prepared member has an unresolved incident/);
  assert.equal(control.confirms, 0);
  const result = await recovered(config);
  assert(result.status.restoreRequired && result.state.recovery!.required);
  assert.equal(result.state.incidents.filter(i => i.resolution === null).length, 2);
});

import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { payment } from "./application-fixture.ts";
import { completeInventory, type ControllerReceipt, type RecoveryStatement } from "../../src/application/reconciliation-records.ts";
import { issuanceEvidence, requirePausedIssuance } from "../../../deploy/native/recovery-issuance.ts";
import { statusPrepared, requirePausedPrepared } from "../../../deploy/native/recovery-prepared.ts";

async function deliveredStore(t: TestContext, successor: boolean, partial = false, proving = false) {
  const f = certificateFixture(t);
  f.adapters.chainStatus = Effect.succeed({network:"regtest",best_block_hash:f.chain.hash,blocks:f.node.tip});
  await use(f, store => Effect.gen(function* () {
    yield* f.prepare(store);
    for (const oid of armed.oids) {
      const cert = yield* store.registry.certificates.accept(f.packet(oid));
      if (partial && oid === "o2") continue;
      yield* store.registry.deliveries.fulfill({...armed,oid,revision:1,certificateHash:cert.hash,
        relayRoot:armed.root,relayHeight:50,proofHash:"e".repeat(64)});
    }
    if (successor) {
      const third = yield* store.request({handle:"n2@space",script_pubkey:"5120"+"3".padStart(64,"0")});
      yield* store.quote(third.token); f.node.outputs.push(payment(3)); yield* store.observe();
    }
    yield* store.pause(true);
    assert.equal((yield* store.seller.maintenance()).ready,!partial);
  }));
  const config = {...f.config,database:join(f.root,"delivered.db")};
  await run(restoreApplication(config));
  const before = await recovered(config);
  let last: ControllerReceipt | undefined, position = 10, completions = 0, anchored = true;
  const controller:RecoveryController = {
    run: (input,extra) => Effect.sync(() => {
      assert(!("restoredDeliveries" in input));
      assert(extra && extra.preparedBlocked === partial && extra.restoredDeliveries.length === 1);
      const base = mockStatement(input);
      if (!anchored) base.entries[0]!.observation!.anchorHeight = 193;
      const next = input.orders.find(o => o.id === "o3");
      const root = "7".repeat(64);
      const job = {kind:"step" as const,operation:"7".repeat(64),nativeId:"0100000000000000",inputDigest:"8".repeat(64),
        stepDigest:null,jobId:"8".repeat(64),receiptDigest:null};
      const statement: RecoveryStatement = next ? {...base, version:proving?3:2, closures:extra.closures,
        spaces:[{space:"@space",subsRoot:root,chainRoot:armed.root,subsTxid:null,ahead:null}],
        prepared:{bid:"b2",state:proving?"committed_local":"checkpointed",space:"@space",entryKey:null,index:1,root,priorRoot:armed.root,
          ...(proving && {proving:job}),
          digest:successorDigest([{oid:next.id,name:next.handle,recipient_spk:next.recipient,status:"converted"}]),oids:[next.id],
          prefix:{sequence:position,sha256:"4".repeat(64)},snapshot:{name:proving?"2-prove-"+job.inputDigest:"2-checkpoint",digest:"5".repeat(64),store:1,controller:9}}} :
        {...base,spaces:[{space:"@space",subsRoot:armed.root,chainRoot:armed.root,subsTxid:null,ahead:null}]};
      last = {statement,proofHash:proofHash(statement),position:++position};
      return last;
    }),
    verify: (_proof, deliveries) => Effect.sync(() => { assert.equal(deliveries?.[0]?.members.length,partial ? 1 : 2); }),
    confirm: () => Effect.void,
    completePrepared: () => Effect.sync(() => { completions++; }),
  };
  const recover = async (mode:"reconcile"|"maintain") => {
    const result = mode === "reconcile" ? await run(SalesStore.reconcileRecovery(config,f.adapters,controller)) :
      await run(SalesStore.reconcileMaintenance(config,f.adapters,controller));
    assert(last && result.ready && result.acknowledged && result.sales_paused);
    assert.equal(completions,successor ? (mode === "reconcile" ? 1 : 2) : 0);
    const [status,live] = await use({...f,config},store=>Effect.gen(function* () {
      return [yield* store.operatorStatus(),yield* store.seller.maintenance()] as const;
    }));
    assert.deepEqual(status.recovery_incidents,before.state.incidents);
    assert.deepEqual(live.blockers,[{kind:"armed_entry",id:armed.entry},...(partial?[{kind:"issuing_order",id:"o2"}]:[])]);
    assert(live.paused && !live.ready && live.acknowledged);
    const store = new DatabaseSync(config.database), db = new DatabaseSync(":memory:");
    t.after(() => {store.close(); db.close();});
    db.exec("create table batches(bid,entry_key,state,space,root,txid,delegate_in,mined_height,members,intent,attempted,recovery_paused,prior_root,digest,raw,release_failed)");
    const {statement} = last, e = statement.entries[0]!;
    db.prepare("insert into batches values('b1',?,'final',?,?,?,?,50,?,1,1,0,null,null,null,null)")
      .run(e.entry,e.space,e.root,e.walletTxid,e.delegate,JSON.stringify(e.oids));
    if (statement.version !== 1) {
      const p = statement.prepared;
      db.prepare("insert into batches values('b2',null,?,?,?,null,null,null,?,0,0,0,?,?,null,null)")
        .run(p.state,p.space,p.root,JSON.stringify(p.oids),p.priorRoot,p.digest);
    }
    const report = {ready:!proving,paused:[],waiting:proving?["b2: waiting"]:[],batches:{b1:{verdict:"closed"},
      b2:{state:proving?"committed_local":"checkpointed",why:"waiting",verdict:proving?"proving_pending":"reconciled"}},store_reconciled:true};
    const tail = {seq:last.position,kind:"store_reconciliation",statement,proofHash:last.proofHash};
    const receipt = {...result,mode};
    const base = {ready:true,acknowledged:true,waitingSellerSetup:false,productionReady:false};
    const accept = (patch:object={}, current=live, payload=tail, reportPatch:object={}, diagnostic=proving?"proving-pending":"prepared-pending") => {
      if (successor) {
        const prepared = statusPrepared(store,db,status,{...report,...reportPatch},current,payload,position,successorDigest);
        requirePausedPrepared({...receipt,...patch},current,3,{...base,prepared,diagnostic});
      } else {
        const issuance = issuanceEvidence(store,db,status,report,current,payload,position);
        requirePausedIssuance({...receipt,...patch},current,2,{...base,issuance});
        assert.equal(issuance.deliveryOnly,!partial);
      }
    };
    return {store,db,accept,live,tail};
  };
  return {f,config,before,recover,anchor:(value:boolean)=>{anchored=value;}};
}

test("O216: restored deliveries keep maintenance blocked but allow exact paused review with or without a prepared successor",async (t)=>{
  const partial = await deliveredStore(t,false,true);
  for (const mode of ["reconcile","maintain"] as const) {
    const {accept,live} = await partial.recover(mode);
    accept();
    assert.throws(()=>accept({}, {...live,blockers:live.blockers.slice(0,1)}),/unbound/);
  }
  for (const successor of [false,true]) {
    const {f,config,before,recover} = await deliveredStore(t,successor);
    const draws = f.node.draws;
    for (const mode of ["reconcile","maintain"] as const) {
      const {store,accept} = await recover(mode);
      accept();
      const rows = (kind:string) => store.prepare("select value from records where kind=? order by key").all(kind)
        .map(r=>JSON.parse(String(r.value)));
      assert.deepEqual(rows("fulfillment"),before.state.fulfillments);
      assert.deepEqual(rows("recovery_incident"),before.state.incidents);
      assert(rows("certificate").every(c=>!c.valid));
      assert.equal(rows("issuance_entry").length,1);
      assert.equal(rows("entry_arm").length,1);
    }
    await use({...f,config},store=>Effect.gen(function* () {
      for(const incident of before.state.incidents) {
        const delivery = yield* store.registry.deliveries.status({...armed,oid:incident.oid});
        assert(delivery.fulfilled && !delivery.acknowledged);
        const accepted = yield* store.registry.certificates.accept(f.packet(incident.oid,delivery.revision));
        assert(accepted.acknowledged);
        assert(!(yield* store.seller.maintenance()).ready);
        yield* store.registry.deliveries.resolve({incident:incident.id,resolution:"operator reverified the fixture delivery"});
      }
      assert((yield* store.seller.maintenance()).ready);
    }));
    assert.equal(f.node.draws,draws);
  }
});

test("O217: lost delivery coverage and altered installed evidence cannot authorize restored delivery review",async (t)=>{
  for (const successor of [false,true]) {
    const {before,recover,config,f,anchor} = await deliveredStore(t,successor);
    const inventory = (s:typeof before.state) => completeInventory(s,"fixture",before.status.seq,f.chain.hash);
    assert(!inventory(before.state).preparedBlocked);
    for (const change of [
      (s:typeof before.state)=>{s.incidents[0]!.reasons.push("commitment_lost");},
      (s:typeof before.state)=>{s.incidents[0]!.entry="9".repeat(32);},
      (s:typeof before.state)=>{s.orders[0]!.status="issuing";},
      (s:typeof before.state)=>{s.fulfillments.pop();},
      (s:typeof before.state)=>{s.certificates[0]!.valid=true;},
      (s:typeof before.state)=>{s.commitments[0]!.observation.anchorHeight=193;},
      (s:typeof before.state)=>{s.fulfillments[0]!.batchHeight++;},
      (s:typeof before.state)=>{s.supersessions.push({entry:armed.entry,active:false} as typeof s.supersessions[number]);},
    ]) {
      const altered=structuredClone(before.state); change(altered);
      assert(inventory(altered).preparedBlocked);
    }
    anchor(false);
    await assert.rejects(recover("reconcile"),/restored delivery is not covered/);
    assert((await recovered(config)).status.restoreRequired);
    anchor(true);
    // The old tip can be replaced without changing the buried commitments.
    f.chain.hash = "6".repeat(64);
    f.adapters.chainStatus = Effect.succeed({network:"regtest",best_block_hash:f.chain.hash,blocks:f.node.tip});
    const {store,db,accept,live,tail}=await recover("reconcile");
    accept();
    for (const patch of [{restored_delivery_hash:undefined},{restored_delivery_hash:"1".repeat(64)},{mode:"apply"}])
      assert.throws(()=>accept(patch),/unbound/);
    assert.throws(()=>accept({}, {...live,blockers:[],ready:true}),/unbound/);
    assert.throws(()=>accept({}, {...live,blockers:[...live.blockers,{kind:"active_hold",id:"o4"}]}),/unbound/);
    const altered=structuredClone(tail);
    altered.statement.entries[0]!.observation!.anchorHeight=193;
    altered.proofHash=proofHash(altered.statement);
    assert.throws(()=>accept({proof_hash:altered.proofHash},live,altered),/unbound/);
    for (const [connection,sql] of [
      [db,"update batches set state='mined' where bid='b1'"],
      [store,"delete from records where kind='fulfillment' and key='o1'"],
      [store,"update records set value=json_set(value,'$.tipHash','changed') where kind='fulfillment'"],
      [store,"delete from records where kind='recovery_incident'"],
      [store,"insert into records select 'supersession','invalid',value,1 from records where kind='fulfillment' and key='o1'"],
      [store,"update records set value=json_set(value,'$.blockedThrough',0) where kind='certificate'"],
    ] as const) {
      connection.exec("savepoint change");
      try {connection.exec(sql);assert.throws(()=>accept(),/unbound/);}
      finally {connection.exec("rollback to change; release change");}
    }
  }
});

test("O224: installed recovery binds a single waiting proof to its restored predecessor and both journal acknowledgments",async (t)=>{
  const host = await deliveredStore(t,true,false,true);
  for (const mode of ["reconcile","maintain"] as const) {
    const {accept,live,tail,db} = await host.recover(mode);
    accept();
    for (const change of [{ready:true},{paused:["b1"]},{waiting:[]},{waiting:["b2: waiting","extra"]},
      {store_reconciled:false},{waiting:["b1: waiting"]},{batches:{b1:{verdict:"closed"},b2:{verdict:"waiting"}}}])
      assert.throws(()=>accept({},live,tail,change),/unbound/);
    assert.throws(()=>accept({},live,tail,{},"prepared-pending"),/unbound/);
    assert.throws(()=>accept({restored_delivery_hash:undefined}),/unbound/);
    assert.throws(()=>accept({proof_hash:"1".repeat(64)}),/unbound/);
    assert.throws(()=>accept({},live,{...tail,seq:tail.seq+1}),/unbound/);
    db.exec("update batches set entry_key='unexpected' where bid='b2'");
    assert.throws(()=>accept(),/unbound/);
  }
});
