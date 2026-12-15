import { phoneText } from "./phone-messages";
import { usePhoneLanguage } from "./phone-language";
import { Brand, DuskBanner } from "./WorkspaceArt";
import type { ReactNode } from "react";
import { EdgeBack } from "./EdgeBack";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { listCloudProjects } from "./cloud-projects";
import type { ProjectSnapshot } from "@codeshell/account-ui/project-snapshot";
import type { AccountWebSession, AccountWebClient } from "@codeshell/account-ui/account-api";
import {
  cloudTurns,
  listCloudDialogs,
  type CloudDialog,
  type CloudMode,
  type CloudTurn,
} from "./cloud-conversations";
import { MarkdownBody } from "./MarkdownBody";
import { colors, ui } from "./theme";

interface Selection {
  id: string;
  title: string;
  saved: boolean;
}
type PendingTurn = { turnId: string; after: number; text: string };
type CloudList = Awaited<ReturnType<typeof listCloudDialogs>>;
const problem = (e: unknown) => (e instanceof Error ? e.message : phoneText("cloudUnavailable"));

function Button({
  title,
  onPress,
  disabled,
  primary,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[primary ? ui.button : ui.ghostButton, disabled && { opacity: 0.45 }]}
    >
      <Text style={primary ? ui.buttonText : ui.ghostText}>{title}</Text>
    </Pressable>
  );
}

function withEdgeBack(onBack: (() => void) | undefined, page: ReactNode) {
  return (
    <View style={{ flex: 1 }}>
      {page}
      {onBack && <EdgeBack onBack={onBack} />}
    </View>
  );
}

