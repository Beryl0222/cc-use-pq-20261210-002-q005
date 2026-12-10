import type { Document,Evidence } from "../wire/bundles.js";
import { digest } from "../wire/notation.js";
import { id,int,lex,many,obj,only,sha,unique } from "../training/fields.js";
import { readRules,type Rules,type Window } from "../training/policy.js";
import { inspect,request,type Inspection } from "./inspect.js";
import { ordered } from "./archive.js";
import {
  type Assignment,type CalendarPlan,type RouteUse,type Visit,
  calendar,readApplications,
} from "./calendar.js";

export interface BundleProof { file:string; code:string; from:number; to:number; sha:string }

export interface VisitReceiptBody {
  schema:1;
  kind:"visit-receipt";
  label:string;
  event:string;
  rules:Rules;
  request:Window & {cutoff:number};
  application:Visit;
  allocation:Window;
  routes:RouteUse[];
  groups:string[];
  references:Evidence[];
  bundles:BundleProof[];
}

export interface VisitBatchBody {
  schema:1;
  kind:"visit-batch";
  label:string;
  event:string;
  rules:Rules;
  request:Window & {cutoff:number};
  applications:Visit[];
  plan:CalendarPlan;
  references:Evidence[];
  bundles:BundleProof[];
}

export interface VisitEnvelope { body:VisitReceiptBody|VisitBatchBody; checksum:string }

function referencesFor(routes:RouteUse[]):Evidence[] {
  const found=new Map<string,Evidence>();
  for (const route of routes) for (const trial of route.trials) {
    const evidence:Evidence={file:trial.file,publisher:trial.publisher,bundle:trial.bundle,
      from:trial.from,to:trial.to,sha:trial.sha};
    found.set(evidence.file+"/"+evidence.from,evidence);
  }
  return [...found.values()].sort((a,b)=>lex(a.file,b.file)||a.from-b.from);
}

function bundlesFor(view:Inspection,references:Evidence[]) {
  const output=new Map<string,BundleProof>();
  const files=new Map<string,Inspection["book"]["sources"]>();
  for (const record of view.book.sources) {
    if (record.status!=="ready") continue;
    const rows=files.get(record.file)??[];
    rows.push(record);
    files.set(record.file,rows);
  }
  for (const row of references) {
    const source=files.get(row.file)?.find(r=>r.code===row.bundle && r.issuer===row.publisher &&
      r.from<row.from && r.to>row.to);
    if (!source) throw new Error("visit evidence does not match approved input");
    output.set(row.file+"/"+source.from,{file:row.file,code:row.bundle,from:source.from,to:source.to,sha:source.sha});
  }
  return [...output.values()].sort((a,b)=>lex(a.file,b.file)||a.from-b.from);
}

export function issueVisitReceipt(view:Inspection,assignment:Assignment,application:Visit,label:string)
  :{body:VisitReceiptBody;checksum:string} {
  if (assignment.status!=="confirmed" || !assignment.allocated || !assignment.routes) {
    throw new Error("cannot issue a reconciliation file for an unconfirmed visit");
  }
  const references=referencesFor(assignment.routes);
  const body:VisitReceiptBody={
    schema:1,kind:"visit-receipt",label:id(label,"receipt label"),event:view.rules.event,
    rules:view.rules,request:view.asked,application,allocation:assignment.allocated,
    routes:assignment.routes,groups:assignment.groups,references,bundles:bundlesFor(view,references),
  };
  return {body,checksum:digest(ordered(body))};
}

export function issueVisitBatch(view:Inspection,plan:CalendarPlan,applicationsInput:unknown,label:string)
  :{body:VisitBatchBody;checksum:string} {
  const applications=readApplications(applicationsInput,view);
  const routes=plan.assignments.flatMap(row=>row.routes??[]);
  const references=referencesFor(routes);
  const body:VisitBatchBody={
    schema:1,kind:"visit-batch",label:id(label,"batch label"),event:view.rules.event,
    rules:view.rules,request:view.asked,applications,plan,
    references,bundles:bundlesFor(view,references),
  };
  return {body,checksum:digest(ordered(body))};
}

function validateProofs(body:{references:Evidence[];bundles:BundleProof[]}) {
  const bundles=many(body.bundles,"visit bundles",1,48000,raw=>{
    const row=obj(raw,"visit bundle");
    only(row,["file","code","from","to","sha"],"visit bundle");
    const from=int(row.from,"bundle start",0,32*1024*1024-1);
    const to=int(row.to,"bundle end",from+1,32*1024*1024);
    return {file:id(row.file,"file"),code:id(row.code,"bundle"),from,to,sha:sha(row.sha,"bundle checksum")};
  });
  unique(bundles.map(row=>row.file+"/"+row.from),"visit bundle");
  const references=many(body.references,"visit references",1,400000,raw=>{
    const row=obj(raw,"visit reference");
    only(row,["file","publisher","bundle","from","to","sha"],"visit reference");
    const from=int(row.from,"reference start",0,32*1024*1024-1);
    const to=int(row.to,"reference end",from+1,32*1024*1024);
    return {file:id(row.file,"file"),publisher:id(row.publisher,"publisher"),bundle:id(row.bundle,"bundle"),
      from,to,sha:sha(row.sha,"reference checksum")};
  });
  unique(references.map(row=>row.file+"/"+row.from),"visit reference");
  for (const row of references) {
    if (!bundles.some(item=>item.file===row.file && item.code===row.bundle &&
      item.from<row.from && item.to>row.to)) {
      throw new Error("visit reference is outside its bundle");
    }
  }
}

