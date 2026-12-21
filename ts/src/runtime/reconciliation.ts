import {backendReference,sameBackend,RecoveryCommand,type RecoveryBackendReference} from "../storage/ssh-journal.ts";
import { SINGLE_USE } from "../http-client.ts";
import {confirmControllerReceipt} from "./remote-controller-proof.ts";
import { readFileSync, openSync, closeSync, fsyncSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { nextProof } from "../controller/prover-http.ts";
import { preparedPipeline, excludePreparedSpend } from "./prepared-recovery.ts";
import { HttpRpcPeer } from "../controller/chain-rpc.ts";
import { runControllerRecovery, completePreparedReplay, queryRootAnchors } from "./controller-recovery.ts";
import { Effect } from "effect";
import { ApplicationError, checked } from "../application/records.ts";
import { fields, proofHash, type ControllerReceipt, type RecoveryInventory } from "../application/reconciliation-records.ts";
import { relayCommitments, type RestoredDelivery } from "../application/restored-delivery.ts";
import type { RecoveryController } from "../application/reconciliation.ts";
import { BitcoinRpc } from "../bitcoin/rpc.ts";
import { carriesCommitmentRoot } from "../bitcoin/commitment.ts";
import { object, integer, hex } from "../bitcoin/validation.ts";
import type { RuntimeConfig } from "./config.ts";
import {decodeRecord} from "../controller/journal-protocol.ts";

const unavailable=()=>new ApplicationError({code:"unavailable",message:"controller recovery evidence unavailable or changed"});
interface Host { recovery_backend?:RecoveryBackendReference; network: "mainnet" | "regtest"; controller:{journal_dir:string;journal_name?:string;operator_wallet:string};
  spaced:{url:string;cookie_file:string}; subs:{url:string;write_url?:string} }
function host(file:string,network:RuntimeConfig["network"],backend:RecoveryBackendReference|undefined):Host{
  const raw=readFileSync(file);if(raw.length>65536)throw unavailable();
  const v=object(JSON.parse(raw.toString("utf8"))),c=object(v.controller),s=object(v.spaced),u=object(v.subs);
  for(const item of [c.journal_dir,c.operator_wallet,s.url,s.cookie_file,u.url])if(typeof item!=="string"||!item||item.length>4096)throw unavailable();
  if(c.journal_name!==undefined&&(typeof c.journal_name!=="string"||!/^[a-zA-Z0-9_-]{1,64}$/.test(c.journal_name)))throw unavailable();
  if(v.network!==(network==="main"?"mainnet":"regtest"))throw unavailable();
  const remote=v.recovery_backend===undefined?undefined:backendReference(v.recovery_backend);
  if(!sameBackend(backend,remote))throw unavailable();
  return v as unknown as Host;
}
/** Run the TypeScript controller recovery implementation in this process.
 * Inventory contains neither wallet credentials nor transaction bytes. Parent
 * retains store ownership. */
function runController(file:string,config:RuntimeConfig,input:RecoveryInventory){
  return Effect.tryPromise({try:()=>runControllerRecovery(file,config,input),catch:error=>{if(process.env.SUBSPACE_RECOVERY_DEBUG==="1")process.stderr.write(`controller recovery: ${error instanceof Error?error.stack??error.message:String(error)}\n`);return unavailable();}});
}
function confirmController(h:Host,receipt:ControllerReceipt){
  return checked(()=>{
    if(h.recovery_backend){const b=h.recovery_backend;confirmControllerReceipt(new RecoveryCommand(b.node,b.client,b.config),receipt,proofHash);return;}
    if(receipt.statement.version!==1)throw unavailable();
    const name=h.controller.journal_name??"runner",directory=resolve(h.controller.journal_dir);
    if(existsSync(join(directory,name+".down")))throw unavailable();
    const file=join(directory,name+".jsonl"),lines=readFileSync(file,"utf8").trim().split("\n");
    if(receipt.position!==lines.length||lines.some((line,index)=>(decodeRecord(line) as {seq?:unknown}).seq!==index+1))throw unavailable();
    const row=decodeRecord(lines[receipt.position-1]!) as {[key:string]:unknown};
    fields(row,"seq,kind,statement,proofHash");
    if(row.seq!==receipt.position||row.kind!=="store_reconciliation"||row.proofHash!==receipt.proofHash||proofHash(row.statement)!==receipt.proofHash)throw unavailable();
    const fd=openSync(file,"r"),dir=openSync(directory,"r");
    try{fsyncSync(fd);fsyncSync(dir);}finally{closeSync(fd);closeSync(dir);}
  });
}
function verify(config:RuntimeConfig,h:Host,receipt:ControllerReceipt, delivered:readonly RestoredDelivery[]=[]){
  return Effect.tryPromise({try:async()=>{
    const s=receipt.statement,{wallet:_wallet,...c}=config.core,node=new BitcoinRpc(c),spaced=new BitcoinRpc({url:h.spaced.url,cookiePath:h.spaced.cookie_file});
    const rpc=(client:BitcoinRpc,method:string,...params:unknown[])=>Effect.runPromise(client.call(method,...params));
    const tip=object(await rpc(node,"getblockchaininfo"));if(tip.chain!==config.network||tip.bestblockhash!==s.tipHash||tip.blocks!==s.tipHeight)throw unavailable();
    const info=object(await rpc(spaced,"getserverinfo")),wallet=object(await rpc(spaced,"walletgetinfo",h.controller.operator_wallet));
    if(info.network!==(config.network==="main"?"mainnet":"regtest")||object(info.tip).hash!==s.tipHash||wallet.tip!==s.tipHeight)throw unavailable();
    const known=new Set<string>();let complete=false;
    for(let page=0;page<1000;page++){
      const rows=await rpc(spaced,"walletlisttransactions",h.controller.operator_wallet,100,page*100);
      if(!Array.isArray(rows))throw unavailable();for(const row of rows)known.add(hex(object(row).txid));
      if(rows.length<100){complete=true;break;}
    }
    if(!complete||s.entries.some(e=>e.walletTxid!==null&&!known.has(e.walletTxid)))throw unavailable();
    if(s.version!==1){
      if(!h.recovery_backend || wallet.scanning===true)throw unavailable();
      await excludePreparedSpend(s.prepared,{call:(method,...args)=>rpc(node,method,...args)},
        {call:(method,...args)=>rpc(spaced,method,...args)},known,new BitcoinRpc({...c,timeoutMs:30_000}));
    }
    if (delivered.length) {
      const anchors=await queryRootAnchors(new HttpRpcPeer(h.spaced.url,h.spaced.cookie_file));
      if (!anchors.length) throw unavailable();
      const block=object(object(anchors[0]).block), height=integer(block.height);
      if (block.hash !== undefined && await rpc(node,"getblockhash",height) !== hex(block.hash)) throw unavailable();
      for (const delivery of delivered) {
        const sale = s.entries.find(e => e.entry === delivery.entry);
        if (!sale || sale.observation?.anchorHeight !== height) throw unavailable();
        for (const [root, expected] of relayCommitments(delivery)) {
          if (root === sale.root) continue; // The transaction check below covers the original batch.
          const relay = object(await rpc(spaced,"getcommitment",sale.space,root));
          if (relay.state_root !== root || relay.block_height !== expected) throw unavailable();
        }
      }
    }
    for(const row of s.entries)if(row.observation){
      const o=row.observation;let tx:ReturnType<typeof object>;
      if(o.minedHeight!==null){const block=await rpc(node,"getblockhash",o.minedHeight);tx=object(await rpc(node,"getrawtransaction",o.txid,true,block));
        const header=object(await rpc(node,"getblockheader",block));if(tx.blockhash!==block||header.hash!==block||integer(header.height)!==o.minedHeight||integer(header.confirmations)!==s.tipHeight-o.minedHeight+1)throw unavailable();
      }else{await rpc(node,"getmempoolentry",o.txid);tx=object(await rpc(node,"getrawtransaction",o.txid,true));if(tx.blockhash!==undefined)throw unavailable();}
      if(tx.txid!==o.txid||!Array.isArray(tx.vin)||!tx.vin.map(object).some(i=>`${hex(i.txid)}:${integer(i.vout)}`===row.delegate)||
        !carriesCommitmentRoot(tx,row.root))throw unavailable();
      const root=await rpc(spaced,"getcommitment",row.space,row.root);
      if(o.rootHeight===null?root!==null:root===null||object(root).state_root!==row.root||object(root).block_height!==o.rootHeight)throw unavailable();
    }
    for(const row of s.spaces){
      const chain=await rpc(spaced,"getcommitment",row.space);if((chain===null?null:object(chain).state_root)!==row.chainRoot)throw unavailable();
      const response=await fetch(h.subs.url.replace(/\/$/,"")+`/spaces/${row.space}/pipeline`,{redirect:"error",headers:SINGLE_USE,signal:AbortSignal.timeout(30000)});
      if(!response.ok)throw unavailable();const pipeline=object(await response.json());
      if(s.version!==1) preparedPipeline(s.prepared,pipeline);
      if(s.version===3){
        const input = await nextProof(h.subs.url, row.space);
        if (!input || input.length < 17 || !s.prepared.proving ||
            input.readBigUInt64LE(9) !== BigInt(s.prepared.index) ||
            createHash("sha256").update(input).digest("hex") !== s.prepared.proving.inputDigest ||
            input.subarray(1,9).toString("hex") !== s.prepared.proving.nativeId ||
            input[0] !== (s.prepared.proving.kind === "step" ? 0 : 1)) throw unavailable();
      }
      if((pipeline.root??null)!==row.subsRoot||(pipeline.txid??null)!==row.subsTxid)throw unavailable();
    }
    if(object(await rpc(node,"getblockchaininfo")).bestblockhash!==s.tipHash||object(object(await rpc(spaced,"getserverinfo")).tip).hash!==s.tipHash)throw unavailable();
  },catch:unavailable});
}
export function controllerRecovery(config:RuntimeConfig,file:string):RecoveryController{
  const h=host(file,config.network,config.recoveryBackend);
  // These promises do not consume an AbortSignal. Do not close storage
  // or release the installation lock while a native call can still run.
  return {
    run:(input,prepared)=>Effect.uninterruptible(runController(file,config,{...input,...prepared})),
    verify:(receipt,delivered)=>Effect.uninterruptible(verify(config,h,receipt,delivered)),
    confirm:receipt=>confirmController(h,receipt),
    completePrepared:receipt=>checked(()=>completePreparedReplay(file,config,receipt))};
}