export function CloudWorkspace({
  api,
  session,
  projectsEnabled,
  chatEnabled,
  accountName,
  onBack,
  onSettings,
  busy,
  accountError,
}: {
  api: AccountWebClient;
  session: AccountWebSession;
  projectsEnabled: boolean;
  chatEnabled: boolean;
  accountName: string;
  onBack: () => void;
  onSettings: () => void;
  busy: boolean;
  accountError: string;
}) {
  const { t } = usePhoneLanguage();
  const [mode, setMode] = useState<CloudMode>("chat");
  const [list, setList] = useState<CloudList>();
  const [tasks, setTasks] = useState(false);
  const [revision, refresh] = useState(0);
  const [error, setError] = useState("");
  const [selection, select] = useState<Selection>();
  const [projects, setProjects] = useState(false);
  const [configure, setConfigure] = useState(false);
  const drafts = useRef(new Map<string, string>());
  const attempts = useRef(new Map<string, PendingTurn>());
  const [newIds, setNewIds] = useState(() => ({
    chat: randomUUID() as string,
    tasks: randomUUID() as string,
  }));
  useEffect(() => {
    if (!chatEnabled) return;
    const op = new AbortController();
    setList(undefined);
    setError("");
    void listCloudDialogs(api, mode, op.signal)
      .then((result) => {
        if (op.signal.aborted) return;
        setList(result);
        setNewIds((current) =>
          result.dialogs.some((row) => row.id === current[mode])
            ? { ...current, [mode]: randomUUID() }
            : current,
        );
        setTasks(result.tasksAvailable === true);
      })
      .catch((e) => {
        if (!op.signal.aborted) setError(problem(e));
      });
    return () => op.abort();
  }, [api, mode, revision, chatEnabled]);
  const isTasks = mode === "tasks";
  const open = (item?: CloudDialog) =>
    select({
      id: item?.id ?? newIds[mode],
      title: item?.title || (isTasks ? t("cloudTaskTitle") : t("cloudChatTitle")),
      saved: !!item,
    });
  if (projects && projectsEnabled)
    return <Projects api={api} session={session} onBack={() => setProjects(false)} />;
  if (chatEnabled && configure)
    return (
      <CloudModel
        api={api}
        onBack={() => setConfigure(false)}
        onSaved={() => {
          setConfigure(false);
          refresh((n) => n + 1);
        }}
      />
    );
  if (chatEnabled && selection)
    return (
      <Conversation
        key={selection.id}
        api={api}
        mode={mode}
        item={selection}
        drafts={drafts.current}
        attempts={attempts.current}
        model={list?.model}
        onBack={() => {
          select(undefined);
          refresh((n) => n + 1);
        }}
        onSaved={() => {
          if (newIds[mode] === selection.id) setNewIds({ ...newIds, [mode]: randomUUID() });
        }}
      />
    );
  return withEdgeBack(
    onBack,
    <ScrollView contentContainerStyle={styles.page}>
      <DuskBanner>
        <View style={[styles.heading, { justifyContent: "space-between" }]}>
          <View style={{ flex: 1, gap: 6, maxWidth: "56%" }}>
            <Text numberOfLines={1} style={[ui.muted, { color: colors.accent }]}>
              {accountName}
            </Text>
            <Text accessibilityRole="header" style={styles.title}>
              {isTasks ? t("cloudTaskList") : t("cloudChatList")}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("refresh")}
            onPress={() => refresh((n) => n + 1)}
            style={styles.refresh}
          >
            <Feather name="refresh-cw" size={18} color={colors.text} />
          </Pressable>
        </View>
      </DuskBanner>
      {projectsEnabled && <Button title={t("cloudProject")} onPress={() => setProjects(true)} />}
      {chatEnabled && (tasks || mode === "tasks") && (
        <View style={styles.segment}>
          {(["chat", "tasks"] as const).map((value) => (
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: mode === value }}
              key={value}
              onPress={() => {
                if (mode !== value) {
                  setList(undefined);
                  setMode(value);
                }
              }}
              style={[styles.tab, mode === value && { backgroundColor: colors.userBubble }]}
            >
              <Text style={mode === value ? ui.buttonText : ui.muted}>
                {value === "chat" ? t("chat") : t("sandboxTask")}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {chatEnabled && list && (
        <>
          <Button
            title={isTasks ? t("cloudNewTask") : t("cloudNewChat")}
            primary
            onPress={() => (list.model ? open() : setConfigure(true))}
          />
          <Text style={styles.label}>
            {isTasks ? t("cloudRecentTasks") : t("cloudRecentChats")}
          </Text>
          {list.dialogs.length ? (
            list.dialogs.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                style={styles.card}
                onPress={() => open(item)}
              >
                <Feather
                  name={mode === "chat" ? "message-square" : "terminal"}
                  color={colors.accent}
                  size={20}
                />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={ui.title}>
                    {item.title || (isTasks ? t("cloudUntitledTask") : t("cloudUntitledChat"))}
                  </Text>
                  <Text style={ui.muted}>
                    {item.turnCount} {t("turns")} {new Date(item.updated).toLocaleDateString()}
                  </Text>
                </View>
                <Feather name="chevron-right" color={colors.muted} size={17} />
              </Pressable>
            ))
          ) : (
            <Text style={ui.muted}>{isTasks ? t("cloudTasksEmpty") : t("cloudChatsEmpty")}</Text>
          )}
          <Button
            title={list.model ? t("cloudModelPrefix") + " " + list.model : t("connectAModel")}
            onPress={() => setConfigure(true)}
          />
        </>
      )}
      {chatEnabled && !list && !error && <ActivityIndicator color={colors.text} />}
      {!!(error || accountError) && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error || accountError}
        </Text>
      )}
      <View style={styles.row}>
        <Button title={t("backToComputers")} onPress={onBack} />
        <Button title={t("accountSettings")} onPress={onSettings} disabled={busy} />
      </View>
    </ScrollView>,
  );
}

function Projects({
  api,
  session,
  onBack,
}: {
  api: AccountWebClient;
  session: AccountWebSession;
  onBack: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [snapshot, setSnapshot] = useState<ProjectSnapshot>();
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const op = new AbortController();
    setError("");
    setSnapshot(undefined);
    void listCloudProjects(api, session, op.signal)
      .then((value) => {
        if (!op.signal.aborted) setSnapshot(value);
      })
      .catch((e) => {
        if (!op.signal.aborted) setError(problem(e));
      });
    return () => op.abort();
  }, [api, session, revision]);
  const status = {
    stopped: t("stopped"),
    starting: t("starting"),
    running: t("running"),
    stopping: t("stopping"),
    error: t("error"),
  };
  return withEdgeBack(
    onBack,
    <ScrollView contentContainerStyle={styles.page}>
      <View style={styles.heading}>
        <Button title={t("backToList")} onPress={onBack} />
        <Text style={[ui.title, { flex: 1 }]}>{t("cloudProject")}</Text>
        <Button title={t("refresh")} onPress={() => refresh((n) => n + 1)} />
      </View>
      {snapshot?.projects.map((project) => (
        <View key={project.id} style={styles.card}>
          <Feather name="folder" color={colors.muted} size={20} />
          <View style={{ flex: 1 }}>
            <Text style={ui.title}>{project.name}</Text>
            <Text style={ui.muted}>{status[project.status]}</Text>
          </View>
        </View>
      ))}
      {snapshot?.available && !snapshot.projects.length && (
        <Text style={ui.muted}>{t("noCloudProjects")}</Text>
      )}
      {snapshot && !snapshot.available && (
        <Text style={ui.muted}>{snapshot.error || t("projectEnvironmentUnavailable")}</Text>
      )}
      {!snapshot && !error && <ActivityIndicator color={colors.text} />}
      {!!error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
    </ScrollView>,
  );
}

