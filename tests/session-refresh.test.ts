import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "../server/paseo-api";
import { SessionRefresh, staleSignIn, type LiveAgent } from "../server/session-refresh";
import type { Registry, StoredAccount, StoredBinding } from "../server/store";

const paseo = {} as PaseoApi;
const STALE = { message: "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.", code: "unauthorized" };

function account(extra: Partial<StoredAccount> & Pick<StoredAccount, "id">): StoredAccount {
  return { provider: "codex", label: extra.id, kind: "subscription", source: "managed", home: `/profiles/${extra.id}`, email: null, plan: null,
    authStatus: "ready", createdAt: "2026-12-27T00:00:00.000Z", identityKey: "id", generation: 1, loginToken: null, models: null, ...extra };
}
function binding(extra: Partial<StoredBinding> & Pick<StoredBinding, "agentId">): StoredBinding {
  return { provider: "codex", currentAccountId: "work", pendingAccountId: null, status: "ready", error: null, launchAccountId: "work", launchToken: null,
    registrationObserved: true, returnTo: null, ...extra };
}
function registry(bindings: StoredBinding[] = []): Registry {
  return {
    version: 1,
    accounts: [account({ id: "system-codex", source: "system", label: "Current CLI · Codex" }), account({ id: "work", label: "Work" }), account({ id: "system-claude", provider: "claude", source: "system" })],
    bindings, defaults: { claude: null, codex: null }, fallback: { claude: true, codex: true }, autoFailover: { claude: false, codex: false },
    keyFallback: { claude: false, codex: false }, preferHeadroom: false,
    sourceHomes: { claude: "/source/claude", codex: "/source/codex" }, sourceEnvironment: { claude: {}, codex: {} },
    commands: { claude: ["claude"], codex: ["codex"] }, originalCommands: { claude: ["claude"], codex: ["codex"] },
    available: { claude: true, codex: true }, integration: { enabled: true, error: null, providers: ["claude", "codex"] },
  };
}
const live = (id: string, extra: Partial<LiveAgent> = {}): LiveAgent => ({ id, provider: "codex", status: "idle", archivedAt: null, pendingPermissions: [], ...extra });

function setup(state = registry(), agents: LiveAgent[] = []) {
  let now = 1_000_000;
  const order: string[] = [];
  const reload = vi.fn(async (_: PaseoApi, id: string) => { order.push(`reload ${id}`); });
  const send = vi.fn(async (_: PaseoApi, id: string, text: string) => { order.push(`send ${id} ${text}`); });
  const note = vi.fn(async () => {});
  const check = vi.fn(async (id: string) => ({ authStatus: state.accounts.find(a => a.id === id)!.authStatus }));
  // Like the controller: an agent whose launch nothing confirmed yet runs on the account its receipt names.
  const receipts = new Set<string>();
  const current = vi.fn(async (_: PaseoApi, id: string, provider: "claude" | "codex", registry: Registry) => {
    const bound = registry.bindings.find(b => b.agentId === id && b.provider === provider);
    if (!bound) return `system-${provider}`;
    return bound.currentAccountId ?? (receipts.has(id) ? bound.launchAccountId : null);
  });
  const applying = new Set<string>();
  const refresh = new SessionRefresh({
    read: async () => state, agents: async () => agents, inspect: async (_, id) => agents.find(a => a.id === id) ?? null,
    current, applying, check, reload, note, send, now: () => now, settle: { tries: 2, waitMs: 0 },
  });
  return { state, agents, refresh, reload, send, note, check, order, receipts, applying, advance: (ms: number) => { now += ms; } };
}

