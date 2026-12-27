import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore, type StoredBinding } from "../server/store";
import { SwitchRefusal, SwitchService } from "../server/switching";
import { atomicWrite } from "../server/files";
import { listHolders, releaseHolders, type HolderDeps } from "../server/holders";

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});

type Agent={title:string|null;busy:boolean;archived:boolean;closed?:boolean}|null;
async function fixture(agents:Record<string,Agent>,bindings:(team:string,main:string)=>Partial<StoredBinding>[],defaultIsMain=true){
 const root=await mkdtemp(join(tmpdir(),"holders-test-"));roots.push(root);
 const store=new AccountStore(root);await store.initialize({claude:join(root,"claude"),codex:join(root,"codex")});
 const team=await store.add("claude","Team"),main=await store.add("claude","Main");
 await store.change(r=>{
  r.defaults.claude=defaultIsMain?main.id:null;
  for(const b of bindings(team.id,main.id))r.bindings.push({provider:"claude",currentAccountId:null,pendingAccountId:null,status:"ready",error:null,
   launchAccountId:null,launchToken:null,registrationObserved:true,returnTo:null,agentId:"",...b});
 });
 const switchTo=vi.fn<HolderDeps["switchTo"]>().mockResolvedValue(undefined);
 const deps:HolderDeps={store,switchTo,inspect:async id=>agents[id]??null};
 return {store,team,main,switchTo,deps};
}
const binding=async(store:AccountStore,id:string)=>(await store.read()).bindings.find(b=>b.agentId===id);
// What the launcher does when Paseo reloads the agent: it starts the CLI on the binding's launch account and writes the receipt.
async function launch(store:AccountStore,id:string){
 const b=(await store.read()).bindings.find(b=>b.agentId===id)!;
 await atomicWrite(join(store.root,"receipts",encodeURIComponent(id)+".json"),JSON.stringify({accountId:b.launchAccountId,launchToken:b.launchToken,pid:1,at:new Date().toISOString()}));
}
const PARKED="Integration is disabled. The next reload will use the system CLI.";

describe("holders of an account",()=>{
 it("lists current, pending and launching holders with titles and state",async()=>{
  const f=await fixture({"a-idle":{title:"Stand-up notes",busy:false,archived:false},"a-pend":{title:null,busy:false,archived:true},"a-shut":{title:"Shut",busy:false,archived:false,closed:true}},
   (team,main)=>[{agentId:"a-idle",currentAccountId:team,launchAccountId:team},{agentId:"a-pend",currentAccountId:main,pendingAccountId:team},
    {agentId:"a-launch",currentAccountId:null,launchAccountId:team},{agentId:"other",currentAccountId:main},{agentId:"a-shut",currentAccountId:team}]);
  expect(await listHolders(f.deps,f.team.id)).toEqual([
   {agentId:"a-idle",title:"Stand-up notes",role:"current",state:"idle"},
   {agentId:"a-pend",title:null,role:"pending",state:"archived"},
   {agentId:"a-launch",title:null,role:"launching",state:"missing"},
   {agentId:"a-shut",title:"Shut",role:"current",state:"closed"},
  ]);
 });

 it("moves idle agents, clears pendings, binds archived agents to the default",async()=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false},"a-pend":{title:"Pend",busy:false,archived:false},"a-arch":{title:"Arch",busy:false,archived:true}},
   (team,main)=>[{agentId:"a-idle",currentAccountId:team},{agentId:"a-pend",currentAccountId:main,pendingAccountId:team},{agentId:"a-arch",currentAccountId:team}]);
  const results=await releaseHolders(f.deps,f.team.id);
  expect(results.map(r=>r.outcome)).toEqual(["moved","cleared","moved"]);
  expect(f.switchTo).toHaveBeenCalledExactlyOnceWith("a-idle",f.main.id,f.team.id);
  expect(await binding(f.store,"a-pend")).toMatchObject({currentAccountId:f.main.id,pendingAccountId:null});
  // A resume with no binding would run on the host CLI's sign-in, so the archived agent is bound to the default.
  expect(await binding(f.store,"a-arch")).toMatchObject({currentAccountId:f.main.id,launchAccountId:f.main.id,pendingAccountId:null,status:"ready"});
 });

 it("clears an archived agent's pending selection without dropping its binding",async()=>{
  const f=await fixture({"a-pend":{title:"Pend",busy:false,archived:true}},(team,main)=>[{agentId:"a-pend",currentAccountId:main,pendingAccountId:team}]);
  expect((await releaseHolders(f.deps,f.team.id)).map(r=>r.outcome)).toEqual(["cleared"]);
  expect(await binding(f.store,"a-pend")).toMatchObject({currentAccountId:f.main.id,pendingAccountId:null});
 });

 it("skips busy, missing and launching agents and keeps going",async()=>{
  const f=await fixture({"a-busy":{title:"Busy",busy:true,archived:false},"a-launch":{title:"L",busy:false,archived:false},"a-idle":{title:"Idle",busy:false,archived:false}},
   team=>[{agentId:"a-busy",currentAccountId:team},{agentId:"a-gone",currentAccountId:team},{agentId:"a-launch",launchAccountId:team,launchToken:"starting"},{agentId:"a-idle",currentAccountId:team}]);
  const before=(await f.store.read()).bindings.slice(0,3);
  const results=await releaseHolders(f.deps,f.team.id);
  expect(results.map(r=>[r.outcome,r.detail])).toEqual([
   ["skipped","Busy. Try again when it finishes."],["skipped","Not found in Paseo."],["skipped","An account switch is in progress."],["moved",null],
  ]);
  expect(f.switchTo).toHaveBeenCalledExactlyOnceWith("a-idle",f.main.id,f.team.id);
  expect((await f.store.read()).bindings.slice(0,3)).toEqual(before);
 });

 it("reports a refusal per agent",async()=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false}},team=>[{agentId:"a-idle",currentAccountId:team}]);
  f.switchTo.mockRejectedValueOnce(new SwitchRefusal("Finish signing in to the selected account first."));
  expect(await releaseHolders(f.deps,f.team.id)).toEqual([{agentId:"a-idle",title:"Idle",outcome:"skipped",detail:"Finish signing in to the selected account first."}]);
 });

 it("hides other errors behind a generic message",async()=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false}},team=>[{agentId:"a-idle",currentAccountId:team}]);
  f.switchTo.mockRejectedValueOnce(new Error("/secret/path exploded"));
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  expect((await releaseHolders(f.deps,f.team.id))[0].detail).toBe("Could not move this agent.");
  expect(log).toHaveBeenCalled();log.mockRestore();
 });

 it("moves to the host's CLI account when the provider has no default",async()=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false},"a-arch":{title:"Arch",busy:false,archived:true}},
   team=>[{agentId:"a-idle",currentAccountId:team},{agentId:"a-arch",currentAccountId:team}],false);
  expect((await releaseHolders(f.deps,f.team.id)).map(r=>r.outcome)).toEqual(["moved","moved"]);
  expect(f.switchTo).toHaveBeenCalledExactlyOnceWith("a-idle","system-claude",f.team.id);
  expect(await binding(f.store,"a-arch")).toMatchObject({currentAccountId:"system-claude",launchAccountId:"system-claude"});
 });

 it("refuses when the account is the default",async()=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false}},team=>[{agentId:"a-idle",currentAccountId:team}],false);
  await f.store.change(r=>{r.defaults.claude=f.team.id;});
  const before=(await f.store.read()).bindings;
  await expect(releaseHolders(f.deps,f.team.id)).rejects.toThrow(/another default/);
  expect(f.switchTo).not.toHaveBeenCalled();
  expect((await f.store.read()).bindings).toEqual(before);
 });
});