function Conversation({
  api,
  mode,
  item,
  drafts,
  attempts,
  model,
  onBack,
  onSaved,
}: {
  api: AccountWebClient;
  mode: CloudMode;
  item: Selection;
  drafts: Map<string, string>;
  attempts: Map<string, PendingTurn>;
  model?: string | null;
  onBack: () => void;
  onSaved: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [turns, setTurns] = useState<CloudTurn[]>();
  const [draft, setDraft] = useState(drafts.get(item.id) ?? "");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [revision, refresh] = useState(0);
  const saved = useRef(item.saved);
  const active = useRef<AbortController | null>(null);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => {
    const op = new AbortController();
    setError("");
    setTurns(undefined);
    if (saved.current)
      void cloudTurns(api, mode, item.id, op.signal)
        .then((rows) => {
          if (op.signal.aborted) return;
          const pending = attempts.get(item.id);
          if (pending && rows.some((row) => row.id === pending.turnId)) {
            attempts.delete(item.id);
            if (drafts.get(item.id) === pending.text) {
              drafts.delete(item.id);
              setDraft("");
            }
          }
          setTurns(rows);
        })
        .catch((e) => {
          if (!op.signal.aborted) setError(problem(e));
        });
    else setTurns([]);
    return () => {
      op.abort();
      active.current?.abort();
    };
  }, [api, mode, item.id, revision, attempts, drafts]);
  const canSend = !!turns && !!draft.trim() && !!model && !sending;
  async function send() {
    if (!draft.trim() || !turns || active.current || !model) return;
    const op = new AbortController();
    active.current = op;
    const prev = attempts.get(item.id);
    const message =
      prev && prev.text === draft && prev.after === turns.length
        ? prev
        : { turnId: randomUUID(), after: turns.length, text: draft };
    attempts.set(item.id, message);
    setSending(true);
    setError("");
    try {
      const result = await cloudTurns(api, mode, item.id, op.signal, message);
      if (op.signal.aborted) return;
      saved.current = true;
      onSaved();
      setTurns(result);
      attempts.delete(item.id);
      setDraft("");
      drafts.delete(item.id);
    } catch (e) {
      if (!op.signal.aborted) setError(problem(e));
    } finally {
      if (!op.signal.aborted) setSending(false);
      active.current = null;
    }
  }
  return withEdgeBack(
    sending ? undefined : onBack,
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.flexPage}
    >
      <View style={styles.heading}>
        <Button title={t("backToList")} disabled={sending} onPress={onBack} />
        <Text style={[ui.title, { flex: 1 }]} numberOfLines={2}>
          {item.title}
        </Text>
      </View>
      <ScrollView
        ref={scroll}
        onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ gap: 12, paddingVertical: 14 }}
      >
        {turns?.map((turn) => (
          <View key={turn.id} style={{ gap: 8 }}>
            <Text selectable style={[ui.text, styles.bubble]}>
              {turn.prompt}
            </Text>
            <Brand compact />
            <MarkdownBody text={turn.reply} done />
            {turn.sandboxUsed && <Text style={ui.muted}>{t("codeSandboxUsed")}</Text>}
          </View>
        ))}
        {!turns && !error && <ActivityIndicator color={colors.text} />}
        {!!error && (
          <>
            <Text accessibilityRole="alert" style={styles.error}>
              {error}
            </Text>
            {saved.current && (
              <Button title={t("refreshHistory")} onPress={() => refresh((n) => n + 1)} />
            )}
          </>
        )}
      </ScrollView>
      {!model && <Text style={ui.muted}>{t("connectModelFirst")}</Text>}
      <View style={ui.composer}>
        <TextInput
          accessibilityLabel={t("cloudMessage")}
          placeholder={mode === "tasks" ? t("describeYourCloudTask") : t("messageTheCloud")}
          placeholderTextColor={colors.muted}
          multiline
          editable={!sending}
          style={[ui.messageInput, { marginLeft: 10 }, !draft && { height: 44 }]}
          value={draft}
          onChangeText={(text) => {
            setDraft(text);
            drafts.set(item.id, text);
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={sending ? t("waitingForTheServer") : t("send")}
          accessibilityState={{ disabled: !canSend, busy: sending }}
          onPress={() => void send()}
          disabled={!canSend}
          style={[ui.send, !canSend && { backgroundColor: colors.panelAlt }]}
        >
          {sending ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Feather name="arrow-up" size={20} color={canSend ? colors.accentText : colors.muted} />
          )}
        </Pressable>
      </View>
    </KeyboardAvoidingView>,
  );
}

