import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { ApplicationError } from "../../src/application/records.ts";
import { serveOperator } from "../../src/application/operator-http.ts";
import { serve } from "../../src/application/http.ts";
import { fixture, invoice, setup, use } from "./application-fixture.ts";
import { certificateFixture } from "./certificate-fixture.ts";
import { armed } from "./commitment-fixture.ts";
import { sendingFixture, settledRefund } from "./refund-sending-fixture.ts";
import { supersessionFixture } from "./supersession-fixture.ts";

test("O97: authenticated maintenance inspection requires paused admission and reports holds and unavailable chain or journal without sending",async(t)=>{
  const f=fixture(t);let down=false;
  f.adapters.snapshot=()=>down?Effect.fail(new ApplicationError({code:"unavailable",message:"mock node unavailable"})):
    Effect.succeed({tip:f.node.tip,tipHash:"d".repeat(64),outputs:structuredClone(f.node.outputs)});
  await use(f,store=>Effect.gen(function*(){yield* setup(store);
    assert.equal((yield* store.seller.maintenance()).ready,false);
    const one=yield* invoice(store);yield* store.pause(true);
    const held=yield* store.seller.maintenance();assert.deepEqual(held.blockers,[{kind:"active_hold",id:"o1"}]);assert.equal(held.reviewCount,0);
    yield* store.cancel(one.token);assert.equal((yield* store.seller.maintenance()).ready,true);
    down=true;const missing=yield* store.seller.maintenance();assert.equal(missing.chain,null);assert(missing.blockers.some(b=>b.kind==="chain_unavailable"));
    down=false;f.journal.down=true;assert((yield* store.seller.maintenance()).blockers.some(b=>b.kind==="journal_unavailable"));f.journal.down=false;
    const token="mock-maintenance-credential".padEnd(48,"x"),operator=yield* serveOperator(store,Effect.succeed(token)),buyer=yield* serve(store);
    yield* Effect.promise(async()=>{
      assert.equal((await fetch(operator.url+"/operator/maintenance")).status,401);
      assert.equal((await fetch(buyer.url+"/operator/maintenance")).status,404);
      const response=await fetch(operator.url+"/operator/maintenance",{headers:{Authorization:`Bearer ${token}`}});
      assert.equal(response.status,200);const value=await response.json() as {ready:boolean;paused:boolean;reviewCount:number};
      assert.equal(value.ready,true);assert.equal(value.paused,true);assert.equal(value.reviewCount,0);
    });assert.equal(f.node.draws,1);
  }));
});
test("O97: armed entries block maintenance until every member has confirmed final fulfilled history",async(t)=>{
  const f=certificateFixture(t);await use(f,store=>Effect.gen(function*(){yield* f.prepare(store);yield* store.pause(true);
    const blocked=yield* store.seller.maintenance();assert(blocked.blockers.some(b=>b.kind==="armed_entry"&&b.id===armed.entry));
    for(const oid of armed.oids){const cert=yield* store.registry.certificates.accept(f.packet(oid));
      yield* store.registry.deliveries.fulfill({...armed,oid,revision:1,certificateHash:cert.hash,relayRoot:armed.root,relayHeight:50,proofHash:"e".repeat(64)});}
    const ready=yield* store.seller.maintenance();assert.equal(ready.ready,true);assert.deepEqual(ready.blockers,[]);assert.equal(ready.reviewCount,2);
  }));
});
test("O97: an absent attempted refund blocks maintenance while positive observation allows a checkpoint without a retry",async(t)=>{
  const f=sendingFixture(t);await use(f,store=>Effect.gen(function*(){const one=yield* Effect.promise(()=>settledRefund(store,f));
    f.senderState.failure=true;yield* store.broadcastOperatorRefund(one.group.id,one.group.txid!);yield* store.pause(true);
    const absent=yield* store.seller.maintenance();assert(absent.blockers.some(b=>b.kind==="uncertain_refund_send"&&b.id===one.group.txid));
    assert.equal(f.sent.length,1);assert.equal(f.senderState.builds,1);
    f.observations.set(one.group.txid!,{txid:one.group.txid!,seen:"mempool",confirmations:0,blockHash:null,inputsAvailable:false,conflicts:[]});
    assert.equal((yield* store.seller.maintenance()).ready,true);assert.equal(f.sent.length,1);assert.equal(f.senderState.builds,1);
    assert.equal((yield* store.order(one.token)).reserved_refund_sats,10000);
  }));
});
test("O97: freshly verified superseded history permits maintenance but unknown or reversed proof never hides an armed entry",async(t)=>{
  const f=supersessionFixture(t);await use(f,store=>Effect.gen(function*(){const prepared=yield* f.prepare(store);
    yield* store.registry.supersessions.accept(prepared.input);yield* store.pause(true);yield* store.cancel(prepared.tokens[0]!);
    const checked=f.control.checks;assert.equal((yield* store.seller.maintenance()).ready,true);assert(f.control.checks>checked);
    f.control.down=true;const unknown=yield* store.seller.maintenance();assert.equal(unknown.ready,false);
    assert(unknown.blockers.some(b=>b.kind==="chain_unavailable"));assert(unknown.blockers.some(b=>b.kind==="armed_entry"));
    f.control.down=false;f.control.valid=false;const reversed=yield* store.seller.maintenance();assert.equal(reversed.ready,false);
    assert(reversed.blockers.some(b=>b.kind==="armed_entry"));
  }));
});

