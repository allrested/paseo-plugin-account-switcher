import type { Provider } from "../shared/contracts";
import type { AccountNote } from "../shared/timeline";
import { agentAsleep, agentBusy } from "./holders";
import type { PaseoApi } from "./paseo-api";
import { boundAccount, type Registry } from "./store";

const supported = (provider: string): provider is Provider => provider === "claude" || provider === "codex";

export type LiveAgent = { id: string; provider: string; status: string; archivedAt?: unknown; activeTurn?: unknown; pendingPermissions: unknown[] };

export interface SessionRefreshDependencies {
  read(): Promise<Registry>;
  /** Every agent Paseo knows. */
  agents(paseo: PaseoApi): Promise<LiveAgent[]>;
  inspect(paseo: PaseoApi, agentId: string): Promise<LiveAgent | null>;
  /** The account the agent runs on; a launch nothing confirmed yet is confirmed by its receipt. */
  current(paseo: PaseoApi, agentId: string, provider: Provider, registry: Registry): Promise<string | null>;
  /** Agents with an account switch under way. A restart is claimed here too, so neither starts during the other. */
  applying?: Set<string>;
  check(accountId: string): Promise<{ authStatus: string }>;
  /** Has Paseo end the agent's CLI process and resume its session with a new one, which reads the sign-in again. */
  reload(paseo: PaseoApi, agentId: string): Promise<void>;
  note(paseo: PaseoApi, agentId: string, note: AccountNote): Promise<void>;
  send(paseo: PaseoApi, agentId: string, text: string): Promise<void>;
  now?: () => number;
  /** How often, and how far apart, a just-ended turn is checked again while Paseo still reports the agent as busy. */
  settle?: { tries: number; waitMs: number };
}

const COOLDOWN_MS = 600_000;
const STALE = /could not be refreshed|logged out|sign(ed)? in again|log ?in again|run \/login/i;

/** Whether a failed turn's error says the CLI's sign-in is no longer accepted. A provider CLI reads its sign-in when it
 * starts: Codex then refuses to work once the account was signed out or signed in again, although the new sign-in is on
 * disk, and reports it as below; Paseo marks it `unauthorized`. */
