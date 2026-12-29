import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  Text,
  View,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  ActivityIndicator,
} from "react-native";
import type { TerminalControls } from "@codeshell/account-ui/RemoteTerminal";
import Feather from "@expo/vector-icons/Feather";
import { colors, ui } from "./theme";
import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import type {
  RemoteTerminalChannel,
  TerminalClientEvent,
} from "@codeshell/web/hooks/remoteTerminalChannel";
import TerminalSurface, { type TerminalSurfaceHandle } from "./TerminalSurface";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import { usePhoneLanguage } from "./phone-language";
import { projectForCwd } from "@codeshell/web/lib/format";

/** Match the most specific mounted root, including projects nested inside another. */
export function terminalInProject(
  cwd: string,
  project: MobileProjectMeta | undefined,
  projects: MobileProjectMeta[],
) {
  const owner = projectForCwd(cwd, projects);
  return project?.id ? owner?.id === project.id : owner?.path === project?.path;
}

/** Terminal-only phone strings: [中文, English], picked by the phone's UI language. */
const TEXT = {
  wrongProject: ["终端不属于当前项目。", "This terminal belongs to a different project."],
  disconnected: ["连接已断开，请重连后再试。", "Disconnected. Reconnect and try again."],
  panelStart: [
    "在当前项目新建终端后，可以填入以下命令。按回车才会执行。",
    "Open a new project terminal to insert this command. Press Return to run it.",
  ],
  panelEnter: [
    "核对终端中的命令，按回车后选择面板。",
    "Review the command and press Return to choose a panel.",
  ],
  panelFill: ["填入命令", "Insert command"],
  choose: ["选择终端", "Choose terminal"],
  create: ["新建", "New"],
  createLabel: ["新建终端", "New terminal"],
  kill: ["结束", "End"],
  killTitle: ["结束终端？", "End terminal?"],
  killBody: ["{title} 在电脑上也会关闭。", "{title} also closes on your computer."],
  cancel: ["取消", "Cancel"],
  remote: ["远程创建", "Opened remotely"],
  desktop: ["桌面创建", "Opened on desktop"],
  empty: ["当前没有运行中的终端", "No running terminals"],
  disabled: [
    "请在电脑「设置 → 手机遥控」中开启「允许远程终端」。",
    "Turn on “Allow remote terminal” in Settings → Mobile remote on your computer.",
  ],
  offline: [
    "与电脑的连接已断开，重连后会重新接入终端。",
    "Disconnected from your computer. The terminal reattaches after reconnecting.",
  ],
  stateOffline: ["已断开", "Disconnected"],
  stateConnecting: ["连接中…", "Connecting…"],
  stateEnded: ["已结束", "Ended"],
  stateRunning: ["运行中", "Running"],
  stateOff: ["未开启", "Off"],
  missingId: [
    "电脑没有提供项目标识，无法在此项目新建终端。",
    "The computer did not provide a project ID. Cannot create a terminal here.",
  ],
  stateIdle: ["未连接", "Not attached"],
} as const;
type TextKey = keyof typeof TEXT;

/** What the header says about the terminal: one word, derived only from existing state. */
export function terminalStatus(
  online: boolean,
  controls: TerminalControls | undefined,
): "offline" | "connecting" | "off" | "ended" | "running" | "idle" {
  if (!online) return "offline";
  if (!controls || controls.opening) return "connecting";
  if (controls.enabled === false) return "off";
  if (controls.ended) return "ended";
  return controls.selected ? "running" : "idle";
}
const STATUS_TEXT = {
  offline: "stateOffline",
  connecting: "stateConnecting",
  off: "stateOff",
  ended: "stateEnded",
  running: "stateRunning",
  idle: "stateIdle",
} as const satisfies Record<ReturnType<typeof terminalStatus>, TextKey>;

const panelCommand = "code-shell panel console";

