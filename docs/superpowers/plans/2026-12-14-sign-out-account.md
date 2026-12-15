# Sign out of an account — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A **Sign out** button on the card of every account that has a provider sign-in, and an in-app sign-in that puts a new login in the same place afterwards, the host's own CLI account included.

**Architecture:** The server runs the provider CLI's own sign-out (`claude auth logout`, `codex logout`) under the account's environment and then re-checks the sign-in; the account keeps its entry, default and bindings. `startLogin` learns one new rule: an account that a fresh check reports as signed out may be signed in whatever agents use it, and that is the only way the host's CLI account is signed in. The card gets the button, a confirmation and, for a signed-out host CLI card, the existing sign-in buttons.

**Tech Stack:** TypeScript, zod RPC contracts (`@getpaseo/plugin`), React Native client, vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-sign-out-account-design.md`

## Global Constraints

- An account has a sign-in when `source === "managed"`, or `source === "system"` and it is not a host gateway. Nothing else is signed out or signed in: not a gateway, not a linked profile, not a host gateway.
- No sign-out when `authStatus === "unknown"` (not a subscription sign-in, such as an API key) — owner's decision.
- The plugin never deletes credential files for a sign-out; it runs the CLI's own command.
- A sign-out never runs against a managed profile whose directory is not `<root>/accounts/<id>/<provider>`.
- No CLI output, token or path in an error that reaches the client.
- Agents on the account do not block a sign-out. Bindings and `defaults` are left as they are.
- **Remove** and the terminal `login()` path are not changed.
- Tests never run a real provider CLI: `node:child_process` `execFile` is mocked wherever `signOut` is called.
- Keep upstream lines as they are where possible (the fork merges upstream); add, do not rename.
- Run `npm run check` (build + typecheck + vitest) before each commit.

## Review Focus

- **A sign-in check in flight when the sign-out runs** must not be taken as the result, or the sign-out would report the old sign-in as still there. Test in Task 1.
- **The CLI's sign-out fails** (non-zero exit, timeout, cannot start): a plain message, no CLI text, nothing in the registry changed by the plugin. Test in Task 1.
- **A managed profile directory replaced by a link to another profile**: refused before any command runs. Test in Task 1.
- **A stored status that says signed out while the host was signed in again from a terminal**: `startLogin` asks now and applies the old rules. Tests in Task 2 (the fresh check decides, not the stored status).
- **A host CLI account that is a gateway or an API-key login**: no button, and the server refuses. Tests in Tasks 1 and 3.

---

### Task 1: Server sign-out

**Files:**
- Modify: `shared/contracts.ts` (next to `isHostGateway`; next to `cancelLogin`)
- Modify: `server/auth.ts` (after `removeAccountCredentials`)
- Modify: `server/controller.ts` (after `cancelLogin`)
- Modify: `index.server.ts` (next to the `cancelLogin` handler)
- Test: `tests/sign-out.test.ts` (new), `tests/server-hooks.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // shared/contracts.ts
  export const hasSignIn = (account: Pick<Account, "source" | "baseUrl">): boolean;   // managed, or system and not a host gateway
  export const signOut = defineRpc({ name: "auth.sign-out", input: AccountId, output: AccountSchema });
  // server/auth.ts — resolves to whether the CLI reported the sign-out done
  export async function signOutAccount(account: StoredAccount, registry: Registry): Promise<boolean>;
  // server/controller.ts — the account as the client lists it
  async signOut(id: string): Promise<Account>;
  ```

Rules:
- `signOutAccount`: refuses `!hasSignIn(account)` with `"This account has no sign-in to remove."` and `authStatus === "unknown"` with `"This account is not signed in with a subscription sign-in."`. For `managed`, refuses CLI arguments that `assertManagedCommand` rejects (`"CLI arguments are incompatible with isolated sign-in. Remove provider authentication overrides."`) and refuses unless `account.home` is a directory whose real path is `<real root>/accounts/<id>/<provider>` (root = three levels above `home`): `"The isolated profile is missing or invalid. Remove the account and add it again."`. Then runs `accountCommand(registry, provider)` with `["auth", "logout"]` (Claude) or `["logout"]` (Codex) and `accountEnvironment(account, registry)`, through the module's existing `status()` helper, and resolves to whether the run exited 0.
- `controller.signOut`: reads the account; refuses an open or starting sign-in with `"Finish or cancel sign-in first."`; calls `signOutAccount`; drops the account's entries in `credentialVersions`, `credentialProofs`, `renewals`; awaits a check in flight (`this.checks.get(id)`), then `checkAccount(id)`, which also drops the saved limits when the identity changes. The check decides: still `ready` throws `"The CLI still reports this account as signed in. Try again."`; a failed command throws `` `Could not sign out with the ${cliName[provider]} CLI. Try again.` `` unless the check says `needs_auth`. Returns `AccountSchema.parse` of the checked account.
- Handler: `ensureRuntime(paseo)`, then `controller.signOut(accountId)`.

After the whole-branch review (2026-12-14) these rules changed; the code and `docs/architecture.md` are the reference:
- `signOutAccount(account, registry, root)` takes the plugin's directory. `assertHostHome` refuses the host's CLI account, for sign-out and for sign-in, when its home is one of the plugin's own profiles.
- The outcome after the check: `needs_auth` is a sign-out; `unknown` is one after a command that succeeded; `ready` and `error` after a command that succeeded are reported as "still reports" and "could not be checked"; anything but `needs_auth` after a command that failed is "Could not sign out…".
- `signOut` no longer drops `credentialVersions`, `credentialProofs` and `renewals`: an account that stays signed in would lose its limits.
- `startLogin` answers an `unknown` host account with "This account is not signed in with a subscription sign-in."
- `LoginSessions.start` applies `assertManagedCommand` to added accounts only.
- `bindNewAgent` passes over a host account that stands in for a missing default while it signs in.

- [ ] **Step 1: Write the failing tests** in `tests/sign-out.test.ts`. Mocks: `node:child_process` `execFile` → `boundaries.exec` (default: calls back with no error), `../server/auth` `probeAccount` → `boundaries.probe` (default `ready` identity), `../server/usage` `createUsageService` → a stub with `invalidate: vi.fn()` (pattern: `tests/login.test.ts:11-13`). Fixture: `new AccountController(tmp)`, set `sourceHomes`, `sourceEnvironment`, system accounts' `home` to paths under the temp root and `commands` to `{claude:["fixture-claude"],codex:["fixture-codex"]}`, `controller.add(provider,"Work")`, `controller.checkAccount(id)` so the account is `ready`.
  - `it("signs an added account out with the CLI's own command while agents use it, and keeps its place")`: default and a binding on the account; probe then answers `needs_auth`. Expects `exec` called once with `"fixture-codex"`, `["logout"]`, `env.CODEX_HOME === account.home`; result `{authStatus:"needs_auth",identityKey:null}`; `defaults.codex`, the binding and the account entry unchanged; `usage.invalidate` called with the id.
  - `it("uses Claude's sign-out for a Claude account")`: args `["auth","logout"]`, `env.CLAUDE_CONFIG_DIR === account.home`.
  - `it("signs the host's own CLI account out in the host's home")`: `system-codex`, `env.CODEX_HOME === sourceHomes.codex`.
  - `it.each([gateway, linked profile, host gateway])("refuses %s")`: `/no sign-in to remove/`, `exec` not called.
  - `it("refuses an API-key login and an account that is signing in")`: `/subscription sign-in/`, `/Finish or cancel sign-in first/`, `exec` not called.
  - `it("refuses a profile directory that points somewhere else")`: `account.home` replaced by a symlink; `/missing or invalid/`; `exec` not called.
  - `it("refuses CLI arguments that point the CLI at another home")`: command `["fixture-codex","-c","codex_home=/another/home"]`; `/incompatible with isolated sign-in/`; `exec` not called.
  - `it("reports a sign-out the CLI could not do without its output")`: `exec` calls back `{code:1}` with stderr `"/secret/path"`; rejects `/^Could not sign out with the Codex CLI\. Try again\.$/`.
  - `it("counts the account as signed out when the CLI reported a failure but the sign-in is gone")`: `exec` calls back without an exit code; probe answers `needs_auth`; resolves.
  - `it("says so when the CLI still reports the account as signed in")`: probe stays `ready`; `/still reports/`.
  - `it("does not take a check from before the sign-out as its result")`: a gated probe in flight answers `ready`; later probes answer `needs_auth`; result is `needs_auth`.
- [ ] **Step 2: Run** `npx vitest run --config tests/vitest.config.ts tests/sign-out.test.ts` — Expected: FAIL, `controller.signOut is not a function`.
- [ ] **Step 3: Implement** `hasSignIn`, `signOut` contract, `signOutAccount`, `controller.signOut`, the handler.
- [ ] **Step 4: Add the handler test** to `tests/server-hooks.test.ts`: `it("auth.sign-out returns the account the controller signed out")` — the mocked controller instance gets `signOut: vi.fn(async()=>account)`; the handler resolves to the parsed account and called `signOut("work")`.
- [ ] **Step 5: Run** `npm run check` — Expected: PASS.
- [ ] **Step 6: Commit** `git commit -m "Sign an account out with the provider CLI's own command"`

### Task 2: Sign in a signed-out account, the host's CLI account included

**Files:**
- Modify: `server/controller.ts` (`startLogin`, ~lines 269-292)
- Modify: `server/login.ts` (`start`, lines 40-47)
- Test: `tests/login.test.ts`

**Interfaces:**
- Consumes: `hasSignIn` (Task 1).
- Rule in `startLogin`, after the open-sign-in check: refuse `!hasSignIn(account)` with the existing `"Add a separate account for isolated sign-in."`. `held(state)` = the existing bindings test. `signedOut` = (`source === "system"` or `held(registry)`) and `(await this.checkAccount(id)).authStatus === "needs_auth"` — the check runs only in those two cases. A system account that is not `signedOut` throws a plain `Error("Sign out of this account first.")`, like the refusals beside it. In `beforeLaunch`, the existing `"Switch agents away from this account before signing in again."` refusal applies only when `!signedOut`.
- `LoginSessions.start`: `hasSignIn` replaces the `managed` test; the profile directory check and `prepareProfile` run only for `managed`.

- [ ] **Step 1: Write the failing tests** in `tests/login.test.ts` (fixtures `controllerFixture`, `fixture`, constants `initialize`, `device`, `done` already there):
  - `it("starts a sign-in for a signed-out account while agents still use it")`: binding as in the #55 test; `probe` answers `needs_auth` once; `startLogin` resolves, `fake.start` called once, `loginToken` reserved.
  - `it("signs the host's own CLI account in once it is signed out")`: `system-codex`, `probe` answers `needs_auth` once then `ready`; `startLogin` resolves; `fake.calls[0]` has `args` `["app-server","--stdio"]`, `env.CODEX_HOME === sourceHomes.codex`, `cwd === join(root,"login","system-codex")`; after `initialize`, `device`, `done` the status is `complete` and the account is `{loginToken:null,authStatus:"ready"}`.
  - `it("refuses to sign in over the host's CLI account while it is signed in")`: `probe` `ready`; rejects `/^Sign out of this account first\.$/`; `fake.start` not called; no reservation.
  - `it("refuses a host that is set up for a gateway")`: `system-claude` with `baseUrl`; rejects `/Add a separate account/`.
  - `it("runs Claude's sign-in for the host account in the host's own configuration")` at `LoginSessions` level: a `system` Claude account, `registry.sourceEnvironment.claude.CLAUDE_CONFIG_DIR` set; `fake.calls[0].args` `["auth","login","--claudeai"]` and `env.CLAUDE_CONFIG_DIR` equal to that value.
  - The existing #55 test stays as it is and must still pass (its probe answers `ready`).
- [ ] **Step 2: Run** `npx vitest run --config tests/vitest.config.ts tests/login.test.ts` — Expected: the five new tests FAIL (`Add a separate account…`, `Switch agents away…`).
- [ ] **Step 3: Implement** the rule in `startLogin` and the `managed`-only block in `LoginSessions.start`.
- [ ] **Step 4: Run** `npm run check` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Sign in a signed-out account whatever agents use it, the host's CLI account too"`

