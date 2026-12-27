import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountController } from "../server/controller";
import type { StoredAccount } from "../server/store";

// The provider CLI is never run: `exec` stands in for its sign-out command and `probe` for its sign-in status.
const boundaries=vi.hoisted(()=>({exec:vi.fn(),probe:vi.fn(),invalidate:vi.fn()}));
vi.mock("node:child_process",async original=>({...await original<typeof import("node:child_process")>(),execFile:boundaries.exec}));
vi.mock("../server/auth",async original=>({...await original<typeof import("../server/auth")>(),probeAccount:boundaries.probe}));
vi.mock("../server/usage",async original=>({...await original<typeof import("../server/usage")>(),readCredentialVersion:vi.fn(async()=>"present:fixture"),createUsageService:()=>({start:vi.fn(),close:vi.fn(async()=>{}),invalidate:boundaries.invalidate,refresh:vi.fn(async()=>[]),list:vi.fn(async()=>[])})}));

const signedIn={identityKey:"fixture-account",email:"fixture@example.test",plan:"plus",authStatus:"ready"},signedOut={identityKey:null,email:null,plan:null,authStatus:"needs_auth"};
const roots:string[]=[],closers:Array<()=>Promise<void>>=[];
beforeEach(()=>{
 boundaries.probe.mockReset().mockResolvedValue(signedIn);
 boundaries.exec.mockReset().mockImplementation((_file,_args,_options,callback)=>callback(null,"Successfully logged out\n",""));
});
afterEach(async()=>{await Promise.allSettled(closers.splice(0).map(close=>close()));await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});

/** A controller with one added account that is signed in, and the host's own CLI accounts in homes under the fixture. */
async function fixture(provider:"claude"|"codex"="codex"){
 const root=await mkdtemp(join(tmpdir(),"account-sign-out-"));roots.push(root);
 const controller=new AccountController(root);closers.push(()=>controller.close());await controller.ready;
 const sourceHomes={claude:join(root,"source-claude"),codex:join(root,"source-codex")};
 await controller.store.change(state=>{
  state.sourceHomes=sourceHomes;state.sourceEnvironment={claude:{CLAUDE_CONFIG_DIR:sourceHomes.claude},codex:{}};
  state.commands={claude:["fixture-claude"],codex:["fixture-codex"]};
  for(const account of state.accounts)account.home=sourceHomes[account.provider];
 });
 const account=await controller.add(provider,"Work"),home=join(root,"accounts",account.id,provider);
 await controller.checkAccount(account.id);
 boundaries.invalidate.mockReset();
 return{root,controller,account,home,sourceHomes};
}
const stored=async(f:{controller:AccountController},id:string)=>(await f.controller.store.read()).accounts.find(a=>a.id===id)!;
const ran=()=>{const[file,args,options]=boundaries.exec.mock.calls.at(-1)!;return{file,args,env:options.env as NodeJS.ProcessEnv};};

it("signs an added account out with the CLI's own command while agents use it, and keeps its place",async()=>{
 const f=await fixture();
 await f.controller.setDefault("codex",f.account.id);
 await f.controller.store.prepare("agent-on-it","codex",f.account.id);
 await f.controller.store.change(state=>{const binding=state.bindings.find(b=>b.agentId==="agent-on-it")!;binding.currentAccountId=f.account.id;binding.launchAccountId=f.account.id;binding.pendingAccountId=null;});
 const before=await f.controller.store.read();
 boundaries.probe.mockResolvedValue(signedOut);
 const result=await f.controller.signOut(f.account.id);
 expect(result).toMatchObject({id:f.account.id,label:"Work",authStatus:"needs_auth",email:null,plan:null});
 // What the client gets is the account as it lists it, without the profile's path.
 expect(result).not.toHaveProperty("home");
 expect(boundaries.exec).toHaveBeenCalledTimes(1);
 expect(ran()).toMatchObject({file:"fixture-codex",args:["logout"]});
 expect(ran().env.CODEX_HOME).toBe(f.home);
 const after=await f.controller.store.read();
 expect(after.defaults.codex).toBe(f.account.id);
 expect(after.bindings).toEqual(before.bindings);
 expect(after.accounts.map(a=>a.id)).toEqual(before.accounts.map(a=>a.id));
 expect(await stored(f,f.account.id)).toMatchObject({identityKey:null,authStatus:"needs_auth"});
 // The limits read with the deleted sign-in are dropped.
 expect(boundaries.invalidate).toHaveBeenCalledWith(f.account.id);
});

