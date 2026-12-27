import { describe, expect, it } from "vitest";
import { accountRemovalBlockers, canSignOut, signInFeedback, signOutNotes, visibleSignInFeedback } from "../client/account-state";
import type { Account, AccountState } from "../shared/contracts";

const account: Account = { id: "account", provider: "claude", kind: "subscription", source: "managed", label: "Work", email: null, plan: null, authStatus: "ready", createdAt: "2026-11-06", login: null };
const state = { defaults: { claude: null, codex: null }, bindings: [] } as unknown as AccountState;

describe("account recovery guidance", () => {
  it("asks to restore credential access rather than finish an unstarted browser sign-in", () => {
    const feedback = signInFeedback({ ...account, source: "system", authStatus: "error" });
    expect(feedback.text).toContain("Keychain");
    expect(feedback.text).not.toContain("browser");
    expect(feedback.tone).toBe("warning");
  });
  it("shows recovery on both Claude profiles before a manual check", () => {
    for (const source of ["system", "managed"] as const) {
      expect(visibleSignInFeedback({ ...account, source, authStatus: "error" }, null)?.text).toContain("unlock the login keychain");
    }
    expect(visibleSignInFeedback(account, null)).toBeNull();
    expect(visibleSignInFeedback({ ...account, authStatus: "error", login: { sessionId: "login", mode: "browser" } }, null)).toBeNull();
  });
  it("asks a signed-out account to sign in here, the host's CLI account too", () => {
    for (const source of ["system", "managed"] as const) {
      expect(signInFeedback({ ...account, source, authStatus: "needs_auth" }).text).toBe("Sign in to this account to use it in agents.");
    }
    expect(signInFeedback({ ...account, provider: "codex", authStatus: "error" }).text).not.toContain("Claude");
  });
});

describe("signing out", () => {
  it("offers sign-out only for a sign-in that is there", () => {
    for (const source of ["managed", "system"] as const) {
      expect(canSignOut({ ...account, source })).toBe(true);
      // A sign-in the check cannot read is the one most worth replacing.
      expect(canSignOut({ ...account, source, authStatus: "error" })).toBe(true);
      expect(canSignOut({ ...account, source, authStatus: "needs_auth" })).toBe(false);
      // Not a subscription sign-in, such as an API key.
      expect(canSignOut({ ...account, source, authStatus: "unknown" })).toBe(false);
      expect(canSignOut({ ...account, source, login: { sessionId: "login", mode: "browser" } })).toBe(false);
    }
    expect(canSignOut({ ...account, source: "gateway", baseUrl: "https://gateway.example.test" })).toBe(false);
    expect(canSignOut({ ...account, source: "linked" })).toBe(false);
    expect(canSignOut({ ...account, source: "system", baseUrl: "https://gateway.example.test" })).toBe(false);
  });
  it("says what a sign-out stops", () => {
    expect(signOutNotes(account, 0)).toEqual({
      body: "This deletes the sign-in saved for this account on the host. The account stays in the list, and you can sign in again with the same login or another one.",
      warning: null,
    });
    // Under agents, an account whose login the plugin recorded takes only that login again.
    expect(signOutNotes({ ...account, boundSignIn: "verify" }, 1).body).toContain("sign in again with the same user and organization; another login needs a separate account.");
    expect(signOutNotes(account, 1).warning).toBe("1 agent uses this account and stops working until you sign in again.");
    expect(signOutNotes(account, 2).warning).toBe("2 agents use this account and stop working until you sign in again.");
    // The host's own sign-in also serves agents that no binding names, so they are not counted.
    expect(signOutNotes({ ...account, provider: "codex", source: "system" }, 3)).toEqual({
      body: "This signs Codex out on this host, in its terminals too. You can sign in again here with the same login or another one.",
      warning: "Agents that run on this host’s CLI sign-in stop working until you sign in again.",
    });
  });
});

describe("removal confirmation", () => {
  it("blocks removal on holders, including a launching one", () => {
    const blockers = accountRemovalBlockers(account, state, [{ agentId: "a", title: "Stand-up notes", role: "launching", state: "idle" }]);
    expect(blockers).toContain("These agents still use this account:");
    expect(accountRemovalBlockers(account, state, [])).toEqual([]);
  });
  it("allows an unused managed account to be removed", () => {
    expect(accountRemovalBlockers(account, state)).toEqual([]);
  });
  it("explains every prerequisite before enabling removal, including the default", () => {
    const busy = { ...state, defaults: { ...state.defaults, claude: account.id }, bindings: [{ currentAccountId: account.id, pendingAccountId: null }] } as AccountState;
    const blockers = accountRemovalBlockers({ ...account, login: { sessionId: "login", mode: "browser" } }, busy);
    expect(blockers).toHaveLength(3);
    expect(blockers.join(" ")).toContain("default");
    expect(blockers.join(" ")).toContain("archived");
    expect(accountRemovalBlockers(account, { ...state, bindings: [{ currentAccountId: "other", pendingAccountId: account.id }] } as AccountState)).toHaveLength(1);
  });
  it("keeps the host CLI account outside plugin-owned deletion", () => {
    expect(accountRemovalBlockers({ ...account, source: "system" }, state).join(" ")).toContain("cannot be removed here");
  });
});
