import { id,int,lex,many,obj,only,unique } from "../training/fields.js";
import { gaps,joinWindows,overlap,window,type Window } from "../training/policy.js";
import type { Decision } from "../training/approval.js";
import type { Inspection } from "./inspect.js";

export interface Visit extends Window {
  id:string;
  duration:number;
  stations:string[];
}

export interface RouteTrial {
  name:string;
  revision:number;
  start:number;
  end:number;
  result:string;
  publisher:string;
  team:string;
  file:string;
  bundle:string;
  from:number;
  to:number;
  sha:string;
}

export interface RouteUse {
  station:string;
  start:number;
  end:number;
  /** The two independent lanes (channels) selected for this station, in lex order. */
  lanes:[string,string];
  /** Alias of lanes, kept for report readers that speak of channels. */
  channels:[string,string];
  households:[string,string];
  observers:[string,string];
  /** Duty groups (publisher teams) behind the two lanes. */
  teams:[string,string];
  trials:[RouteTrial,RouteTrial];
}

export type DeclineCode = "outside_window"|"no_dual_route_slot";

export interface ConflictNote {
  kind:"station"|"group"|"route";
  station?:string;
  group?:string;
  visit?:string;
  window?:Window;
  reason?:string;
}

export interface Assignment {
  order:number;
  visit:string;
  stations:string[];
  requested:Window;
  duration:number;
  allocated:Window|null;
  status:"confirmed"|"declined";
  routes:RouteUse[]|null;
  /** Distinct duty groups consumed by this confirmation. */
  groups:string[];
  /** Station-only feasibility windows (previous planning layer), retained for audit. */
  available:Window[];
  stationLimits:{station:string;windows:Window[]}[];
  decline?:{code:DeclineCode;message:string;candidates:number;conflicts:ConflictNote[]};
}

export interface GroupUsage { group:string; windows:Window[] }
export interface CalendarPlan {
  cutoff:number;
  mode:"dual-route";
  assignments:Assignment[];
  confirmed:string[];
  declined:{visit:string;code:DeclineCode;message:string}[];
  usage:{station:string;windows:Window[]}[];
  groupUsage:GroupUsage[];
}

export interface PriorArrangement {
  id:string;
  start:number;
  end:number;
  stations:string[];
  groups:string[];
}

interface BusySpan { window:Window; visit:string }

function readVisits(input:unknown,available:Set<string>):Visit[] {
  const visits=many(input,"visits",1,80,raw=>{
    const row=obj(raw,"visit request");
    only(row,["id","start","end","duration","stations"],"visit request");
    const span=window(row.start,row.end);
    const stations=many(row.stations,"stations",1,60,entry=>id(entry,"station"));
    unique(stations,"requested station");
    if (stations.some(name=>!available.has(name))) throw new Error("unknown requested station");
    return {...span,id:id(row.id,"visit"),duration:int(row.duration,"visit duration",1,span.end-span.start),
      stations:stations.sort(lex)};
  });
  unique(visits.map(row=>row.id),"visit");
  return visits;
}

/** Backwards-compatible reader for the bare application array used by `calendar`. */
export function readApplications(input:unknown,view:Inspection):Visit[] {
  return readVisits(input,new Set(view.rules.stations.map(item=>item.id)));
}

function intersect(places: Window[],criteria:Window[]) {
  const results:Window[]=[];
  let left=0,right=0;
  while(left<places.length && right<criteria.length) {
    const found=overlap(places[left],criteria[right]);
    if (found) results.push(found);
    if (places[left].end<criteria[right].end) left++;
    else right++;
  }
  return results;
}

/** Station-only feasibility: the previous version of the desk sealed stations only. */
function stationFeasible(view:Inspection,row:Visit,occupied:Map<string,Window[]>) {
  const requested=overlap(row,view.asked);
  if (!requested) return {requested:null as Window|null,windows:[] as Window[],stationLimits:[] as {station:string;windows:Window[]}[]};
  const stationLimits=row.stations.map(station=>{
    const saved=view.stations.find(item=>item.station===station)!;
    const clear=gaps(requested,occupied.get(station)??[]);
    return {station,windows:intersect(saved.intervals,clear)};
  });
  const intersected=stationLimits.reduce((all,item)=>intersect(all,item.windows),[requested]);
  return {requested,windows:intersected.filter(w=>w.end-w.start>=row.duration),
    stationLimits:stationLimits.map(item=>({station:item.station,windows:joinWindows(item.windows)}))};
}