### Task 3: The card

**Files:**
- Modify: `client/account-state.ts`, `client/account-card.tsx`
- Test: `tests/ui-account-state.test.ts`, `tests/ui-account-card.test.ts`

**Interfaces:**
- Consumes: `hasSignIn`, `signOut` (Task 1).
- Produces in `client/account-state.ts`:
  ```ts
  export function canSignOut(account: Account): boolean;   // hasSignIn, no open sign-in, authStatus ready or error
  export function signOutNotes(account: Account, agents: number): { body: string; warning: string | null };
  ```
  Copy. Added account — body: `"This deletes the sign-in saved for this account on the host. The account stays in the list, and you can sign in again with the same login or another one."`; warning when `agents > 0`: `"1 agent uses this account and stops working until you sign in again."` / `"N agents use this account and stop working until you sign in again."`. Host CLI account — body: `` `This signs ${cliName[provider]} out on this host, in its terminals too. You can sign in again here with the same login or another one.` ``; warning always: `"Agents that run on this host’s CLI sign-in stop working until you sign in again."`.
- `signInFeedback`: a signed-out account gets `"Sign in to this account to use it in agents."` whatever its source (the host card now has the button).
- Card: header button `Sign out` with label `` `Sign out of ${account.label}` `` between **Manage** and **Remove** when `canSignOut(account)`; panel `"signout"` titled `` `Sign out of “${account.label}”?` `` with the body, the warning as a warning notice, a `danger` button `Sign out` (`Signing out…` while busy) that calls `auth.sign-out` and closes the panel, and `Cancel`. `needsLogin` = `hasSignIn(account)`, no open sign-in, and `authStatus === "needs_auth"` or (managed and the limits snapshot needs sign-in). In **Manage**, the note for an account without a profile of its own reads `"Uses this host’s CLI sign-in, which terminals on this host share; it cannot be removed here."`, which is also true for an API-key login that has no **Sign out**.

