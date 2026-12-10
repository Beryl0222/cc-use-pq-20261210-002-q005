import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp,readFile,readdir,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check,run,sheet } from "./example.js";

const folder=await mkdtemp(join(tmpdir(),"visit-accept-"));
const command=new URL("../src/cli.js",import.meta.url).pathname;
const invoke=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[command,...args],{encoding:"utf8"}));
const runRaw=(...args:string[])=>spawnSync(process.execPath,[command,...args],{encoding:"utf8"});
const digest=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
const hashFile=async(name:string)=>digest(await readFile(join(folder,name)));

try {
  const policy={
    event:"PaperVisit",
    requiredDuration:10,
    stations:[
      {id:"A",label:"甲纸台",channels:[
        {id:"A1",household:"H1",observer:"g1"},
        {id:"A2",household:"H2",observer:"g2"},
        {id:"A3",household:"H3",observer:"g3"},
        {id:"A4",household:"H4",observer:"g4"},
      ]},
      {id:"B",label:"乙纸台",channels:[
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
  const policyPath=join(folder,"rules.json");
  const manifestPath=join(folder,"sources.json");
  await writeFile(policyPath,JSON.stringify(policy,null,2));

  const a1=run("a1","A","A1",0,100);
  const a2=run("a2","A","A2",0,100);
  const a3=run("a3","A","A3",0,100);
  const a4=run("a4","A","A4",0,100);
  const b1=run("b1","B","B1",0,100);
  const b2=run("b2","B","B2",0,100);
  const b3=run("b3","B","B3",0,100);
  const b4=run("b4","B","B4",0,100);
  const all=[a1,a2,a3,a4,b1,b2,b3,b4];
  const checks=all.map((row,n)=>check("rv"+n,row));

  // g1.log carries two identical sealed segments in one file: the duplicate
  // register is settled as a copy, the adjacent valid segment is handled alone.
  const g1Bundle=sheet("g1","G1",10,[a1,b1]);
  await writeFile(join(folder,"g1.log"),Buffer.concat([g1Bundle,g1Bundle]));
  await writeFile(join(folder,"g2.log"),sheet("g2","G2",10,[a2,b2]));
  await writeFile(join(folder,"g3.log"),sheet("g3","G3",11,[a3,b3]));
  await writeFile(join(folder,"g4.log"),sheet("g4","G4",11,[a4,b4]));
  await writeFile(join(folder,"checks.log"),sheet("rv","Checks",15,checks));
  await writeFile(manifestPath,JSON.stringify({sources:[
    {label:"g1",file:"g1.log"},{label:"g2",file:"g2.log"},{label:"g3",file:"g3.log"},
    {label:"g4",file:"g4.log"},{label:"checks",file:"checks.log"},
  ]}));

  const scope=["--manifest",manifestPath,"--policy",policyPath,"--start","0","--end","120","--cutoff","20"];
  const ledgerPath=join(folder,"ledger.json");
  const receiptDir=join(folder,"receipts");

  const batch1=[
    {id:"TourOne",start:0,end:120,duration:10,stations:["A"]},
    {id:"TourTwo",start:0,end:120,duration:10,stations:["B"]},
    {id:"TourThree",start:20,end:120,duration:10,stations:["A","B"]},
  ];
  const batch2=[
    {id:"LaterA",start:20,end:120,duration:10,stations:["A"]},
    {id:"LaterFail",start:0,end:25,duration:20,stations:["B"]},
  ];
  const batch3=[
    {id:"ReuseB",start:20,end:120,duration:10,stations:["B"]},
    {id:"ReuseA",start:20,end:120,duration:10,stations:["A"]},
    {id:"ClassWindowTooShort",start:0,end:12,duration:10,stations:["A","B"]},
  ];
  const b1Path=join(folder,"batch1.json"),b2Path=join(folder,"batch2.json"),b3Path=join(folder,"batch3.json");
  await writeFile(b1Path,JSON.stringify(batch1));
  await writeFile(b2Path,JSON.stringify(batch2));
  await writeFile(b3Path,JSON.stringify(batch3));

  // Stateless calendar follows handover order and assigns the two routes.
  const planned1=invoke("calendar",...scope,"--applications",b1Path);
  assert.deepEqual(planned1.assignments.map((a:any)=>[a.visit,a.allocated]),[
    ["TourOne",{start:0,end:10}],
    ["TourTwo",{start:0,end:10}],
    ["TourThree",{start:20,end:30}],
  ]);
  assert.deepEqual(planned1.assignments[0].routes.map((r:any)=>[r.station,r.lanes]),
    [["A",["A1","A2"]]]);
  // TourTwo's lex pair shares T1/T2 with TourOne; the desk switches it to T3/T4.
  assert.deepEqual(planned1.assignments[1].routes[0].lanes,["B3","B4"]);
  assert.deepEqual(planned1.assignments[1].routes[0].teams,["T3","T4"]);
  // TourThree covers two booths in one period and carries two routes per station.
  assert.deepEqual(planned1.assignments[2].routes.map((r:any)=>[r.station,r.lanes]),[
    ["A",["A1","A2"]],["B",["B1","B2"]],
  ]);

  // Batch 1 is booked through the desk window; per-class reconciliation files are issued.
  const booked1=invoke("book",...scope,"--applications",b1Path,"--ledger",ledgerPath,
    "--name","batch-1","--dir",receiptDir);
  assert.deepEqual(booked1.confirmed.map((row:any)=>row.id),["TourOne","TourTwo","TourThree"]);
  assert.equal(booked1.declined.length,0);
  const issued1=[...(await readdir(receiptDir))].sort();
  assert.deepEqual(issued1,["TourOne.receipt.json","TourThree.receipt.json","TourTwo.receipt.json"]);
  const oldHashes:Record<string,string>={};
  for (const name of issued1) oldHashes[name]=await hashFile(join("receipts",name));

  // Later applications arrive: LaterA is pushed to 30 by TourThree's station seal;
  // LaterFail cannot fit and is declined without disturbing issued arrangements.
  const booked2=invoke("book",...scope,"--applications",b2Path,"--ledger",ledgerPath,
    "--name","batch-2","--dir",receiptDir);
  assert.deepEqual(booked2.confirmed.map((row:any)=>[row.id,row.allocated]),[
    ["LaterA",{start:30,end:40}],
  ]);
  assert.deepEqual(booked2.declined.map((row:any)=>row.visit),["LaterFail"]);
  const laterAReceipt=JSON.parse(await readFile(join(receiptDir,"LaterA.receipt.json"),"utf8"));
  assert.deepEqual(laterAReceipt.body.routes[0].lanes,["A1","A2"]);
  oldHashes["LaterA.receipt.json"]=await hashFile(join("receipts","LaterA.receipt.json"));

  // Every issued reconciliation still recomputes from the original sealed registers.
  for (const name of [...issued1,"LaterA.receipt.json"]) {
    const result=invoke("visit-verify","--manifest",manifestPath,"--archive",join(receiptDir,name),"--width","27");
    assert.equal(result.verified,true,name+" failed verification: "+JSON.stringify(result));
  }

  // A not-yet-started multi-station class is withdrawn at tick 10 (its period is [20,30]):
  // both booths and its duty groups are released.
  const release=invoke("withdraw","--ledger",ledgerPath,"--visit","TourThree",
    "--reason","带班人申请退回，尚未到场","--now","10");
  assert.equal(release.mode,"released");
  assert.deepEqual(release.released.stations,["A","B"]);
  assert.deepEqual(release.released.groups,["T1","T2"]);
  assert.deepEqual(release.released.window,{start:20,end:30});

  // A class already underway only gets its cancellation reason recorded.
  const recorded=invoke("visit-cancel","--ledger",ledgerPath,"--visit","TourOne",
    "--reason","课程已开始，仅登记取消原由","--now","50");
  assert.equal(recorded.mode,"recorded");
  assert.equal(recorded.released,null);

  const auditBefore=invoke("ledger-audit","--ledger",ledgerPath);
  assert.deepEqual(auditBefore.releases.map((r:any)=>r.visit),["TourThree"]);
  assert.deepEqual(auditBefore.recorded.map((r:any)=>r.visit),["TourOne"]);

  // Batch 3 reuses the released two-booth slot; the second class at the same tick
  // is routed to the free T3/T4 pair. The too-short request is declined.
  const booked3=invoke("book",...scope,"--applications",b3Path,"--ledger",ledgerPath,
    "--name","batch-3","--dir",receiptDir);
  assert.deepEqual(booked3.confirmed.map((row:any)=>[row.id,row.allocated,row.receipt?.file?true:false]),[
    ["ReuseB",{start:20,end:30},true],
    ["ReuseA",{start:20,end:30},true],
  ]);
  const reuseReceiptA=JSON.parse(await readFile(join(receiptDir,"ReuseA.receipt.json"),"utf8"));
  assert.deepEqual(reuseReceiptA.body.routes[0].lanes,["A3","A4"]);
  assert.deepEqual(booked3.declined.map((row:any)=>row.visit),["ClassWindowTooShort"]);

  const auditAfter=invoke("ledger-audit","--ledger",ledgerPath);
  const reuseB=auditAfter.reuses.find((r:any)=>r.visit==="ReuseB"&&r.kind==="station"&&r.resource==="B");
  const reuseGroup=auditAfter.reuses.find((r:any)=>r.visit==="ReuseB"&&r.kind==="group"&&r.resource==="T1");
  assert.ok(reuseB && reuseB.releasedBy==="TourThree");
  assert.ok(reuseGroup && reuseGroup.releasedBy==="TourThree");
  const reuseA=auditAfter.reuses.find((r:any)=>r.visit==="ReuseA"&&r.kind==="station"&&r.resource==="A");
  assert.ok(reuseA && reuseA.releasedBy==="TourThree");

  // The reconciliation files sent to earlier classes are byte-identical to issue time,
  // including TourThree's file after its cancellation and after all later batches.
  for (const [name,expected] of Object.entries(oldHashes)) {
    const actual=await hashFile(join("receipts",name));
    assert.equal(actual,expected,name+" changed on disk");
  }
  const tourThreeVerify=invoke("visit-verify","--manifest",manifestPath,
    "--archive",join(receiptDir,"TourThree.receipt.json"),"--width","27");
  assert.equal(tourThreeVerify.verified,true);

  // A whole-batch reconciliation archive is also checksummed and recomputable.
  const batchArchive=join(folder,"batch3-archive.json");
  const archived=invoke("reconcile",...scope,"--applications",b3Path,"--name","BatchThree","--out",batchArchive);
  assert.match(archived.checksum,/^[a-f0-9]{64}$/);
  const batchVerify=invoke("visit-verify","--manifest",manifestPath,"--archive",batchArchive,"--width","27");
  assert.equal(batchVerify.verified,true,JSON.stringify(batchVerify));

  // Already-issued outputs can never be overwritten; duplicate ledger handover is rejected.
  const overwrite=runRaw("reconcile",...scope,"--applications",b3Path,"--name","BatchThree",
    "--out",join(receiptDir,"TourOne.receipt.json"));
  assert.notEqual(overwrite.status,0);
  assert.equal(await hashFile(join("receipts","TourOne.receipt.json")),oldHashes["TourOne.receipt.json"]);
  const duplicate=runRaw("book",...scope,"--applications",b1Path,"--ledger",ledgerPath,
    "--name","batch-1-again","--dir",receiptDir);
  assert.notEqual(duplicate.status,0);
  assert.match(duplicate.stderr,/already booked in ledger/);
  for (const [name,expected] of Object.entries(oldHashes)) {
    assert.equal(await hashFile(join("receipts",name)),expected);
  }

  const summary={
    folder,
    planned:planned1.assignments.map((a:any)=>({visit:a.visit,allocated:a.allocated,
      routes:a.routes?.map((r:any)=>[r.station,r.lanes])})),
    batches:{
      one:booked1.confirmed.map((r:any)=>r.id),
      two:booked2.confirmed.map((r:any)=>r.id),
      three:booked3.confirmed.map((r:any)=>r.id),
      declined2:booked2.declined.map((r:any)=>r.visit),
      declined3:booked3.declined.map((r:any)=>r.visit),
    },
    release:release.mode, recorded:recorded.mode,
    reuses:auditAfter.reuses.map((r:any)=>[r.visit,r.kind,r.resource,r.releasedBy]),
    receiptsVerified:["TourOne","TourTwo","TourThree","LaterA","ReuseA","ReuseB"].length,
    bytesStable:Object.keys(oldHashes).length,
    batchArchiveVerified:batchVerify.verified,
  };
  console.log(JSON.stringify(summary,null,2));
} finally {
  await rm(folder,{recursive:true,force:true});
}