function CloudModel({
  api,
  onBack,
  onSaved,
}: {
  api: AccountWebClient;
  onBack: () => void;
  onSaved: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [provider, setProvider] = useState("openai");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const op = useRef<AbortController | null>(null);
  useEffect(() => () => op.current?.abort(), []);
  async function save() {
    if (op.current || !model.trim() || !key.trim()) return;
    const request = new AbortController();
    op.current = request;
    setBusy(true);
    setError("");
    try {
      await api.request(
        "/chat/model",
        "PUT",
        { provider, model: model.trim(), key: key.trim() },
        request.signal,
      );
      if (!request.signal.aborted) {
        setKey("");
        onSaved();
      }
    } catch (e) {
      if (!request.signal.aborted) setError(problem(e));
    } finally {
      op.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }
  return withEdgeBack(
    busy ? undefined : onBack,
    <ScrollView
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={styles.page}
    >
      <View style={styles.heading}>
        <Button title={t("backToList")} onPress={onBack} disabled={busy} />
        <Text accessibilityRole="header" style={ui.title}>
          {t("connectACloudModel")}
        </Text>
      </View>
      <Text style={ui.muted}>{t("cloudProviderHint")}</Text>
      <View style={styles.row}>
        {["openai", "deepseek", "openrouter"].map((name) => (
          <Button
            key={name}
            title={name}
            primary={provider === name}
            onPress={() => setProvider(name)}
          />
        ))}
      </View>
      <TextInput
        accessibilityLabel={t("modelName")}
        placeholder={t("modelName")}
        placeholderTextColor={colors.muted}
        style={ui.input}
        value={model}
        onChangeText={setModel}
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={101}
      />
      <TextInput
        accessibilityLabel="API Key"
        placeholder="API Key"
        placeholderTextColor={colors.muted}
        style={ui.input}
        value={key}
        onChangeText={setKey}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={403}
      />
      {!!error && <Text style={styles.error}>{error}</Text>}
      <Button
        primary
        title={busy ? t("saving") : t("saveModel")}
        disabled={busy || !model.trim() || !key.trim()}
        onPress={() => void save()}
      />
    </ScrollView>,
  );
}
const styles = StyleSheet.create({
  page: { width: "100%", maxWidth: 720, alignSelf: "center", padding: 20, gap: 16 },
  flexPage: { width: "100%", maxWidth: 720, alignSelf: "center", flex: 1, padding: 14, gap: 8 },
  heading: { flexDirection: "row", alignItems: "center", gap: 12 },
  title: { fontSize: 25, fontWeight: "700", color: colors.text },
  row: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  label: { fontSize: 14, fontWeight: "600", color: colors.muted, marginTop: 8 },
  segment: { ...ui.row, padding: 4, backgroundColor: colors.panel, borderRadius: 16 },
  tab: { flex: 1, minHeight: 44, justifyContent: "center", alignItems: "center", borderRadius: 12 },
  refresh: { padding: 13, backgroundColor: "#12132eaa", borderRadius: 22 },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    borderRadius: 14,
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "88%",
    backgroundColor: colors.userBubble,
    padding: 12,
    borderRadius: 14,
  },
  error: { color: colors.err },
});