export function staleSignIn(error: { message: string; code?: string }): boolean {
  return error.code === "unauthorized" || STALE.test(error.message);
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Brings chats whose CLI process started under an account's previous sign-in onto the current one, by restarting that
 * process. The chat keeps its history and its account. */
export class SessionRefresh {
  private readonly now: () => number;
  private readonly settle: { tries: number; waitMs: number };
  private readonly accounts = new Map<string, Promise<string[]>>();
  private readonly active: Set<string>;
  private readonly restartedAt = new Map<string, number>();

  constructor(private readonly deps: SessionRefreshDependencies) {
    this.now = deps.now ?? Date.now;
    this.active = deps.applying ?? new Set();
    this.settle = deps.settle ?? { tries: 10, waitMs: 300 };
  }

  /** The agent's binding, or null when the plugin must leave the agent alone: account switching is off for its provider,
   * or a switch is under way. */
  private binding(state: Registry, agent: { id: string; provider: string }) {
    if (!supported(agent.provider) || !state.integration.enabled || !state.integration.providers.includes(agent.provider)) return null;
    const binding = state.bindings.find(b => b.agentId === agent.id && b.provider === agent.provider);
    return binding?.status === "switching" ? null : { binding };
  }

  /** The account the agent's CLI is known to run on; null too while a launch is not confirmed. */
  private runsOn(state: Registry, agent: { id: string; provider: string }): string | null {
    const found = this.binding(state, agent);
    return !found || found.binding?.launchToken || !supported(agent.provider) ? null : boundAccount(state, agent.id, agent.provider);
  }

  /** The account the agent runs or starts on. */
  private accountNow(state: Registry, agent: { id: string; provider: string }): string | null {
    const found = this.binding(state, agent);
    if (!found || !supported(agent.provider)) return null;
    return found.binding ? found.binding.currentAccountId ?? found.binding.launchAccountId : boundAccount(state, agent.id, agent.provider);
  }

  /** Restarts the idle chats whose CLI still runs under the account's previous sign-in, and returns their agent IDs.
   * One at a time, and each old process ends before its replacement starts, so no more of them run than before. Chats
   * with no CLI running need nothing, and a busy one is left to finish: a reload would cancel its turn. If that turn
   * fails on the old sign-in, `turnFailed` restarts the chat. */
  signInChanged(paseo: PaseoApi, accountId: string): Promise<string[]> {
    const running = this.accounts.get(accountId);
    if (running) return running;
    const task = this.restartIdle(paseo, accountId).finally(() => { this.accounts.delete(accountId); });
    this.accounts.set(accountId, task);
    return task;
  }

  private async restartIdle(paseo: PaseoApi, accountId: string): Promise<string[]> {
    const ready = (state: Registry) => { const account = state.accounts.find(a => a.id === accountId); return !!account && account.authStatus === "ready" && !account.loginToken; };
    if (!ready(await this.deps.read())) return [];
    const restarted: string[] = [];
    for (const listed of await this.deps.agents(paseo)) {
      if (this.active.has(listed.id) || agentAsleep(listed) || agentBusy(listed)) continue;
      try {
        // The list is a moment old by now: the agent and its account are read again right before the restart.
        const state = await this.deps.read();
        if (!ready(state)) break;
        if (this.runsOn(state, listed) !== accountId) continue;
        const agent = await this.deps.inspect(paseo, listed.id);
        if (!agent || agent.provider !== listed.provider || agentAsleep(agent) || agentBusy(agent) || this.active.has(listed.id)) continue;
        this.active.add(listed.id);
        try { await this.deps.reload(paseo, listed.id); } finally { this.active.delete(listed.id); }
        restarted.push(listed.id);
      } catch (error) {
        console.error(`Could not restart agent ${listed.id} after the sign-in of account ${accountId} changed: ${reason(error)}`);
      }
    }
    if (restarted.length) console.log(`Restarted ${restarted.length} idle agent${restarted.length === 1 ? "" : "s"} after the sign-in of account ${accountId} changed.`);
    return restarted;
  }

  /** After a turn that failed on a sign-in the provider no longer accepts: when the agent's account is signed in now,
   * restarts the chat on it and asks it to continue. False when the chat was left alone. */
  async turnFailed(paseo: PaseoApi, agent: { id: string; provider: string }, error: { message: string; code?: string }): Promise<boolean> {
    if (!staleSignIn(error) || this.active.has(agent.id)) return false;
    const last = this.restartedAt.get(agent.id);
    if (last !== undefined && this.now() - last < COOLDOWN_MS) return false;
    this.active.add(agent.id);
    try {
      const state = await this.deps.read();
      if (!supported(agent.provider) || !this.binding(state, agent)) return false;
      const accountId = await this.deps.current(paseo, agent.id, agent.provider, state);
      const account = accountId ? state.accounts.find(a => a.id === accountId) : undefined;
      if (!accountId || !account || account.loginToken) return false;
      // Asked now: the registry may still hold the status from before the account was signed out or signed in again.
      if ((await this.deps.check(accountId)).authStatus !== "ready") return false;
      for (let attempt = 1; ; attempt++) {
        const live = await this.deps.inspect(paseo, agent.id);
        if (!live || live.provider !== agent.provider || agentAsleep(live)) return false;
        if (!agentBusy(live)) break;
        if (attempt >= this.settle.tries) return false;
        await new Promise(done => setTimeout(done, this.settle.waitMs));
      }
      if (this.accountNow(await this.deps.read(), agent) !== accountId) return false;
      this.restartedAt.set(agent.id, this.now());
      await this.deps.reload(paseo, agent.id);
      // The restart took a while: a switch applied meanwhile has its own note, and a message sent meanwhile is the
      // user's own way on.
      if (this.accountNow(await this.deps.read(), agent) !== accountId) return true;
      await this.deps.note(paseo, agent.id, { kind: "restarted", from: null, to: account.label, reason: null });
      const live = await this.deps.inspect(paseo, agent.id);
      if (live && !agentAsleep(live) && !agentBusy(live)) await this.deps.send(paseo, agent.id, "Continue.");
      return true;
    } catch (failure) {
      console.error(`Could not restart agent ${agent.id} on its account's new sign-in: ${reason(failure)}`);
      return false;
    } finally { this.active.delete(agent.id); }
  }
}
