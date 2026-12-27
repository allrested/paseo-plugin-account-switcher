import { releaseTarget, type Provider } from "../shared/contracts";
import { accountFrom, boundAccount, type AccountStore, type StoredBinding } from "./store";
import { SwitchRefusal } from "./switching";

export type Holder = { agentId: string; title: string | null; role: "current" | "pending" | "launching";
 state: "idle" | "busy" | "archived" | "closed" | "missing" | "unknown" };
/** `from` is the account the agent must still run on; without it the agent's account is not confirmed. */
export type HolderDeps = { store: AccountStore; switchTo(agentId: string, to: string, from?: string): Promise<unknown>;
 inspect(agentId: string): Promise<{ title: string | null; busy: boolean; archived: boolean; closed?: boolean } | null> };
export type ReleaseResult = { agentId: string; title: string | null; outcome: "moved" | "cleared" | "skipped"; detail: string | null };

/** Mid-turn, starting, or waiting on a permission: a switch would interrupt it. */
export function agentBusy(a:{status:string;activeTurn?:unknown;pendingPermissions:unknown[]}):boolean{
 return a.status==="running"||a.status==="initializing"||!!a.activeTurn||a.pendingPermissions.length>0;
}

/** No CLI of the agent runs: it is archived, or its session is closed. Its next launch reads the binding, so moving it
 * needs no relaunch, and a relaunch would start a CLI only to change its account. */
export function agentAsleep(a:{status:string;archivedAt?:unknown}):boolean{return !!a.archivedAt||a.status==="closed";}
/** The binding of an agent that runs on `accountId` and has nothing else selected or under way. */
const bindTo=(b:StoredBinding,accountId:string)=>{b.currentAccountId=accountId;b.launchAccountId=accountId;b.pendingAccountId=null;b.status="ready";b.error=null;b.launchToken=null;b.returnTo=null;};
/** Binds an agent with no CLI running to `to`, which its next launch starts on. False unless the agent is confirmed on
 * `from` with nothing selected or under way; an agent without a binding runs on the provider's host CLI account. */
export function rebindAsleep(store:AccountStore,agentId:string,provider:Provider,to:string,from:string):Promise<boolean>{
 return store.change(r=>{
  if(accountFrom(r,to).provider!==provider)return false;
  const b=r.bindings.find(b=>b.agentId===agentId);
  if(boundAccount(r,agentId,provider)!==from||b&&(b.provider!==provider||b.status==="switching"||b.pendingAccountId||b.launchToken))return false;
  if(b)bindTo(b,to);
  else r.bindings.push({agentId,provider,currentAccountId:to,pendingAccountId:null,status:"ready",error:null,launchAccountId:to,launchToken:null,registrationObserved:true,returnTo:null});
  return true;
 });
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
   state:agent===undefined?"unknown":!agent?"missing":agent.archived?"archived":agent.busy?"busy":agent.closed?"closed":"idle"});
 }
 return holders;
}

/** Frees the account from every agent that holds it. The agents move to the provider default, or with no default to the
 * host's CLI account: idle agents switch, a selection of the account by an agent on another one is cleared, and archived
 * and closed agents are bound to the target, which their next launch starts on. Anything else is skipped with a reason. */
export async function releaseHolders(deps:HolderDeps,accountId:string):Promise<ReleaseResult[]>{
 const state=await deps.store.read(),account=accountFrom(state,accountId),target=releaseTarget(state,account);
 if(!target)throw new SwitchRefusal("Choose another default account first.");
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
  // A launch token is a launch whose receipt is still awaited: a new agent starting, or a switch.
  if(binding.status==="switching"||binding.launchToken){done("skipped","An account switch is in progress.");continue;}
  // Only selected next: the agent stays on the account it runs on.
  if(binding.currentAccountId!==accountId&&binding.launchAccountId!==accountId){
   if(await settle(agentId,b=>{b.pendingAccountId=null;b.error=null;b.status="ready";}))done("cleared");else changed();
   continue;
  }
  // From here the binding runs on the account, or its next launch would: a launch nothing confirmed, such as one a
  // failed switch or a disabled integration left, still starts the CLI there.
  if(holder.state==="archived"||holder.state==="closed"){
   // A launch with no binding would run on the host CLI's sign-in, so the agent is bound to the target instead.
   if(await settle(agentId,b=>bindTo(b,target)))done("moved");else changed();
   continue;
  }
  if(holder.state==="busy"){done("skipped","Busy. Try again when it finishes.");continue;}
  const confirmed=binding.currentAccountId===accountId;
  // A rolled-back switch or another selection would make the guarded switch below refuse; the move replaces both.
  if(confirmed&&(binding.status==="error"||binding.pendingAccountId)){
   if(!await settle(agentId,b=>{b.pendingAccountId=null;b.status="ready";b.error=null;})){changed();continue;}
  }
  // An agent whose account is not confirmed has none to leave: it switches as it would from its chat.
  try{await deps.switchTo(agentId,target,confirmed?accountId:undefined);done("moved");}
  catch(error){
   if(error instanceof SwitchRefusal){done("skipped",error.message);continue;}
   console.error(`Could not move agent ${agentId} off account ${accountId}: ${error instanceof Error?error.message:String(error)}`);
   done("skipped","Could not move this agent.");
  }
 }
 return results;
}
