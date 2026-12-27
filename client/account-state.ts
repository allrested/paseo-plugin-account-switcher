import { cliName, hasSignIn, type Account, type AccountState, type Holder } from "../shared/contracts";
import type { Tone } from "./format";

/** A negative CLI probe is not evidence that a browser sign-in is still open. */
export function signInFeedback(account: Account): { text: string; tone: Tone } {
  if (account.authStatus === "ready") return { text: "Sign-in confirmed.", tone: "success" };
  if (account.authStatus === "error") return { text: account.provider === "claude"
    ? "Cannot check sign-in. On the Mac running Paseo, open Keychain Access, unlock the login keychain, and allow Claude Code access if prompted. Then select Check sign-in."
    : "Cannot check sign-in. Check this host’s Codex credentials, then try again.", tone: "warning" };
  if (account.authStatus === "unknown") return { text: "Sign-in could not be confirmed. Check this host’s CLI configuration, then try again.", tone: "warning" };
  return { text: "Sign in to this account to use it in agents.", tone: "warning" };
}

/** A sign-in that is there to delete: a confirmed one, or one the check cannot read. `unknown` is not a subscription
 * sign-in, such as an API key, and stays in place. */
export function canSignOut(account: Account): boolean {
  return hasSignIn(account) && !account.login && (account.authStatus === "ready" || account.authStatus === "error");
}

/** What the sign-out confirmation says. `agents`: how many agents run on the account by their binding. The host's own
 * sign-in also serves agents that no binding names, so its warning gives no number. */
export function signOutNotes(account: Account, agents: number): { body: string; warning: string | null } {
  if (account.source === "system") return {
    body: `This signs ${cliName[account.provider]} out on this host, in its terminals too. You can sign in again here with the same login or another one.`,
    warning: "Agents that run on this host’s CLI sign-in stop working until you sign in again.",
  };
  return {
    // Agents hold the account for the login the plugin recorded: under them only that login is accepted again.
    body: account.boundSignIn === "verify"
      ? "This deletes the sign-in saved for this account on the host. The account stays in the list. While agents use it, sign in again with the same user and organization; another login needs a separate account."
      : "This deletes the sign-in saved for this account on the host. The account stays in the list, and you can sign in again with the same login or another one.",
    warning: agents ? `${agents} agent${agents === 1 ? " uses" : "s use"} this account and stop${agents === 1 ? "s" : ""} working until you sign in again.` : null,
  };
}

export function visibleSignInFeedback(account: Account, notice: ReturnType<typeof signInFeedback> | null) {
  if (account.login) return notice;
  return notice ?? (account.authStatus === "ready" ? null : signInFeedback(account));
}

/** `holders`, once fetched, also covers launches the client's bindings do not show. */
export function accountRemovalBlockers(account: Account, state: AccountState, holders?: Holder[] | null): string[] {
  const blockers: string[] = [];
  if (account.source === "system") blockers.push("This is the host’s CLI sign-in. Manage it in the CLI; it cannot be removed here.");
  if (account.login) blockers.push("Finish or cancel sign-in first.");
  if (state.defaults[account.provider] === account.id) blockers.push("Clear this account’s default first.");
  if (holders) {
    if (holders.length) blockers.push("These agents still use this account:");
  } else if (state.bindings.some(binding => binding.currentAccountId === account.id || binding.pendingAccountId === account.id)) {
    blockers.push("Switch agents to another account and clear pending selections first. Include archived agents you may resume.");
  }
  return blockers;
}

const roleTag: Record<Holder["role"], string> = { current: "running on it", pending: "selected next", launching: "starting on it" };
const stateTag: Partial<Record<Holder["state"], string>> = { archived: "archived", closed: "closed", busy: "busy", missing: "not found", unknown: "status unknown" };
export function holderTag(holder: Holder): string {
  return [roleTag[holder.role], stateTag[holder.state]].filter(Boolean).join(" · ");
}
