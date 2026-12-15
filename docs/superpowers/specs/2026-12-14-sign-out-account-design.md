# Sign out of an account, then sign in a new login in its place

## Why

When an account has trouble, the owner wants to drop its login and sign in with another one from the
Accounts screen, without a terminal. Today that is not possible for the host's own CLI login
("Current CLI · Codex", "Current CLI · Claude"): the plugin can neither remove it nor sign it in, so the
owner has to run `codex logout` and `codex login` on the host. An added account can be removed (its
agents must move first) or signed in again, but only while no agent uses it.

## Goals

- **Sign out** on the card of every account whose login is a provider sign-in: accounts added in Paseo
  and the host's own CLI accounts.
- After a sign-out the card offers the in-app sign-in. The new login takes the old one's place: same
  card, same default setting, and the agents on it continue on the new login.

## Non-goals

- No sign-out for API-key logins (owner's decision, 2026-12-14): a gateway (it has **Replace token** and
  **Remove**), a host whose Claude settings point at a gateway, and an account whose sign-in status is
  `unknown`, which is how the plugin reports a login that is not a subscription sign-in.
- Linked profiles keep **Unlink**; their sign-in belongs to the profile they point at.
- **Remove** does not change. **Sign in again** on a signed-in added account stays refused while agents
  use it.
- The host's CLI login is not replaced while it is signed in: it has to be signed out first, which is
  where the owner is told what stops.

## Anti-goals

- The plugin must not delete credential files itself. Where a sign-in is kept differs by platform
  (a file, the macOS Keychain, a keyring), and the provider's own sign-out knows it.
- A sign-out must never reach a profile other than the account's own.
- No token and no CLI output goes through an RPC or into the log.

## Approaches

1. **Sign out and sign in on the same card (picked).** The host's CLI account gets the in-app sign-in
   once it is signed out. Agents follow the card, so nothing has to be moved.
2. **Sign out only; the new login is added with Add account.** Smaller, but the agents that ran on the
   old login do not follow, each has to be switched, and a dead Current CLI card stays. On a host with
   one Codex account there is nothing to switch them to.
3. **Delete the credential files directly.** Rejected by the first anti-goal.

## Design (as approved)

- An account has a sign-in when it is `managed`, or `system` and not a host gateway.
- The button shows when the account has a sign-in, no sign-in is in progress, and its status is `ready`
  or `error` (a failing check is the troubled case; a sign-in may still be saved).
- The confirmation says what a sign-out does. For an added account with agents on it, it says how many
  and that they stop until the next sign-in. For a Current CLI card it says that every agent on the
  host's sign-in stops and that terminals on the host are signed out too. Agents on the account do not
  block a sign-out.
- The server runs the provider CLI's own command under the account's environment
  (`claude auth logout`, `codex logout`), then checks the sign-in again. A check that still reports
  `ready` is an error. The account keeps its entry, its default setting and its bindings.
- That check decides the outcome, not the command's exit code: a command that failed or ran out of time
  after the sign-in was gone has signed the account out, and a check that cannot read the sign-in after
  a command that succeeded is reported as a sign-out that could not be confirmed. For an added account
  the command runs only when the CLI's configured arguments leave its home and credential store alone
  and the profile directory is the plugin's own.
- The host's CLI account is refused, for sign-out and sign-in, when its home is one of the plugin's own
  profiles, which happens on a daemon started from an agent's session: that sign-in is an added
  account's (found in review, 2026-12-14).
- A sign-in may start when (a) the account is an added one that no agent uses, as before, or (b) a
  fresh check reports the account as signed out, whatever agents use it. A Current CLI account can be
  signed in only under (b); otherwise the answer is "Sign out of this account first."
- A signed-out Current CLI card shows the same **Sign in** buttons as an added account.

## Observed CLI behaviour

Checked on 2026-12-14 with Claude Code 2.1.346 and Codex 0.177.3 on Linux, in a throwaway home with
made-up credentials. Both commands exit 0, also when nothing is signed in. They remove only the sign-in
(`.credentials.json`, `auth.json`) and keep the settings. Codex's also clears a credentials file it
cannot read. Afterwards `claude auth status --json` answers `loggedIn: false` with exit 1, and
`codex login status` answers "Not logged in" with exit 1.

## Left to the builder

The exact wording, helper names, and where the checks sit between the controller and `auth.ts`.