describe("holders in states a failed switch leaves",()=>{
 it("reports an agent it cannot check without failing the others",async()=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false}},team=>[{agentId:"a-bad",currentAccountId:team},{agentId:"a-idle",currentAccountId:team}]);
  const inspect=f.deps.inspect;f.deps.inspect=async id=>{if(id==="a-bad")throw new Error("socket closed");return inspect(id);};
  expect((await listHolders(f.deps,f.team.id))[0]).toMatchObject({agentId:"a-bad",state:"unknown"});
  expect((await releaseHolders(f.deps,f.team.id)).map(r=>[r.outcome,r.detail])).toEqual([["skipped","Could not check this agent. Try again."],["moved",null]]);
 });
 it.each([["failed",{status:"error" as const,error:"Account not confirmed for the running session. Select an account and apply it again."}],["was never confirmed",{}]])(
  "switches an idle agent whose launch on the account %s",async(_,extra)=>{
  const f=await fixture({"a-fail":{title:"F",busy:false,archived:false}},team=>[{agentId:"a-fail",currentAccountId:null,launchAccountId:team,...extra}]);
  expect(await releaseHolders(f.deps,f.team.id)).toEqual([{agentId:"a-fail",title:"F",outcome:"moved",detail:null}]);
  // Its account is not confirmed, so the switch names no account to leave.
  expect(f.switchTo).toHaveBeenCalledExactlyOnceWith("a-fail",f.main.id,undefined);
 });
 it("switches an unconfirmed idle agent through the real switch service",async()=>{
  const f=await fixture({"a-park":{title:"P",busy:false,archived:false}},team=>[{agentId:"a-park",currentAccountId:null,pendingAccountId:team,launchAccountId:team,status:"error",error:PARKED}]);
  await f.store.change(r=>{r.integration.enabled=true;});
  const service=new SwitchService({store:f.store,inspect:async()=>({provider:"claude",busy:false,archived:false}),checkAccount:async()=>({authStatus:"ready"}),reload:id=>launch(f.store,id)});
  f.deps.switchTo=(id,to,from)=>service.switchTo(id,to,from);
  expect(await releaseHolders(f.deps,f.team.id)).toEqual([{agentId:"a-park",title:"P",outcome:"moved",detail:null}]);
  expect(await binding(f.store,"a-park")).toMatchObject({currentAccountId:f.main.id,launchAccountId:f.main.id,pendingAccountId:null,status:"ready",error:null});
 });
 it.each([
  ["a switch that was rolled back",{status:"error" as const,error:"The account switch failed. The previous account was restored."}],
  ["another account selected next",{pendingAccountId:"OTHER"}],
 ])("moves an idle agent after %s through the real switch service",async(_,extra)=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false}},team=>[{agentId:"a-idle",currentAccountId:team,launchAccountId:team}]);
  const other=await f.store.add("claude","Other");
  await f.store.change(r=>{r.integration.enabled=true;const b=r.bindings[0];Object.assign(b,extra);if(b.pendingAccountId==="OTHER")b.pendingAccountId=other.id;});
  const service=new SwitchService({store:f.store,inspect:async()=>({provider:"claude",busy:false,archived:false}),checkAccount:async()=>({authStatus:"ready"}),
   reload:id=>launch(f.store,id)});
  f.deps.switchTo=(id,to,from)=>service.switchTo(id,to,from);
  expect(await releaseHolders(f.deps,f.team.id)).toEqual([{agentId:"a-idle",title:"Idle",outcome:"moved",detail:null}]);
  expect(await binding(f.store,"a-idle")).toMatchObject({currentAccountId:f.main.id,pendingAccountId:null,status:"ready"});
 });
});