test("O206: paused replacement requires an exact mined binding and a live acknowledged recovery proof", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { proofHash } = await import("../../src/application/reconciliation-records.ts");
  const { issuanceEvidence, statusIssuance, requirePausedIssuance } = await import("../../../deploy/native/recovery-issuance.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`create table store_meta(id,store,restored);
    insert into store_meta values(1,'fixture',0);
    create table records(kind,key,value,primary key(kind,key));
    create table batches(bid,entry_key,state,space,root,txid,delegate_in,mined_height,members,intent,attempted,recovery_paused);`);
  const save = (kind: string, key: string, value: unknown) =>
    db.prepare("insert or replace into records values(?,?,?)").run(kind, key, JSON.stringify(value));
  const entry = "5".repeat(32), root = "a".repeat(64), txid = "b".repeat(64), delegate = "c".repeat(64) + ":0";
  const binding = { id: "o1", handle: "n1@space", recipient: "5120" + "3".repeat(64) };
  const observation = { tipHeight: 101, tipHash: "d".repeat(64), txid, minedHeight: 95, rootHeight: 95, anchorHeight: null };
  const fact = { entry, delegate, root, space: "@space", mode: "observed", walletTxid: txid, oids: ["o1"], observation };
  const statement = { version: 1, store: "fixture", tipHeight: 101, tipHash: observation.tipHash, entries: [fact] };
  const last = { kind: "store_reconciliation", seq: 8, statement, proofHash: proofHash(statement) };
  const marker = { version: 2, required: false, controllerSequence: 8, proofHash: last.proofHash };
  const status = { paused: true, acknowledged: true, chain: {}, application_recovery: marker, recovery_incidents: [] };
  const report = { ready: true, store_reconciled: true, paused: [], waiting: [], batches: { b1: { verdict: "reconciled" } } };
  const live = { paused: true, ready: false, acknowledged: true, reviewCount: 1, chain: { height: 101, hash: observation.tipHash },
    blockers: [{ kind: "armed_entry", id: entry }, { kind: "issuing_order", id: "o1" }] };
  const receipt = { mode: "reconcile", ready: true, acknowledged: true, sales_paused: true, proof_hash: last.proofHash, controller_sequence: 8 };
  db.prepare("insert into batches values('b1',?,'mined','@space',?,?,?,95,'[\"o1\"]',1,1,0)").run(entry, root, txid, delegate);
  save("sales_order", "o1", { ...binding, status: "issuing" });
  save("issuance_entry", entry, { id: entry, root, bindings: [binding] });
  save("entry_arm", entry, { id: entry, root, oids: ["o1"], delegate });
  save("commitment", entry, { entry, observation });
  const proof = () => issuanceEvidence(db, db, status, report, live, last, 8);
  const controller = { ready: true, acknowledged: true, waitingSellerSetup: false, issuance: proof() };
  requirePausedIssuance(receipt, live, 1, controller);
  const retry = { ...controller, issuance: { ...controller.issuance, marked: false } };
  requirePausedIssuance({ ...receipt, mode: "maintain" }, live, 1, retry);
  const denied = (test: () => unknown) => assert.throws(test, /recovery-issuance-unbound/);
  assert.deepEqual(statusIssuance(db, db, status, report, live, last, 8), controller.issuance);
  for (const issuance of [
    statusIssuance(db, db, status, report, { ...live, chain: { ...live.chain, height: 102 } }, last, 8),
    statusIssuance(db, db, status, report, live, { kind: "batch", seq: 9 }, 9),
  ]) {
    assert.equal(issuance, undefined);
    denied(() => requirePausedIssuance(receipt, live, 1, { ...controller, issuance }));
  }
  const unavailable = new DatabaseSync(":memory:");
  unavailable.close();
  assert.throws(() => statusIssuance(unavailable, db, status, report, live, last, 8), /not open/i);
  for (const patch of [{controller_sequence: 7}, {proof_hash: "0".repeat(64)}, {acknowledged:false}, {sales_paused:false}, {mode:"update"}])
    denied(() => requirePausedIssuance({ ...receipt, ...patch }, live, 1, controller));
  for (const patch of [{paused:false}, {reviewCount:0}, {chain:null}, {chain:{...live.chain,height:102}}, {acknowledged:false},
    {blockers:live.blockers.slice(1)}, {blockers:[]}])
    denied(() => requirePausedIssuance(receipt, { ...live, ...patch }, 1, controller));
  for (const patch of [{ready:false}, {acknowledged:false}, {waitingSellerSetup:true}, {issuance:{...controller.issuance,marked:false}}])
    denied(() => requirePausedIssuance(receipt, live, 1, { ...controller, ...patch }));
  for (const kind of ["unrecognized", "issuance_entry", "active_hold", "restore_quarantine", "journal_unavailable",
    "uncertain_refund_send", "chain_unavailable", "admission_open", "issuing_order", "armed_entry"])
    denied(() => issuanceEvidence(db, db, status, report, { ...live, blockers: [...live.blockers,{kind,id:"extra"}] }, last, 8));
  for (const patch of [{paused:["b1"]}, {store_reconciled:false}, {waiting:["missing"]}, {batches:{}}])
    denied(() => issuanceEvidence(db, db, status, { ...report, ...patch }, live, last, 8));
  for (const patch of [{chain:null}, {paused:false}, {acknowledged:false}, {recovery_incidents:[{oid:"o1",resolution:null}]}])
    denied(() => issuanceEvidence(db, db, { ...status, ...patch }, report, live, last, 8));
  for (const patch of [{store:"another"}, {entries:[]}, {entries:[fact,fact]}, {entries:[{...fact,mode:"unsent"}]},
    {entries:[{...fact,observation:{...observation,rootHeight:null}}]}, {entries:[{...fact,observation:{...observation,minedHeight:null}}]}]) {
    const changed = { ...statement, ...patch };
    denied(() => issuanceEvidence(db, db, status, report, live, { ...last, statement: changed, proofHash: proofHash(changed) }, 8));
  }
  for (const sql of ["update batches set state='broadcast_uncertain'", "update batches set root='different'",
    "update batches set txid=null", "update batches set recovery_paused=1", "update batches set attempted=0",
    "delete from records where kind='commitment'", "update store_meta set restored=1",
    "insert into records values('entry_closure','" + entry + "','{}')",
    "insert into records select kind,'o2',value from records where kind='sales_order'"]) {
    db.exec("savepoint change");
    try { db.exec(sql); denied(proof); } finally { db.exec("rollback to change; release change"); }
  }
});

import { requirePausedPrepared } from "../../../deploy/native/recovery-prepared.ts";

test("O212: a prepared replacement requires a current statement, exact marker and zero blockers", () => {
  const hash="8".repeat(64), tip={height:123,hash:"9".repeat(64)};
  const result={ready:true,acknowledged:true,mode:"reconcile",sales_paused:true,prepared_pending:true,
    controller_sequence:100,proof_hash:hash};
  const live={ready:true,paused:true,acknowledged:true,chain:tip,reviewCount:8,blockers:[]};
  const evidence={position:100,proof:hash,tip,marked:true};
  const proof={ready:true,productionReady:false,acknowledged:true,waitingSellerSetup:false,
    diagnostic:"prepared-pending",prepared:evidence};
  requirePausedPrepared(result,live,8,proof);
  requirePausedPrepared({...result,mode:"maintain"},live,8,{...proof,prepared:{...evidence,marked:false}});
  for (const change of [{ready:false},{acknowledged:false},{sales_paused:false},{mode:"apply"},
      {prepared_pending:false},{proof_hash:"0".repeat(64)},{controller_sequence:99}])
    assert.throws(()=>requirePausedPrepared({...result,...change},live,8,proof));
  for (const change of [{ready:false},{acknowledged:false},{paused:false},{reviewCount:7},{chain:null},
      {chain:{...tip,height:124}},{blockers:[{kind:"active_hold",id:"o1"}]}])
    assert.throws(()=>requirePausedPrepared(result,{...live,...change},8,proof));
  for (const change of [{ready:false},{acknowledged:false},{productionReady:true},{waitingSellerSetup:true},
      {diagnostic:"ready"},{prepared:undefined},{prepared:{...evidence,marked:false}}])
    assert.throws(()=>requirePausedPrepared(result,live,8,{...proof,...change}));
});