it("uses Claude's sign-out for a Claude account",async()=>{
 const f=await fixture("claude");
 boundaries.probe.mockResolvedValue(signedOut);
 await expect(f.controller.signOut(f.account.id)).resolves.toMatchObject({authStatus:"needs_auth"});
 expect(ran()).toMatchObject({file:"fixture-claude",args:["auth","logout"]});
 expect(ran().env.CLAUDE_CONFIG_DIR).toBe(f.home);
});

it.each([["codex","CODEX_HOME",["logout"]],["claude","CLAUDE_CONFIG_DIR",["auth","logout"]]] as const)("signs the host's own %s account out in the host's home",async(provider,variable,args)=>{
 const f=await fixture(provider),id=`system-${provider}`;
 await f.controller.checkAccount(id);
 boundaries.probe.mockResolvedValue(signedOut);
 await expect(f.controller.signOut(id)).resolves.toMatchObject({id,source:"system",authStatus:"needs_auth"});
 expect(boundaries.exec).toHaveBeenCalledTimes(1);
 expect(ran().args).toEqual(args);
 expect(ran().env[variable]).toBe(f.sourceHomes[provider]);
 // The added account's own sign-in is another profile and is left alone.
 expect(await stored(f,f.account.id)).toMatchObject({authStatus:"ready",identityKey:"fixture-account"});
});

it.each(["a gateway","a linked profile","a host set up for a gateway"])("refuses %s, which has no sign-in of its own",async kind=>{
 const f=await fixture("claude");
 const base={provider:"claude",email:null,plan:null,createdAt:new Date().toISOString(),identityKey:null,generation:0,loginToken:null} as const;
 const id=await f.controller.store.change(state=>{
  if(kind==="a gateway"){state.accounts.push({...base,id:"gateway-one",label:"Gateway",source:"gateway",baseUrl:"https://gateway.example.test",home:join(f.root,"accounts","gateway-one","claude"),authStatus:"unknown"} as StoredAccount);return"gateway-one";}
  if(kind==="a linked profile"){state.accounts.push({...base,id:"linked-one",label:"Personal",source:"linked",home:join(f.root,"accounts","linked-one","claude"),credentialHome:join(f.root,"personal"),authStatus:"ready"} as StoredAccount);return"linked-one";}
  const host=state.accounts.find(a=>a.id==="system-claude")!;host.baseUrl="https://gateway.example.test";host.authStatus="ready";return host.id;
 });
 await expect(f.controller.signOut(id)).rejects.toThrow(/^This account has no sign-in to remove\.$/);
 expect(boundaries.exec).not.toHaveBeenCalled();
});

it("refuses an API-key login and an account that is signing in",async()=>{
 const f=await fixture();
 await f.controller.store.change(state=>{state.accounts.find(a=>a.id===f.account.id)!.authStatus="unknown";});
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^This account is not signed in with a subscription sign-in\.$/);
 await f.controller.store.change(state=>{const account=state.accounts.find(a=>a.id===f.account.id)!;account.authStatus="ready";account.loginToken="attempt-one";account.login={sessionId:"attempt-one",mode:"device"};});
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^Finish or cancel sign-in first\.$/);
 expect(boundaries.exec).not.toHaveBeenCalled();
});

it.each(["the profile directory","the account's directory"])("refuses to sign out when %s points somewhere else",async redirected=>{
 const f=await fixture(),other=join(f.root,"another-profile");
 // Another profile's sign-in would be the one deleted.
 if(redirected==="the profile directory"){await mkdir(other);await rm(f.home,{recursive:true});await symlink(other,f.home);}
 else{await rename(join(f.root,"accounts",f.account.id),other);await symlink(other,join(f.root,"accounts",f.account.id));}
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^The isolated profile is missing or invalid\. Remove the account and add it again\.$/);
 expect(boundaries.exec).not.toHaveBeenCalled();
});

