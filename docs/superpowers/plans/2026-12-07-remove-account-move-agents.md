# Remove account: show and move its agents — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The remove-account dialog names the agents holding the account and can move them all to the provider default in one action.

**Architecture:** A new server module `server/holders.ts` lists holders (bindings that name the account) with agent title/archived/busy, and releases them: live idle agents go through the existing `SwitchService.switchTo(agentId, defaultId, accountId)`; pending selections are cleared; archived agents' bindings are dropped. Two RPCs expose it; `client/account-card.tsx` renders the list and a "Move to <default>" button in the remove panel.

**Tech Stack:** TypeScript, zod RPC contracts (`@getpaseo/plugin`), React Native client, vitest.

**Spec:** `docs/superpowers/specs/2026-12-07-remove-account-move-agents-design.md`

## Global Constraints

- Holders = bindings whose `currentAccountId`, `pendingAccountId` or `launchAccountId` equals the account id (same set `store.remove` refuses on, `server/store.ts:81`).
- Live agents move only through `SwitchService` (integration, sign-in and rollback checks stay). No direct binding writes for live agents.
- Target is always `state.defaults[account.provider]`. No move when that is null or equals the account.
- `store.remove`'s refusal is unchanged.
- Only `SwitchRefusal` messages reach the client verbatim; anything else becomes a generic message and is logged (pattern in `index.server.ts:70-80`).
- Run `npm run check` (build + typecheck + vitest) before each commit.

## Review Focus

- **Agent deleted from Paseo but binding still there** (`refresh()` resolves null): listed as "Not found in Paseo", skipped by release, and gone once `controller.remove` reconciles. Test in Task 1.
- **Agent became busy between list and release**: reported as skipped with the refusal text, nothing changes for that agent, the others still move. Test in Task 1.
- **Pending selection of the account on an agent that runs on another account**: only the pending is cleared; `currentAccountId` untouched. Test in Task 1.
- **Agent with only `launchAccountId` on the account** (switch under way or unconfirmed launch): listed, not dropped or switched (it is mid-launch); release reports it as skipped "switch in progress". Test in Task 1.
- **Account is the default**: client hides the move button and keeps "Clear default". Test in Task 3.

---

### Task 1: Server holder listing and release

**Files:**
- Create: `server/holders.ts`
- Test: `tests/holders.test.ts`

**Interfaces:**
- Consumes: `AccountStore` (`server/store.ts`: `read()`, `change(fn)`), `SwitchService.switchTo(agentId, accountId, expectedFrom)` and `SwitchRefusal` (`server/switching.ts`).
- Produces:
  ```ts
  export type Holder = { agentId: string; title: string | null; role: "current" | "pending" | "launching";
    state: "idle" | "busy" | "archived" | "missing" };
  export type HolderDeps = { store: AccountStore; switchTo(agentId: string, to: string, from: string): Promise<unknown>;
    inspect(agentId: string): Promise<{ title: string | null; busy: boolean; archived: boolean } | null> };
  export async function listHolders(deps: HolderDeps, accountId: string): Promise<Holder[]>;
  export type ReleaseResult = { agentId: string; title: string | null; outcome: "moved" | "cleared" | "dropped" | "skipped"; detail: string | null };
  export async function releaseHolders(deps: HolderDeps, accountId: string): Promise<ReleaseResult[]>;
  ```

Role rule: `currentAccountId === id` → `current`; else `pendingAccountId === id` → `pending`; else `launching`. Release per holder:
- `missing` → `skipped`, detail `"Not found in Paseo."`
- `launching` (or binding `status === "switching"`) → `skipped`, `"An account switch is in progress."`
- `archived` → remove the binding in `store.change` → `dropped`
- `pending` (not current) → set `pendingAccountId = null`, `error = null` → `cleared`
- `current` + `busy` → `skipped`, `"Busy. Try again when it finishes."`
- `current` + idle → `switchTo(agentId, default, accountId)` → `moved`; a `SwitchRefusal` → `skipped` with its message; other errors → `skipped`, `"Could not move this agent."` and `console.error`.
- If `defaults[provider]` is null or equals `accountId`, throw `SwitchRefusal("Choose another default account first.")` before touching anything.
Holders are processed one after another (switches relaunch agents).

- [ ] **Step 1: Write the failing tests** in `tests/holders.test.ts`, building an `AccountStore` in a temp dir like `tests/switching.test.ts:13-26`, with two claude accounts `Team` and `Main` (`defaults.claude = Main`), and bindings written via `store.change`. `switchTo` and `inspect` are `vi.fn`s.
  - `it("lists current, pending and launching holders with titles and state")` → expects the three roles and `state` values `"idle"`, `"archived"`, `"missing"` for inspect returning idle / archived / null.
  - `it("moves idle agents, clears pendings, drops archived bindings")` → `switchTo` called once with `("a-idle", main.id, team.id)`; pending binding has `pendingAccountId === null` and its `currentAccountId` unchanged; archived binding no longer in `store.read().bindings`; outcomes `["moved","cleared","dropped"]`.
  - `it("skips busy, missing and launching agents and keeps going")` → outcomes `skipped` with the three details above; `switchTo` still called for the idle one; skipped bindings unchanged.
  - `it("reports a refusal per agent")` → `switchTo` rejects `new SwitchRefusal("Finish signing in to the selected account first.")` → `skipped` with that detail.
  - `it("refuses when the account is the default or there is none")` → rejects with `/another default/`, `switchTo` not called, bindings unchanged.

