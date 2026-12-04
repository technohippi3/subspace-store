import { ControllerError } from "./controller/errors.ts";
import { SINGLE_USE } from "./http-client.ts";
export type AttendedRefundCommand =
 | { operation:"refund"; oid:string; kind:"cancellation"|"excess"; cause:"buyer"|"merchant" }
 | { operation:"broadcast-refund"; gid:string; txid:string };
export interface RefundReceipt { gid:string; oid:string; kind:"cancellation"|"excess"; cause:"buyer"|"merchant"; phase:string; acknowledged:boolean;
 txid:string|null; refund_address:string|null; charged_sats:number; maximum_charge_sats:number; to_buyer_sats:number|null; fee_sats:number|null;
 buyer_fee_sats:number|null; merchant_fee_sats:number|null; status:string; confirmations:number; intent_acknowledged:boolean|null;
 broadcast_intents:number; broadcast_result:string|null }
const gidPattern=/^g-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const invalid=(message:string):never=>{throw new ControllerError({code:"invalid",message})};
function options(flags:readonly string[],allowed:readonly string[]){
 if(flags.length%2)invalid("refund command flags require explicit values; nothing was sent");
 const out=new Map<string,string>();
 for(let i=0;i<flags.length;i+=2){
  const key=flags[i]!,value=flags[i+1]!;
  if(!allowed.includes(key)||out.has(key)||value.startsWith("--"))invalid("explicit flag values are required; duplicate, unknown or valueless refund input was not sent");
  out.set(key,value);
 }
 return out;
}
export function parseAttendedRefundCommand(argv:readonly string[]):AttendedRefundCommand{
 const [operation,subject,...flags]=argv;
 if(operation==="refund"){
  if(!/^o[1-9][0-9]{0,15}$/.test(subject??""))invalid("unknown refund order");
  const given=options(flags,["--cause","--kind"]),cause=given.get("--cause"),kind=given.get("--kind");
  if(!cause||!["buyer","merchant"].includes(cause))invalid("refund requires one explicit cause; nothing was requested");
  if(kind!==undefined&&!["cancellation","excess"].includes(kind))invalid("unknown refund kind");
  return {operation,oid:subject!,kind:(kind??"cancellation") as "cancellation"|"excess",cause:cause as "buyer"|"merchant"};
 }
 if(operation==="broadcast-refund"){
  if(!gidPattern.test(subject??""))invalid("unknown refund group");
  const given=options(flags,["--txid","--confirm"]),txid=given.get("--txid"),confirm=given.get("--confirm");
  if(!txid||!/^[0-9a-f]{64}$/.test(txid))invalid("broadcast requires one explicit reviewed transaction; nothing was sent");
  if(confirm!==subject)invalid("broadcast requires exact group confirmation; nothing was sent");
  return {operation,gid:subject!,txid:txid!};
 }
 return invalid("unknown attended refund command");
}
const receiptKeys="acknowledged,broadcast_intents,broadcast_result,buyer_fee_sats,cause,charged_sats,confirmations,fee_sats,gid,intent_acknowledged,kind,maximum_charge_sats,merchant_fee_sats,oid,phase,refund_address,status,to_buyer_sats,txid";
const money=(v:unknown,nullable=true)=>nullable&&v===null?true:typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
export function validateRefundReceipt(value:unknown,oid?:string):RefundReceipt{
 if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).sort().join()!==receiptKeys)invalid("malformed refund receipt");
 const r=value as Record<string,unknown>;
 if(!gidPattern.test(String(r.gid))||!/^o[1-9][0-9]{0,15}$/.test(String(r.oid))||(oid!==undefined&&r.oid!==oid)||
  !["cancellation","excess"].includes(String(r.kind))||!["buyer","merchant"].includes(String(r.cause))||
  !["reserved","built","void"].includes(String(r.phase))||typeof r.acknowledged!=="boolean"||
  (r.txid!==null&&(typeof r.txid!=="string"||!/^[0-9a-f]{64}$/.test(r.txid)))||
  (r.refund_address!==null&&(typeof r.refund_address!=="string"||!r.refund_address||r.refund_address.length>256))||
  !money(r.charged_sats,false)||!money(r.maximum_charge_sats,false)||!money(r.to_buyer_sats)||!money(r.fee_sats)||!money(r.buyer_fee_sats)||!money(r.merchant_fee_sats)||
  !["reserved","built","void","settled","needs_rebuild","confirming","mempool","broadcast_unknown"].includes(String(r.status))||
  !money(r.confirmations,false)||(r.intent_acknowledged!==null&&typeof r.intent_acknowledged!=="boolean")||
  !money(r.broadcast_intents,false)||(r.broadcast_result!==null&&!["uncertain","accepted"].includes(String(r.broadcast_result))))invalid("malformed refund receipt");
 if(r.txid===null){
  if(r.to_buyer_sats!==null||r.fee_sats!==null||r.buyer_fee_sats!==null||r.merchant_fee_sats!==null)invalid("pending refund receipt carries transaction economics");
 }else{
  if(typeof r.to_buyer_sats!=="number"||typeof r.fee_sats!=="number"||typeof r.buyer_fee_sats!=="number"||typeof r.merchant_fee_sats!=="number"||
   r.to_buyer_sats+r.buyer_fee_sats!==r.charged_sats||r.buyer_fee_sats+r.merchant_fee_sats!==r.fee_sats)invalid("refund receipt violates fee and charge conservation");
 }
 if((r.maximum_charge_sats as number)<(r.charged_sats as number))invalid("refund receipt exceeds its family maximum");
 return r as unknown as RefundReceipt;
}
function sameReviewed(a:RefundReceipt,b:RefundReceipt){
 for(const k of ["gid","oid","kind","cause","txid","refund_address","charged_sats","maximum_charge_sats","to_buyer_sats","fee_sats","buyer_fee_sats","merchant_fee_sats"] as const)
  if(a[k]!==b[k])return false;
 return true;
}
export interface AttendedRefundTransport { call(method:"GET"|"POST",path:string,value?:unknown):Promise<unknown> }
async function request(transport:AttendedRefundTransport,path:string,body?:unknown){
 return transport.call(body===undefined?"GET":"POST",path,body);
}
export async function inspectAttendedRefund(gid:string,transport:AttendedRefundTransport){
 if(!gidPattern.test(gid))invalid("unknown refund group");
 const receipt=validateRefundReceipt(await request(transport,`/operator/refunds/${gid}`));
 if(receipt.gid!==gid)throw new ControllerError({code:"invalid",message:"refund receipt identity differs from the command"});
 return receipt;
}
export async function runAttendedRefundTransport(command:AttendedRefundCommand,transport:AttendedRefundTransport){
 if(command.operation==="refund"){const receipt=validateRefundReceipt(await request(transport,`/operator/orders/${command.oid}/refunds`,{kind:command.kind,cause:command.cause}),command.oid);if(receipt.kind!==command.kind||receipt.cause!==command.cause)throw new ControllerError({code:"invalid",message:"refund receipt identity differs from the command"});return receipt;}
 const current=await inspectAttendedRefund(command.gid,transport);
 if(current.txid!==command.txid)throw new ControllerError({code:"refused",message:"reviewed refund transaction is not current; inspect before broadcast"});
 if(!current.acknowledged)throw new ControllerError({code:"refused",message:"current refund bytes are not acknowledged; inspect before broadcast"});
 const returned=validateRefundReceipt(await request(transport,`/operator/refunds/${command.gid}/broadcast`,{txid:command.txid,confirm:command.gid}));
 if(returned.gid!==command.gid||!sameReviewed(current,returned))throw new ControllerError({code:"unavailable",message:"refund broadcast response differs from the reviewed receipt; inspect the existing group"});
 return returned;
}
export async function runAttendedRefundCommand(command:AttendedRefundCommand,url:string,token:string){
 return runAttendedRefundTransport(command,{call:async(method,path,value)=>{
  const response=await fetch(url+path,{method,headers:{...SINGLE_USE,Authorization:`Bearer ${token}`,"Content-Type":"application/json"},...(method==="GET"?{}:{body:JSON.stringify(value)})});
  if(!response.ok)throw new ControllerError({code:"invalid",message:`refund command failed with HTTP ${response.status}`});
  return await response.json();
 }});
}