it("refuses CLI arguments that point the CLI at another home",async()=>{
 const f=await fixture();
 await f.controller.store.change(state=>{state.commands.codex=["fixture-codex","-c","codex_home=/another/home"];});
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^CLI arguments are incompatible with isolated sign-in\. Remove provider authentication overrides\.$/);
 expect(boundaries.exec).not.toHaveBeenCalled();
});

it("reports a sign-out the CLI could not do, without the CLI's output",async()=>{
 const f=await fixture();
 boundaries.exec.mockImplementation((_file,_args,_options,callback)=>callback({code:1},"","/secret/path/auth.json: permission denied"));
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^Could not sign out with the Codex CLI\. Try again\.$/);
 expect(await stored(f,f.account.id)).toMatchObject({authStatus:"ready",identityKey:"fixture-account"});
});

it("counts the account as signed out when the CLI reported a failure but the sign-in is gone",async()=>{
 const f=await fixture();
 // A CLI stopped at the time limit has no exit code.
 boundaries.exec.mockImplementation((_file,_args,_options,callback)=>callback({killed:true,signal:"SIGTERM"},"",""));
 boundaries.probe.mockResolvedValue(signedOut);
 await expect(f.controller.signOut(f.account.id)).resolves.toMatchObject({authStatus:"needs_auth"});
});

it("does not report a sign-out as done when the sign-in cannot be checked afterwards",async()=>{
 const f=await fixture();
 boundaries.probe.mockResolvedValue({identityKey:null,email:null,plan:null,authStatus:"error"});
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^The sign-out ran, but the sign-in could not be checked\. Select Check sign-in\.$/);
 expect(await stored(f,f.account.id)).toMatchObject({authStatus:"error"});
});

it("counts the account as signed out when a login of another kind remains, such as an API key",async()=>{
 const f=await fixture();
 boundaries.probe.mockResolvedValue({identityKey:null,email:null,plan:null,authStatus:"unknown"});
 await expect(f.controller.signOut(f.account.id)).resolves.toMatchObject({authStatus:"unknown"});
 // The same answer after a command that failed proves nothing.
 boundaries.exec.mockImplementation((_file,_args,_options,callback)=>callback({code:1},"",""));
 await f.controller.store.change(state=>{state.accounts.find(a=>a.id===f.account.id)!.authStatus="ready";});
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^Could not sign out with the Codex CLI\. Try again\.$/);
});

it("keeps the proof of a sign-in it could not delete, so its limits stay readable",async()=>{
 const f=await fixture();
 // The limits reader trusts a saved sign-in only with this proof, which a credential check leaves.
 await f.controller.checkAccount(f.account.id,true);
 const reader=async()=>(await f.controller.quotaAccounts()).find(a=>a.id===f.account.id)!;
 expect(await reader()).toMatchObject({credentialVersion:"present:fixture",identityCredentialVersion:"present:fixture"});
 boundaries.exec.mockImplementation((_file,_args,_options,callback)=>callback({code:1},"",""));
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^Could not sign out with the Codex CLI\. Try again\.$/);
 expect(await reader()).toMatchObject({credentialVersion:"present:fixture",identityCredentialVersion:"present:fixture"});
});

it("refuses the host's CLI account when its home is an added account's profile",async()=>{
 const f=await fixture();
 // A daemon started from an agent's session inherits that agent's profile as the host's home.
 await f.controller.store.change(state=>{state.accounts.find(a=>a.id==="system-codex")!.home=f.home;});
 await f.controller.checkAccount("system-codex");
 await expect(f.controller.signOut("system-codex")).rejects.toThrow(/^This host’s CLI runs on an added account’s profile\. Use that account’s card\.$/);
 expect(boundaries.exec).not.toHaveBeenCalled();
});

it("says so when the CLI still reports the account as signed in",async()=>{
 const f=await fixture();
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow(/^The CLI still reports this account as signed in\. Try again\.$/);
});