export function NativeTerminal({
  panelCli = false,
  channel,
  project,
  projects = project ? [project] : [],
  online,
}: {
  panelCli?: boolean;
  channel: RemoteTerminalChannel;
  project?: MobileProjectMeta;
  projects?: MobileProjectMeta[];
  online: boolean;
}) {
  const { language } = usePhoneLanguage();
  const t = (key: TextKey, args?: Record<string, string>) =>
    TEXT[key][language === "en" ? 1 : 0].replace(/\{(\w+)\}/g, (all, name: string) =>
      args && name in args ? args[name] : all,
    );
  const translate = useRef(t);
  translate.current = t;
  const surface = useRef<TerminalSurfaceHandle>(null);
  const [inventory, showList] = useState(false);
  const [controls, setControls] = useState<TerminalControls>();
  const latest = useRef(controls);
  latest.current = controls;
  const onControls = useCallback(async (state: TerminalControls) => {
    if (live.current) setControls(state);
  }, []);
  const current = controls?.terminals.find((t) => t.id === controls.selected);
  const canOpen = !!(online && controls?.enabled && !controls.opening);
  const canCreate = canOpen && ((!project && !panelCli) || !!project?.id);
  const status = terminalStatus(online, controls);
  const title = current?.title ?? (controls?.ended ? t("stateEnded") : t("choose"));
  const empty = status === "idle" && !controls?.terminals.length && canCreate;
  const create = () => {
    if (!canCreate) return;
    showList(false);
    surface.current?.create?.();
  };
  const stop = () => {
    if (!current) return;
    const id = current.id,
      epoch = authorization.current;
    Alert.alert(t("killTitle"), t("killBody", { title: current.title }), [
      { text: t("cancel"), style: "cancel" },
      {
        text: t("kill"),
        style: "destructive",
        onPress: () => {
          if (
            live.current &&
            channel.online &&
            authorization.current === epoch &&
            latest.current?.enabled &&
            !latest.current.opening &&
            !latest.current.ended &&
            latest.current.selected === id
          )
            channel.send({ type: "terminal.kill", terminalId: id });
        },
      },
    ]);
  };
  // A shortcut may only type once into a new project shell created here.
  // Opening the tool, attaching to a terminal and reconnecting never send input.
  const fresh = useRef<{ requestId: string; terminalId?: string } | null>(null);
  const [freshId, setFreshId] = useState<string>();
  const clearShortcut = useCallback(() => {
    if (!fresh.current) return;
    fresh.current = null;
    setFreshId(undefined);
  }, []);
  const generation = useRef(0);
  const authorization = useRef(0);
  const [socketGeneration, setSocketGeneration] = useState(0);
  const live = useRef(false);
  const attached = useRef(new Set<string>());
  const requests = useRef(new Set<string>());
  const scope = useRef({ project, projects });
  scope.current = { project, projects };
  useLayoutEffect(() => {
    live.current = true;
    const off = channel.subscribe((event) => {
      const { project, projects } = scope.current;
      if (
        (event.type === "terminal.list.ok" && !event.enabled) ||
        (event.type === "terminal.error" && event.code === "disabled")
      ) {
        // Re-enabling can leave the very same Desktop PTY running on the same socket.
        authorization.current++;
        clearShortcut();
        attached.current.clear();
        requests.current.clear();
      }
      if (event.type === "terminal.list.ok") {
        const terminals = event.terminals.filter(
          (item) =>
            // The normal terminal auto-attaches the latest shell. The launcher
            // must never open an unrelated terminal when the sheet appears.
            (!panelCli || attached.current.has(item.id)) &&
            terminalInProject(item.cwd, project, projects),
        );
        surface.current?.receive?.(JSON.stringify({ ...event, terminals }));
        return;
      }
      if (event.type === "terminal.opened") {
        if (!requests.current.delete(event.requestId)) return;
        if (!terminalInProject(event.terminal.cwd, project, projects)) {
          if (fresh.current?.requestId === event.requestId) clearShortcut();
          channel.send({ type: "terminal.detach", terminalId: event.terminal.id });
          surface.current?.receive?.(
            JSON.stringify({
              type: "terminal.error",
              requestId: event.requestId,
              code: "not_found",
              message: translate.current("wrongProject"),
            }),
          );
          return;
        }
        attached.current.add(event.terminal.id);
        if (
          fresh.current?.requestId === event.requestId &&
          event.terminal.origin === "remote" &&
          event.terminal.cwd === project?.path
        ) {
          fresh.current.terminalId = event.terminal.id;
          setFreshId(event.terminal.id);
        }
      }
      if (event.type === "terminal.error" && event.requestId) {
        if (fresh.current?.requestId === event.requestId) clearShortcut();
        requests.current.delete(event.requestId);
      }
      if (event.type === "terminal.exit") {
        if (fresh.current?.terminalId === event.terminalId) clearShortcut();
        attached.current.delete(event.terminalId);
        // An alert can still be visible while the DOM surface processes the exit.
        if (event.terminalId === latest.current?.selected) authorization.current++;
      }
      surface.current?.receive?.(JSON.stringify(event));
    });
    const reconnect = channel.onReconnect(() => {
      clearShortcut();
      authorization.current++;
      requests.current.clear();
      attached.current.clear();
      setSocketGeneration(++generation.current);
    });
    return () => {
      live.current = false;
      reconnect();
      off();
      for (const id of attached.current) channel.send({ type: "terminal.detach", terminalId: id });
      attached.current.clear();
      // An open may already be in flight when the sheet closes. Release its viewer on acknowledgement.
      const pending = new Set(requests.current);
      if (pending.size) {
        const unsubscribe = channel.subscribe((event) => {
          if (event.type === "terminal.opened" && pending.delete(event.requestId)) {
            channel.send({ type: "terminal.detach", terminalId: event.terminal.id });
          } else if (event.type === "terminal.error" && event.requestId)
            pending.delete(event.requestId);
          if (!pending.size) {
            clearTimeout(timer);
            unsubscribe();
          }
        });
        const timer = setTimeout(unsubscribe, 15000);
      }
      requests.current.clear();
    };
  }, [channel, panelCli, clearShortcut]);
  const send = useCallback(
    async (event: TerminalClientEvent, revision: number) => {
      if (
        !live.current ||
        revision !== generation.current ||
        !channel.online ||
        !event.type.startsWith("terminal.")
      )
        return;
      if (event.type === "terminal.open") {
        clearShortcut();
        if (
          panelCli &&
          event.projectId &&
          event.projectId === scope.current.project?.id &&
          !event.terminalId
        )
          fresh.current = { requestId: event.requestId };
        requests.current.add(event.requestId);
      }
      if (event.type === "terminal.detach" || (event.type === "terminal.input" && !event.reply))
        clearShortcut();
      if (event.type === "terminal.detach") attached.current.delete(event.terminalId);
      if (!channel.send(event) && event.type === "terminal.open") {
        clearShortcut();
        requests.current.delete(event.requestId);
        surface.current?.receive?.(
          JSON.stringify({
            type: "terminal.error",
            requestId: event.requestId,
            code: "failed",
            message: translate.current("disconnected"),
          }),
        );
      }
    },
    [channel, panelCli, clearShortcut],
  );
  const insert = () => {
    const id = fresh.current?.terminalId;
    const state = latest.current;
    if (
      !panelCli ||
      !project?.id ||
      current?.cwd !== scope.current.project?.path ||
      !live.current ||
      !channel.online ||
      !online ||
      !state?.enabled ||
      state.opening ||
      state.ended ||
      !id ||
      !attached.current.has(id) ||
      id !== freshId ||
      id !== state.selected
    )
      return;
    clearShortcut();
    // Intentionally no Return: the operator checks the prompt and executes it.
    channel.send({ type: "terminal.input", terminalId: id, data: panelCommand });
  };
  return (
    // Window-coordinate keyboard avoidance: the sheet header above this view is accounted for,
    // so the web view (and its key bar) ends at the keyboard's top edge, never under it.
    <KeyboardAvoidingBox style={{ flex: 1 }}>
      <View
        style={{
          flexDirection: "row",
          paddingHorizontal: 10,
          paddingVertical: 6,
          gap: 8,
          alignItems: "center",
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t("choose")}: ${title}, ${t(STATUS_TEXT[status])}`}
          accessibilityState={{ expanded: inventory, disabled: !canOpen }}
          disabled={!canOpen}
          style={[
            ui.ghostButton,
            { flex: 1, flexDirection: "row", gap: 8, alignItems: "center", paddingVertical: 4 },
          ]}
          onPress={() => {
            showList(!inventory);
            channel.send({ type: "terminal.list" });
          }}
        >
          <Feather name="terminal" size={16} color={colors.text} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[ui.text, { fontWeight: "600", lineHeight: 19 }]} numberOfLines={1}>
              {title}
            </Text>
            <Text style={[ui.muted, { fontSize: 12 }]} numberOfLines={1}>
              {project?.name ? `${project.name} · ` : ""}
              <Text
                style={
                  status === "running"
                    ? { color: colors.accent }
                    : status === "offline" || status === "ended"
                      ? { color: colors.text }
                      : undefined
                }
              >
                {t(STATUS_TEXT[status])}
              </Text>
            </Text>
          </View>
          <Feather
            name={inventory ? "chevron-up" : "chevron-down"}
            size={15}
            color={colors.muted}
          />
        </Pressable>
        {!empty && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("createLabel")}
            disabled={!canCreate}
            style={[ui.ghostButton, !canCreate && { opacity: 0.5 }]}
            onPress={create}
          >
            <Text style={ui.text}>{t("create")}</Text>
          </Pressable>
        )}
        {current && !controls?.ended && (
          <Pressable
            disabled={!canOpen}
            accessibilityRole="button"
            style={[ui.ghostButton, !canOpen && { opacity: 0.5 }]}
            onPress={stop}
          >
            <Text style={ui.text}>{t("kill")}</Text>
          </Pressable>
        )}
      </View>
      {panelCli &&
        canCreate &&
        !empty &&
        (!controls?.selected || controls.ended || freshId === controls.selected) && (
          <View
            style={[
              ui.row,
              {
                marginHorizontal: 10,
                padding: 12,
                gap: 8,
                borderRadius: 12,
                backgroundColor: colors.userBubble,
              },
            ]}
          >
            <View style={{ flex: 1, gap: 4 }}>
              <Text selectable style={[ui.text, { fontWeight: "600" }]}>
                {panelCommand}
              </Text>
              <Text style={ui.muted}>{t(freshId ? "panelEnter" : "panelStart")}</Text>
            </View>
            {freshId && freshId === controls?.selected && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("panelFill")}
                style={ui.button}
                onPress={insert}
              >
                <Text style={ui.buttonText}>{t("panelFill")}</Text>
              </Pressable>
            )}
          </View>
        )}
      {canOpen && !canCreate && (
        <Text style={[ui.muted, { paddingHorizontal: 12 }]}>{t("missingId")}</Text>
      )}
      {inventory && online && (
        <ScrollView
          style={{ maxHeight: 188, flexGrow: 0 }}
          contentContainerStyle={{ paddingHorizontal: 12, gap: 4 }}
        >
          {controls?.terminals.length ? (
            controls.terminals.map((item) => (
              <Pressable
                key={item.id}
                style={{ paddingVertical: 9 }}
                accessibilityRole="button"
                accessibilityState={{ selected: item.id === controls.selected, disabled: !canOpen }}
                disabled={!canOpen}
                onPress={() => {
                  showList(false);
                  // Choosing the current terminal again only closes the list.
                  if (item.id !== controls.selected) surface.current?.open?.(item.id);
                }}
              >
                <Text
                  style={[ui.text, item.id === controls.selected && { color: colors.accent }]}
                  numberOfLines={1}
                >
                  {item.title}
                </Text>
                <Text style={ui.muted} numberOfLines={1}>
                  {t(item.origin === "remote" ? "remote" : "desktop")} · {item.pid}
                </Text>
              </Pressable>
            ))
          ) : (
            <Text style={ui.muted}>{t("empty")}</Text>
          )}
        </ScrollView>
      )}
      {online && (controls?.enabled === false || controls?.message) && (
        <Text style={[ui.muted, { paddingHorizontal: 12 }]}>
          {controls.enabled === false ? t("disabled") : controls.message}
        </Text>
      )}
      {!online && (
        <Text style={[ui.muted, { padding: 12 }]} accessibilityRole="alert">
          {t("offline")}
        </Text>
      )}
      <View style={{ flex: 1 }} pointerEvents={online ? "auto" : "none"}>
        <TerminalSurface
          ref={surface}
          online={online}
          generation={socketGeneration}
          project={project}
          send={send}
          onControls={onControls}
          language={language}
          dom={{
            useExpoDOMWebView: false,
            style: { flex: 1, backgroundColor: colors.bg },
            scrollEnabled: false,
          }}
        />
        {!controls?.selected && online && !controls?.ended && (
          <ScrollView
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }]}
            contentContainerStyle={{
              flexGrow: 1,
              alignItems: "center",
              justifyContent: "center",
              gap: 14,
              padding: 22,
            }}
          >
            {status === "connecting" ? (
              <ActivityIndicator color={colors.accent} />
            ) : (
              <Feather name="terminal" size={31} color={colors.muted} />
            )}
            {empty ? (
              <>
                <Text style={ui.title}>{panelCli ? "Panel CLI" : t("empty")}</Text>
                {panelCli && (
                  <>
                    <Text style={[ui.muted, { textAlign: "center" }]}>{t("panelStart")}</Text>
                    <Text selectable style={[ui.text, { fontWeight: "600" }]}>
                      {panelCommand}
                    </Text>
                  </>
                )}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("createLabel")}
                  style={ui.button}
                  onPress={create}
                >
                  <Text style={ui.buttonText}>{t("createLabel")}</Text>
                </Pressable>
              </>
            ) : (
              <Text style={ui.muted}>
                {status === "idle" ? t("choose") : t(STATUS_TEXT[status])}
              </Text>
            )}
          </ScrollView>
        )}
      </View>
    </KeyboardAvoidingBox>
  );
}