interface LaneOption {
  station:string;
  lanes:[string,string];
  households:[string,string];
  observers:[string,string];
  teams:[string,string];
  trials:[Decision,Decision];
}

function comboKey(routes:RouteUse[]) {
  return routes.map(route=>route.station+":"+route.lanes.join("+")+":"+
    route.trials.map(trial=>trial.name+"/"+trial.revision).join(",")).join("|");
}

/**
 * Enumerate one route option per station with depth-first pruning: a partial
 * combo is dropped as soon as one of its duty groups already overlaps a prior
 * confirmed arrangement. Blocked group clashes are reported for decline notes.
 * Returns the canonical smallest feasible combo, or null when none exists.
 */
function chooseCombo(perStation:{station:string;options:LaneOption[]}[],span:Window,
  groupBusy:Map<string,BusySpan[]>,teamOf:Map<string,string>,
  onBlocked?:(group:string,busy:BusySpan)=>void):RouteUse[]|null {
  const winner:{key:string|null;routes:RouteUse[]|null}={key:null,routes:null};
  const chosen:RouteUse[]=[];
  const usedGroups=new Set<string>();
  const walk=(index:number)=>{
    if (index===perStation.length) {
      const key=comboKey(chosen);
      if (winner.key===null || key<winner.key) {
        winner.key=key;
        winner.routes=[...chosen];
      }
      return;
    }
    for (const option of perStation[index].options) {
      const route=toRouteUse(option,span,teamOf);
      const fresh=route.teams.filter(group=>!usedGroups.has(group));
      let blocked=false;
      for (const group of fresh) {
        for (const busy of overlapsSpan(span,groupBusy.get(group)??[])) {
          onBlocked?.(group,busy);
          blocked=true;
        }
      }
      if (blocked) continue;
      for (const group of route.teams) usedGroups.add(group);
      chosen.push(route);
      walk(index+1);
      chosen.pop();
      for (const group of route.teams) {
        // Remove only groups no remaining chosen route references; an earlier
        // station route of the same class may share a group across its booths.
        if (!chosen.some(other=>other.teams.includes(group))) usedGroups.delete(group);
      }
    }
  };
  walk(0);
  return winner.routes;
}

function routeTrial(decision:Decision,team:string):RouteTrial {
  const row=decision.row;
  return {name:row.name,revision:row.revision,start:row.start,end:row.end,result:decision.status,
    publisher:row.origin.publisher,team,file:row.origin.file,bundle:row.origin.bundle,
    from:row.origin.from,to:row.origin.to,sha:row.origin.sha};
}

function laneOptions(view:Inspection,stationId:string,span:Window,teamOf:Map<string,string>):LaneOption[] {
  const station=view.rules.stations.find(item=>item.id===stationId);
  if (!station) throw new Error("unknown station "+stationId);
  const eligible=view.audit.decisions.filter(row=>row.row.station===stationId && row.status==="eligible" &&
    row.row.start<=span.start && row.row.end>=span.end);
  const byChannel=new Map<string,Decision[]>();
  for (const decision of eligible) {
    const list=byChannel.get(decision.row.channel)??[];
    list.push(decision); // decisions are already ordered by station/channel/trial name
    byChannel.set(decision.row.channel,list);
  }
  const channels=station.channels.slice().sort((a,b)=>lex(a.id,b.id));
  const options:LaneOption[]=[];
  for (let i=0;i<channels.length;i++) {
    for (let j=i+1;j<channels.length;j++) {
      const first=channels[i],second=channels[j];
      if (first.household===second.household) continue;
      const teamA=teamOf.get(first.observer);
      const teamB=teamOf.get(second.observer);
      if (!teamA || !teamB || teamA===teamB) continue;
      const trialA=byChannel.get(first.id)?.[0];
      const trialB=byChannel.get(second.id)?.[0];
      if (!trialA || !trialB) continue;
      const lanes:[string,string]=[first.id,second.id];
      options.push({station:stationId,lanes,
        households:[first.household,second.household],observers:[first.observer,second.observer],
        teams:[teamA,teamB],trials:[trialA,trialB]});
    }
  }
  return options;
}