- [ ] **Step 2: Run** `npx vitest run --config tests/vitest.config.ts tests/holders.test.ts` — Expected: FAIL, cannot resolve `../server/holders`.

- [ ] **Step 3: Implement `server/holders.ts`** per the rules above. Store bindings carry `launchAccountId` (see `StoredBinding`).

- [ ] **Step 4: Run** the same command — Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "List and release the agents that hold an account"`

### Task 2: RPC contracts and server handlers

**Files:**
- Modify: `shared/contracts.ts` (next to `removeAccount`, line ~158)
- Modify: `index.server.ts` (next to the `removeAccount` handler, line 83)
- Test: `tests/server-hooks.test.ts` (follow how it drives existing handlers)

**Interfaces:**
- Consumes: Task 1 `listHolders`, `releaseHolders`, `HolderDeps`.
- Produces:
  ```ts
  export const HolderSchema = z.object({ agentId: z.string(), title: z.string().nullable(),
    role: z.enum(["current","pending","launching"]), state: z.enum(["idle","busy","archived","missing"]) });
  export const accountHolders = defineRpc({ name: "accounts.holders", input: AccountId, output: z.array(HolderSchema) });
  export const ReleaseResultSchema = z.object({ agentId: z.string(), title: z.string().nullable(),
    outcome: z.enum(["moved","cleared","dropped","skipped"]), detail: z.string().nullable() });
  export const releaseAccount = defineRpc({ name: "accounts.release", input: AccountId, output: z.array(ReleaseResultSchema) });
  ```
- Handlers: `await controller.ensureRuntime(paseo)`; deps built from `controller.store`, `controller.switcher(paseo).switchTo`, and `inspect` = `paseo.agents.ref(id).refresh()` → `null` if not found, else `{ title: agent.title ?? null, busy: <same expression as controller.ts:434>, archived: !!agent.archivedAt }`. `accounts.release` maps non-`SwitchRefusal` errors to a generic `Error` like `applyFailover`.

- [ ] **Step 1: Write the failing test** `it("accounts.release moves holders to the default through the switch service")` asserting the handler returns the Task 1 results for a store with one idle holder.
- [ ] **Step 2: Run** `npx vitest run --config tests/vitest.config.ts tests/server-hooks.test.ts` — Expected: FAIL (no handler).
- [ ] **Step 3: Add the contracts and handlers.** Extract the busy expression at `server/controller.ts:434` to an exported `agentBusy(agent)` and use it in both places.
- [ ] **Step 4: Run** `npm run check` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Expose account holders and release over RPC"`

### Task 3: Remove dialog lists holders and moves them

**Files:**
- Modify: `client/account-card.tsx` (remove panel, lines ~124-133)
- Modify: `client/account-state.ts:21-30`
- Test: `tests/ui-account-card.test.ts`, `tests/ui-account-state.test.ts`

**Interfaces:**
- Consumes: Task 2 `accountHolders`, `releaseAccount`, `Holder`/`ReleaseResult` types (`z.infer`).

Behaviour:
- When the remove panel opens, call `accounts.holders` once and keep the result in state; refetch after a release.
- `accountRemovalBlockers(account, state, holders?)`: the agents blocker is driven by `holders.length > 0` when holders are known (this covers `launchAccountId`), else the current bindings check. Blocker copy: `"These agents still use this account:"`.
- Under the blocker, one line per holder: `title ?? "Untitled agent"` plus a muted tag — current `"running on it"`, pending `"selected next"`, launching `"switching"`; state archived `"archived"`, busy `"busy"`, missing `"not found"`.
- Button `Move to <default label>` shown when holders exist, `state.defaults[provider]` is set and ≠ account id; it calls `accounts.release`, then `onChanged()` and refetches holders. Hidden when the account is the default (the existing "Clear default" stays).
- After a release, show each `skipped` result as a warning Notice `"<title>: <detail>"`.

- [ ] **Step 1: Write the failing tests**
  - `ui-account-state`: `it("blocks removal on holders, including a launching one")` → `accountRemovalBlockers(account, stateWithNoBindings, [{agentId:"a",title:"Stand-up notes",role:"launching",state:"idle"}])` contains `"These agents still use this account:"`.
  - `ui-account-card`: `it("lists holders and moves them to the default")` — mount with `defaults.claude = "main"` and an account `Main`, `fixture.rpc` resolving `accounts.holders` to one holder `"Stand-up notes"`; open remove; text contains `"Stand-up notes"` and `"running on it"`; pressing `"Move to Main"` calls `fixture.rpc("accounts.release", {accountId:"work"})`.
  - `ui-account-card`: `it("hides the move when the account is the default")` → no `"Move to"` button, `"Clear default"` present.
  - `ui-account-card`: `it("shows skipped agents after a move")` → release resolves `[{agentId:"b",title:"Busy one",outcome:"skipped",detail:"Busy. Try again when it finishes."}]` → text contains `"Busy one: Busy. Try again when it finishes."`.
- [ ] **Step 2: Run** `npx vitest run --config tests/vitest.config.ts tests/ui-account-card.test.ts tests/ui-account-state.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** in `account-card.tsx` and `account-state.ts`. The fetch on open goes in the existing `onPress` handlers that `setPanel("remove")` (the test harness stubs `useEffect`).
- [ ] **Step 4: Run** `npm run check` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Name the agents on an account and move them before removal"`

### Task 4: Changelog

- [ ] Add an `Unreleased` entry to `CHANGELOG.md` in its existing style: the remove dialog names the agents on the account and moves them to the default; archived agents are released and resume on the default. Commit `git commit -m "Changelog: move agents before removing an account"`.
