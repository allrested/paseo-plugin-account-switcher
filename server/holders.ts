import { accountFrom, type AccountStore, type StoredBinding } from "./store";
import { SwitchRefusal } from "./switching";

export type Holder = { agentId: string; title: string | null; role: "current" | "pending" | "launching";
 state: "idle" | "busy" | "archived" | "missing" | "unknown" };
export type HolderDeps = { store: AccountStore; switchTo(agentId: string, to: string, from: string): Promise<unknown>;
 inspect(agentId: string): Promise<{ title: string | null; busy: boolean; archived: boolean } | null> };
export type ReleaseResult = { agentId: string; title: string | null; outcome: "moved" | "cleared" | "skipped"; detail: string | null };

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
  // A failed lookup says nothing about the agent; one such agent must not hide the others.
  const agent=await deps.inspect(b.agentId).catch(()=>undefined);
  holders.push({agentId:b.agentId,title:agent?.title??null,role:roleOf(b,accountId),
   state:agent===undefined?"unknown":!agent?"missing":agent.archived?"archived":agent.busy?"busy":"idle"});
 }
 return holders;
}

/** Frees the account from every agent that holds it: live idle agents switch to the provider default, pending selections are
 * cleared, and archived agents are bound to the default, which their next resume launches on. Anything else is skipped with a reason. */
export async function releaseHolders(deps:HolderDeps,accountId:string):Promise<ReleaseResult[]>{
 const state=await deps.store.read(),account=accountFrom(state,accountId),target=state.defaults[account.provider];
 if(!target||target===accountId)throw new SwitchRefusal("Choose another default account first.");
 const results:ReleaseResult[]=[];
 // Applied only to a binding that still holds the account and is not mid-switch; another client may have moved it since.
 const settle=(agentId:string,update:(b:StoredBinding)=>void)=>deps.store.change(r=>{
  const b=r.bindings.find(b=>b.agentId===agentId);
  if(!b||!holds(b,accountId)||b.status==="switching")return false;
  update(b);return true;
 });
 // One at a time: each switch relaunches an agent.
 for(const holder of await listHolders(deps,accountId)){
  const {agentId,title}=holder,done=(outcome:ReleaseResult["outcome"],detail:string|null=null)=>{results.push({agentId,title,outcome,detail});};
  const changed=()=>done("skipped","Its account changed meanwhile. Open this dialog again.");
  const binding=(await deps.store.read()).bindings.find(b=>b.agentId===agentId);
  if(!binding||!holds(binding,accountId)){done("skipped","It no longer uses this account.");continue;}
  if(holder.state==="unknown"){done("skipped","Could not check this agent. Try again.");continue;}
  if(holder.state==="missing"){done("skipped","Not found in Paseo.");continue;}
  if(binding.status==="switching"){done("skipped","An account switch is in progress.");continue;}
  if(holder.role==="launching"){
   done("skipped",binding.status==="error"?"Its last account switch failed. Choose an account for it in its chat.":"An account switch is in progress.");continue;
  }
  if(holder.role==="pending"){
   if(await settle(agentId,b=>{b.pendingAccountId=null;b.error=null;b.status="ready";}))done("cleared");else changed();
   continue;
  }
  if(holder.state==="archived"){
   // A resume with no binding would run on the host CLI's sign-in, so the agent is bound to the default instead.
   if(await settle(agentId,b=>{b.currentAccountId=target;b.launchAccountId=target;b.pendingAccountId=null;b.status="ready";b.error=null;b.launchToken=null;}))done("moved");
   else changed();
   continue;
  }
  if(holder.state==="busy"){done("skipped","Busy. Try again when it finishes.");continue;}
  // A rolled-back switch or another selection would make the guarded switch below refuse; the move replaces both.
  if(binding.status==="error"||binding.pendingAccountId){
   if(!await settle(agentId,b=>{b.pendingAccountId=null;b.status="ready";b.error=null;})){changed();continue;}
  }
  try{await deps.switchTo(agentId,target,accountId);done("moved");}
  catch(error){
   if(error instanceof SwitchRefusal){done("skipped",error.message);continue;}
   console.error(`Could not move agent ${agentId} off account ${accountId}: ${error instanceof Error?error.message:String(error)}`);
   done("skipped","Could not move this agent.");
  }
 }
 return results;
}