function overlapsSpan(span:Window,list:BusySpan[]) {
  return list.filter(item=>overlap(span,item.window));
}

function candidateStarts(view:Inspection,row:Visit,span:Window,
  stationBusy:Map<string,BusySpan[]>,groupKeys:Set<string>,groupBusy:Map<string,BusySpan[]>,
  stationWindows:Window[]) {
  const latest=span.end-row.duration;
  const marks=new Set<number>([span.start,latest,...stationWindows.map(w=>w.start)]);
  for (const stationId of row.stations) {
    const station=view.rules.stations.find(item=>item.id===stationId)!;
    for (const channel of station.channels) {
      for (const decision of view.audit.decisions) {
        if (decision.row.station===stationId && decision.row.channel===channel.id &&
          decision.status==="eligible" && decision.row.start>=span.start && decision.row.start<=latest) {
          marks.add(decision.row.start);
        }
      }
    }
    for (const busy of stationBusy.get(stationId)??[]) marks.add(busy.window.end);
  }
  for (const group of groupKeys) for (const busy of groupBusy.get(group)??[]) marks.add(busy.window.end);
  return [...marks].filter(start=>Number.isSafeInteger(start)&&start>=span.start&&start<=latest)
    .sort((a,b)=>a-b);
}

interface ChosenSlot { start:number; end:number; routes:RouteUse[] }
type PlanOneResult={ok:true;choice:ChosenSlot}|{ok:false;decline:NonNullable<Assignment["decline"]>};

function toRouteUse(option:LaneOption,span:Window,teamOf:Map<string,string>):RouteUse {
  return {station:option.station,start:span.start,end:span.end,lanes:option.lanes,channels:option.lanes,
    households:option.households,observers:option.observers,teams:option.teams,
    trials:[routeTrial(option.trials[0],teamOf.get(option.observers[0])!),
      routeTrial(option.trials[1],teamOf.get(option.observers[1])!)]};
}

function planOne(view:Inspection,row:Visit,requested:Window,
  occupied:Map<string,Window[]>,stationBusy:Map<string,BusySpan[]>,groupBusy:Map<string,BusySpan[]>,
  teamOf:Map<string,string>):PlanOneResult {
  const d=row.duration;
  const feasible=stationFeasible(view,row,occupied);
  const groupKeys=new Set<string>();
  for (const stationId of row.stations) {
    const station=view.rules.stations.find(item=>item.id===stationId)!;
    for (const channel of station.channels) groupKeys.add(teamOf.get(channel.observer)!);
  }
  const starts=candidateStarts(view,row,requested,stationBusy,groupKeys,groupBusy,feasible.windows);
  const conflicts:ConflictNote[]=[];
  const seen=new Set<string>();
  const note=(note:ConflictNote,key:string)=>{ if (!seen.has(key)) { seen.add(key); conflicts.push(note); } };

  for (const start of starts) {
    const span:Window={start,end:start+d};
    const stationClashes=row.stations.flatMap(station=>
      overlapsSpan(span,stationBusy.get(station)??[]).map(busy=>({station,busy})));
    for (const {station,busy} of stationClashes) {
      note({kind:"station",station,visit:busy.visit,window:{...busy.window}},
        "station|"+station+"|"+busy.visit+"|"+busy.window.start+"|"+busy.window.end);
    }
    if (stationClashes.length) continue;

    const perStation=row.stations.map(station=>{
      const options=laneOptions(view,station,span,teamOf);
      if (!options.length) {
        note({kind:"route",station,reason:"no independent dual-lane pair covers the full requested duration"},
          "route|"+station);
      }
      return {station,options};
    });
    if (perStation.some(item=>item.options.length===0)) continue;

    const routes=chooseCombo(perStation,span,groupBusy,teamOf,(group,busy)=>{
      note({kind:"group",group,visit:busy.visit,window:{...busy.window}},
        "group|"+group+"|"+busy.visit+"|"+busy.window.start+"|"+busy.window.end);
    });
    if (routes) return {ok:true,choice:{start,end:span.end,routes}};
  }

  const hasTime=starts.length>0;
  const code:DeclineCode=hasTime ? "no_dual_route_slot" : "outside_window";
  return {ok:false,decline:{code,
    message:hasTime
      ? "no slot satisfies every station's independent two-lane evidence and the duty-group exclusivity"
      : "the request window has no tick long enough for the requested duration",
    candidates:starts.length,conflicts}};
}

