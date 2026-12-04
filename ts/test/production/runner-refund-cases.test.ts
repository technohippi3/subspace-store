import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { createServer } from "node:http";
import { serveOperator } from "../../src/application/operator-http.ts";
import type { SalesStore } from "../../src/application/store.ts";
import { sendingFixture, paymentId } from "./refund-sending-fixture.ts";
import { setup, invoice, payment, use } from "./application-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { parseAttendedRefundCommand, runAttendedRefundCommand, validateRefundReceipt } from "../../src/attended-refund-runner.ts";
const gid="g-"+"0".repeat(8)+"-0000-0000-0000-000000000000";
function paid(store: SalesStore, f: ReturnType<typeof sendingFixture>) {
 return Effect.gen(function* () {
  yield* setup(store); const order = yield* invoice(store);
  f.node.outputs = [{ ...payment(1, 10_000, 6), outpoint: paymentId }];
  yield* store.setRefundDestination(order.token, "buyer-refund"); yield* store.cancel(order.token);
  return order;
 });
}
test("A44: TypeScript refund runner requires explicit cause transaction and confirmation before bound API use",async (t) =>{
 const f=sendingFixture(t);
 await use(f,store=>Effect.gen(function* (){
  const order=yield* paid(store,f); const listener=yield* serveOperator(store,Effect.succeed(credential));
  yield* Effect.promise(async()=>{
   for(const argv of[["refund","o1"],["refund","o1","--kind","excess"],["broadcast-refund",gid],["broadcast-refund",gid,"--txid","a".repeat(64)],["broadcast-refund",gid,"--txid","a".repeat(64),"--confirm","g-"+"1".repeat(8)+"-0000-0000-0000-000000000000"],["broadcast-refund",gid,"--confirm",gid],["refund","o1","--cause","buyer","--kind"],["refund","o1","--kind","excess","--cause"],["broadcast-refund",gid,"--txid","a".repeat(64),"--confirm"],["broadcast-refund",gid,"--confirm",gid,"--txid"],["refund","o1","--cause","buyer","--kind","cancellation","--kind","excess"]])
    assert.throws(()=>parseAttendedRefundCommand(argv),/explicit|confirmation|required/);
  });
  assert.equal((yield* store.order(order.token)).refund_groups.length,0);assert.equal(f.senderState.builds,0);assert.equal(f.sent.length,0);
  const prepare=parseAttendedRefundCommand(["refund","o1","--kind","cancellation","--cause","buyer"]);
  const prepared=(yield* Effect.promise(()=>runAttendedRefundCommand(prepare,listener.url,credential))) as {gid:string,txid:string};
  assert.equal((yield* store.order(order.token)).refund_groups.length,1);assert.equal(f.senderState.builds,1);
  const send=parseAttendedRefundCommand(["broadcast-refund",prepared.gid,"--txid",prepared.txid,"--confirm",prepared.gid]);
  const receipt=(yield* Effect.promise(()=>runAttendedRefundCommand(send,listener.url,credential))) as {txid:string,status:string};
  assert.equal(receipt.txid,prepared.txid);assert.equal(f.sent.length,1);
 }));
});

test("A45: TypeScript refund receipts enforce identity money shape and conservation",()=>{
 const valid={gid,oid:"o1",kind:"cancellation",cause:"buyer",phase:"reserved",acknowledged:false,txid:null,refund_address:"buyer-refund",
  charged_sats:10000,maximum_charge_sats:10000,to_buyer_sats:null,fee_sats:null,buyer_fee_sats:null,merchant_fee_sats:null,
  status:"reserved",confirmations:0,intent_acknowledged:null,broadcast_intents:0,broadcast_result:null};
 assert.equal(validateRefundReceipt(valid).gid,gid);
 const built={...valid,phase:"built",acknowledged:true,txid:"a".repeat(64),to_buyer_sats:9700,fee_sats:300,buyer_fee_sats:300,merchant_fee_sats:0,status:"mempool",intent_acknowledged:false,broadcast_result:"accepted"};
 assert.equal(validateRefundReceipt(built).txid,"a".repeat(64));
 const invalid=[{...valid,extra:1},{...valid,gid:"g1"},{...valid,kind:"other"},{...valid,acknowledged:0},
  {...valid,charged_sats:true},{...valid,maximum_charge_sats:9999},{...valid,to_buyer_sats:0},
  {...built,charged_sats:9700},{...built,fee_sats:301},{...built,buyer_fee_sats:true},{...built,confirmations:-1},{...built,broadcast_result:true}];
 for(const receipt of invalid)assert.throws(()=>validateRefundReceipt(receipt),/refund receipt|conservation|maximum/);
 assert.throws(()=>validateRefundReceipt(valid,"o2"),/malformed refund receipt/);
});

test("A46: TypeScript refund broadcast rereads current acknowledged receipt and isolates changed outcomes",async(t)=>{
 const f=sendingFixture(t);
 await use(f,store=>Effect.gen(function*(){
  yield* paid(store,f); const listener=yield* serveOperator(store,Effect.succeed(credential));
  const prepared=(yield* Effect.promise(()=>runAttendedRefundCommand(parseAttendedRefundCommand(["refund","o1","--cause","buyer"]),listener.url,credential))) as ReturnType<typeof validateRefundReceipt>;
  const stale=parseAttendedRefundCommand(["broadcast-refund",prepared.gid,"--txid","0".repeat(64),"--confirm",prepared.gid]);
  yield* Effect.promise(()=>assert.rejects(runAttendedRefundCommand(stale,listener.url,credential),/not current/));
  assert.equal(f.sent.length,0);

  yield* Effect.promise(async()=>{
   const requests:string[]=[];let current:unknown=prepared,answer:unknown=prepared;
  const server=createServer((q,r)=>{let body="";q.on("data",x=>body+=x);q.on("end",()=>{requests.push(`${q.method} ${q.url}`);r.writeHead(200,{"Content-Type":"application/json"});r.end(JSON.stringify(q.method==="GET"?current:answer))})});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise<void>(r=>{server.close(()=>r());server.closeAllConnections()}));
  const address=server.address();assert(address&&typeof address!=="string");const url=`http://127.0.0.1:${address.port}`;
  const send=parseAttendedRefundCommand(["broadcast-refund",prepared.gid,"--txid",prepared.txid!,"--confirm",prepared.gid]);
  for(const bad of[{...prepared,acknowledged:false},{...prepared,extra:1},{...prepared,gid:"g-"+"1".repeat(8)+"-0000-0000-0000-000000000000"}]){
   current=bad;const before=requests.length;
   await assert.rejects(runAttendedRefundCommand(send,url,credential),/acknowledged|malformed|identity/);
   assert.equal(requests.filter(x=>x.startsWith("POST")).length,0);assert.equal(requests.length,before+1);
  }
  current=prepared;answer={...prepared,maximum_charge_sats:Number(prepared.maximum_charge_sats)+1};
  await assert.rejects(runAttendedRefundCommand(send,url,credential),/differs from the reviewed receipt/);
  assert.equal(requests.filter(x=>x.startsWith("POST")).length,1);
  });
 }));
});

