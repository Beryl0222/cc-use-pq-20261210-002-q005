import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp,readFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "../src/reports/inspect.js";
import { calendar,planBatch } from "../src/reports/calendar.js";
import { auditLedger,bookBatch,cancelCommitment,createLedger,parseLedger,writeLedger } from "../src/reports/ledger.js";
import { verifyVisitReconciliation } from "../src/reports/reconcile.js";
import { check,parse,run,sheet } from "./example.js";

const visitRule={
  event:"VisitDesk",
  requiredDuration:10,
  stations:[
    {id:"A",label:"甲台",channels:[
      {id:"A1",household:"H1",observer:"g1"},
      {id:"A2",household:"H2",observer:"g2"},
      {id:"A3",household:"H3",observer:"g3"},
      {id:"A4",household:"H4",observer:"g4"},
    ]},
    {id:"B",label:"乙台",channels:[
      {id:"B1",household:"H1",observer:"g1"},
      {id:"B2",household:"H2",observer:"g2"},
      {id:"B3",household:"H3",observer:"g3"},
      {id:"B4",household:"H4",observer:"g4"},
    ]},
  ],
  publishers:[
    {id:"g1",role:"observer",team:"T1",stations:["A","B"]},
    {id:"g2",role:"observer",team:"T2",stations:["A","B"]},
    {id:"g3",role:"observer",team:"T3",stations:["A","B"]},
    {id:"g4",role:"observer",team:"T4",stations:["A","B"]},
    {id:"rv",role:"reviewer",team:"RV",stations:["A","B"]},
  ],
};
const visitQuery={start:0,end:120,cutoff:20};

function visitDocs(late=false) {
  const trials=[
    run("a1","A","A1",0,100),
    run("a2","A","A2",0,100),
    run("a3","A","A3",late?15:0,100),
    run("a4","A","A4",late?15:0,100),
    run("b1","B","B1",0,100),
    run("b2","B","B2",0,100),
    run("b3","B","B3",0,100),
    run("b4","B","B4",0,100),
  ];
  const checks=trials.map((row,n)=>check("rv"+n,row));
  return [
    parse("g1log",sheet("g1","G1",10,[trials[0],trials[4]])),
    parse("g2log",sheet("g2","G2",10,[trials[1],trials[5]])),
    parse("g3log",sheet("g3","G3",11,[trials[2],trials[6]])),
    parse("g4log",sheet("g4","G4",11,[trials[3],trials[7]])),
    parse("rvlog",sheet("rv","Checks",15,checks)),
  ];
}

test("a later class keeps the same period by switching to another duty group pair",()=>{
  const view=inspect(visitRule,visitDocs(),visitQuery);
  const plan=calendar(view,[
    {id:"V1",start:0,end:120,duration:10,stations:["B"]},
    {id:"V2",start:0,end:120,duration:10,stations:["A"]},
  ]);
  assert.deepEqual(plan.assignments.map(row=>row.allocated),[{start:0,end:10},{start:0,end:10}]);
  assert.deepEqual(plan.assignments[0].routes![0].lanes,["B1","B2"]);
  assert.deepEqual(plan.assignments[0].routes![0].teams,["T1","T2"]);
  // Every earlier pair at A touches T1 or T2; the only clean pair is A3+A4.
  assert.deepEqual(plan.assignments[1].routes![0].lanes,["A3","A4"]);
  assert.deepEqual(plan.assignments[1].routes![0].teams,["T3","T4"]);
  assert.deepEqual(plan.groupUsage.find(row=>row.group==="T1")!.windows,[{start:0,end:10}]);
});

test("late observation ticks move the later class to another slot instead of moving the earlier one",()=>{
  const view=inspect(visitRule,visitDocs(true),visitQuery);
  const plan=calendar(view,[
    {id:"V1",start:0,end:120,duration:10,stations:["B"]},
    {id:"V2",start:0,end:120,duration:10,stations:["A"]},
  ]);
  assert.deepEqual(plan.assignments[0].allocated,{start:0,end:10});
  assert.deepEqual(plan.assignments[1].allocated,{start:10,end:20});
  assert.deepEqual(plan.assignments[1].routes![0].lanes,["A1","A2"]);
});

test("the planner never rewrites a confirmed arrangement when a prior batch is supplied",()=>{
  const view=inspect(visitRule,visitDocs(),visitQuery);
  const prior=[{id:"Old",start:0,end:10,stations:["A"],groups:["T1","T2"]}];
  const standalone=calendar(view,[{id:"New",start:0,end:120,duration:10,stations:["A"]}]);
  const seeded=planBatch(view,[{id:"New",start:0,end:120,duration:10,stations:["A"]}],prior);
  assert.deepEqual(standalone.assignments[0].allocated,{start:0,end:10});
  assert.deepEqual(seeded.assignments[0].allocated,{start:10,end:20});
  assert.deepEqual(seeded.assignments[0].routes![0].lanes,["A1","A2"]);
});