function seedBusy(prior:PriorArrangement[],
  stationBusy:Map<string,BusySpan[]>,groupBusy:Map<string,BusySpan[]>) {
  for (const item of prior) {
    const span={start:item.start,end:item.end};
    for (const station of item.stations) {
      const list=stationBusy.get(station)??[];
      list.push({window:span,visit:item.id});
      stationBusy.set(station,list);
    }
    for (const group of item.groups) {
      const list=groupBusy.get(group)??[];
      list.push({window:span,visit:item.id});
      groupBusy.set(group,list);
    }
  }
}

export function planBatch(view:Inspection,input:unknown,prior:PriorArrangement[]=[]):CalendarPlan {
  const places=new Set(view.stations.map(item=>item.station));
  const visits=readVisits(input,places);
  const teamOf=new Map(view.rules.publishers.map(row=>[row.id,row.team]));
  const occupied=new Map<string,Window[]>();
  const stationBusy=new Map<string,BusySpan[]>();
  const groupBusy=new Map<string,BusySpan[]>();
  seedBusy(prior,stationBusy,groupBusy);

  const assignments:Assignment[]=[];
  const confirmedIds:string[]=[];
  const declined:{visit:string;code:DeclineCode;message:string}[]=[];

  visits.forEach((visit,order)=>{
    const requested=overlap(visit,view.asked);
    const stationOnly=stationFeasible(view,visit,occupied);
    if (!requested) {
      const decline:Assignment["decline"]={code:"outside_window",
        message:"request does not intersect the reporting window",candidates:0,conflicts:[]};
      assignments.push({order,visit:visit.id,stations:visit.stations,requested:{start:visit.start,end:visit.end},
        duration:visit.duration,allocated:null,status:"declined",routes:null,groups:[],
        available:[],stationLimits:stationOnly.stationLimits,decline});
      declined.push({visit:visit.id,code:decline.code,message:decline.message});
      return;
    }
    const result=planOne(view,visit,requested,occupied,stationBusy,groupBusy,teamOf);
    if (!result.ok) {
      const decline=result.decline;
      assignments.push({order,visit:visit.id,stations:visit.stations,
        requested:{start:requested.start,end:requested.end},duration:visit.duration,
        allocated:null,status:"declined",routes:null,groups:[],available:stationOnly.windows,
        stationLimits:stationOnly.stationLimits,decline});
      declined.push({visit:visit.id,code:decline.code,message:decline.message});
      return;
    }
    const {choice}=result;
    const allocated:Window={start:choice.start,end:choice.end};
    const groups=[...new Set(choice.routes.flatMap(route=>route.teams))].sort(lex);
    assignments.push({order,visit:visit.id,stations:visit.stations,
      requested:{start:requested.start,end:requested.end},duration:visit.duration,
      allocated,status:"confirmed",routes:choice.routes,groups,
      available:stationOnly.windows,stationLimits:stationOnly.stationLimits});
    confirmedIds.push(visit.id);
    for (const station of visit.stations) {
      const options=occupied.get(station)??[];
      occupied.set(station,joinWindows([...options,allocated]));
      const list=stationBusy.get(station)??[];
      list.push({window:{...allocated},visit:visit.id});
      stationBusy.set(station,list);
    }
    for (const group of groups) {
      const list=groupBusy.get(group)??[];
      list.push({window:{...allocated},visit:visit.id});
      groupBusy.set(group,list);
    }
  });

  const usage=[...occupied].sort(([a],[b])=>lex(a,b))
    .map(([station,windows])=>({station,windows}));
  const groupUsage=[...groupBusy.keys()].sort(lex)
    .map(group=>({group,windows:joinWindows(groupBusy.get(group)!.map(item=>item.window))}));
  return {cutoff:view.asked.cutoff,mode:"dual-route",assignments,confirmed:confirmedIds,declined,usage,groupUsage};
}

/**
 * Visit desk calendar. Applications are handed over in array order; each later
 * application may re-pick lanes/groups or shift its slot, but every earlier
 * confirmed arrangement is immutable inside this plan.
 */
export function calendar(view:Inspection,input:unknown):CalendarPlan {
  return planBatch(view,input);
}
