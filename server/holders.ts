import { accountFrom, type AccountStore, type StoredBinding } from "./store";
import { SwitchRefusal } from "./switching";

export type Holder = { agentId: string; title: string | null; role: "current" | "pending" | "launching";
 state: "idle" | "busy" | "archived" | "missing" };
export type HolderDeps = { store: AccountStore; switchTo(agentId: string, to: string, from: string): Promise<unknown>;
 inspect(agentId: string): Promise<{ title: string | null; busy: boolean; archived: boolean } | null> };
export type ReleaseResult = { agentId: string; title: string | null; outcome: "moved" | "cleared" | "dropped" | "skipped"; detail: string | null };

/** Mid-turn, starting, or waiting on a permission: a switch would interrupt it. */
export function agentBusy(a:{status:string;activeTurn?:unknown;pendingPermissions:unknown[]}):boolean{
 return a.status==="running"||a.status==="initializing"||!!a.activeTurn||a.pendingPermissions.length>0;
}

// The same bindings `AccountStore.remove` refuses on.
const holds=(b:StoredBinding,id:string)=>[b.currentAccountId,b.pendingAccountId,b.launchAccountId].includes(id);
const roleOf=(b:StoredBinding,id:string):Holder["role"]=>b.currentAccountId===id?"current":b.pendingAccountId===id?"pending":"launching";

export async function listHolders(deps:HolderDeps,accountId:string):Promise<Holder[]>{
 const bindings=(await deps.store.read()).bindings.filter(b=>holds(b,accountId)),holders:Holder[]=[];
 for(const b of bindings){
  const agent=await deps.inspect(b.agentId);
  holders.push({agentId:b.agentId,title:agent?.title??null,role:roleOf(b,accountId),
   state:!agent?"missing":agent.archived?"archived":agent.busy?"busy":"idle"});
 }
 return holders;
}

/** Frees the account from every agent that holds it: live idle agents switch to the provider default, pending selections are
 * cleared, archived agents' bindings are dropped so they resume on the default. Anything else is skipped with a reason. */
export async function releaseHolders(deps:HolderDeps,accountId:string):Promise<ReleaseResult[]>{
 const state=await deps.store.read(),account=accountFrom(state,accountId),target=state.defaults[account.provider];
 if(!target||target===accountId)throw new SwitchRefusal("Choose another default account first.");
 const results:ReleaseResult[]=[];
 // One at a time: each switch relaunches an agent.
 for(const holder of await listHolders(deps,accountId)){
  const {agentId,title}=holder,done=(outcome:ReleaseResult["outcome"],detail:string|null=null)=>results.push({agentId,title,outcome,detail});
  const binding=(await deps.store.read()).bindings.find(b=>b.agentId===agentId);
  if(!binding||!holds(binding,accountId)){done("skipped","It no longer uses this account.");continue;}
  if(holder.state==="missing"){done("skipped","Not found in Paseo.");continue;}
  if(holder.role==="launching"||binding.status==="switching"){done("skipped","An account switch is in progress.");continue;}
  if(holder.role==="pending"){
   await deps.store.change(r=>{const b=r.bindings.find(b=>b.agentId===agentId);if(b?.pendingAccountId===accountId){b.pendingAccountId=null;b.error=null;}});
   done("cleared");continue;
  }
  if(holder.state==="archived"){
   await deps.store.change(r=>{r.bindings=r.bindings.filter(b=>b.agentId!==agentId);});
   done("dropped");continue;
  }
  if(holder.state==="busy"){done("skipped","Busy. Try again when it finishes.");continue;}
  try{await deps.switchTo(agentId,target,accountId);done("moved");}
  catch(error){
   if(error instanceof SwitchRefusal){done("skipped",error.message);continue;}
   console.error(`Could not move agent ${agentId} off account ${accountId}: ${error instanceof Error?error.message:String(error)}`);
   done("skipped","Could not move this agent.");
  }
 }
 return results;
}
