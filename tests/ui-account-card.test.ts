import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { Account, AccountState } from "../shared/contracts";

const fixture=vi.hoisted(()=>{
  let slots:unknown[]=[],index=0;
  return {
    reset(){slots=[];index=0;},render(){index=0;},
    useState<T>(initial:T){const slot=index++;if(!(slot in slots))slots[slot]=initial;return [slots[slot] as T,(next:T)=>{slots[slot]=next;}] as const;},
    rpc:vi.fn(),runs:[] as Promise<unknown>[],
  };
});
vi.mock("react",async original=>({...await original<typeof import("react")>(),useState:fixture.useState,useEffect:()=>{}}));
vi.mock("react-native",()=>({View:"View",Text:"Text",TextInput:"TextInput",Pressable:"Pressable",Platform:{OS:"web"},Linking:{openURL:vi.fn()}}));
vi.mock("@getpaseo/plugin/client",()=>({useRpc:(contract:{name:string})=>(input:unknown)=>fixture.rpc(contract.name,input)}));
vi.mock("@getpaseo/plugin/client/react-native",()=>({Icon:"Icon",Modal:Object.assign(()=>null,{Content:()=>null})}));
vi.mock("@getpaseo/plugin/client/ui",()=>({SettingsCard:"SettingsCard",SettingsSwitch:"SettingsSwitch",SettingsAction:"SettingsAction"}));
vi.mock("../client/data",()=>({useAction:()=>({isPending:false,error:null,run:(action:()=>Promise<unknown>)=>{fixture.runs.push(action());}})}));
const {AccountCard}=await import("../client/account-card");
const {Button,Field,QuotaSummary}=await import("../client/components");
const {SettingsSwitch}=await import("@getpaseo/plugin/client/ui");

type Node=ReactElement<{children?:unknown;label?:string;disabled?:boolean;onPress?():void}>;
function elements(node:unknown):Node[]{
  if(Array.isArray(node))return node.flatMap(elements);
  if(!node||typeof node!=="object"||!("props" in node))return [];
  const element=node as Node;return [element,...elements(element.props.children)];
}
function button(tree:unknown,label:string){return elements(tree).find(e=>e.type===Button&&(e.props.label===label||e.props.children===label))!;}
// Like `elements`, but also renders the plugin's own function components, whose text is otherwise unseen.
function deep(node:unknown):Node[]{
  if(Array.isArray(node))return node.flatMap(deep);
  if(!node||typeof node!=="object"||!("props" in node))return [];
  const element=node as Node;
  if(typeof element.type==="function")return deep((element.type as (props:unknown)=>unknown)(element.props));
  return [element,...deep(element.props.children)];
}
function deepText(tree:unknown){return deep(tree).flatMap(e=>[e.props.children].flat()).filter(c=>typeof c==="string"||typeof c==="number").join(" ");}
function text(tree:unknown){return elements(tree).flatMap(e=>[e.props.children].flat()).filter(c=>typeof c==="string").join(" ");}
const account:Account={id:"work",provider:"claude",kind:"subscription",source:"managed",label:"Work",email:null,plan:null,authStatus:"ready",createdAt:"2026-11-06",login:null};
function mount(compact=false,source:Account["source"]="managed"){
  const state={defaults:{claude:"work",codex:null},bindings:[],accounts:[]} as unknown as AccountState;
  const props={account:{...account,source},state,snapshot:undefined,checksOff:false,now:Date.now(),theme:{colors:{}},layout:{compact},host:{id:"host"},onChanged:vi.fn(),onStarted:vi.fn(),onResume:vi.fn(),onSeparate:vi.fn()};
  const render=()=>{fixture.render();return AccountCard(props as never);};
  return {render,props};
}
beforeEach(()=>{fixture.reset();fixture.rpc.mockReset().mockImplementation(async(name:string)=>name==="accounts.holders"?[]:{});fixture.runs.length=0;});
const flush=()=>new Promise(resolve=>setTimeout(resolve));