- [ ] **Step 1: Write the failing tests**
  - `ui-account-state`: `it("offers sign-out only for a sign-in that is there")` — true for managed and system at `ready` and `error`; false for `needs_auth`, `unknown`, an open sign-in, `gateway`, `linked`, a host gateway. `it("says what a sign-out stops")` — the four strings above (0, 1 and 2 agents; host CLI Codex). The existing system-account `signInFeedback` test changes to expect `"Sign in to this account to use it in agents."` for a signed-out system account, and keeps its Codex `error` assertion.
  - `ui-account-card`: `it("signs out after a confirmation that says what stops")` — two bindings on the account; pressing `Sign out of Work` shows `"2 agents use this account"`; pressing the `danger` `Sign out` calls `auth.sign-out` with `{accountId:"work"}`. `it("has no sign-out for a gateway, a linked profile, an API-key login or a signed-out account")`. `it("offers the host's CLI card sign-out while signed in and sign-in once signed out")` — system Codex `ready`: `Sign out of Work` present, `Remove Work` absent; system Codex `needs_auth`: `Sign in with code` present and pressing it calls `auth.start` with `{accountId:"work",mode:"device"}`.
- [ ] **Step 2: Run** `npx vitest run --config tests/vitest.config.ts tests/ui-account-card.test.ts tests/ui-account-state.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run check` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Sign out from an account's card, and sign the host's CLI card in"`

### Task 4: Docs

**Files:** `CHANGELOG.md`, `docs/architecture.md` (Sign-in), `README.md` (the Manage paragraph near line 148 and the sign-in paragraph near line 165), `OVERVIEW.md` (line 15)

- [ ] Add an `Unreleased` entry in the changelog's existing style, a short paragraph in `docs/architecture.md` on sign-out and the host CLI sign-in rule, and one sentence each in `README.md` and `OVERVIEW.md` where they describe **Manage**, **Remove** and Current CLI entries. `OVERVIEW.zh-CN.md` is left alone. Run `npm test` (the release tests read the changelog). Commit `git commit -m "Docs: sign out of an account"`.
