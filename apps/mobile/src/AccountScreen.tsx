import { ReadStatus } from "./ReadStatus";
import { SettingsLoading } from "./SettingsLoading";
import { Brand, DuskBanner } from "./WorkspaceArt";
import { ComputerListHeader } from "./ConnectScreen";
import { usePhoneLanguage } from "./phone-language";
import type { PhoneMessageKey } from "./phone-messages";
import Feather from "@expo/vector-icons/Feather";
import { EdgeBack } from "./EdgeBack";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  AppState,
  Switch,
  KeyboardAvoidingView,
  RefreshControl,
  StyleSheet,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AccountWebError, type AccountWebSession } from "@codeshell/account-ui/account-api";
import { parseWebsiteComputers, type WebsiteComputer } from "@codeshell/account-ui/website-devices";
import { ACCOUNT_ORIGIN, registrationPolicy } from "./account-client";
import { mobileAccount, signInMobileAccount, useMobileAccount } from "./mobile-account";
import { canLoadComputers, readComputerList } from "./account-session";
import { AccountDevicesPanel } from "./AccountDevicesPanel";
import { claimComputer, createFirstPasskey } from "./computer-passkey";
import { GatewayError } from "@codeshell/web/connection/gateway-client";
import { gatewayEnabled, gatewayNotice, selectGatewayComputer } from "./gateway";
import { claimNativeRelay, resumeNativeRelay } from "./relay-session";
import { claimComputerWithPasscode } from "./relay-reclaim";
import { classifyReclaimFailure, forgetsRememberedPasscode } from "./remembered-reclaim";
import { relayFetch } from "./platform";
import type { HostTarget } from "./host-target";

import {
  matchesComputer,
  readRememberedComputers,
  updateRememberedComputers,
  type RememberedComputer,
} from "./remembered-computer";
import { CloudWorkspace } from "./CloudWorkspace";
import { colors, ui } from "./theme";
import { forgetMessageDrafts } from "./message-draft-storage";

const SIGNED_OUT = { authenticated: false, cloudTarget: null } as const;
const endings = {
  device_revoked: "accountPhoneRemoved",
  expired: "accountSessionExpired",
  storage: "accountStorageLocked",
} as const;

/** Transient failures retried on a cold-start remembered reconnect. */
const AUTO_RECONNECT_RETRIES = 4;