describe("account actions",()=>{
  it.each([false,true])("shows removal directly and requires confirmation with compact=%s",async compact=>{
    const {render,props}=mount(compact);
    button(render(),"Remove Work").props.onPress!();
    expect(text(render())).toContain("Clear this account’s default first.");
    expect(button(render(),"Remove account").props.disabled).toBe(true);
    button(render(),"Clear default").props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc.mock.calls.filter(([name])=>name!=="accounts.holders")).toEqual([["accounts.default",{provider:"claude",accountId:null}]]);
    props.state.defaults.claude=null;
    expect(button(render(),"Remove account").props.disabled).toBe(false);
    button(render(),"Cancel").props.onPress!();
    expect(fixture.rpc.mock.calls.some(([name])=>name==="accounts.remove")).toBe(false);
    button(render(),"Remove Work").props.onPress!();
    button(render(),"Remove account").props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenLastCalledWith("accounts.remove",{accountId:"work"});
  });
  it("explains why a host CLI account cannot be removed",()=>{
    const {render}=mount(false,"system");
    expect(button(render(),"Remove Work")).toBeUndefined();
    button(render(),"Manage Work").props.onPress!();
    expect(text(render())).toContain("it cannot be removed here");
    expect(button(render(),"Remove account")).toBeUndefined();
  });
  it("lets an inaccessible account be checked again without starting browser sign-in",async()=>{
    const {render,props}=mount(false,"system");
    props.account.authStatus="error";
    fixture.rpc.mockResolvedValue({...props.account,authStatus:"ready"});
    button(render(),"Check sign-in").props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith("auth.check",{accountId:"work"});
    expect(text(render())).toContain("Sign-in confirmed.");
    expect(text(render())).not.toContain("Finish signing in in your browser");
  });
  it("shows a gateway's reading only when it has a usage reader",()=>{
    const usage={kind:"file" as const,path:"/data/report.json"};
    const snapshot={accountId:"work",provider:"claude" as const,status:"ok" as const,plan:"Team",windows:[],balances:[{id:"balance",label:"Credits",used:588,remaining:412,limit:1000,unit:"credits" as const,detail:null}],fetchedAt:"2026-11-22T00:00:00.000Z",checkedAt:"2026-11-22T00:00:00.000Z",nextRetryAt:null,error:null};
    const plain=mount(false,"gateway");
    Object.assign(plain.props,{snapshot});
    expect(deepText(plain.render())).not.toContain("credits left");
    const read=mount(false,"gateway");
    Object.assign(read.props,{snapshot,account:{...read.props.account,usage}});
    expect(deepText(read.render())).toContain("Credits");
    expect(deepText(read.render())).toContain("412 of 1,000 credits left");
    Object.assign(read.props,{snapshot:{...snapshot,status:"unavailable",balances:[],error:"The usage file is missing."}});
    expect(deepText(read.render())).toContain("The usage file is missing.");
  });
});


describe("agents on an account being removed",()=>{
  const main:Account={...account,id:"main",label:"Main"};
  const standup={agentId:"a",title:"Stand-up notes",role:"current",state:"idle"};
  function mountHeld(defaultId:string|null){
    const m=mount();
    Object.assign(m.props.state,{defaults:{claude:defaultId,codex:null},accounts:[{...account,id:"system-claude",source:"system",label:"Current CLI · Claude"},m.props.account,main]});
    return m;
  }
  it("lists holders and moves them to the default",async()=>{
    const {render}=mountHeld("main");
    fixture.rpc.mockImplementation(async(name:string)=>name==="accounts.holders"?[standup]:[]);
    button(render(),"Remove Work").props.onPress!();await flush();
    const tree=render();
    expect(text(tree)).toContain("Stand-up notes");
    expect(text(tree)).toContain("running on it");
    expect(button(tree,"Remove account").props.disabled).toBe(true);
    button(tree,"Move to Main").props.onPress!();await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledWith("accounts.release",{accountId:"work"});
  });
  it("moves them to the host's CLI account when the provider has no default",async()=>{
    const {render}=mountHeld(null);
    fixture.rpc.mockImplementation(async(name:string)=>name==="accounts.holders"?[standup]:[]);
    button(render(),"Remove Work").props.onPress!();await flush();
    button(render(),"Move to Current CLI · Claude").props.onPress!();await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledWith("accounts.release",{accountId:"work"});
  });
  it("hides the move when the account is the default",async()=>{
    const {render}=mountHeld("work");
    fixture.rpc.mockImplementation(async(name:string)=>name==="accounts.holders"?[standup]:{});
    button(render(),"Remove Work").props.onPress!();await flush();
    const tree=render();
    expect(elements(tree).some(e=>e.type===Button&&String(e.props.children).startsWith("Move to"))).toBe(false);
    expect(button(tree,"Clear default")).toBeDefined();
  });
  it("shows skipped agents after a move",async()=>{
    const {render}=mountHeld("main");
    fixture.rpc.mockImplementation(async(name:string)=>name==="accounts.holders"?[standup]:
      [{agentId:"b",title:"Busy one",outcome:"skipped",detail:"Busy. Try again when it finishes."}]);
    button(render(),"Remove Work").props.onPress!();await flush();
    button(render(),"Move to Main").props.onPress!();await Promise.all(fixture.runs);await flush();
    expect(text(render())).toContain("Busy one: Busy. Try again when it finishes.");
  });
});

