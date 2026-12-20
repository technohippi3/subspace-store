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
