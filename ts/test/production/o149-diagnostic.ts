import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const text=(value:unknown,maximum=64)=>typeof value==="string"&&value.length<=maximum?value:null;
const object=(value:unknown)=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
const milliseconds=(value:unknown)=>Number.isSafeInteger(value)?value as number:null;
function write(outputs:readonly (string|undefined)[],diagnostic:Record<string,unknown>):string|null {
 const bytes=JSON.stringify(diagnostic)+"\n";let written:string|null=null;
 for(const output of new Set(outputs.filter((value):value is string=>typeof value==="string"&&value.length>0))){
  mkdirSync(output,{recursive:true,mode:0o700});written=join(output,"O149-diagnostic.json");writeFileSync(written,bytes,{mode:0o600});
 }
 return written;
}
/** Fixed-shape diagnostic; it deliberately omits paths, stdout, stderr and host details. */
export function retainO149Diagnostic(sourceDirectory:string,outputs:readonly (string|undefined)[]):string|null {
 const failurePath=join(sourceDirectory,"O149-live-replay-failure.json"),replayPath=join(sourceDirectory,"O149-live-replay.json");
 if(existsSync(failurePath)){
  let row:Record<string,unknown>;try{row=object(JSON.parse(readFileSync(failurePath,"utf8")));}catch{return null;}
  const child=object(row.childNode),stderr=text(row.stderrTail,4096)??"",match=/off-host recovery unavailable operation=([a-z-]{1,64}) code=([a-z-]{1,64})/.exec(stderr);
  return write(outputs,{version:1,case:"O149",outcome:"failure",childNodeVersion:text(child.version),wallMilliseconds:milliseconds(row.wallMilliseconds),
    operation:match?.[1]??null,code:match?.[2]??null});
 }
 if(!existsSync(replayPath))return null;
 let row:Record<string,unknown>;try{row=object(JSON.parse(readFileSync(replayPath,"utf8")));}catch{return null;}
 if(row.withinRestoreRequirement!==false&&row.withinRestoreRequirement!==true)return null;
 const child=object(row.childNode),outcome=row.withinRestoreRequirement===false?"threshold_exceeded":"success";
 return write(outputs,{version:1,case:"O149",outcome,childNodeVersion:text(child.version)??text(row.nodeVersion),wallMilliseconds:milliseconds(row.wallMilliseconds),
   operation:null,code:null});
}
