import {createServer} from "node:http";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import type {TestContext} from "node:test";
import type {RuntimeConfig} from "../../src/runtime/config.ts";
import type {runtimeFixture} from "./runtime-fixture.ts";

export async function recoveryHost(t:TestContext,core:Awaited<ReturnType<typeof runtimeFixture>>,config:RuntimeConfig){
  const state={root:null as string|null,chainRoot:null as string|null,txid:null as string|null,walletTip:core.state.height,
    walletIds:[] as string[],network:"regtest",input:"d".repeat(64),txRoot:"a".repeat(64),transactionId:"c".repeat(64),
    mempool:[] as string[],recipient:"51",attachCalls:[] as string[],mined:true,pausePipeline:false,
    holdWallet:false,walletWaiting:false,releaseWallet:null as null|(()=>void),holdRaw:false,
    transactions:{} as Record<string,{txid?:string;input?:string;vout?:number;root?:string;script?:string;outputs?:string[];hex?:string;mined?:boolean;absent?:boolean}>};
  core.state.mutate=call=>{
    if(call.method==="getserverinfo")return{result:{network:state.network,tip:{hash:core.state.hash},ready:true}};
    if(call.method==="walletgetinfo")return{result:{tip:state.walletTip}};
    if(call.method==="walletlisttransactions"){
      const value={result:state.walletIds.map(txid=>({txid}))};
      if(!state.holdWallet)return value;
      state.holdWallet=false;state.walletWaiting=true;
      return new Promise(resolve=>{state.releaseWallet=()=>resolve(value);});
    }
    if(call.method==="getcommitment")return{result:state.chainRoot?{state_root:state.chainRoot,block_height:90}:null};
    if(call.method==="getblockhash"&&call.params[0]!==0)return{result:"b".repeat(64)};
    if(call.method==="gettxspendingprevout"){
      const outputs=Array.isArray(call.params[0])?call.params[0] as {txid?:unknown;vout?:unknown}[]:[];
      return{result:outputs.map(o=>{
        const spender=state.mempool.find(id=>{
          const spec=state.transactions[id]??{};
          return (spec.input??state.input)===o.txid&&(spec.vout??0)===o.vout;
        });
        return{txid:o.txid,vout:o.vout,...(spender?{spendingtxid:spender}:{})};
      })};
    }
    if(call.method==="getrawmempool")return{result:state.mempool};
    if(call.method==="getmempoolentry")return state.mempool.includes(call.params[0] as string)?{result:{time:1,height:core.state.height}}:{code:-5,message:"Transaction not in mempool"};
    if(call.method==="decoderawtransaction")return{result:{txid:state.transactionId}};
    if(call.method==="getrawtransaction"){
      if(call.params[1]===false){
        const value={result:"aa"};
        if(!state.holdRaw)return value;
        state.holdRaw=false;
        return new Promise(()=>{});
      }
      const requested=typeof call.params[0]==="string"?call.params[0]:state.transactionId,specific=state.transactions[requested]??{};
      if(specific.absent)return{code:-5,message:"No such mempool or blockchain transaction"};
      // A real unconfirmed parent spends a different, confirmed outpoint.
      const funding="0".repeat(64),parent=requested===state.input;
      if(requested===funding)return{result:{txid:funding,blockhash:"b".repeat(64),confirmations:1}};
      const mined=specific.mined??state.mined,root=specific.root??state.txRoot;
      return{result:{txid:specific.txid??(parent?requested:state.transactionId),hex:specific.hex??"aa",...(mined?{blockhash:"b".repeat(64),confirmations:1}:{}),
        vin:[{txid:specific.input??(parent?funding:state.input),vout:specific.vout??0}],vout:(specific.outputs??[specific.script??"6a5220"+root]).map(hex=>({scriptPubKey:{hex}}))}};
    }
    if(call.method==="getrootanchors")return{result:[{block:{height:core.state.height}}]};
    return undefined;
  };
  const server=createServer(async(request,response)=>{
    for await(const _chunk of request){}
    let value:unknown={root:state.root,txid:state.txid};
    if(request.url==="/rpc/endpoints")value={wallet:"mock-operator-wallet"};
    else if(request.url==="/rpc/spaced")value={result:{network:state.network,tip:{hash:core.state.hash}}};
    else if(request.url?.includes("/pipeline")){
      while(state.pausePipeline)await new Promise(done=>setTimeout(done,25));
      value={root:state.root,txid:state.txid,last_txid:state.txid};
    }
    else if(request.url?.includes("/handles/"))value={commitment_root:state.root,script_pubkey:state.recipient};
    else if(request.url?.endsWith("/commit/status"))value={};
    else if(request.url?.endsWith("/commit/txid")){
      const chunks=[];for await(const part of request)chunks.push(Buffer.from(part));
      const body=JSON.parse(Buffer.concat(chunks).toString()||"{}") as {txid?:string};state.attachCalls.push(body.txid??"");state.txid=body.txid??state.txid;value={success:true};
    }
    response.writeHead(200,{"Content-Type":"application/json"});response.end(JSON.stringify(value));
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address();if(!address||typeof address==="string")throw Error("missing subs fixture");
  t.after(()=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();}));
  const root=join(core.root,"controller-recovery"),journal=join(root,"journal");mkdirSync(journal,{recursive:true});
  const host={network:"regtest",store:{implementation:"typescript",url:`http://127.0.0.1:${config.listen.operator}`,
    operator_token_file:config.credentials.operator,db:config.database,journal_dir:config.journalDirectory},
    controller:{dir:join(root,"state"),journal_dir:journal,operator_wallet:"mock-operator-wallet"},
    bitcoind:{url:config.core.url,cookie_file:config.core.cookiePath},spaced:{url:config.core.url,cookie_file:config.core.cookiePath},
    subs:{url:`http://127.0.0.1:${address.port}`,data_dir:join(root,"subs"),stop_command:["/bin/false"],start_command:["/bin/false"],capabilities:{attach_txid:true}},
    relay:{url:"http://127.0.0.1:9"},verifier:join(root,"mock-verifier")};
  const file=join(root,"host.json");writeFileSync(file,JSON.stringify(host),{mode:0o600});
  return{state,host,file,journal};
}