describe("signing an account out",()=>{
  // The confirmation's own button; the card's button that opens it reads the same.
  const confirm=(tree:unknown)=>elements(tree).find(e=>e.type===Button&&e.props.children==="Sign out"&&(e.props as {variant?:string}).variant==="danger")!;
  it("signs out after a confirmation that says what stops",async()=>{
    const {render,props}=mount();
    Object.assign(props.state,{bindings:[{agentId:"a",currentAccountId:"work",pendingAccountId:null},{agentId:"b",currentAccountId:"work",pendingAccountId:null},{agentId:"c",currentAccountId:"other",pendingAccountId:null}]});
    button(render(),"Sign out of Work").props.onPress!();
    expect(text(render())).toContain("2 agents use this account and stop working until you sign in again.");
    button(render(),"Cancel").props.onPress!();
    expect(confirm(render())).toBeUndefined();
    expect(fixture.rpc).not.toHaveBeenCalled();
    button(render(),"Sign out of Work").props.onPress!();
    confirm(render()).props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith("auth.sign-out",{accountId:"work"});
    expect(confirm(render())).toBeUndefined();
  });
  it("keeps the confirmation open when the sign-out fails",async()=>{
    const {render}=mount();
    fixture.rpc.mockImplementation(async(name:string)=>{if(name==="auth.sign-out")throw new Error("Could not sign out with the Claude Code CLI. Try again.");return{};});
    button(render(),"Sign out of Work").props.onPress!();
    confirm(render()).props.onPress!();
    await Promise.allSettled(fixture.runs);
    expect(confirm(render())).toBeDefined();
  });
  it.each([
    ["a gateway",{source:"gateway",baseUrl:"https://gateway.example.test"}],
    ["a linked profile",{source:"linked"}],
    ["a host set up for a gateway",{source:"system",baseUrl:"https://gateway.example.test"}],
    ["an API-key login",{authStatus:"unknown"}],
    ["an account that is signed out",{authStatus:"needs_auth"}],
    ["an account that is signing in",{login:{sessionId:"login",mode:"browser"}}],
  ] as const)("has no sign-out for %s",(_name,change)=>{
    const {render,props}=mount();Object.assign(props.account,change);
    expect(button(render(),"Manage Work")).toBeDefined();
    expect(button(render(),"Sign out of Work")).toBeUndefined();
  });
  it("lets the host's CLI card sign out while signed in, and sign in here once signed out",async()=>{
    const {render,props}=mount(false,"system");Object.assign(props.account,{provider:"codex"});
    expect(button(render(),"Remove Work")).toBeUndefined();
    button(render(),"Sign out of Work").props.onPress!();
    expect(text(render())).toContain("This signs Codex out on this host, in its terminals too.");
    expect(text(render())).toContain("Agents that run on this host’s CLI sign-in stop working until you sign in again.");
    button(render(),"Cancel").props.onPress!();
    // Limits that ask for a new sign-in do not replace the host's sign-in while the CLI still has one.
    Object.assign(props,{snapshot:{status:"needs_auth"}});
    expect(button(render(),"Sign in with code")).toBeUndefined();
    Object.assign(props,{snapshot:undefined});props.account.authStatus="needs_auth";
    expect(button(render(),"Sign out of Work")).toBeUndefined();
    fixture.rpc.mockResolvedValue({id:"session"});
    button(render(),"Sign in with code").props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith("auth.start",{accountId:"work",mode:"device"});
    expect(props.onStarted).toHaveBeenCalledWith(props.account,{id:"session"});
  });
});

function mountKey(patch:Partial<Account>={},statePatch:Partial<AccountState>={}){
  const keyAccount:Account={
    id:"backup",provider:"claude",kind:"apiKey",keyHint:"…a1b2",source:"managed",label:"Backup",
    email:null,plan:"API key",authStatus:"ready",createdAt:"2026-12-08",login:null,...patch,
  };
  const state={defaults:{claude:null,codex:null},bindings:[],accounts:[],...statePatch} as unknown as AccountState;
  const props={account:keyAccount,state,snapshot:undefined,checksOff:false,now:Date.now(),theme:{colors:{}},layout:{compact:false},host:{id:"host"},onChanged:vi.fn(),onStarted:vi.fn(),onResume:vi.fn(),onSeparate:vi.fn()};
  const render=()=>{fixture.render();return AccountCard(props as never);};
  return {render,props};
}