describe("what counts as a stale sign-in", () => {
  it("recognises Codex's refused token refresh by its code or its words", () => {
    expect(staleSignIn(STALE)).toBe(true);
    expect(staleSignIn({ message: STALE.message })).toBe(true);
    expect(staleSignIn({ message: "Request failed", code: "unauthorized" })).toBe(true);
    expect(staleSignIn({ message: "Invalid API key · Please run /login" })).toBe(true);
  });
  it("leaves other failures alone", () => {
    expect(staleSignIn({ message: "You've hit your usage limit. Try again at 5pm." })).toBe(false);
    expect(staleSignIn({ message: "402 Payment Required", code: "deactivated_workspace" })).toBe(false);
    expect(staleSignIn({ message: "stream disconnected before completion" })).toBe(false);
  });
});

describe("after an account's sign-in changed", () => {
  it("restarts the idle chats that still run on it, bound or on the host's CLI account", async () => {
    const f = setup(registry([binding({ agentId: "bound" }), binding({ agentId: "elsewhere", currentAccountId: "system-codex", launchAccountId: "system-codex" })]),
      [live("bound"), live("elsewhere"), live("unbound")]);
    expect(await f.refresh.signInChanged(paseo, "work")).toEqual(["bound"]);
    expect(await f.refresh.signInChanged(paseo, "system-codex")).toEqual(["elsewhere", "unbound"]);
    expect(f.reload.mock.calls.map(call => call[1])).toEqual(["bound", "elsewhere", "unbound"]);
    // The restart is silent: the chat keeps its history and its account.
    expect(f.note).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it("leaves chats with no CLI running, busy chats, other providers and chats mid-switch", async () => {
    const f = setup(registry([binding({ agentId: "switching", status: "switching", launchToken: "t" }), binding({ agentId: "starting", currentAccountId: null, launchToken: "t" })]), [
      live("archived", { archivedAt: "2026-12-01T00:00:00Z", status: "closed" }), live("closed", { status: "closed" }), live("running", { status: "running" }),
      live("asking", { pendingPermissions: [{}] }), live("claude", { provider: "claude" }), live("switching"), live("starting"),
    ]);
    expect(await f.refresh.signInChanged(paseo, "system-codex")).toEqual([]);
    expect(await f.refresh.signInChanged(paseo, "work")).toEqual([]);
    expect(f.reload).not.toHaveBeenCalled();
  });
  it("does nothing while the account is signed out or account switching is off", async () => {
    const signedOut = setup(registry(), [live("unbound")]);
    signedOut.state.accounts[0]!.authStatus = "needs_auth";
    expect(await signedOut.refresh.signInChanged(paseo, "system-codex")).toEqual([]);
    const off = setup(registry(), [live("unbound")]);
    off.state.integration.providers = ["claude"];
    expect(await off.refresh.signInChanged(paseo, "system-codex")).toEqual([]);
    expect(signedOut.reload).not.toHaveBeenCalled();
    expect(off.reload).not.toHaveBeenCalled();
  });
  it("keeps going when one chat cannot be restarted", async () => {
    const f = setup(registry(), [live("first"), live("second")]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      f.reload.mockRejectedValueOnce(new Error("reload failed"));
      expect(await f.refresh.signInChanged(paseo, "system-codex")).toEqual(["second"]);
    } finally { error.mockRestore(); }
  });
});

describe("a turn that failed on a stale sign-in", () => {
  const agent = { id: "unbound", provider: "codex" };
  it("restarts the chat on its account, says so, and asks it to continue", async () => {
    const f = setup(registry(), [live("unbound")]);
    expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(true);
    expect(f.check).toHaveBeenCalledWith("system-codex");
    expect(f.order).toEqual(["reload unbound", "send unbound Continue."]);
    expect(f.note).toHaveBeenCalledWith(paseo, "unbound", { kind: "restarted", from: null, to: "Current CLI · Codex", reason: null });
  });
  it("restarts a bound chat on the account it runs on", async () => {
    const f = setup(registry([binding({ agentId: "bound" })]), [live("bound")]);
    expect(await f.refresh.turnFailed(paseo, { id: "bound", provider: "codex" }, STALE)).toBe(true);
    expect(f.check).toHaveBeenCalledWith("work");
    expect(f.note).toHaveBeenCalledWith(paseo, "bound", expect.objectContaining({ kind: "restarted", to: "Work" }));
  });
  it("leaves the chat alone while its account is still signed out", async () => {
    const f = setup(registry(), [live("unbound")]);
    f.state.accounts[0]!.authStatus = "needs_auth";
    expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(false);
    expect(f.reload).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it("leaves other failures, other providers, busy chats and chats mid-switch alone", async () => {
    const f = setup(registry([binding({ agentId: "switching", status: "switching", launchToken: "t" })]), [live("unbound"), live("asking", { pendingPermissions: [{}] }), live("switching")]);
    expect(await f.refresh.turnFailed(paseo, agent, { message: "You've hit your usage limit." })).toBe(false);
    expect(await f.refresh.turnFailed(paseo, { id: "unbound", provider: "opencode" }, STALE)).toBe(false);
    expect(await f.refresh.turnFailed(paseo, { id: "asking", provider: "codex" }, STALE)).toBe(false);
    expect(await f.refresh.turnFailed(paseo, { id: "switching", provider: "codex" }, STALE)).toBe(false);
    expect(f.reload).not.toHaveBeenCalled();
  });
  // An agent a schedule started with no app open: nothing has confirmed its launch yet, and its receipt does now.
  it("restarts a chat whose launch was not confirmed yet", async () => {
    const f = setup(registry([binding({ agentId: "headless", currentAccountId: null, launchToken: "t" })]), [live("headless")]);
    f.receipts.add("headless");
    expect(await f.refresh.turnFailed(paseo, { id: "headless", provider: "codex" }, STALE)).toBe(true);
    expect(f.check).toHaveBeenCalledWith("work");
  });
  it("holds off an account switch while it restarts the chat, and leaves a chat that is switching", async () => {
    const f = setup(registry(), [live("unbound")]);
    f.reload.mockImplementationOnce(async () => { expect(f.applying.has("unbound")).toBe(true); });
    expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(true);
    expect(f.applying.has("unbound")).toBe(false);
    f.advance(600_000);
    f.applying.add("unbound");
    expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(false);
    expect(await f.refresh.signInChanged(paseo, "system-codex")).toEqual([]);
    expect(f.reload).toHaveBeenCalledTimes(1);
  });
  // The restart takes a while. A message the user sent meanwhile, or a switch, is not followed by "Continue.".
  it("does not ask the chat to continue when it is busy again or on another account after the restart", async () => {
    const busy = setup(registry(), [live("unbound")]);
    busy.reload.mockImplementationOnce(async () => { busy.agents[0]!.status = "running"; });
    expect(await busy.refresh.turnFailed(paseo, agent, STALE)).toBe(true);
    expect(busy.send).not.toHaveBeenCalled();
    const moved = setup(registry(), [live("unbound")]);
    moved.reload.mockImplementationOnce(async () => { moved.state.bindings.push(binding({ agentId: "unbound" })); });
    expect(await moved.refresh.turnFailed(paseo, agent, STALE)).toBe(true);
    expect(moved.send).not.toHaveBeenCalled();
    expect(moved.note).not.toHaveBeenCalled();
  });
  // A sign-in the provider keeps refusing must not restart the chat turn after turn.
  it("restarts a chat once in ten minutes", async () => {
    const f = setup(registry(), [live("unbound")]);
    expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(true);
    expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(false);
    f.advance(600_000);
    expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(true);
    expect(f.reload).toHaveBeenCalledTimes(2);
  });
  it("does not ask the chat to continue when the restart failed", async () => {
    const f = setup(registry(), [live("unbound")]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      f.reload.mockRejectedValueOnce(new Error("reload failed"));
      expect(await f.refresh.turnFailed(paseo, agent, STALE)).toBe(false);
      expect(f.send).not.toHaveBeenCalled();
      expect(f.note).not.toHaveBeenCalled();
    } finally { error.mockRestore(); }
  });
});
