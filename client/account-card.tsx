import { useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/react-native";
import { SettingsAction, SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { isGateway, isHostGateway, hasSignIn, cancelLogin, checkLogin, refreshUsage, rotateGateway, removeAccount, renameAccount, setDefaultAccount, startLogin, signOut, accountHolders, releaseAccount, releaseTarget,
  type Account, type AccountState, type Holder, type LoginSession, type ReleaseResult, type UsageSnapshot } from "../shared/contracts";
import type { AccountsProps } from "./accounts";
import { accountRemovalBlockers, canSignOut, holderTag, signInFeedback, signOutNotes, visibleSignInFeedback } from "./account-state";
import { ReplaceKeyForm } from "./add-key";
import { body, Button, Field, heading, muted, Notice, QuotaSummary, row, StatusDot, toneColor } from "./components";
import { useAction } from "./data";
import { accountStatus, errorMessage, isKey, PAID_TAG, spendLimitSentence } from "./format";
import { GatewayUsageForm } from "./gateway-usage";
import { accountAvailable, type LoginMode } from "./login";

export type SignInActions = { onSeparate(account: Account): void; onStarted(account: Account, session: LoginSession): void; onResume(account: Account, sessionId: string): void };

export function AccountCard({ account, state, snapshot, checksOff, now, theme, layout, host, onChanged, onSeparate, onStarted, onResume }: AccountsProps & SignInActions & {
  account: Account; state: AccountState; snapshot: UsageSnapshot | undefined; checksOff: boolean; now: number;
}) {
  const rotate = useRpc(rotateGateway);
  const [newToken, setNewToken] = useState("");
  const rename = useRpc(renameAccount);
  const remove = useRpc(removeAccount);
  const setDefault = useRpc(setDefaultAccount);
  const login = useRpc(startLogin);
  const cancel = useRpc(cancelLogin);
  const check = useRpc(checkLogin);
  const refresh = useRpc(refreshUsage);
  const action = useAction(host.id, onChanged);
  const logout = useRpc(signOut);
  const [panel, setPanel] = useState<"none" | "manage" | "rename" | "remove" | "rotate" | "usage" | "signout" | "replace">("none");
  const [label, setLabel] = useState(account.label);
  const [notice, setNotice] = useState<ReturnType<typeof signInFeedback> | null>(null);
  const fetchHolders = useRpc(accountHolders);
  const release = useRpc(releaseAccount);
  const [holders, setHolders] = useState<Holder[] | null>(null);
  const [released, setReleased] = useState<ReleaseResult[]>([]);
  useEffect(() => setNotice(null), [account.authStatus]);
  const isDefault = state.defaults[account.provider] === account.id;
  const inUse = state.bindings.filter(binding => binding.currentAccountId === account.id).length;
  const pending = state.bindings.filter(binding => binding.pendingAccountId === account.id).length;
  const managed = account.source === "managed";
  const loginSession = account.login;
  const status = accountStatus(account, snapshot);
  const busy = action.isPending;
  // The host's CLI account signs in here only once its CLI reports it signed out; limits that ask for a sign-in are not enough.
  const needsLogin = hasSignIn(account) && !loginSession && (account.authStatus === "needs_auth" || managed && snapshot?.status === "needs_auth");
  // A signed-out profile has no sign-in for its chats to lose, so a new one may take its place even when the original user is unknown.
  const separate = account.boundSignIn === "separate" && account.authStatus !== "needs_auth";
  const guidance = separate
    ? "This profile is in use and the original user is unknown. Check sign-in or add a separate account, then switch the chats you need."
    : account.boundSignIn === "confirm" ? "After signing in, review the Claude account before linking it to your existing chats."
    : account.boundSignIn === "verify" ? "Sign in with the same user and organization. Existing chats keep their account." : null;
  const signOutText = signOutNotes(account, inUse);
  const blockers = accountRemovalBlockers(account, state, holders);
  // Without the list the dialog falls back to the bindings it already has.
  const loadHolders = () => fetchHolders({ accountId: account.id }).then(setHolders, () => setHolders(null));
  const openRemove = () => { setNotice(null); setReleased([]); setHolders(null); setPanel("remove"); void loadHolders(); };
  const moveTargetId = releaseTarget(state, account);
  const moveTarget = moveTargetId ? state.accounts.find(item => item.id === moveTargetId) : undefined;
  const moveAll = () => action.run(async () => { setReleased(await release({ accountId: account.id })); await loadHolders(); });
  const beginLogin = (mode?: LoginMode) => action.run(async () => {
    setNotice(null);
    const result = await login({ accountId: account.id, ...(mode ? { mode } : {}) });
    setPanel("none");
    onStarted(account, result);
  });
  const checkSignIn = () => action.run(async () => {
    setNotice(null);
    const checked = await check({ accountId: account.id });
    setNotice(checked.authStatus === "needs_auth" && guidance ? { text: guidance, tone: "warning" } : signInFeedback(checked));
  });
  const changeDefault = (value: boolean) => action.run(() => setDefault({ provider: account.provider, accountId: value ? account.id : null }));
  const saveName = () => {
    if (busy || !label.trim()) return;
    action.run(async () => { await rename({ accountId: account.id, label: label.trim() }); setPanel("none"); });
  };
  // The agents still on the account, the way to move them off it, and the removal itself.
  const removal = (text: string) => <>
    <Text style={body(theme)}>{text}</Text>
    {blockers.map(message => <Notice key={message} theme={theme} tone="warning">{message}</Notice>)}
    {holders?.length ? <View style={{ gap: 4 }}>{holders.map(holder => <Text key={holder.agentId} selectable style={body(theme)}>
      {holder.title ?? "Untitled agent"} <Text style={muted(theme)}>{`· ${holderTag(holder)}`}</Text></Text>)}</View> : null}
    {holders?.length && moveTarget ? <Button theme={theme} disabled={busy} onPress={moveAll}>{`Move to ${moveTarget.label}`}</Button> : null}
    {released.filter(result => result.outcome === "skipped").map(result =>
      <Notice key={result.agentId} theme={theme} tone="warning">{`${result.title ?? "Untitled agent"}: ${result.detail}`}</Notice>)}
    {isDefault ? <Button theme={theme} disabled={busy} onPress={() => changeDefault(false)}>Clear default</Button> : null}
    <View style={row}>
      <Button theme={theme} variant="danger" disabled={busy || blockers.length > 0} onPress={() => action.run(() => remove({ accountId: account.id }))}>{busy ? "Removing…" : "Remove account"}</Button>
      <Button theme={theme} variant="ghost" disabled={busy} onPress={() => setPanel("none")}>Cancel</Button>
    </View>
  </>;
  if (isKey(account)) {
    const checkKey = () => action.run(async () => {
      setNotice(null);
      const checked = await check({ accountId: account.id });
      setNotice(checked.authStatus === "ready"
        ? { text: "Key valid", tone: "success" }
        : checked.authStatus === "needs_auth"
          ? { text: "The key was rejected.", tone: "danger" }
          : { text: "Could not verify the key; try again.", tone: "warning" });
    });
    const keyTag = account.keyHint ? `${PAID_TAG} · ${account.keyHint}` : PAID_TAG;
    const keyMeta = [inUse ? `${inUse} agent${inUse === 1 ? "" : "s"}` : null, pending ? `${pending} pending` : null].filter(Boolean).join(" · ");
    return <SettingsCard><View accessibilityLabel={`Account ${account.label}`} style={{ padding: layout.compact ? 12 : 16, gap: 10, minWidth: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
        <View style={{ flex: 1, minWidth: 160, gap: 4 }}>
          <Text selectable numberOfLines={1} style={{ ...heading(theme), flexShrink: 1 }}>{account.label}</Text>
          <Text selectable style={muted(theme)}>{keyTag}</Text>
          <View style={{ ...row, gap: 6 }}>
            <StatusDot theme={theme} tone={status.tone} />
            <Text style={{ ...muted(theme), color: status.tone === "muted" || status.tone === "success" ? theme.colors.foregroundMuted : toneColor(theme, status.tone) }}>{status.text}</Text>
          </View>
          {keyMeta ? <Text selectable style={muted(theme)}>{keyMeta}</Text> : null}
        </View>
        <View style={{ ...row, gap: 4 }}>
          <Button theme={theme} variant="ghost" disabled={busy} onPress={checkKey} label={`Check ${account.label}`}>{busy ? "Checking…" : "Check"}</Button>
          <Button theme={theme} variant="ghost" disabled={busy} onPress={() => { setNotice(null); setPanel("replace"); }} label={`Replace key for ${account.label}`}>Replace key</Button>
          <Button theme={theme} variant="ghost" disabled={busy} onPress={() => { setLabel(account.label); setNotice(null); setPanel("rename"); }} label={`Rename ${account.label}`}>Rename</Button>
          <Button theme={theme} variant="danger" disabled={busy} onPress={openRemove} label={`Remove ${account.label}`}>Remove</Button>
        </View>
      </View>
      <Text style={muted(theme)}>{spendLimitSentence(account.provider)}</Text>
      {panel === "none" && notice ? <Notice theme={theme} tone={notice.tone}>{notice.text}</Notice> : null}
      {panel === "none" && action.error ? <Notice theme={theme} tone="danger">{errorMessage(action.error)}</Notice> : null}
      {panel !== "none" ? <Modal title={panel === "remove" ? `Remove “${account.label}”?` : panel === "rename" ? "Rename account" : "Replace key"} open onOpenChange={open => { if (!open) setPanel("none"); }}>
        <Modal.Content>
          {panel === "replace" ? <View style={{ gap: 10 }}>
            <Text style={muted(theme)}>Running agents use the new key from their next start.</Text>
            <ReplaceKeyForm account={account} theme={theme} host={host} onChanged={onChanged} onClose={() => setPanel("none")} />
          </View> : panel === "rename" ? <View style={{ gap: 12 }}>
            <Field theme={theme} value={label} onChangeText={setLabel} maxLength={80} accessibilityLabel={`New name for ${account.label}`} placeholder="Account name" autoCapitalize="sentences" autoFocus onSubmitEditing={saveName} />
            <View style={row}><Button theme={theme} variant="primary" disabled={busy || !label.trim()} onPress={saveName}>Save</Button><Button theme={theme} variant="ghost" disabled={busy} onPress={() => setPanel("none")}>Cancel</Button></View>
          </View> : removal("This removes the saved API key from Paseo. You can add it again later.")}
          {panel !== "replace" && action.error ? <Notice theme={theme} tone="danger">{errorMessage(action.error)}</Notice> : null}
        </Modal.Content>
      </Modal> : null}
    </View></SettingsCard>;
  }
  const loginButtons = () => separate
    ? <Button theme={theme} variant="primary" disabled={busy} onPress={() => { setPanel("none"); onSeparate(account); }}>Add separate account</Button>
    : account.provider === "codex" ? <>
    <Button theme={theme} variant="primary" disabled={busy} onPress={() => beginLogin("device")}>Sign in with code</Button>
    <Button theme={theme} disabled={busy} onPress={() => beginLogin("browser")}>Use browser</Button>
  </> : <Button theme={theme} variant="primary" disabled={busy} onPress={() => beginLogin()}>Sign in</Button>;
  const meta = [account.email, isHostGateway(account) ? `Host CLI · ${account.baseUrl}` : account.source === "system" ? "Host CLI" : account.source === "linked" ? "Linked profile" : account.baseUrl, inUse ? `${inUse} agent${inUse === 1 ? "" : "s"}` : null, pending ? `${pending} pending` : null].filter(Boolean).join(" · ");
  const visibleNotice = needsLogin && guidance && !notice
    ? { text: guidance, tone: "warning" as const } : visibleSignInFeedback(account, notice);
  return <SettingsCard><View accessibilityLabel={`Account ${account.label}`} style={{ padding: layout.compact ? 12 : 16, gap: 10, minWidth: 0 }}>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
      <View style={{ flex: 1, minWidth: 160, gap: 4 }}>
        <View style={row}>
          <Text selectable numberOfLines={1} style={{ ...heading(theme), flexShrink: 1 }}>{account.label}</Text>
          {isDefault ? <Text style={{ ...muted(theme), paddingHorizontal: 6, borderRadius: 4, backgroundColor: theme.colors.surface2 }}>Default</Text> : null}
        </View>
        <View style={{ ...row, gap: 6 }}>
          <StatusDot theme={theme} tone={status.tone} />
          <Text style={{ ...muted(theme), color: status.tone === "muted" || status.tone === "success" ? theme.colors.foregroundMuted : toneColor(theme, status.tone) }}>{status.text}</Text>
        </View>
        {meta ? <Text selectable style={muted(theme)}>{meta}</Text> : null}
      </View>
      <View style={{ ...row, gap: 4 }}>
        <Button theme={theme} variant="ghost" onPress={() => { setNotice(null); setPanel("manage"); }} label={`Manage ${account.label}`}>Manage</Button>
        {canSignOut(account) ? <Button theme={theme} variant="ghost" disabled={busy} onPress={() => { setNotice(null); setPanel("signout"); }} label={`Sign out of ${account.label}`}>Sign out</Button> : null}
        {account.source !== "system" ? <Button theme={theme} variant="danger" disabled={busy} onPress={openRemove} label={`Remove ${account.label}`}>Remove</Button> : null}
      </View>
    </View>
    {loginSession ? <View style={{ gap: 6 }}>
      <Notice theme={theme} tone="warning">{"sessionId" in loginSession ? "Sign-in is open. Continue to finish, or cancel to start again." : "Cancel the previous terminal sign-in before starting again."}</Notice>
      <View style={row}>
        {"sessionId" in loginSession ? <Button theme={theme} variant="primary" disabled={busy} onPress={() => onResume(account, loginSession.sessionId)}>Continue sign-in</Button> : null}
        <Button theme={theme} disabled={busy} onPress={() => action.run(async () => {
          await cancel({ accountId: account.id, ...("sessionId" in loginSession ? { sessionId: loginSession.sessionId } : {}) });
          setNotice({ text: "Sign-in canceled.", tone: "muted" });
        })}>Cancel sign-in</Button>
      </View>
    </View> : needsLogin || account.authStatus !== "ready" ? <View style={row}>
      {needsLogin ? loginButtons() : null}
      <Button theme={theme} disabled={busy} onPress={checkSignIn}>{busy ? "Checking…" : "Check sign-in"}</Button>
    </View> : null}
    {panel === "none" && visibleNotice ? <Notice theme={theme} tone={visibleNotice.tone}>{visibleNotice.text}</Notice> : null}
    {panel === "none" && action.error ? <Notice theme={theme} tone="danger">{errorMessage(action.error)}</Notice> : null}
    {(!isGateway(account) || account.usage) && <QuotaSummary theme={theme} snapshot={snapshot} now={now} compact={layout.compact} hideAuth={Boolean(needsLogin || visibleNotice)}
      onRefresh={loginSession || checksOff ? undefined : () => action.run(() => refresh({ accountId: account.id }))} refreshing={busy} />}
    {panel !== "none" ? <Modal title={panel === "remove" ? `Remove “${account.label}”?` : panel === "signout" ? `Sign out of “${account.label}”?` : panel === "rename" ? "Rename account" : account.label} open onOpenChange={open => { if (!open) { setPanel("none"); setNewToken(""); } }}>
      <Modal.Content>
        {panel === "manage" ? <>
          <SettingsCard>
            {account.source !== "gateway" && <><SettingsSwitch label="Default for new agents" hint="Existing chats keep their account." value={isDefault} disabled={busy || (!isDefault && !accountAvailable(account))} onValueChange={changeDefault} />
            {isHostGateway(account) ? null : <><SettingsAction label="Sign-in" actionLabel={busy ? "Checking…" : "Check"} disabled={busy || Boolean(loginSession)} onPress={checkSignIn} />
            <SettingsAction label="Limits" actionLabel="Refresh" disabled={busy || checksOff || Boolean(loginSession)} onPress={() => action.run(() => refresh({ accountId: account.id }))} /></>}</>}
            {account.source === "gateway" ? <SettingsAction label="API token" actionLabel="Replace" disabled={busy} onPress={() => setPanel("rotate")} /> : null}
            {isGateway(account) ? <SettingsAction label="Usage" actionLabel={account.usage ? "Change" : "Set up"} disabled={busy} onPress={() => setPanel("usage")} /> : null}
            {account.source !== "system" ? <SettingsAction label="Account name" actionLabel="Rename" disabled={busy} onPress={() => { setLabel(account.label); setNotice(null); setPanel("rename"); }} /> : null}
          </SettingsCard>
          {managed && !loginSession && !needsLogin ? <View style={{ gap: 6 }}><Text style={muted(theme)}>{guidance ?? "Sign in again"}</Text><View style={row}>{loginButtons()}</View></View> : null}
          {isHostGateway(account) ? <Text style={muted(theme)}>This host’s Claude settings send it to {account.baseUrl}. Other accounts do not inherit those gateway settings.</Text>
            : !managed ? <Text style={muted(theme)}>Uses this host’s CLI sign-in, which terminals on this host share; it cannot be removed here.</Text> : null}
          {account.source !== "system" ? <Button theme={theme} variant="danger" disabled={busy} onPress={openRemove}>Remove account</Button> : null}
        </> : panel === "rotate" ? <View style={{ gap: 8 }}>
          <Text style={body(theme)}>New launches to {account.baseUrl} will use the replacement token.</Text>
          <Field theme={theme} secureTextEntry autoCorrect={false} autoCapitalize="none" placeholder="New API token" accessibilityLabel="New gateway API token" value={newToken} onChangeText={setNewToken} />
          <View style={row}><Button theme={theme} disabled={busy || !newToken.trim()} onPress={() => action.run(async () => {
            await rotate({ accountId: account.id, api_token: newToken }); setNewToken(""); setPanel("none");
          })}>Replace token</Button><Button theme={theme} disabled={busy} onPress={() => { setNewToken(""); setPanel("manage"); }}>Cancel</Button></View>
        </View> : panel === "usage" ? <GatewayUsageForm theme={theme} account={account} host={host} onChanged={onChanged} onClose={() => setPanel("none")} />
        : panel === "rename" ? <View style={{ gap: 12 }}>
          <Field theme={theme} value={label} onChangeText={setLabel} maxLength={80} accessibilityLabel={`New name for ${account.label}`} placeholder="Account name" autoCapitalize="sentences" autoFocus onSubmitEditing={saveName} />
          <View style={row}><Button theme={theme} variant="primary" disabled={busy || !label.trim()} onPress={saveName}>Save</Button><Button theme={theme} variant="ghost" disabled={busy} onPress={() => setPanel("manage")}>Cancel</Button></View>
        </View> : panel === "signout" ? <>
          <Text style={body(theme)}>{signOutText.body}</Text>
          {signOutText.warning ? <Notice theme={theme} tone="warning">{signOutText.warning}</Notice> : null}
          <View style={row}>
            <Button theme={theme} variant="danger" disabled={busy} onPress={() => action.run(async () => { await logout({ accountId: account.id }); setPanel("none"); })}>{busy ? "Signing out…" : "Sign out"}</Button>
            <Button theme={theme} variant="ghost" disabled={busy} onPress={() => setPanel("none")}>Cancel</Button>
          </View>
        </> : removal(account.source === "linked" ? "Unlink this profile from Paseo? Its files and sign-in stay on the host." : account.source === "gateway" ? "Remove this gateway and its stored API token from the daemon?" : "This removes the saved sign-in from Paseo. You can add the account again later.")}
        {notice ? <Notice theme={theme} tone={notice.tone}>{notice.text}</Notice> : null}
        {action.error ? <Notice theme={theme} tone="danger">{errorMessage(action.error)}</Notice> : null}
      </Modal.Content>
    </Modal> : null}
  </View></SettingsCard>;
}