export function AccountScreen({
  cloud,
  onBack,
  entry,
  hasDirectHistory,
  onGuest,
  onAddDirect,
  onAccountChange,
  onDemo,
  autoReconnect = false,
  showDevices = false,
  currentOrigin,
  onCurrent,
  beforeClaim,
  directory,
  onCloud,
  settingsOnly = false,
  onSignedOut,
  beforeLogout,
  onAccountSettings,
  onConnect,
  computer,
}: {
  onBack: () => void;
  entry?: boolean;
  hasDirectHistory?: boolean;
  onDemo?: () => void;
  onGuest?: () => void;
  onAddDirect?: () => void;
  onAccountChange?: (authenticated: boolean) => void;
  directory?: ReactNode;
  onCloud?: () => void;
  settingsOnly?: boolean;
  /** Settings only: the connected computer's details and disconnect action. */
  computer?: ReactNode;
  onAccountSettings?: () => void;
  beforeLogout?: () => Promise<boolean>;
  onSignedOut?: () => Promise<void>;
  autoReconnect?: boolean;
  /** Opened from a new-device notice. */
  showDevices?: boolean;
  currentOrigin?: string;
  onCurrent?: () => void;
  beforeClaim?: () => Promise<boolean>;
} & (
  | { cloud: true; onConnect?: never }
  | { cloud?: false; onConnect?: (target: HostTarget, remembered?: boolean) => void }
)) {
  const { t } = usePhoneLanguage();
  const api = mobileAccount.client;
  const account = useMobileAccount();
  // Undefined only while the saved sign-in is being read.
  const session: AccountWebSession | undefined =
    account.kind === "loading"
      ? undefined
      : account.kind === "signedIn"
        ? account.session
        : SIGNED_OUT;
  const accountId = session?.account?.id;
  const [policy, setPolicy] = useState<Awaited<ReturnType<typeof registrationPolicy>> | null>();

  useEffect(() => {
    if (session) onAccountChange?.(session.authenticated);
  }, [session?.authenticated, onAccountChange]);

  const [manage, setManage] = useState(showDevices);
  const [deletion, setDeletion] = useState(false);
  const [devices, setDevices] = useState(showDevices);
  const managing = settingsOnly || manage;
  const [register, setRegister] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [invite, setInvite] = useState("");
  const [hosts, setHosts] = useState<WebsiteComputer[]>();
  const [accountBusy, setBusy] = useState(false);
  const [joining, setJoining] = useState(false);
  const [connecting, setConnecting] = useState<{ hostId: string; verifying: boolean }>();
  const busy = accountBusy || !!connecting;
  const [readingHosts, setReadingHosts] = useState(false);
  // Keep local notices translatable across foreground locale changes. Host text is opaque.
  const [issue, setError] = useState<string | { key: PhoneMessageKey }>("");
  const error = typeof issue === "string" ? issue : t(issue.key);
  const [attempt, setAttempt] = useState(0);

  const [codeEntry, setCodeEntry] = useState<{ hostId: string; value: string }>();
  const [remember, setRemember] = useState(true);
  const [saved, setSaved] = useState<RememberedComputer[]>([]);
  const attemptedReconnect = useRef(false);
  const [enrolling, setEnrolling] = useState<WebsiteComputer>();
  const [currentPassword, setCurrentPassword] = useState("");
  const computerRequest = useRef<AbortController | null>(null);
  async function connectComputer(
    host: WebsiteComputer,
    method: "passkey" | "create" | "code" | "probe" | "computer" | "link",
    previous?: RememberedComputer,
  ) {
    if (
      !onConnect ||
      !accountId ||
      computerRequest.current ||
      !host.online ||
      (previous && !matchesComputer(previous, host))
    )
      return;
    attemptedReconnect.current = true;
    let passcode: string | undefined;
    const operation = new AbortController();
    computerRequest.current = operation;
    setConnecting({ hostId: host.hostId, verifying: !previous });
    setError("");
    try {
      if (method === "create") {
        const original = currentPassword;
        setCurrentPassword("");
        await createFirstPasskey(api, original, operation.signal);
        setEnrolling(undefined);
      }
      if (gatewayEnabled) {
        const code = codeEntry?.hostId === host.hostId ? codeEntry.value : undefined;
        if (method === "code") setCodeEntry({ hostId: host.hostId, value: "" });
        const target = await selectGatewayComputer(host, operation.signal, method, code);
        operation.signal.throwIfAborted();
        if (beforeClaim && !(await beforeClaim())) return;
        operation.signal.throwIfAborted();
        setCodeEntry(undefined);
        onConnect(target);
        return;
      }
      let uri = "";
      let resumed: HostTarget | undefined;
      if (method === "code") {
        passcode = previous?.passcode ?? (codeEntry?.hostId === host.hostId ? codeEntry.value : "");
        if (passcode.length < 6) throw new Error(t("passcodeMinLength"));
        // Reopening the app is not a new sign-in: the authorization this phone still
        // has keeps its identity, and with it its receipts, queue and drafts.
        if (previous && !beforeClaim)
          resumed = await resumeNativeRelay(host, relayFetch(host.publicOrigin), operation.signal);
        setCodeEntry({ hostId: host.hostId, value: "" });
        if (!resumed) uri = await claimComputerWithPasscode(api, host, passcode, operation.signal);
        setCodeEntry(undefined);
      } else uri = await claimComputer(api, host, operation.signal);
      operation.signal.throwIfAborted();
      if (beforeClaim && !(await beforeClaim())) return;
      operation.signal.throwIfAborted();
      setConnecting({ hostId: host.hostId, verifying: false });
      const target =
        resumed ??
        (await claimNativeRelay(host, uri, relayFetch(host.publicOrigin), operation.signal));
      operation.signal.throwIfAborted();
      let reconnect = false;
      if (passcode && (previous || remember) && Platform.OS !== "web") {
        const record = {
          hostId: host.hostId,
          environmentId: host.environmentId,
          publicOrigin: host.publicOrigin,
          passcode,
        };
        try {
          await updateRememberedComputers(ACCOUNT_ORIGIN, accountId, { remember: record });
          reconnect = true;
        } catch {
          // Keychain unavailability only skips remembering this successful connection.
        }
      }
      operation.signal.throwIfAborted();
      onConnect(target, reconnect);
    } catch (cause) {
      if (!operation.signal.aborted) {
        if (cause instanceof GatewayError) {
          if (cause.reason === "confirm_required") setCodeEntry({ hostId: host.hostId, value: "" });
          else setError({ key: gatewayNotice(cause.reason) });
          return;
        }
        const failure = previous ? classifyReclaimFailure(cause) : undefined;
        if (failure)
          console.info("[codeshell] connection", "account.remembered_reconnect", {
            ...failure,
            auto: autoReconnect,
          });
        // Only a definitive wrong passcode forgets it; `computer_passcode_off`
        // also appears while the relay or computer restarts.
        if (previous && forgetsRememberedPasscode(cause)) {
          setSaved((items) => items.filter((item) => item.hostId !== host.hostId));
          setCodeEntry({ hostId: host.hostId, value: "" });
          await updateRememberedComputers(ACCOUNT_ORIGIN, accountId, { forget: host.hostId }).catch(
            () => undefined,
          );
          if (operation.signal.aborted) return;
        }
        if (failure?.outcome === "transient" && scheduleAutoRetry())
          setError({ key: "retryingComputer" });
        else if (cause instanceof AccountWebError && cause.code === "passkey_not_configured")
          setEnrolling(host);
        else if (cause instanceof Error && cause.name === "TimeoutError")
          setError({ key: "connectTimedOut" });
        else setError(cause instanceof Error ? cause.message : { key: "computerOpenFailed" });
      }
    } finally {
      if (computerRequest.current === operation) {
        computerRequest.current = null;
        if (live.current) setConnecting(undefined);
      }
    }
  }
  const live = useRef(false);
  const working = useRef(false);
  const loadFailed = useRef(false);
  const reloadComputers = useRef<(() => void) | undefined>(undefined);
  const autoRetries = useRef(0);
  const autoRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Cold-start reconnects retry transient failures a few times with backoff. */
  function scheduleAutoRetry(): boolean {
    if (!autoReconnect || autoRetries.current >= AUTO_RECONNECT_RETRIES) return false;
    const delay = Math.min(2000 * 2 ** autoRetries.current, 15_000);
    autoRetries.current += 1;
    if (autoRetryTimer.current) clearTimeout(autoRetryTimer.current);
    autoRetryTimer.current = setTimeout(() => {
      autoRetryTimer.current = undefined;
      if (!live.current || computerRequest.current) return;
      attemptedReconnect.current = false;
      reloadComputers.current?.();
    }, delay);
    return true;
  }

  useEffect(() => {
    live.current = true;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]);
    void registrationPolicy(signal)
      .then((value) => {
        if (!abort.signal.aborted) setPolicy(value);
      })
      .catch(() => {
        if (!abort.signal.aborted) setPolicy(null);
      });
    if (attempt) void mobileAccount.check();
    return () => {
      live.current = false;
      computerRequest.current?.abort();
      abort.abort();
    };
  }, [attempt]);

  const ended = account.kind === "signedOut" ? account.reason : undefined;
  useEffect(() => {
    if (account.kind !== "signedOut") return;
    computerRequest.current?.abort();
    setEnrolling(undefined);
    setSaved([]);
    setCodeEntry(undefined);
    setCurrentPassword("");
    setHosts(undefined);
    setDevices(false);
    if (ended && ended !== "requested") setError({ key: endings[ended] });
  }, [account.kind, ended]);

  const online = account.kind === "signedIn" && account.online;
  const confirming = online && !session?.csrfToken;
  const rootId = session?.session?.id;
  const canLoad = canLoadComputers(mobileAccount);
  useEffect(() => {
    if (cloud || managing || !accountId || !canLoad) return;
    let request: AbortController | undefined;
    let lastSuccess = 0;
    function loadComputers() {
      // A foreground event can arrive while the first directory read is in flight.
      if (request || computerRequest.current) return;
      const { state } = mobileAccount;
      if (state.kind !== "signedIn" || state.session.session?.id !== rootId) return;
      const abort = new AbortController();
      request = abort;
      setReadingHosts(true);
      void Promise.all([
        readComputerList(mobileAccount, abort.signal),
        gatewayEnabled
          ? Promise.resolve([])
          : readRememberedComputers(ACCOUNT_ORIGIN, accountId!).catch(() => []),
      ])
        .then(([value, remembered]) => {
          const { state } = mobileAccount;
          if (
            abort.signal.aborted ||
            state.kind !== "signedIn" ||
            !state.online ||
            state.session.session?.id !== rootId
          )
            return;
          const list = parseWebsiteComputers(value, ACCOUNT_ORIGIN).filter((h) => !h.revoked);
          lastSuccess = Date.now();
          setHosts(list);
          setSaved(remembered);
          if (loadFailed.current) setError("");
          loadFailed.current = false;
          if (autoReconnect && !attemptedReconnect.current) {
            attemptedReconnect.current = true;
            const last = remembered[0];
            const known = list.find((item) => matchesComputer(last, item));
            if (known?.online && last) void connectComputer(known, "code", last);
            else if (known) {
              // The computer is restarting: wait for it instead of giving up.
              console.info("[codeshell] connection", "account.remembered_reconnect", {
                outcome: "transient",
                reason: "computer_offline",
                auto: true,
              });
              scheduleAutoRetry();
            }
          }
        })
        .catch((cause) => {
          if (abort.signal.aborted) return;
          loadFailed.current = true;
          setError(cause instanceof Error ? cause.message : { key: "couldNotLoadComputers" });
        })
        .finally(() => {
          if (request === abort) {
            request = undefined;
            if (!abort.signal.aborted) setReadingHosts(false);
          }
        });
    }
    setSaved([]);
    setHosts(undefined);
    setCodeEntry(undefined);
    reloadComputers.current = loadComputers;
    loadComputers();
    const subscription = AppState.addEventListener("change", (state) => {
      // The keyboard and sign-in sheet can both report focus just after the
      // first load. Only coalesce successful reads for this exact login.
      if (state === "active" && Date.now() - lastSuccess >= 1500) loadComputers();
    });
    return () => {
      subscription.remove();
      request?.abort();
      if (reloadComputers.current === loadComputers) reloadComputers.current = undefined;
      if (autoRetryTimer.current) clearTimeout(autoRetryTimer.current);
      autoRetryTimer.current = undefined;
    };
  }, [accountId, rootId, attempt, cloud, managing, autoReconnect, canLoad]);

  async function submit() {
    if (working.current || !session) return;
    if (!username.trim() || !password) {
      setError({ key: register ? "registrationCredentials" : "signInCredentials" });
      return;
    }
    if (register && !/^[a-z0-9][a-z0-9._-]{2,63}$/i.test(username.trim())) {
      setError({ key: "usernameFormat" });
      return;
    }
    if (register && password.length < 12) {
      setError({ key: "passwordMinLength" });
      return;
    }
    if (
      register &&
      (!policy?.allowed || (policy.invitation && !/^CS-[A-Za-z0-9_-]{22}$/.test(invite.trim())))
    ) {
      setError({ key: "registrationRequirements" });
      return;
    }
    working.current = true;
    setBusy(true);
    setError("");
    try {
      const grant = await api.nativeRequest(register ? "/register" : "/login", {
        username: username.trim().toLowerCase(),
        password,
        deviceName: "CodeShell 手机",
        ...(register && policy?.invitation ? { inviteCode: invite.trim() } : {}),
      });
      if (live.current) setJoining(true);
      await signInMobileAccount(grant, !cloud && !managing);
      if (live.current) {
        setPassword("");
        setInvite("");
      }
    } catch (cause) {
      if (live.current)
        setError(cause instanceof Error ? cause.message : { key: "signInFailedTryAgain" });
    } finally {
      working.current = false;
      if (live.current) {
        setJoining(false);
        setBusy(false);
      }
    }
  }
  async function logout() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      if (beforeLogout && !(await beforeLogout())) throw new Error(t("disableNotificationsFailed"));
      await mobileAccount.signOut();
      if (live.current) {
        setRegister(false);
        setDeletion(false);
        await onSignedOut?.();
      }
    } catch (cause) {
      if (live.current)
        setError(cause instanceof Error ? cause.message : { key: "accountSignOutFailed" });
    } finally {
      working.current = false;
      if (live.current) setBusy(false);
    }
  }
  const refresh = () => {
    if (busy) return;
    setPolicy(undefined);
    setError("");
    setAttempt((n) => n + 1);
  };

  const projectsEnabled =
    !!session?.cloudTarget &&
    policy?.cloudProjects?.enabled === true &&
    policy.cloudProjects.params?.cloudOrigin === session.cloudTarget.cloudOrigin &&
    session.overview?.features["cloud.projects"]?.enabled === true &&
    session.overview.features["cloud.projects"].params?.cloudOrigin ===
      session.cloudTarget.cloudOrigin;
  const chatEnabled =
    policy?.cloudChat?.enabled === true &&
    session?.overview?.features["cloud.chat"]?.enabled === true;
  const cloudEnabled = session?.authenticated && (projectsEnabled || chatEnabled);
  const back = () => {
    if (deletion) setDeletion(false);
    else if (devices) setDevices(false);
    else if (manage) setManage(false);
    else onBack();
  };
  if (cloud && session?.authenticated && !managing && !cloudEnabled) {
    return (
      <View style={[ui.screen, { padding: 18, gap: 12 }]}>
        <Pressable style={ui.ghostButton} onPress={onBack}>
          <Text style={ui.ghostText}>{t("backToComputers")}</Text>
        </Pressable>
        {policy === undefined ? (
          <ActivityIndicator color={colors.muted} />
        ) : (
          <Text style={ui.muted}>
            {policy ? t("cloudAccountUnavailable") : t("couldNotCheckCloudAccess")}
          </Text>
        )}
        {policy !== undefined && (
          <Pressable style={ui.ghostButton} onPress={refresh}>
            <Text style={ui.ghostText}>{t("checkCloudAccessAgain")}</Text>
          </Pressable>
        )}
      </View>
    );
  }
  if (cloud && cloudEnabled && !managing && session)
    return (
      <CloudWorkspace
        key={session.session!.id}
        api={api}
        session={session}
        projectsEnabled={projectsEnabled}
        chatEnabled={chatEnabled}
        accountName={session.account!.displayName || session.account!.username}
        onBack={onBack}
        onSettings={onAccountSettings ?? (() => setManage(true))}
        busy={busy}
        accountError={error}
      />
    );
  return (
    <View style={ui.screen}>
      <SafeAreaView style={ui.screen} edges={cloud ? ["left", "right"] : undefined}>
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <ScrollView
            refreshControl={
              directory ? (
                <RefreshControl refreshing={readingHosts && !!hosts} onRefresh={refresh} />
              ) : undefined
            }
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              flexGrow: 1,
              width: "100%",
              maxWidth: 600,
              alignSelf: "center",
              padding: directory ? 16 : 20,
              gap: 14,
            }}
          >
            {entry && !session?.authenticated && !managing && (
              <DuskBanner>
                <View style={{ minHeight: 100, justifyContent: "center" }}>
                  <Brand onDusk />
                </View>
              </DuskBanner>
            )}
            {entry && hasDirectHistory && !session?.authenticated && onGuest && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("recentOrScan")}
                disabled={busy}
                onPress={onGuest}
                style={[ui.ghostButton, ui.row, { gap: 8, backgroundColor: colors.userBubble }]}
              >
                <Feather name="monitor" size={18} color={colors.accent} />
                <Text style={[ui.text, { flex: 1 }]}>{t("recentOrScan")}</Text>
                <Feather name="chevron-right" size={17} color={colors.accent} />
              </Pressable>
            )}
            {directory && !managing && onAddDirect && (
              <ComputerListHeader onBack={back} onAdd={onAddDirect} />
            )}
            {(!entry || managing) && (!directory || managing) && (
              <Pressable
                accessibilityRole="button"
                onPress={back}
                disabled={busy}
                style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}
              >
                <Text style={ui.ghostText}>
                  {deletion || devices
                    ? t("backToAccountSettings")
                    : managing || directory
                      ? t("back")
                      : t("backToMyComputers")}
                </Text>
              </Pressable>
            )}
            {(!directory || managing) && (
              <Text
                accessibilityRole="header"
                style={{ color: colors.text, fontWeight: "700", fontSize: 25, marginVertical: 6 }}
              >
                {deletion
                  ? t("deleteAccount")
                  : devices
                    ? t("myDevices")
                    : managing
                      ? t("accountSettings")
                      : directory
                        ? t("switchWorkspace")
                        : session?.authenticated
                          ? t("accountComputers")
                          : register
                            ? t("createAccountTitle")
                            : cloud
                              ? t("cloudSignInTitle")
                              : t("loginHeading")}
              </Text>
            )}
            {account.kind === "signedIn" &&
              !account.online &&
              (account.restoring || joining ? (
                <ReadStatus busy text={t("confirmingAccount")} />
              ) : (
                <Text style={ui.muted}>{t("accountOffline")}</Text>
              ))}
            {!managing && directory}
            {entry && session?.authenticated && !managing && (
              <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={onAddDirect}>
                <Text style={ui.ghostText}>{t("addDirect")}</Text>
              </Pressable>
            )}
            {!directory && !managing && onCloud && cloudEnabled && (
              <Pressable
                accessibilityRole="button"
                style={ui.ghostButton}
                onPress={onCloud}
                disabled={busy}
              >
                <Text style={ui.ghostText}>{t("cloudWorkspace")}</Text>
              </Pressable>
            )}
            {session?.authenticated && managing ? (
              deletion ? (
                <Text style={ui.muted}>{t("selfDeletionUnavailable")}</Text>
              ) : devices ? (
                <AccountDevicesPanel onSignOut={() => void logout()} />
              ) : (
                <>
                  <Text style={ui.text}>
                    {session.account?.displayName || session.account?.username}
                  </Text>
                  {!mobileAccount.usingCookies && (
                    <Pressable
                      accessibilityRole="button"
                      style={ui.ghostButton}
                      onPress={() => setDevices(true)}
                    >
                      <Text style={ui.ghostText}>{t("myDevices")}</Text>
                    </Pressable>
                  )}
                  <Pressable
                    accessibilityRole="button"
                    style={ui.ghostButton}
                    disabled={busy}
                    onPress={() => void logout()}
                  >
                    <Text style={ui.ghostText}>{t("signOut")}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    style={ui.ghostButton}
                    disabled={busy}
                    onPress={() => setDeletion(true)}
                  >
                    <Text style={[ui.ghostText, { color: colors.err }]}>{t("deleteAccount")}</Text>
                  </Pressable>
                </>
              )
            ) : session?.authenticated ? (
              <>
                <Text style={ui.muted}>
                  {t("accountRelay")} {session.account?.displayName || session.account?.username}
                </Text>
                {hosts?.length === 0 && <Text style={ui.muted}>{t("computersOffline")}</Text>}
                {!cloud &&
                  !error &&
                  online &&
                  !connecting &&
                  (!hosts || (readingHosts && !directory) ? (
                    <ReadStatus busy text={t("loadingComputers")} />
                  ) : confirming ? (
                    <ReadStatus busy text={t("confirmingAccount")} />
                  ) : null)}
                <View
                  style={
                    directory
                      ? { borderRadius: 12, overflow: "hidden", backgroundColor: colors.panel }
                      : { gap: 12 }
                  }
                >
                  {hosts
                    ?.filter((host) => !directory || currentOrigin !== host.publicOrigin)
                    .map((host) => {
                      const remembered = saved.find((item) => matchesComputer(item, host));
                      const progress =
                        connecting?.hostId === host.hostId
                          ? t(connecting.verifying ? "checkingComputer" : "openingConnection")
                          : undefined;
                      // Typing a passcode is local. Wait for the confirmed session
                      // before enabling any action that actually opens the computer.
                      const canType =
                        confirming &&
                        !gatewayEnabled &&
                        !remembered &&
                        host.online &&
                        host.passcodeAvailable &&
                        !computerRequest.current &&
                        currentOrigin !== host.publicOrigin;
                      return (
                        <View
                          key={host.hostId}
                          style={{
                            padding: 14,
                            gap: 10,
                            backgroundColor: colors.panel,
                            borderRadius: directory ? 0 : 14,
                            borderBottomWidth: directory ? StyleSheet.hairlineWidth : 0,
                            borderColor: colors.border,
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            style={[ui.row, { gap: 12, minHeight: 44 }]}
                            onLongPress={
                              remembered
                                ? () => setCodeEntry({ hostId: host.hostId, value: "" })
                                : undefined
                            }
                            disabled={
                              !online ||
                              ((busy || confirming) && !canType) ||
                              (!host.online && !remembered)
                            }
                            accessibilityState={{ busy: !!progress }}
                            accessibilityLabel={
                              host.name +
                              t("relayStatusSeparator") +
                              (progress ?? (host.online ? t("online") : t("offline")))
                            }
                            onPress={() => {
                              if (!host.online) return;
                              if (currentOrigin === host.publicOrigin) onCurrent?.();
                              else if (gatewayEnabled) {
                                setEnrolling(undefined);
                                setCurrentPassword("");
                                void connectComputer(host, "probe");
                              } else if (remembered) void connectComputer(host, "code", remembered);
                              else {
                                setEnrolling(undefined);
                                setCurrentPassword("");
                                setCodeEntry({ hostId: host.hostId, value: "" });
                                if (!host.passcodeAvailable) void connectComputer(host, "passkey");
                              }
                            }}
                          >
                            <Feather name="monitor" size={19} color={colors.muted} />
                            <View style={{ flex: 1, gap: 3 }}>
                              <Text style={ui.text}>{host.name}</Text>
                              <Text accessibilityLiveRegion="polite" style={ui.muted}>
                                {progress ??
                                  t("accountRelay") +
                                    " " +
                                    (currentOrigin === host.publicOrigin
                                      ? t("currentComputer")
                                      : host.online
                                        ? t("online")
                                        : t("offline"))}
                              </Text>
                              {!host.online && currentOrigin !== host.publicOrigin && (
                                <Text style={ui.muted}>{t("computerOfflineHint")}</Text>
                              )}
                            </View>
                            {progress ? (
                              <ActivityIndicator size="small" color={colors.accent} />
                            ) : (
                              <Feather name="chevron-right" size={16} color={colors.muted} />
                            )}
                          </Pressable>
                          {gatewayEnabled && host.online && currentOrigin !== host.publicOrigin && (
                            <Pressable
                              accessibilityRole="button"
                              disabled={busy}
                              onPress={() => void connectComputer(host, "link")}
                              style={ui.ghostButton}
                            >
                              <Text style={ui.ghostText}>{t("gatewayLinkPair")}</Text>
                            </Pressable>
                          )}
                          {host.online &&
                            currentOrigin !== host.publicOrigin &&
                            (codeEntry?.hostId === host.hostId ||
                              enrolling?.hostId === host.hostId) && (
                              <>
                                {gatewayEnabled && (
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={busy}
                                    style={ui.ghostButton}
                                    onPress={() => void connectComputer(host, "computer")}
                                  >
                                    <Text style={ui.ghostText}>{t("allowOnComputer")}</Text>
                                  </Pressable>
                                )}
                                <View style={{ gap: 8 }}>
                                  <TextInput
                                    accessibilityLabel={t("computerPasscode")}
                                    secureTextEntry
                                    autoCorrect={false}
                                    autoCapitalize="none"
                                    returnKeyType="go"
                                    placeholder={t("enterComputerPasscode")}
                                    placeholderTextColor={colors.muted}
                                    maxLength={128}
                                    style={ui.input}
                                    editable={online && (!busy || !!canType)}
                                    value={codeEntry?.hostId === host.hostId ? codeEntry.value : ""}
                                    onChangeText={(value) =>
                                      setCodeEntry({ hostId: host.hostId, value })
                                    }
                                    onSubmitEditing={() => {
                                      if (
                                        online &&
                                        !busy &&
                                        !confirming &&
                                        codeEntry?.hostId === host.hostId &&
                                        codeEntry.value.length >= 6
                                      )
                                        void connectComputer(host, "code");
                                    }}
                                  />
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={
                                      busy ||
                                      !online ||
                                      confirming ||
                                      codeEntry?.hostId !== host.hostId ||
                                      codeEntry.value.length < 6
                                    }
                                    onPress={() => void connectComputer(host, "code")}
                                    style={[
                                      ui.button,
                                      (busy || !online || confirming) && { opacity: 0.55 },
                                    ]}
                                  >
                                    <Text style={ui.buttonText}>{t("connectWithPasscode")}</Text>
                                  </Pressable>
                                  {!gatewayEnabled && Platform.OS !== "web" && (
                                    <View style={[ui.row, { justifyContent: "space-between" }]}>
                                      <Text style={ui.muted}>{t("rememberComputer")}</Text>
                                      <Switch
                                        accessibilityLabel={t("rememberComputer")}
                                        value={remember}
                                        onValueChange={setRemember}
                                        disabled={busy}
                                      />
                                    </View>
                                  )}
                                  {!host.passcodeAvailable && (
                                    <Text style={ui.muted}>{t("passcodeSetupHint")}</Text>
                                  )}
                                </View>
                                <Pressable
                                  accessibilityRole="button"
                                  disabled={busy}
                                  style={ui.ghostButton}
                                  onPress={() => {
                                    setCodeEntry(undefined);
                                    void connectComputer(host, "passkey");
                                  }}
                                >
                                  <Text style={ui.ghostText}>{t("usePasskey")}</Text>
                                </Pressable>
                                {enrolling?.hostId === host.hostId && (
                                  <View style={{ gap: 9 }}>
                                    <Text style={ui.text}>{t("passkeySetupHint")}</Text>
                                    <TextInput
                                      accessibilityLabel={t("accountPassword")}
                                      style={ui.input}
                                      placeholderTextColor={colors.muted}
                                      placeholder={t("accountPassword")}
                                      autoComplete="current-password"
                                      autoCorrect={false}
                                      secureTextEntry
                                      value={currentPassword}
                                      onChangeText={setCurrentPassword}
                                      maxLength={1024}
                                    />
                                    <Pressable
                                      accessibilityRole="button"
                                      disabled={!currentPassword || busy}
                                      style={ui.button}
                                      onPress={() => void connectComputer(host, "create")}
                                    >
                                      <Text style={ui.buttonText}>
                                        {t("createPasskeyAndConnect")}
                                      </Text>
                                    </Pressable>
                                  </View>
                                )}
                              </>
                            )}
                          {remembered && (!directory || codeEntry?.hostId === host.hostId) && (
                            <Pressable
                              accessibilityRole="button"
                              style={ui.ghostButton}
                              disabled={busy}
                              onPress={async () => {
                                if (!session.account?.id) return;
                                attemptedReconnect.current = true;
                                void forgetMessageDrafts(host.publicOrigin);
                                try {
                                  setSaved(
                                    await updateRememberedComputers(
                                      ACCOUNT_ORIGIN,
                                      session.account.id,
                                      { forget: host.hostId },
                                    ),
                                  );
                                  setCodeEntry({ hostId: host.hostId, value: "" });
                                } catch {
                                  setError({ key: "passcodeRemovalFailed" });
                                }
                              }}
                            >
                              <Text style={ui.ghostText}>{t("forgetThisComputer")}</Text>
                            </Pressable>
                          )}
                        </View>
                      );
                    })}
                </View>
                {directory && cloudEnabled && onCloud && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("cloudWorkspace")}
                    onPress={onCloud}
                    style={[
                      ui.row,
                      {
                        minHeight: 58,
                        borderRadius: 12,
                        paddingHorizontal: 14,
                        gap: 12,
                        backgroundColor: colors.panel,
                      },
                    ]}
                  >
                    <Feather name="cloud" size={20} color={colors.muted} />
                    <Text style={[ui.text, { flex: 1 }]}>{t("cloudWorkspace")}</Text>
                    <Feather name="chevron-right" size={16} color={colors.muted} />
                  </Pressable>
                )}
                {!directory && (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    style={ui.ghostButton}
                    onPress={refresh}
                  >
                    <Text style={ui.ghostText}>{t("refreshComputers")}</Text>
                  </Pressable>
                )}
                {!directory && (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    style={ui.ghostButton}
                    onPress={() => setManage(true)}
                  >
                    <Text style={ui.ghostText}>{t("accountSettings")}</Text>
                  </Pressable>
                )}
              </>
            ) : !session ? (
              <>
                {error ? (
                  <Pressable style={ui.ghostButton} onPress={refresh}>
                    <Text style={ui.ghostText}>{t("retry")}</Text>
                  </Pressable>
                ) : managing ? (
                  <SettingsLoading label={t("loadingAccountSettings")} />
                ) : (
                  <ReadStatus busy text={t("restoringAccount")} />
                )}
              </>
            ) : (
              <>
                <View style={loginStyles.field}>
                  <Feather name="user" color={colors.accent} size={17} />
                  <TextInput
                    style={loginStyles.input}
                    editable={!busy}
                    accessibilityLabel={t("loginUsername")}
                    placeholder={t("loginUsername")}
                    placeholderTextColor={colors.muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="username"
                    value={username}
                    maxLength={64}
                    onChangeText={setUsername}
                  />
                </View>
                <View style={loginStyles.field}>
                  <Feather name="lock" color={colors.accent} size={17} />
                  <TextInput
                    style={loginStyles.input}
                    editable={!busy}
                    accessibilityLabel={t("loginPassword")}
                    placeholder={register ? t("loginNewPassword") : t("loginPassword")}
                    placeholderTextColor={colors.muted}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete={register ? "new-password" : "current-password"}
                    value={password}
                    maxLength={1024}
                    onChangeText={setPassword}
                  />
                </View>
                {register && policy?.invitation && (
                  <TextInput
                    style={ui.input}
                    accessibilityLabel={t("loginInvite")}
                    placeholder={t("loginInviteHint")}
                    placeholderTextColor={colors.muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    maxLength={32}
                    value={invite}
                    onChangeText={setInvite}
                  />
                )}
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  accessibilityState={{ busy, disabled: busy }}
                  style={[ui.button, ui.row, { gap: 8 }]}
                  onPress={() => void submit()}
                >
                  {busy && <ActivityIndicator size="small" color={colors.accentText} />}
                  <Text accessibilityLiveRegion="polite" style={ui.buttonText}>
                    {busy
                      ? t(
                          joining
                            ? Platform.OS !== "web" && !gatewayEnabled
                              ? "confirmingAccount"
                              : "loginJoining"
                            : register
                              ? "loginSubmitting"
                              : "loginSigningIn",
                        )
                      : t(register ? "loginCreate" : "loginSubmit")}
                  </Text>
                </Pressable>
                {policy === undefined && (
                  <View style={[ui.row, { minHeight: 44, justifyContent: "center", gap: 8 }]}>
                    {!busy && (
                      <>
                        <ActivityIndicator size="small" color={colors.muted} />
                        <Text accessibilityLiveRegion="polite" style={ui.muted}>
                          {t("loginCheckingRegistration")}
                        </Text>
                      </>
                    )}
                  </View>
                )}
                {policy === null && (
                  <Pressable
                    accessibilityRole="button"
                    style={ui.ghostButton}
                    disabled={busy}
                    onPress={refresh}
                  >
                    <Text style={ui.muted}>{t("loginCheck")}</Text>
                  </Pressable>
                )}
                {policy?.allowed && (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    style={ui.ghostButton}
                    onPress={() => {
                      setRegister(!register);
                      setPassword("");
                      setInvite("");
                      setError("");
                    }}
                  >
                    <Text style={ui.ghostText}>
                      {register ? t("loginExisting") : t("loginRegister")}
                    </Text>
                  </Pressable>
                )}
              </>
            )}
            {settingsOnly && !deletion && computer}
            {entry && !hasDirectHistory && !session?.authenticated && (
              <Pressable
                accessibilityRole="button"
                style={[ui.ghostButton, ui.row, { gap: 8 }]}
                accessibilityLabel={t("skipLogin")}
                disabled={busy}
                onPress={onGuest}
              >
                <Feather name="maximize" size={17} color={colors.accent} />
                <Text style={ui.ghostText}>{t("skipLogin")}</Text>
              </Pressable>
            )}
            {entry && onDemo && !managing && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("demoStart")}
                onPress={onDemo}
                style={[ui.row, { minHeight: 44, justifyContent: "center", gap: 6 }]}
              >
                <Feather name="play-circle" size={16} color={colors.muted} />
                <Text style={ui.muted}>{t("demoStart")}</Text>
              </Pressable>
            )}
            {!!error && (
              <Text accessibilityRole="alert" style={{ color: colors.err }}>
                {error}
              </Text>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
        {(!entry || managing) && <EdgeBack onBack={back} />}
      </SafeAreaView>
    </View>
  );
}

const loginStyles = StyleSheet.create({
  field: {
    ...ui.row,
    minHeight: 48,
    paddingLeft: 14,
    backgroundColor: colors.panel,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  input: { flex: 1, minHeight: 46, paddingHorizontal: 10, color: colors.text, fontSize: 16 },
});