export function openVisitEnvelope(raw:unknown):VisitEnvelope {
  const data=obj(raw,"visit reconciliation");
  only(data,["body","checksum"],"visit reconciliation");
  const body=obj(data.body,"body");
  only(body,["schema","kind","label","event","rules","request",
    "application","allocation","routes","groups","references","bundles",
    "applications","plan"],"body");
  if (body.schema!==1 || (body.kind!=="visit-receipt" && body.kind!=="visit-batch")) {
    throw new Error("invalid visit reconciliation schema");
  }
  id(body.label,"label");
  readRules(body.rules);
  request(body.request);
  validateProofs(body as unknown as {references:Evidence[];bundles:BundleProof[]});
  const checksum=sha(data.checksum,"reconciliation checksum");
  if (checksum!==digest(ordered(body))) throw new Error("visit reconciliation changed");
  return {body:body as unknown as VisitReceiptBody|VisitBatchBody,checksum};
}

function evidenceResolves(envelope:VisitEnvelope,files:Document[]):string|null {
  for (const reference of envelope.body.references) {
    const original=files.find(row=>row.label===reference.file);
    const bundle=original?.bundles.find(row=>row.accepted &&
      row.lines.some(line=>line.evidence.from===reference.from && line.evidence.to===reference.to &&
        line.evidence.sha===reference.sha && line.evidence.publisher===reference.publisher &&
        line.evidence.bundle===reference.bundle));
    if (!bundle) return "reference "+reference.file+"/"+reference.from+" cannot be traced to the originals";
  }
  return null;
}

function receiptFeasible(body:VisitReceiptBody,files:Document[]):string|null {
  const view=inspect(body.rules,files,body.request);
  for (const route of body.routes) {
    const station=body.rules.stations.find(item=>item.id===route.station);
    if (!station) return "unknown station "+route.station;
    if (route.lanes.length!==2 || route.lanes[0]===route.lanes[1]) return "route must name two lanes";
    const channels=route.lanes.map(lane=>station.channels.find(item=>item.id===lane));
    if (channels.some(channel=>!channel)) return "route names unknown channel";
    const [a,b]=channels as [Rules["stations"][number]["channels"][number],
      Rules["stations"][number]["channels"][number]];
    if (a.household===b.household) return "route shares a common condition: "+route.station;
    const team=new Map(body.rules.publishers.map(row=>[row.id,row.team]));
    if (team.get(a.observer)===team.get(b.observer)) return "route shares an observation team: "+route.station;
    for (const trial of route.trials) {
      const decision=view.audit.decisions.find(row=>row.row.station===route.station &&
        row.row.name===trial.name && row.row.revision===trial.revision);
      if (!decision || decision.status!=="eligible") {
        return "route trial "+trial.name+" is not currently eligible";
      }
      if (decision.row.start>body.allocation.start || decision.row.end<body.allocation.end) {
        return "route trial "+trial.name+" does not cover the confirmed period";
      }
      if (decision.row.origin.sha!==trial.sha) return "route trial "+trial.name+" frame changed";
    }
  }
  const app=body.application;
  if (body.allocation.end-body.allocation.start!==app.duration) return "allocation duration mismatch";
  if (body.allocation.start<app.start || body.allocation.end>app.end) return "allocation outside application window";
  return null;
}

export interface VisitVerifyResult {
  verified:boolean;
  kind:string;
  label:string;
  field?:string;
  reason?:string;
  checksum:string;
  current?:string;
}

export function verifyVisitReconciliation(value:unknown,files:Document[]):VisitVerifyResult {
  const envelope=openVisitEnvelope(value);
  const base={kind:envelope.body.kind,label:envelope.body.label,checksum:envelope.checksum};
  const traceError=evidenceResolves(envelope,files);
  if (traceError) return {...base,verified:false,field:"references",reason:traceError};
  if (envelope.body.kind==="visit-receipt") {
    const reason=receiptFeasible(envelope.body as VisitReceiptBody,files);
    if (reason) return {...base,verified:false,field:"body.routes",reason};
    return {...base,verified:true};
  }
  const body=envelope.body as VisitBatchBody;
  const view=inspect(body.rules,files,body.request);
  const freshPlan=calendar(view,body.applications);
  const rebuild=issueVisitBatch(view,freshPlan,body.applications,body.label);
  const field=firstDiff(body,rebuild.body,"body");
  return {...base,verified:field===null&&rebuild.checksum===envelope.checksum,
    field:field??undefined,current:rebuild.checksum};
}

function firstDiff(left:unknown,right:unknown,path:string):string|null {
  if (left===right) return null;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length!==right.length) return path+".length";
    for (let i=0;i<left.length;i++) {
      const change=firstDiff(left[i],right[i],path+"["+i+"]");
      if (change) return change;
    }
    return null;
  }
  if (left && right && typeof left==="object" && typeof right==="object") {
    const a=left as Record<string,unknown>,b=right as Record<string,unknown>;
    for (const key of [...new Set([...Object.keys(a),...Object.keys(b)])].sort(lex)) {
      const change=firstDiff(a[key],b[key],path+"."+key);
      if (change) return change;
    }
    return null;
  }
  return path;
}
