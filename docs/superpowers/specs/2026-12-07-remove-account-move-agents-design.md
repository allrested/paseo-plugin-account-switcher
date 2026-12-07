# Remove account: show the agents on it and move them to the default

## Why

Removing an account is refused while any agent binding points at it, and the dialog only says
"Switch agents to another account and clear pending selections first." It does not say which
agents, so the owner has to search agents one by one (2026-12-07: one errored "Stand-up notes"
office agent held the "Team" account).

## Goals

- The remove dialog lists every agent still holding the account, by title, with its state
  (running on it, pending selection, archived, busy).
- One action, "Move to <default>", releases them all so the account can be removed.

## Non-goals

- No bulk switching elsewhere in the UI. No choice of target other than the provider default.
- No change to what blocks removal on the server (`store.remove` keeps its check).

## Anti-goals

- A move must not bypass the existing switch checks (integration on, target signed in,
  rollback on a failed relaunch). Reuse the switch service, do not write bindings directly
  for live agents.

## Approaches

1. **Server lists, client loops over existing switch RPCs.** Simple, but each client re-implements
   archived/busy handling and the dialog makes N round trips.
2. **Server lists and server moves (picked).** One RPC returns the holders with titles; one RPC
   moves them through `SwitchService.prepare/apply` with `expectedFrom` = the account (the failover
   path), drops archived agents' bindings, and reports what it skipped. Logic lives next to the
   check it satisfies.
3. **Unarchive, switch, re-archive archived agents.** Rejected: heavy, and changes agent state the
   owner did not touch.

## Design (as approved)

- Holders = bindings whose `currentAccountId`, `pendingAccountId` or `launchAccountId` is the account
  (the same set `store.remove` refuses on).
- **Live, idle agent on the account** → switched to the provider default via prepare + apply.
- **Pending selection of the account** → selection cleared (pending set back to current).
- **Archived agent** → bound to the current default (a resume with no binding would run on the host CLI sign-in, not the default; found in final review).
- **Busy agent** → skipped and listed as "busy, try again when it finishes".
- **Agent no longer in Paseo** → left to the existing deleted-agent reconcile.
- If the account is itself the default, the move button is hidden; "Clear default" stays the first step.
- The client blocker check also counts `launchAccountId`, matching the server.

## Left to the builder

RPC names and shapes, the exact copy, how per-agent results are shown after a move.
