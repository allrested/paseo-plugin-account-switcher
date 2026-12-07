import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore, type StoredBinding } from "../server/store";
import { SwitchRefusal } from "../server/switching";
import { listHolders, releaseHolders, type HolderDeps } from "../server/holders";

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});

type Agent={title:string|null;busy:boolean;archived:boolean}|null;
async function fixture(agents:Record<string,Agent>,bindings:(team:string,main:string)=>Partial<StoredBinding>[],defaultIsMain=true){
 const root=await mkdtemp(join(tmpdir(),"holders-test-"));roots.push(root);
 const store=new AccountStore(root);await store.initialize({claude:join(root,"claude"),codex:join(root,"codex")});
 const team=await store.add("claude","Team"),main=await store.add("claude","Main");
 await store.change(r=>{
  r.defaults.claude=defaultIsMain?main.id:null;
  for(const b of bindings(team.id,main.id))r.bindings.push({provider:"claude",currentAccountId:null,pendingAccountId:null,status:"ready",error:null,
   launchAccountId:null,launchToken:null,registrationObserved:true,agentId:"",...b});
 });
 const switchTo=vi.fn<HolderDeps["switchTo"]>().mockResolvedValue(undefined);
 const deps:HolderDeps={store,switchTo,inspect:async id=>agents[id]??null};
 return {store,team,main,switchTo,deps};
}
const binding=async(store:AccountStore,id:string)=>(await store.read()).bindings.find(b=>b.agentId===id);

describe("holders of an account",()=>{
 it("lists current, pending and launching holders with titles and state",async()=>{
  const f=await fixture({"a-idle":{title:"Stand-up notes",busy:false,archived:false},"a-pend":{title:null,busy:false,archived:true}},
   (team,main)=>[{agentId:"a-idle",currentAccountId:team,launchAccountId:team},{agentId:"a-pend",currentAccountId:main,pendingAccountId:team},
    {agentId:"a-launch",currentAccountId:null,launchAccountId:team},{agentId:"other",currentAccountId:main}]);
  expect(await listHolders(f.deps,f.team.id)).toEqual([
   {agentId:"a-idle",title:"Stand-up notes",role:"current",state:"idle"},
   {agentId:"a-pend",title:null,role:"pending",state:"archived"},
   {agentId:"a-launch",title:null,role:"launching",state:"missing"},
  ]);
 });

 it("moves idle agents, clears pendings, drops archived bindings",async()=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false},"a-pend":{title:"Pend",busy:false,archived:false},"a-arch":{title:"Arch",busy:false,archived:true}},
   (team,main)=>[{agentId:"a-idle",currentAccountId:team},{agentId:"a-pend",currentAccountId:main,pendingAccountId:team},{agentId:"a-arch",currentAccountId:team}]);
  const results=await releaseHolders(f.deps,f.team.id);
  expect(results.map(r=>r.outcome)).toEqual(["moved","cleared","dropped"]);
  expect(f.switchTo).toHaveBeenCalledExactlyOnceWith("a-idle",f.main.id,f.team.id);
  expect(await binding(f.store,"a-pend")).toMatchObject({currentAccountId:f.main.id,pendingAccountId:null});
  expect(await binding(f.store,"a-arch")).toBeUndefined();
 });

 it("clears an archived agent's pending selection without dropping its binding",async()=>{
  const f=await fixture({"a-pend":{title:"Pend",busy:false,archived:true}},(team,main)=>[{agentId:"a-pend",currentAccountId:main,pendingAccountId:team}]);
  expect((await releaseHolders(f.deps,f.team.id)).map(r=>r.outcome)).toEqual(["cleared"]);
  expect(await binding(f.store,"a-pend")).toMatchObject({currentAccountId:f.main.id,pendingAccountId:null});
 });

 it("skips busy, missing and launching agents and keeps going",async()=>{
  const f=await fixture({"a-busy":{title:"Busy",busy:true,archived:false},"a-launch":{title:"L",busy:false,archived:false},"a-idle":{title:"Idle",busy:false,archived:false}},
   team=>[{agentId:"a-busy",currentAccountId:team},{agentId:"a-gone",currentAccountId:team},{agentId:"a-launch",launchAccountId:team},{agentId:"a-idle",currentAccountId:team}]);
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

 it.each([["is the default",true],["has no default",false]])("refuses when the account %s",async(_,teamIsDefault)=>{
  const f=await fixture({"a-idle":{title:"Idle",busy:false,archived:false}},team=>[{agentId:"a-idle",currentAccountId:team}],false);
  if(teamIsDefault)await f.store.change(r=>{r.defaults.claude=f.team.id;});
  const before=(await f.store.read()).bindings;
  await expect(releaseHolders(f.deps,f.team.id)).rejects.toThrow(/another default/);
  expect(f.switchTo).not.toHaveBeenCalled();
  expect((await f.store.read()).bindings).toEqual(before);
 });
});