describe("API key card",()=>{
  it("shows a key card with its paid tag, spend-limit note, and no limits, sign-in or default action",()=>{
    const tree=mountKey({kind:"apiKey",keyHint:"…a1b2"}).render();
    expect(text(tree)).toContain("API key · paid per token · …a1b2");
    expect(text(tree)).toContain("Key valid");
    expect(text(tree)).toContain("Balance not available. Set a monthly spend limit in the Claude Console to your monthly credits.");
    expect(elements(tree).some(e=>e.type===QuotaSummary)).toBe(false);
    expect(elements(tree).some(e=>e.type===SettingsSwitch)).toBe(false);
    expect(button(tree,"Make default")).toBeUndefined();
    expect(button(tree,"Sign in")).toBeUndefined();
    expect(button(tree,"Manage Backup")).toBeUndefined();
    expect(button(tree,"Check")).toBeDefined();
    expect(button(tree,"Replace key")).toBeDefined();
    expect(button(tree,"Rename")).toBeDefined();
    expect(button(tree,"Remove")).toBeDefined();
  });

  it("uses OpenAI Platform in the spend-limit sentence for Codex keys",()=>{
    const tree=mountKey({provider:"codex",keyHint:"…9f0e"}).render();
    expect(text(tree)).toContain("Balance not available. In the OpenAI Platform, set a monthly spend limit to your monthly credits and turn on Enforce a hard limit.");
  });

  it("checks a key via auth.check and reports the result in key terms",async()=>{
    const {render,props}=mountKey();
    fixture.rpc.mockResolvedValueOnce({...props.account,authStatus:"needs_auth"});
    button(render(),"Check").props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith("auth.check",{accountId:"backup"});
    const after=text(render());
    expect(after).toContain("The key was rejected.");
    expect(after).not.toContain("Sign-in");
  });

  it("opens Replace key with the next-start note and allows renaming and removing",async()=>{
    const {render}=mountKey();
    button(render(),"Replace key").props.onPress!();
    expect(text(render())).toContain("Running agents use the new key from their next start.");

    button(render(),"Rename").props.onPress!();
    const field=elements(render()).find(e=>e.type===Field) as ReactElement<{onChangeText?(value:string):void}>;
    field.props.onChangeText!("Fallback");
    button(render(),"Save").props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledWith("accounts.rename",{accountId:"backup",label:"Fallback"});

    button(render(),"Remove").props.onPress!();
    const confirm=render();
    expect(text(confirm)).not.toContain("saved sign-in");
    button(confirm,"Remove account").props.onPress!();
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenLastCalledWith("accounts.remove",{accountId:"backup"});
  });
});

it.each([true,false])("offers a separate account instead of a blocked login, compact=%s",compact=>{
 const {render,props}=mount(compact);
 props.account.boundSignIn="separate";props.account.authStatus="error";
 expect(button(render(),"Sign in")).toBeUndefined();
 expect(button(render(),"Check sign-in")).toBeDefined();
 button(render(),"Manage Work").props.onPress!();
 expect(button(render(),"Sign in")).toBeUndefined();
 button(render(),"Add separate account").props.onPress!();
 expect(props.onSeparate).toHaveBeenCalledWith(props.account);
 expect(fixture.rpc).not.toHaveBeenCalled();
});
// A signed-out profile has no sign-in its chats could lose, so the fork signs it in where it is.
it("offers sign-in on a signed-out account that agents still use, whoever signed it in before",()=>{
 const {render,props}=mount();
 props.account.boundSignIn="separate";props.account.authStatus="needs_auth";
 expect(button(render(),"Sign in")).toBeDefined();
 expect(button(render(),"Add separate account")).toBeUndefined();
});

it("explains the same-user requirement before starting an isolated sign-in",async()=>{
 const {render,props}=mount();
 props.account.boundSignIn="verify";props.account.authStatus="needs_auth";
 expect(text(render())).toContain("same user and organization");
 button(render(),"Sign in").props.onPress!();
 await Promise.all(fixture.runs);
 expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith("auth.start",{accountId:"work"});
});

it("opens sign-in for an old Claude profile with a manual confirmation step",async()=>{
 const {render,props}=mount(true);
 props.account.boundSignIn="confirm";props.account.authStatus="needs_auth";
 expect(text(render())).toContain("review the Claude account");
 expect(button(render(),"Add separate account")).toBeUndefined();
 button(render(),"Sign in").props.onPress!();
 await Promise.all(fixture.runs);
 expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith("auth.start",{accountId:"work"});
});