it("does not take a check from before the sign-out as its result",async()=>{
 const f=await fixture();
 let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 boundaries.probe.mockReset().mockImplementationOnce(async()=>{entered();await gate;return signedIn;}).mockResolvedValue(signedOut);
 const earlier=f.controller.checkAccount(f.account.id);await started;
 const result=f.controller.signOut(f.account.id);
 try{await vi.waitFor(()=>expect(boundaries.exec).toHaveBeenCalled());}finally{release();}
 await earlier;
 await expect(result).resolves.toMatchObject({authStatus:"needs_auth"});
 expect(await stored(f,f.account.id)).toMatchObject({authStatus:"needs_auth",identityKey:null});
});

// A CLI started under the old sign-in keeps it in memory, so the plugin restarts the chats on the account; this is the signal.
it("tells its listeners when an account is signed in again, and not when it is signed out or unchanged",async()=>{
 const f=await fixture(),id="system-codex",changed=vi.fn();
 await f.controller.checkAccount(id);
 const remove=f.controller.onSignIn(changed);
 await f.controller.checkAccount(id);
 expect(changed).not.toHaveBeenCalled();
 boundaries.probe.mockResolvedValue(signedOut);
 await f.controller.signOut(id);
 expect(changed).not.toHaveBeenCalled();
 // The same login again: the CLI of a chat still holds the deleted sign-in.
 boundaries.probe.mockResolvedValue(signedIn);
 await f.controller.checkAccount(id);
 expect(changed).toHaveBeenCalledExactlyOnceWith(id);
 // Another login takes its place.
 boundaries.probe.mockResolvedValue({...signedIn,identityKey:"other-account"});
 await f.controller.checkAccount(id);
 expect(changed).toHaveBeenCalledTimes(2);
 remove();
 boundaries.probe.mockResolvedValue(signedIn);
 await f.controller.checkAccount(id);
 expect(changed).toHaveBeenCalledTimes(2);
});
// Claude Code reads its sign-in again on its own, and its idle accounts pass through signed-out when a token is renewed.
it("does not report a Claude account that is signed in again",async()=>{
 const f=await fixture("claude"),changed=vi.fn();
 f.controller.onSignIn(changed);
 boundaries.probe.mockResolvedValue(signedOut);
 await f.controller.checkAccount(f.account.id);
 boundaries.probe.mockResolvedValue(signedIn);
 await f.controller.checkAccount(f.account.id);
 expect(await stored(f,f.account.id)).toMatchObject({authStatus:"ready"});
 expect(changed).not.toHaveBeenCalled();
});

// The UI offers no Sign out for a key, and the CLI's sign-out would delete a Codex key stored in its profile.
it("refuses to sign out an API key account",async()=>{
 const f=await fixture();
 await f.controller.store.change(state=>{state.accounts.find(a=>a.id===f.account.id)!.kind="apiKey";});
 await expect(f.controller.signOut(f.account.id)).rejects.toThrow("An API key has no sign-in. Use Replace key instead.");
 expect(boundaries.exec).not.toHaveBeenCalled();
});

// A recovery leaves the profile it replaced on disk, signed in, for the chats still running on it.
it("signs out the profiles an account's earlier sign-ins were recovered from",async()=>{
 const f=await fixture(),revision="00000000-0000-4000-8000-000000000001",recovered=join(f.root,"accounts",f.account.id,"login-"+revision,"codex");
 await mkdir(recovered,{recursive:true});
 await f.controller.store.change(state=>{const account=state.accounts.find(a=>a.id===f.account.id)!;account.profileRevision=revision;account.home=recovered;account.retiredRevisions=[null];});
 boundaries.probe.mockResolvedValue(signedOut);
 await expect(f.controller.signOut(f.account.id)).resolves.toMatchObject({authStatus:"needs_auth"});
 const homes=boundaries.exec.mock.calls.map(call=>(call[2].env as NodeJS.ProcessEnv).CODEX_HOME);
 expect(homes.sort()).toEqual([f.home,recovered].sort());
 expect(boundaries.exec.mock.calls.every(call=>call[1].join(" ")==="logout")).toBe(true);
});
