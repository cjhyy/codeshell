import { EdgeBack } from "./EdgeBack";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Switch,
  KeyboardAvoidingView,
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
import { ACCOUNT_ORIGIN, mobileAccountClient, registrationPolicy } from "./account-client";
import { claimComputer, createFirstPasskey } from "./computer-passkey";
import { claimNativeRelay } from "./relay-session";
import { claimComputerWithPasscode } from "./relay-reclaim";
import { classifyReclaimFailure, forgetsRememberedPasscode } from "./remembered-reclaim";
import { relayFetch } from "./platform";
import type { HostTarget } from "./host-target";

import {
  matchesComputer,
  readRememberedComputer,
  writeRememberedComputer,
  type RememberedComputer,
} from "./remembered-computer";
import { CloudWorkspace } from "./CloudWorkspace";
import { colors, ui } from "./theme";

/** Transient failures retried on a cold-start remembered reconnect. */
const AUTO_RECONNECT_RETRIES = 4;

export function AccountScreen({
  cloud,
  onBack,
  autoReconnect = false,
  currentOrigin,
  onCurrent,
  beforeClaim,
  onConnect,
}: {
  onBack: () => void;
  autoReconnect?: boolean;
  currentOrigin?: string;
  onCurrent?: () => void;
  beforeClaim?: () => Promise<boolean>;
} & (
  | { cloud: true; onConnect?: never }
  | { cloud?: false; onConnect: (target: HostTarget, remembered?: boolean) => void }
)) {
  const [api] = useState(mobileAccountClient);
  const [session, setSession] = useState<AccountWebSession>();
  const [policy, setPolicy] = useState<Awaited<ReturnType<typeof registrationPolicy>>>();

  const [register, setRegister] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [invite, setInvite] = useState("");
  const [hosts, setHosts] = useState<WebsiteComputer[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  const [codeEntry, setCodeEntry] = useState<{ hostId: string; value: string }>();
  const [remember, setRemember] = useState(true);
  const [saved, setSaved] = useState<RememberedComputer>();
  const attemptedReconnect = useRef(false);
  const [enrolling, setEnrolling] = useState<WebsiteComputer>();
  const [currentPassword, setCurrentPassword] = useState("");
  const computerRequest = useRef<AbortController | null>(null);
  async function connectComputer(
    host: WebsiteComputer,
    method: "passkey" | "create" | "code",
    previous?: RememberedComputer,
  ) {
    const accountId = session?.account?.id;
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
    setBusy(true);
    setError("");
    try {
      if (method === "create") {
        const original = currentPassword;
        setCurrentPassword("");
        await createFirstPasskey(api, original, operation.signal);
        setEnrolling(undefined);
      }
      let uri: string;
      if (method === "code") {
        passcode = previous?.passcode ?? (codeEntry?.hostId === host.hostId ? codeEntry.value : "");
        if (passcode.length < 6) throw new Error("请输入至少 6 个字符的电脑口令。");
        setCodeEntry({ hostId: host.hostId, value: "" });
        uri = await claimComputerWithPasscode(api, host, passcode, operation.signal);
        setCodeEntry(undefined);
      } else uri = await claimComputer(api, host, operation.signal);
      operation.signal.throwIfAborted();
      if (beforeClaim && !(await beforeClaim())) return;
      operation.signal.throwIfAborted();
      const target = await claimNativeRelay(
        host,
        uri,
        relayFetch(host.publicOrigin),
        operation.signal,
      );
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
          if (!previous) await writeRememberedComputer(ACCOUNT_ORIGIN, accountId, record);
          reconnect = true;
        } catch {
          // Keychain unavailability only skips remembering this successful connection.
        }
      }
      operation.signal.throwIfAborted();
      onConnect(target, reconnect);
    } catch (cause) {
      if (!operation.signal.aborted) {
        const failure = previous ? classifyReclaimFailure(cause) : undefined;
        if (failure)
          console.info("[codeshell] connection", "account.remembered_reconnect", {
            ...failure,
            auto: autoReconnect,
          });
        // Only a definitive wrong passcode forgets it; `computer_passcode_off`
        // also appears while the relay or computer restarts.
        if (previous && forgetsRememberedPasscode(cause)) {
          setSaved(undefined);
          setCodeEntry({ hostId: host.hostId, value: "" });
          await writeRememberedComputer(ACCOUNT_ORIGIN, accountId).catch(() => undefined);
          if (operation.signal.aborted) return;
        }
        if (failure?.outcome === "transient" && scheduleAutoRetry())
          setError("电脑暂时无法连接，正在重试…");
        else if (cause instanceof AccountWebError && cause.code === "passkey_not_configured")
          setEnrolling(host);
        else setError(cause instanceof Error ? cause.message : "无法打开这台电脑。");
      }
    } finally {
      if (computerRequest.current === operation) {
        computerRequest.current = null;
        if (live.current) setBusy(false);
      }
    }
  }
  const live = useRef(false);
  const working = useRef(false);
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
    api.onSessionLost = () => {
      if (!abort.signal.aborted) {
        const signedOut = { authenticated: false, cloudTarget: null };
        api.setSession(signedOut);
        setSession(signedOut);
        computerRequest.current?.abort();
        setEnrolling(undefined);
        setSaved(undefined);
        setCodeEntry(undefined);
        setCurrentPassword("");
        setHosts(undefined);
        setError("登录已过期，请重新登录。");
      }
    };
    void registrationPolicy(signal)
      .then((value) => {
        if (!abort.signal.aborted) setPolicy(value);
      })
      .catch(() => {
        if (!abort.signal.aborted) setPolicy(undefined);
      });
    void api
      .restoreSession()
      .then((value) => {
        if (!abort.signal.aborted) {
          api.setSession(value);
          setSession(value);
          setError("");
        }
      })
      .catch((cause) => {
        if (abort.signal.aborted) return;
        if (cause instanceof AccountWebError && cause.status === 401) {
          const signedOut = { authenticated: false, cloudTarget: null };
          api.setSession(signedOut);
          setSession(signedOut);
        } else
          setError(
            cause instanceof AccountWebError
              ? cause.message
              : "暂时无法读取登录状态，请检查网络后重试。",
          );
      });
    return () => {
      live.current = false;
      computerRequest.current?.abort();
      abort.abort();
      api.onSessionLost = undefined;
      api.invalidate();
    };
  }, [api, attempt]);

  useEffect(() => {
    const accountId = session?.account?.id;
    if (cloud || !accountId) return;
    let request: AbortController | undefined;
    function loadComputers() {
      request?.abort();
      const abort = new AbortController();
      request = abort;
      void Promise.all([
        api.request("/remote-hosts", "GET", undefined, abort.signal),
        readRememberedComputer(ACCOUNT_ORIGIN, accountId!).catch(() => undefined),
      ])
        .then(([value, remembered]) => {
          if (abort.signal.aborted) return;
          const list = parseWebsiteComputers(value, ACCOUNT_ORIGIN).filter((h) => !h.revoked);
          setHosts(list);
          setSaved(remembered);
          if (autoReconnect && !attemptedReconnect.current) {
            attemptedReconnect.current = true;
            const known = list.find((item) => matchesComputer(remembered, item));
            if (known?.online && remembered) void connectComputer(known, "code", remembered);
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
          if (!abort.signal.aborted)
            setError(cause instanceof Error ? cause.message : "无法读取电脑列表。");
        });
    }
    setSaved(undefined);
    setHosts(undefined);
    setCodeEntry(undefined);
    reloadComputers.current = loadComputers;
    loadComputers();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && !computerRequest.current) loadComputers();
    });
    return () => {
      subscription.remove();
      request?.abort();
      if (reloadComputers.current === loadComputers) reloadComputers.current = undefined;
      if (autoRetryTimer.current) clearTimeout(autoRetryTimer.current);
      autoRetryTimer.current = undefined;
    };
  }, [api, session, cloud, autoReconnect]);

  async function submit() {
    if (working.current || !session) return;
    if (!username.trim() || !password) {
      setError(register ? "请输入新用户名和密码。" : "请输入账号用户名和原密码。");
      return;
    }
    if (register && !/^[a-z0-9][a-z0-9._-]{2,63}$/i.test(username.trim())) {
      setError("新用户名须为 3–64 位字母、数字、点、下划线或连字符。");
      return;
    }
    if (register && password.length < 12) {
      setError("注册新账号时，请设置至少 12 位的密码。");
      return;
    }
    if (
      register &&
      (!policy?.allowed || (policy.invitation && !/^CS-[A-Za-z0-9_-]{22}$/.test(invite.trim())))
    ) {
      setError("请确认已开放注册，并填写完整的邀请码。");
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
      let next: AccountWebSession;
      try {
        next = await api.exchangeGrant(grant, () => live.current);
      } catch (cause) {
        await api.revokeTransient(grant);
        throw cause;
      }
      if (live.current) {
        setPassword("");
        setInvite("");
        setSession(next);
      }
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : "登录失败，请重试。");
    } finally {
      working.current = false;
      if (live.current) setBusy(false);
    }
  }
  async function logout() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await api.logoutSession();
      if (session?.account?.id)
        await writeRememberedComputer(ACCOUNT_ORIGIN, session.account.id).catch(() => undefined);
      setSaved(undefined);
      if (live.current) {
        api.setSession(next);
        setSession(next);
        setHosts(undefined);
        setRegister(false);
      }
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : "退出未成功，请重试。");
    } finally {
      working.current = false;
      if (live.current) setBusy(false);
    }
  }
  const refresh = () => {
    setError("");
    setAttempt((n) => n + 1);
  };
  const online = hosts?.filter((host) => host.online && host.publicOrigin !== currentOrigin);
  const codeHostId =
    online?.find((host) => host.hostId === codeEntry?.hostId)?.hostId ??
    (online?.length === 1 ? online[0]?.hostId : undefined);
  if (cloud && session?.authenticated)
    return (
      <CloudWorkspace
        key={session.session!.id}
        api={api}
        session={session}
        projectsEnabled={
          !!session.cloudTarget &&
          policy?.cloudProjects?.enabled === true &&
          policy.cloudProjects.params?.cloudOrigin === session.cloudTarget.cloudOrigin &&
          session.overview?.features["cloud.projects"]?.enabled === true &&
          session.overview.features["cloud.projects"]?.params?.cloudOrigin ===
            session.cloudTarget.cloudOrigin
        }
        accountName={session.account!.displayName || session.account!.username}
        onBack={onBack}
        onLogout={() => void logout()}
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
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              flexGrow: 1,
              width: "100%",
              maxWidth: 600,
              alignSelf: "center",
              padding: 24,
              gap: 14,
            }}
          >
            <Pressable
              accessibilityRole="button"
              onPress={onBack}
              disabled={busy}
              style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}
            >
              <Text style={ui.ghostText}>{cloud ? "返回电脑" : "返回我的电脑"}</Text>
            </Pressable>
            <Text
              accessibilityRole="header"
              style={{ color: colors.text, fontWeight: "700", fontSize: 28 }}
            >
              {session?.authenticated
                ? "账号里的电脑"
                : register
                  ? "注册 CodeShell 账号"
                  : cloud
                    ? "登录云端工作区"
                    : "账号登录"}
            </Text>
            {session?.authenticated ? (
              <>
                <Text style={ui.muted}>
                  {session.account?.displayName || session.account?.username}
                </Text>
                {hosts?.length === 0 && (
                  <Text style={ui.muted}>
                    还没有登记在线电脑。打开电脑端的「允许远程访问这台电脑」，或返回「我的电脑」扫码配对。
                  </Text>
                )}
                {!hosts && !error && <ActivityIndicator color={colors.accent} />}
                {hosts?.map((host) => (
                  <View
                    key={host.hostId}
                    style={{
                      padding: 14,
                      gap: 10,
                      backgroundColor: colors.panel,
                      borderRadius: 14,
                    }}
                  >
                    <Text style={ui.title}>{host.name}</Text>
                    <Text style={{ color: host.online ? colors.ok : colors.muted }}>
                      {host.online ? "在线" : "离线"}
                    </Text>
                    {currentOrigin === host.publicOrigin ? (
                      <Pressable
                        accessibilityRole="button"
                        style={ui.ghostButton}
                        onPress={onCurrent}
                      >
                        <Text style={ui.ghostText}>返回当前工作台</Text>
                      </Pressable>
                    ) : (
                      <>
                        {host.online && (
                          <>
                            {matchesComputer(saved, host) ? (
                              <Pressable
                                accessibilityRole="button"
                                style={ui.button}
                                disabled={busy}
                                onPress={() => void connectComputer(host, "code", saved)}
                              >
                                <Text style={ui.buttonText}>{busy ? "正在连接…" : "直接连接"}</Text>
                              </Pressable>
                            ) : codeHostId === host.hostId ? (
                              <View style={{ gap: 8 }}>
                                <TextInput
                                  accessibilityLabel="电脑口令"
                                  secureTextEntry
                                  autoCorrect={false}
                                  autoCapitalize="none"
                                  returnKeyType="go"
                                  placeholder="输入电脑口令"
                                  placeholderTextColor={colors.muted}
                                  maxLength={128}
                                  style={ui.input}
                                  editable={!busy}
                                  value={codeEntry?.hostId === host.hostId ? codeEntry.value : ""}
                                  onChangeText={(value) =>
                                    setCodeEntry({ hostId: host.hostId, value })
                                  }
                                  onSubmitEditing={() => {
                                    if (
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
                                    codeEntry?.hostId !== host.hostId ||
                                    codeEntry.value.length < 6
                                  }
                                  onPress={() => void connectComputer(host, "code")}
                                  style={ui.button}
                                >
                                  <Text style={ui.buttonText}>用口令连接</Text>
                                </Pressable>
                                {Platform.OS !== "web" && (
                                  <View style={[ui.row, { justifyContent: "space-between" }]}>
                                    <Text style={ui.muted}>记住这台电脑，下次自动连接</Text>
                                    <Switch
                                      accessibilityLabel="记住这台电脑，下次自动连接"
                                      value={remember}
                                      onValueChange={setRemember}
                                      disabled={busy}
                                    />
                                  </View>
                                )}
                                {!host.passcodeAvailable && (
                                  <Text style={ui.muted}>
                                    首次使用，请在电脑「设置 → 账号」开启电脑口令。
                                  </Text>
                                )}
                              </View>
                            ) : (
                              <Pressable
                                accessibilityRole="button"
                                disabled={busy}
                                style={ui.button}
                                onPress={() => {
                                  setEnrolling(undefined);
                                  setCurrentPassword("");
                                  setCodeEntry({ hostId: host.hostId, value: "" });
                                  setError("");
                                }}
                              >
                                <Text style={ui.buttonText}>用电脑口令连接</Text>
                              </Pressable>
                            )}
                            <Pressable
                              accessibilityRole="button"
                              disabled={busy}
                              style={ui.ghostButton}
                              onPress={() => {
                                setCodeEntry(undefined);
                                void connectComputer(host, "passkey");
                              }}
                            >
                              <Text style={ui.ghostText}>改用通行密钥</Text>
                            </Pressable>
                          </>
                        )}
                        {enrolling?.hostId === host.hostId && (
                          <View style={{ gap: 9 }}>
                            <Text style={ui.text}>
                              首次使用通行密钥，请用账号原密码确认，然后在 iPhone 上创建。
                            </Text>
                            <TextInput
                              accessibilityLabel="账号原密码"
                              style={ui.input}
                              placeholderTextColor={colors.muted}
                              placeholder="账号原密码"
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
                              <Text style={ui.buttonText}>创建通行密钥并连接</Text>
                            </Pressable>
                          </View>
                        )}
                      </>
                    )}
                    {matchesComputer(saved, host) && (
                      <Pressable
                        accessibilityRole="button"
                        style={ui.ghostButton}
                        disabled={busy}
                        onPress={async () => {
                          if (!session.account?.id) return;
                          attemptedReconnect.current = true;
                          try {
                            await writeRememberedComputer(ACCOUNT_ORIGIN, session.account.id);
                            setSaved(undefined);
                            setCodeEntry({ hostId: host.hostId, value: "" });
                          } catch {
                            setError("未能清除钥匙串中的电脑口令，请重试。");
                          }
                        }}
                      >
                        <Text style={ui.ghostText}>忘记这台电脑</Text>
                      </Pressable>
                    )}
                  </View>
                ))}
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  style={ui.ghostButton}
                  onPress={refresh}
                >
                  <Text style={ui.ghostText}>刷新电脑列表</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  style={ui.ghostButton}
                  onPress={() => void logout()}
                >
                  <Text style={ui.ghostText}>退出账号</Text>
                </Pressable>
              </>
            ) : !session ? (
              <>
                {error ? (
                  <Pressable style={ui.ghostButton} onPress={refresh}>
                    <Text style={ui.ghostText}>重试</Text>
                  </Pressable>
                ) : (
                  <ActivityIndicator color={colors.accent} />
                )}
              </>
            ) : (
              <>
                <TextInput
                  style={ui.input}
                  accessibilityLabel="用户名"
                  placeholder="用户名"
                  placeholderTextColor={colors.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="username"
                  value={username}
                  maxLength={64}
                  onChangeText={setUsername}
                />
                <TextInput
                  style={ui.input}
                  accessibilityLabel="密码"
                  placeholder={register ? "设置密码（至少 12 位）" : "密码"}
                  placeholderTextColor={colors.muted}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete={register ? "new-password" : "current-password"}
                  value={password}
                  maxLength={1024}
                  onChangeText={setPassword}
                />
                {register && policy?.invitation && (
                  <TextInput
                    style={ui.input}
                    accessibilityLabel="邀请码"
                    placeholder="邀请码（CS-…）"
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
                  style={ui.button}
                  onPress={() => void submit()}
                >
                  <Text style={ui.buttonText}>
                    {busy ? "正在提交…" : register ? "创建账号" : "登录"}
                  </Text>
                </Pressable>
                {!policy && (
                  <Pressable disabled={busy} onPress={refresh}>
                    <Text style={ui.muted}>重新检查注册方式</Text>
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
                    <Text style={ui.ghostText}>{register ? "使用已有账号登录" : "注册新账号"}</Text>
                  </Pressable>
                )}
              </>
            )}
            {!!error && (
              <Text accessibilityRole="alert" style={{ color: colors.err }}>
                {error}
              </Text>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
        <EdgeBack onBack={onBack} />
      </SafeAreaView>
    </View>
  );
}
