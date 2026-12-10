import { rename, writeFile, mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { id,int,lex,many,obj,only,unique } from "../training/fields.js";
import type { Window } from "../training/policy.js";
import type { Inspection } from "./inspect.js";
import {
  planBatch,readApplications,type PriorArrangement,type RouteUse,type Visit,
} from "./calendar.js";
import { issueVisitReceipt } from "./reconcile.js";
import { publish,readJSON } from "../wire/files.js";

export type CommitmentState="active"|"released"|"recorded";

export interface CancellationEvent {
  seq:number;
  visit:string;
  reason:string;
  tick:number;
  mode:"released"|"recorded";
  released:{stations:string[];groups:string[];window:Window}|null;
  atBatch:number;
}

export interface Commitment {
  id:string;
  order:number;
  batchIndex:number;
  batch:string;
  application:Visit;
  stations:string[];
  allocated:Window;
  routes:RouteUse[];
  groups:string[];
  state:CommitmentState;
  cancellation?:CancellationEvent;
  receipt?:{file:string;checksum:string};
}

export interface Ledger {
  schema:1;
  event:string;
  request:Window & {cutoff:number};
  batches:{label:string;applications:Visit[]}[];
  commitments:Commitment[];
  cancellations:CancellationEvent[];
  sequence:number;
}

export interface BookResult {
  ledger:string;
  batch:string;
  batchIndex:number;
  confirmed:{id:string;allocated:Window;groups:string[];receipt?:{file:string;checksum:string}}[];
  declined:{visit:string;code:string;message:string}[];
  groupUsage:{group:string;windows:Window[]}[];
}

export function createLedger(view:Inspection):Ledger {
  return {schema:1,event:view.rules.event,request:{...view.asked},batches:[],commitments:[],
    cancellations:[],sequence:0};
}

export function parseLedger(raw:unknown):Ledger {
  const data=obj(raw,"visit ledger");
  only(data,["schema","event","request","batches","commitments","cancellations","sequence"],"ledger");
  if (data.schema!==1) throw new Error("unsupported visit ledger schema");
  const event=id(data.event,"event");
  const request=obj(data.request,"ledger request");
  only(request,["start","end","cutoff"],"ledger request");
  const ledgerRequest={start:int(request.start,"start",0,999999),end:int(request.end,"end",1,1_000_000),
    cutoff:int(request.cutoff,"cutoff",0,1_000_000)};
  const batches=many(data.batches,"batches",0,200,rawBatch=>{
    const batch=obj(rawBatch,"ledger batch");
    only(batch,["label","applications"],"ledger batch");
    const label=id(batch.label,"batch label");
    // Applications are re-validated against the rule stations carried by the
    // first batch's evidence view at use time; here only shape is checked.
    const applications=many(batch.applications,"applications",1,80,rawApp=>{
      const row=obj(rawApp,"application");
      only(row,["id","start","end","duration","stations"],"application");
      const start=int(row.start,"start",0,999999);
      const end=int(row.end,"end",start+1,1_000_000);
      const stations=many(row.stations,"stations",1,60,entry=>id(entry,"station"));
      unique(stations,"requested station");
      return {id:id(row.id,"visit"),start,end,duration:int(row.duration,"duration",1,end-start),
        stations:stations.sort(lex)} satisfies Visit;
    });
    return {label,applications};
  });
  const commitments=many(data.commitments,"commitments",0,4800,rawCommit=>{
    const row=obj(rawCommit,"commitment");
    only(row,["id","order","batchIndex","batch","application","stations","allocated","routes","groups",
      "state","cancellation","receipt"],"commitment");
    const allocated=obj(row.allocated,"allocated");
    const state=id(row.state,"commitment state") as CommitmentState;
    if (state!=="active"&&state!=="released"&&state!=="recorded") throw new Error("unknown commitment state");
    const stations=many(row.stations,"commitment stations",1,60,entry=>id(entry,"station"));
    unique(stations,"commitment station");
    return {
      id:id(row.id,"visit"),order:int(row.order,"order",0,100000),
      batchIndex:int(row.batchIndex,"batch index",0,200),batch:id(row.batch,"batch"),
      application:row.application as Visit,stations:stations.sort(lex),
      allocated:{start:int(allocated.start,"allocated.start"),end:int(allocated.end,"allocated.end")},
      routes:row.routes as RouteUse[],groups:many(row.groups,"groups",1,60,g=>id(g,"group")),
      state,cancellation:row.cancellation as CancellationEvent|undefined,
      receipt:row.receipt as Commitment["receipt"],
    } satisfies Commitment;
  });
  const cancellations=many(data.cancellations,"cancellations",0,4800,rawCancel=>{
    const row=obj(rawCancel,"cancellation");
    only(row,["seq","visit","reason","tick","mode","released","atBatch"],"cancellation");
    const mode=id(row.mode,"cancellation mode");
    if (mode!=="released"&&mode!=="recorded") throw new Error("unknown cancellation mode");
    return {seq:int(row.seq,"cancellation seq",1,100000),visit:id(row.visit,"visit"),
      reason:String(row.reason),tick:int(row.tick,"tick",0,1_000_000),mode,
      released:row.released as CancellationEvent["released"],
      atBatch:int(row.atBatch,"at batch",0,200)} satisfies CancellationEvent;
  });
  unique(commitments.map(row=>row.id),"ledger visit");
  return {schema:1,event,request:ledgerRequest,batches,commitments,cancellations,
    sequence:int(data.sequence,"sequence",0,100000)};
}

export async function readLedger(path:string):Promise<Ledger|null> {
  try {
    return parseLedger(await readJSON(path,32*1024*1024));
  } catch (error) {
    if (error instanceof Error && /ENOENT|no such file/i.test(error.message)) return null;
    throw error;
  }
}

export async function writeLedger(path:string,ledger:Ledger):Promise<void> {
  await mkdir(dirname(path),{recursive:true});
  const temporary=join(dirname(path),"."+path.split(/[\\/]/).pop()+"."+
    Math.random().toString(36).slice(2)+".tmp");
  try {
    await writeFile(temporary,JSON.stringify(ledger,null,2)+"\n",{mode:0o600});
    await rename(temporary,path);
  } catch (error) {
    await unlink(temporary).catch(()=>{});
    throw error;
  }
}

function priorFromLedger(ledger:Ledger):PriorArrangement[] {
  return ledger.commitments
    .filter(item=>item.state!=="released")
    .map(item=>({id:item.id,start:item.allocated.start,end:item.allocated.end,
      stations:item.stations,groups:item.groups}));
}

export async function bookBatch(
  view:Inspection,applicationsInput:unknown,ledgerPath:string,label:string,dir?:string,
):Promise<BookResult> {
  const applications=readApplications(applicationsInput,view);
  let ledger=await readLedger(ledgerPath);
  if (!ledger) ledger=createLedger(view);
  if (ledger.event!==view.rules.event ||
      ledger.request.start!==view.asked.start || ledger.request.end!==view.asked.end ||
      ledger.request.cutoff!==view.asked.cutoff) {
    throw new Error("ledger belongs to a different event or reporting window");
  }
  const known=new Set(ledger.commitments.map(item=>item.id));
  if (applications.some(app=>known.has(app.id))) throw new Error("visit id already booked in ledger");

  const plan=planBatch(view,applications,[...priorFromLedger(ledger)]);
  const batchIndex=ledger.batches.length;
  ledger.batches.push({label:id(label,"batch label"),applications});

  if (dir) await mkdir(dir,{recursive:true});
  const confirmed:BookResult["confirmed"]=[];
  const newCommitments:Commitment[]=[];
  for (const assignment of plan.assignments) {
    if (assignment.status!=="confirmed" || !assignment.allocated || !assignment.routes) continue;
    const application=applications.find(app=>app.id===assignment.visit)!;
    const receipt=issueVisitReceipt(view,assignment,application,assignment.visit);
    let receiptFile:string|undefined;
    if (dir) {
      receiptFile=join(dir,assignment.visit+".receipt.json");
      // publish() creates with wx semantics and never overwrites an issued file.
      await publish(receiptFile,receipt);
    }
    const commitment:Commitment={
      id:assignment.visit,order:ledger.sequence+assignment.order+1,batchIndex,batch:label,
      application,stations:[...application.stations],
      allocated:{...assignment.allocated},routes:assignment.routes,groups:assignment.groups,
      state:"active",
      ...(receiptFile?{receipt:{file:receiptFile,checksum:receipt.checksum}}:{}),
    };
    newCommitments.push(commitment);
    confirmed.push({id:assignment.visit,allocated:commitment.allocated,groups:commitment.groups,
      ...(receiptFile?{receipt:{file:receiptFile,checksum:receipt.checksum}}:{})});
  }
  ledger.commitments.push(...newCommitments);
  ledger.sequence+=applications.length;
  await writeLedger(ledgerPath,ledger);
  return {ledger:ledgerPath,batch:label,batchIndex,confirmed,
    declined:plan.declined.map(row=>({visit:row.visit,code:row.code,message:row.message})),
    groupUsage:plan.groupUsage};
}

export function cancelCommitment(ledger:Ledger,visitId:string,reason:string,tick:number):CancellationEvent {
  const visit=id(visitId,"visit");
  const text=reason.trim();
  if (!text) throw new Error("cancellation requires a reason");
  const commitment=ledger.commitments.find(item=>item.id===visit);
  if (!commitment) throw new Error("no confirmed application "+visit);
  if (commitment.cancellation) throw new Error("application "+visit+" already cancelled");
  const atBatch=ledger.batches.length;
  const mode:CancellationEvent["mode"]=tick<commitment.allocated.start ? "released" : "recorded";
  const event:CancellationEvent={
    seq:ledger.cancellations.length+1,visit,reason:text,tick,mode,atBatch,
    released:mode==="released"
      ? {stations:[...commitment.stations],groups:[...commitment.groups],window:{...commitment.allocated}}
      : null,
  };
  commitment.state=mode;
  commitment.cancellation=event;
  ledger.cancellations.push(event);
  return event;
}

export async function withdrawVisit(ledgerPath:string,visitId:string,reason:string,tick:number):
  Promise<CancellationEvent & {ledger:string}> {
  const ledger=await readLedger(ledgerPath);
  if (!ledger) throw new Error("ledger does not exist: "+ledgerPath);
  const event=cancelCommitment(ledger,visitId,reason,tick);
  await writeLedger(ledgerPath,ledger);
  return {...event,ledger:ledgerPath};
}

export interface ReleaseAudit {
  ledger:string;
  releases:(CancellationEvent & {label?:string})[];
  recorded:CancellationEvent[];
  reuses:{visit:string;batch:string;batchIndex:number;allocated:Window;
    stations:string[];groups:string[];releasedBy:string;kind:"station"|"group";resource:string}[];
}

export function auditLedger(ledger:Ledger,path?:string):ReleaseAudit {
  const releases=ledger.cancellations.filter(event=>event.mode==="released");
  const recorded=ledger.cancellations.filter(event=>event.mode==="recorded");
  const reuses:ReleaseAudit["reuses"]=[];
  for (const release of releases) {
    // atBatch is the index the next booked batch will receive; batches already
    // on the ledger have smaller indices.
    const after=ledger.commitments.filter(item=>item.batchIndex>=release.atBatch);
    for (const commitment of after) {
      if (release.released) {
        for (const station of release.released.stations) {
          if (commitment.stations.includes(station) &&
              overlapWindows(commitment.allocated,release.released.window)) {
            reuses.push({visit:commitment.id,batch:commitment.batch,batchIndex:commitment.batchIndex,
              allocated:commitment.allocated,stations:commitment.stations,groups:commitment.groups,
              releasedBy:release.visit,kind:"station",resource:station});
          }
        }
        for (const group of release.released.groups) {
          if (commitment.groups.includes(group) &&
              overlapWindows(commitment.allocated,release.released.window)) {
            reuses.push({visit:commitment.id,batch:commitment.batch,batchIndex:commitment.batchIndex,
              allocated:commitment.allocated,stations:commitment.stations,groups:commitment.groups,
              releasedBy:release.visit,kind:"group",resource:group});
          }
        }
      }
    }
  }
  return {ledger:path??"",releases,recorded,reuses};
}

function overlapWindows(a:Window,b:Window) {
  return Math.max(a.start,b.start)<Math.min(a.end,b.end);
}