test("ledger books immutable receipts, releases an unstarted class and records a started one",async t=>{
  const folder=await mkdtemp(join(tmpdir(),"visit-ledger-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const ledgerPath=join(folder,"ledger.json");
  const dir=join(folder,"receipts");
  const docs=visitDocs();
  const view=inspect(visitRule,docs,visitQuery);

  const batch1=await bookBatch(view,[
    {id:"ClassOne",start:20,end:120,duration:10,stations:["A"]},
    {id:"ClassLate",start:0,end:120,duration:10,stations:["B"]},
  ],ledgerPath,"handover-1",dir);
  assert.deepEqual(batch1.confirmed.map(row=>row.id),["ClassOne","ClassLate"]);
  const oneReceiptPath=join(dir,"ClassOne.receipt.json");
  const oneBytes=await readFile(oneReceiptPath);
  const oneReceipt=JSON.parse(oneBytes.toString());
  assert.equal(verifyVisitReconciliation(oneReceipt,docs).verified,true);
  const tampered=structuredClone(oneReceipt) as typeof oneReceipt;
  tampered.checksum="0".repeat(64);
  assert.throws(()=>verifyVisitReconciliation(tampered,docs),/changed|checksum/);

  // ClassOne sits at [20,30]; withdrawing it at tick 10 is before its start.
  const ledger1=parseLedger(JSON.parse(await readFile(ledgerPath,"utf8")));
  const released=cancelCommitment(ledger1,"ClassOne","班级改期",10);
  assert.equal(released.mode,"released");
  assert.deepEqual(released.released,{stations:["A"],groups:["T1","T2"],window:{start:20,end:30}});
  await writeLedger(ledgerPath,ledger1);

  // A later class takes the released slot and groups.
  const batch2=await bookBatch(view,[
    {id:"ClassTwo",start:20,end:120,duration:10,stations:["A"]},
  ],ledgerPath,"handover-2",dir);
  assert.deepEqual(batch2.confirmed.map(row=>row.id),["ClassTwo"]);
  assert.deepEqual(batch2.confirmed[0].allocated,{start:20,end:30});

  // The file sent to ClassOne is still byte-identical after all later handling.
  assert.deepEqual(await readFile(oneReceiptPath),oneBytes);
  const twoReceipt=JSON.parse(await readFile(join(dir,"ClassTwo.receipt.json"),"utf8"));
  assert.equal(verifyVisitReconciliation(twoReceipt,docs).verified,true);

  // ClassLate at [0,10] is already underway at tick 50: only the reason is recorded.
  const ledger2=parseLedger(JSON.parse(await readFile(ledgerPath,"utf8")));
  const recorded=cancelCommitment(ledger2,"ClassLate","现场已开始，仅登记",50);
  assert.equal(recorded.mode,"recorded");
  assert.equal(recorded.released,null);
  await writeLedger(ledgerPath,ledger2);

  const audit=auditLedger(parseLedger(JSON.parse(await readFile(ledgerPath,"utf8"))),ledgerPath);
  assert.deepEqual(audit.releases.map(row=>row.visit),["ClassOne"]);
  assert.deepEqual(audit.recorded.map(row=>row.visit),["ClassLate"]);
  const reuse=audit.reuses.find(row=>row.visit==="ClassTwo" && row.resource==="A");
  assert.ok(reuse && reuse.releasedBy==="ClassOne" && reuse.kind==="station");
  const groupReuse=audit.reuses.find(row=>row.visit==="ClassTwo" && row.resource==="T1");
  assert.ok(groupReuse && groupReuse.releasedBy==="ClassOne");

  // The started cancellation keeps occupying B: a new B class touches rather than overlaps.
  const batch3=await bookBatch(view,[
    {id:"ClassThree",start:0,end:120,duration:10,stations:["B"]},
  ],ledgerPath,"handover-3");
  assert.deepEqual(batch3.confirmed[0].allocated,{start:10,end:20});

  // Ledger persists the full handover history and reloads.
  const reloaded=parseLedger(JSON.parse(await readFile(ledgerPath,"utf8")));
  assert.equal(reloaded.commitments.length,4);
  assert.equal(reloaded.cancellations.length,2);
  assert.throws(()=>cancelCommitment(reloaded,"ClassOne","again",10),/already cancelled/);
});

test("empty ledger factory matches the evidence window",()=>{
  const view=inspect(visitRule,visitDocs(),visitQuery);
  const ledger=createLedger(view);
  assert.equal(ledger.schema,1);
  assert.equal(ledger.event,"VisitDesk");
  assert.deepEqual(ledger.request,visitQuery);
});