describe("agents with no CLI running",()=>{
 it("binds a closed agent to the default without relaunching it",async()=>{
  const f=await fixture({"a-shut":{title:"Shut",busy:false,archived:false,closed:true}},team=>[{agentId:"a-shut",currentAccountId:team,launchAccountId:team}]);
  expect(await releaseHolders(f.deps,f.team.id)).toEqual([{agentId:"a-shut",title:"Shut",outcome:"moved",detail:null}]);
  expect(f.switchTo).not.toHaveBeenCalled();
  expect(await binding(f.store,"a-shut")).toMatchObject({currentAccountId:f.main.id,launchAccountId:f.main.id,pendingAccountId:null,status:"ready"});
 });
 // Moving an agent is the user's choice of account, so the automatic return from a key no longer applies to it.
 it("drops a closed agent's way back from a key when it is moved",async()=>{
  const f=await fixture({"a-shut":{title:"Shut",busy:false,archived:false,closed:true}},(team,main)=>[{agentId:"a-shut",currentAccountId:team,launchAccountId:team,returnTo:main}]);
  await releaseHolders(f.deps,f.team.id);
  expect(await binding(f.store,"a-shut")).toMatchObject({currentAccountId:f.main.id,returnTo:null});
 });
 // The registry of a host where integration was once turned off and an account was later signed out: every binding
 // below named the account, none of its agents had a CLI running, and the account could not be removed.
 it("frees an account held only by archived and closed agents, whatever state their bindings are in",async()=>{
  const asleep={busy:false,archived:true},shut={busy:false,archived:false,closed:true};
  const f=await fixture({"a-arch":{title:"A",...asleep},"a-park":{title:"B",...asleep},"a-park-shut":{title:"C",...shut},"a-next":{title:"D",...asleep},"a-fail":{title:"E",...shut},"a-chose":{title:"F",...asleep}},
   (team,main)=>[
    {agentId:"a-arch",currentAccountId:team,launchAccountId:team},
    // Parked when integration was turned off, and never settled since.
    {agentId:"a-park",pendingAccountId:team,launchAccountId:team,status:"error",error:PARKED},
    {agentId:"a-park-shut",pendingAccountId:team,launchAccountId:team,status:"error",error:PARKED},
    // A parked binding on which another account was then selected and never applied.
    {agentId:"a-next",pendingAccountId:main,launchAccountId:team},
    {agentId:"a-fail",launchAccountId:team,status:"error",error:"Account not confirmed for the running session. Select an account and apply it again."},
    {agentId:"a-chose",currentAccountId:team,pendingAccountId:main,launchAccountId:team},
   ]);
  expect((await releaseHolders(f.deps,f.team.id)).map(r=>[r.agentId,r.outcome,r.detail])).toEqual(
   ["a-arch","a-park","a-park-shut","a-next","a-fail","a-chose"].map(id=>[id,"moved",null]));
  expect(f.switchTo).not.toHaveBeenCalled();
  for(const b of (await f.store.read()).bindings)expect(b).toMatchObject({currentAccountId:f.main.id,launchAccountId:f.main.id,pendingAccountId:null,status:"ready",error:null,launchToken:null});
  expect(await listHolders(f.deps,f.team.id)).toEqual([]);
  await expect(f.store.remove(f.team.id)).resolves.toBeUndefined();
 });
 it("leaves an agent that is still starting on the account",async()=>{
  const f=await fixture({"a-new":{title:"N",busy:false,archived:false,closed:true}},team=>[{agentId:"a-new",launchAccountId:team,launchToken:"starting"}]);
  const before=(await f.store.read()).bindings;
  expect((await releaseHolders(f.deps,f.team.id))[0]).toMatchObject({outcome:"skipped",detail:"An account switch is in progress."});
  expect((await f.store.read()).bindings).toEqual(before);
 });
});
