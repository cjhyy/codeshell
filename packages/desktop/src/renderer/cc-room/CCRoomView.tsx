import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { CCConversationView } from "./CCConversationView";
import { QuotaPanel } from "./QuotaPanel";
import type { OpenCliSessionRequest, RoomCliKind } from "./types";
import { useToast } from "../ui/ToastProvider";
import { useT } from "../i18n/I18nProvider";
import { DriveAgentTaskView } from "./DriveAgentTaskView";

/**
 * CC Room — lists this project's external coding-agent CLI sessions for the
 * selected CLI (Claude Code or Codex). Gated on CLI availability: if the chosen
 * CLI isn't on PATH we render a muted install prompt with a re-detect button.
 *
 * Both CLIs drive the SAME RoomManager (kind="claude-code"|"codex"); the room
 * renders through the CLI-blind CCConversationView. Only discovery + probe
 * differ per CLI, dispatched on `cliKind` below.
 *
 * Thin client: talks only to `window.codeshell.ccRoom.*`. The interfaces below
 * mirror the core types (CCAvailability / DiscoveredSession) the preload returns
 * — we can't import core in the renderer, so we declare the shapes locally.
 *
 * Scheduled tasks are NOT shown here: scheduling is generic (CronCreate), so
 * cron jobs — including ones that drive these CLIs — live in the Automation
 * view, not in a CLI-specific task list.
 */
type CliKind = RoomCliKind;
const CLI_LABEL: Record<CliKind, string> = { "claude-code": "Claude Code", codex: "Codex" };
const CLI_COMMAND: Record<CliKind, string> = { "claude-code": "claude", codex: "codex" };
const CLI_KINDS: CliKind[] = ["claude-code", "codex"];

interface DiscoveredSession {
  sessionId: string;
  cwd?: string;
  firstMessage: string;
  lastModified: number;
  lastMessageAt?: number;
  messageCount?: number;
}

interface Availability {
  available: boolean;
  command?: string;
  version?: string;
  reason?: "not-found" | "not-executable";
}

type CCRoomViewProps = {
  cwd: string | null;
  active?: boolean;
  openRequest?: OpenCliSessionRequest;
  onOpenRequestConsumed?: (nonce: number) => void;
  /** Leave a DriveAgent task page for this tab's ordinary session list. */
  onShowSessionList?: () => void;
};

export function CCRoomView(props: CCRoomViewProps) {
  const { openRequest, active = true, onOpenRequestConsumed, onShowSessionList } = props;
  // The list opened from a task page starts on that task's CLI.
  const [listKind, setListKind] = useState<CliKind>("claude-code");
  if (openRequest?.jobId && openRequest.sourceSessionId) {
    return (
      <DriveAgentTaskView
        key={`${openRequest.sourceSessionId}:${openRequest.jobId}`}
        request={openRequest as OpenCliSessionRequest & { jobId: string; sourceSessionId: string }}
        active={active}
        onOpenRequestConsumed={onOpenRequestConsumed}
        onShowSessionList={
          onShowSessionList &&
          ((cliKind) => {
            setListKind(cliKind);
            onShowSessionList();
          })
        }
      />
    );
  }
  return <CliRoomBrowser {...props} initialCliKind={listKind} />;
}

function CliRoomBrowser({
  cwd,
  active = true,
  openRequest,
  onOpenRequestConsumed,
  initialCliKind = "claude-code",
}: CCRoomViewProps & { initialCliKind?: CliKind }) {
  const { t } = useT();
  const toast = useToast();
  const tRef = useRef(t);
  const toastRef = useRef(toast);
  const consumeRef = useRef(onOpenRequestConsumed);
  tRef.current = t;
  toastRef.current = toast;
  consumeRef.current = onOpenRequestConsumed;
  const [cliKind, setCliKind] = useState<CliKind>(initialCliKind);
  const cliKindRef = useRef<CliKind>(cliKind);
  const cwdRef = useRef(cwd);
  cliKindRef.current = cliKind;
  cwdRef.current = cwd;
  const [probeResult, setProbeResult] = useState<{
    cliKind: CliKind;
    availability: Availability;
  } | null>(null);
  // A CLI switch renders before its probe effect clears the previous result.
  // Keep the result tied to its CLI so that render cannot list the new CLI's
  // sessions using the previous CLI's availability.
  const avail = probeResult?.cliKind === cliKind ? probeResult.availability : null;
  const [sessions, setSessions] = useState<DiscoveredSession[]>([]);
  // Total session count (unbounded) vs the bounded default we show. Expansion
  // is committed only after the full list arrives, so a failed read is retryable.
  // Discovery/list consolidation remains a follow-up (TODO room-list convergence).
  const [total, setTotal] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
  const [conv, setConv] = useState<{
    roomId: string;
    sessionId: string;
    mode: string;
    modelKey?: string | null;
    cwd: string;
    cliKind: CliKind;
    status: "observing" | "running";
  } | null>(null);
  const [picking, setPicking] = useState<{ sessionId: string; cwd: string } | null>(null);
  const [opening, setOpening] = useState(false);
  const openingRequestRef = useRef<object | null>(null);
  const lastOpenRequestNonceRef = useRef(-1);
  const pendingOpenRequestRef = useRef<OpenCliSessionRequest | null>(null);
  const probeSequenceRef = useRef(0);
  const probeForceRef = useRef(false);
  const [probeRevision, setProbeRevision] = useState(0);
  const listSequenceRef = useRef(0);

  const dismissPicker = useCallback(() => {
    openingRequestRef.current = null;
    setOpening(false);
    setPicking(null);
  }, []);

  // Another view (a paired phone, another window) may restart this room under
  // a different mode. Show the mode Main reports, not the one we opened with.
  useEffect(
    () =>
      window.codeshell.ccRoom.onRoomState?.((room) =>
        setConv((current) =>
          current?.roomId === room.id &&
          (current.mode !== room.permissionMode || current.modelKey !== room.modelKey)
            ? { ...current, mode: room.permissionMode, modelKey: room.modelKey }
            : current,
        ),
      ),
    [],
  );

  useEffect(() => {
    setSessions([]);
    setTotal(0);
    setExpanded(false);
    setLastRefreshedAt(null);
    setListError(null);
    setRefreshing(false);
    dismissPicker();
    return () => {
      listSequenceRef.current += 1;
      openingRequestRef.current = null;
    };
  }, [cwd, cliKind, dismissPicker]);

  const probeFor = useCallback(
    (kind: CliKind, force = false) =>
      kind === "codex"
        ? window.codeshell.ccRoom.codexProbe(force)
        : window.codeshell.ccRoom.probe(force),
    [],
  );

  useEffect(() => {
    const isFreshRequest =
      !!openRequest &&
      !openRequest.consumed &&
      lastOpenRequestNonceRef.current !== openRequest.nonce;
    if (isFreshRequest) {
      lastOpenRequestNonceRef.current = openRequest.nonce;
      pendingOpenRequestRef.current = openRequest;
      consumeRef.current?.(openRequest.nonce);
      dismissPicker();
      if (cliKind !== openRequest.cliKind) {
        setProbeResult(null);
        setCliKind(openRequest.cliKind);
        return;
      }
    }

    const linkedRequest =
      pendingOpenRequestRef.current?.cliKind === cliKind ? pendingOpenRequestRef.current : null;
    const sequence = probeSequenceRef.current + 1;
    probeSequenceRef.current = sequence;
    let cancelled = false;
    setProbeResult(null);
    setSessions([]);
    setTotal(0);
    setExpanded(false);
    setLastRefreshedAt(null);
    setListError(null);
    setRefreshing(false);
    listSequenceRef.current += 1;

    // A Pet/DriveAgent deep-link is a disk-only observe action. Do not run the
    // normal availability probe here: production probes execute
    // `claude/codex --version`, which would violate navigation's zero-process-
    // spawn contract before the user explicitly chooses takeover.
    if (linkedRequest?.externalSessionId) {
      const externalSessionId = linkedRequest.externalSessionId;
      void window.codeshell.ccRoom
        .openLinkedSession(externalSessionId, linkedRequest.cwd, linkedRequest.cliKind)
        .then((linked) => {
          if (
            cancelled ||
            probeSequenceRef.current !== sequence ||
            pendingOpenRequestRef.current?.nonce !== linkedRequest.nonce
          ) {
            return;
          }
          pendingOpenRequestRef.current = null;
          setConv({
            roomId: linked.roomId,
            sessionId: externalSessionId,
            mode: linked.mode,
            cwd: linked.cwd,
            cliKind: linkedRequest.cliKind,
            status: linked.status,
          });
        })
        .catch((error) => {
          if (cancelled || probeSequenceRef.current !== sequence) return;
          if (pendingOpenRequestRef.current?.nonce === linkedRequest.nonce) {
            pendingOpenRequestRef.current = null;
          }
          setProbeResult({ cliKind, availability: { available: false } });
          toastRef.current({
            message: tRef.current("panels.room.openLinkedFailed", {
              error: error instanceof Error ? error.message : String(error),
            }),
            variant: "error",
          });
        });
      return () => {
        cancelled = true;
      };
    }

    const force = probeForceRef.current;
    probeForceRef.current = false;
    let probeResolved = false;
    void probeFor(cliKind, force)
      .then((availability) => {
        if (cancelled || probeSequenceRef.current !== sequence) return;
        probeResolved = true;
        setProbeResult({ cliKind, availability });
      })
      .catch((error) => {
        if (cancelled || probeSequenceRef.current !== sequence) return;
        if (!probeResolved) {
          setProbeResult({ cliKind, availability: { available: false } });
        }
        toastRef.current({
          message: tRef.current("panels.room.openLinkedFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
          variant: "error",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [cliKind, openRequest?.nonce, probeFor, probeRevision, dismissPicker]);

  const requestProbe = useCallback((force = false) => {
    probeForceRef.current = force;
    setProbeRevision((revision) => revision + 1);
  }, []);

  /** No mode: an existing session opens in the mode it already runs (or last ran) in. */
  const openWithMode = useCallback(
    async (
      mode: "default" | "acceptEdits" | "bypassPermissions" | undefined,
      target: { sessionId: string; cwd: string } | null = picking,
    ) => {
      if (!cwd || !target || openingRequestRef.current) return;
      const request = {};
      openingRequestRef.current = request;
      setOpening(true);
      try {
        const {
          roomId,
          status,
          permissionMode,
          modelKey,
          cwd: canonicalCwd,
        } = await window.codeshell.ccRoom.openSession(target.sessionId, target.cwd, mode, cliKind);
        if (openingRequestRef.current !== request) return;
        if (status === "missing") throw new Error(tRef.current("panels.room.sessionNotRunning"));
        setConv({
          roomId,
          sessionId: target.sessionId,
          // The mode Main actually started the CLI with, not just the request.
          mode: permissionMode ?? mode ?? "default",
          modelKey,
          cwd: canonicalCwd ?? target.cwd,
          cliKind,
          status: status === "observing" ? "observing" : "running",
        });
        setPicking(null);
      } catch (error) {
        if (openingRequestRef.current !== request) return;
        toastRef.current({
          message: `打开 ${CLI_LABEL[cliKind]} 会话失败：${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        });
      } finally {
        if (openingRequestRef.current === request) {
          openingRequestRef.current = null;
          setOpening(false);
        }
      }
    },
    [cwd, picking, cliKind],
  );

  const refresh = useCallback(
    (all = false) => {
      const sequence = listSequenceRef.current + 1;
      listSequenceRef.current = sequence;
      if (!cwd) {
        setSessions([]);
        setTotal(0);
        return;
      }
      const list =
        cliKind === "codex"
          ? window.codeshell.ccRoom.listCodexSessions(cwd, all)
          : window.codeshell.ccRoom.listSessions(cwd, all);
      setRefreshing(true);
      setListError(null);
      const requestKind = cliKind;
      const requestCwd = cwd;
      void list
        .then((res) => {
          if (
            listSequenceRef.current !== sequence ||
            requestKind !== cliKindRef.current ||
            requestCwd !== cwdRef.current
          ) {
            return;
          }
          setSessions(res.sessions);
          setTotal(res.total);
          setExpanded(all);
          setLastRefreshedAt(Date.now());
        })
        .catch((error) => {
          if (
            listSequenceRef.current !== sequence ||
            requestKind !== cliKindRef.current ||
            requestCwd !== cwdRef.current
          )
            return;
          setListError(
            `刷新 ${CLI_LABEL[requestKind]} 会话失败：${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          if (listSequenceRef.current === sequence) setRefreshing(false);
        });
    },
    [cwd, cliKind],
  );

  useEffect(() => {
    if (active && avail?.available) refresh();
  }, [active, avail?.available, refresh]);

  useEffect(() => {
    if (!active || !avail?.available || conv || refreshing) return;
    const refreshVisibleList = () => refresh(expanded);
    const timer = setInterval(refreshVisibleList, 10_000);
    window.addEventListener("focus", refreshVisibleList);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshVisibleList);
    };
  }, [active, avail?.available, conv, expanded, refresh, refreshing]);

  const label = CLI_LABEL[cliKind];

  const cliSwitch = (
    <div className="flex gap-1.5">
      {CLI_KINDS.map((k) => (
        <Button
          key={k}
          size="sm"
          variant={cliKind === k ? "default" : "outline"}
          onClick={() => {
            pendingOpenRequestRef.current = null;
            setCliKind(k);
          }}
        >
          {CLI_LABEL[k]}
        </Button>
      ))}
    </div>
  );

  // A successfully established conversation is authoritative. Availability
  // replies from any older probe must never cover it with a stale gate.
  if (conv) {
    return (
      <CCConversationView
        roomId={conv.roomId}
        cwd={conv.cwd}
        sessionId={conv.sessionId}
        mode={conv.mode}
        modelKey={conv.modelKey}
        onSettingsApplied={(settings) =>
          setConv((current) =>
            current?.roomId === conv.roomId
              ? { ...current, mode: settings.permissionMode, modelKey: settings.modelKey }
              : current,
          )
        }
        cliKind={conv.cliKind}
        cliLabel={CLI_LABEL[conv.cliKind]}
        active={active}
        observing={conv.status === "observing"}
        onTakeOver={async () => {
          try {
            const takenOver = await window.codeshell.ccRoom.takeOverLinkedSession(
              conv.roomId,
              conv.sessionId,
              conv.cwd,
              conv.cliKind,
            );
            setConv((current) =>
              current?.roomId === conv.roomId
                ? {
                    ...current,
                    status: "running",
                    mode: takenOver.mode,
                    cwd: takenOver.cwd,
                  }
                : current,
            );
          } catch (error) {
            toast({
              message: t("panels.room.takeOverFailed", {
                error: error instanceof Error ? error.message : String(error),
              }),
              variant: "error",
            });
            throw error;
          }
        }}
        onBack={() => {
          setConv(null);
          // The linked path deliberately skipped availability probing. Once
          // the user leaves that observer, re-enter the ordinary CC Room flow
          // so the list does not remain behind an unresolved availability gate.
          requestProbe();
        }}
      />
    );
  }

  // Loading (probe in flight).
  if (avail === null) {
    return (
      <div className="flex flex-col gap-3 p-4">
        {cliSwitch}
        <div className="text-sm text-muted-foreground">正在检测 {label} CLI…</div>
      </div>
    );
  }

  // Gated state — CLI not available.
  if (!avail.available) {
    return (
      <div className="flex flex-col gap-3 p-4">
        {cliSwitch}
        <div className="flex flex-col gap-2 text-muted-foreground">
          <p>未检测到 {label} CLI。</p>
          <p className="text-sm">
            请先安装{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">{CLI_COMMAND[cliKind]}</code>{" "}
            并确保它在 PATH 中。
          </p>
          <div>
            <Button variant="outline" size="sm" onClick={() => requestProbe(true)}>
              重新检测
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
      {cliSwitch}
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 truncate text-base font-semibold">
          {label} 会话
          {cwd && <span className="ml-1 font-normal text-muted-foreground">· {cwd}</span>}
        </h2>
        <div className="flex shrink-0 items-center gap-2">
          <QuotaPanel which={cliKind === "codex" ? "codex" : "claude"} />
          <Button
            variant="ghost"
            size="sm"
            disabled={!cwd || refreshing}
            aria-label="刷新会话"
            title="立即刷新会话"
            onClick={() => refresh(expanded)}
          >
            <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} />
          </Button>
          <Button
            size="sm"
            disabled={!cwd}
            title="新开 session"
            onClick={() => cwd && setPicking({ sessionId: "", cwd })}
          >
            新开 session
          </Button>
        </div>
      </div>

      <div className="-mt-2 text-xs text-muted-foreground">
        {!cwd
          ? "请先选择项目。"
          : lastRefreshedAt
            ? `每 10 秒自动刷新 · 更新于 ${new Date(lastRefreshedAt).toLocaleTimeString()}`
            : refreshing
              ? "正在读取会话…"
              : "尚未读取会话。"}
      </div>
      {listError && (
        <p role="alert" className="text-sm text-destructive">
          {listError}
        </p>
      )}

      {/* Sessions */}
      <section className="flex flex-col gap-2">
        {sessions.length === 0 && cwd && lastRefreshedAt !== null ? (
          <p className="text-sm text-muted-foreground">该项目下还没有 {label} 会话。</p>
        ) : (
          sessions.map((s) => (
            <Card
              key={s.sessionId}
              className="flex cursor-pointer items-center justify-between gap-3 p-3 hover:bg-accent"
              onClick={() =>
                void openWithMode(undefined, { sessionId: s.sessionId, cwd: s.cwd || cwd || "" })
              }
            >
              <div className="min-w-0">
                <div className="truncate font-medium">{s.firstMessage || "(无消息)"}</div>
                <div className="text-xs text-muted-foreground">
                  {s.messageCount !== undefined && <span>{s.messageCount} 条消息 · </span>}
                  {new Date(s.lastMessageAt ?? s.lastModified).toLocaleString()}
                </div>
                {s.cwd && s.cwd !== cwd && (
                  <div className="truncate text-xs text-muted-foreground" title={s.cwd}>
                    派出目录 · {s.cwd}
                  </div>
                )}
              </div>
              <code className="shrink-0 text-xs text-muted-foreground">
                {s.sessionId.slice(0, 8)}
              </code>
            </Card>
          ))
        )}
        {!expanded && total > sessions.length && (
          <Button
            variant="ghost"
            size="sm"
            disabled={refreshing}
            className="self-center text-muted-foreground"
            onClick={() => refresh(true)}
          >
            加载更多（还有 {total - sessions.length} 个更早的会话）
          </Button>
        )}
      </section>

      <Dialog open={picking !== null} onOpenChange={(o) => !o && dismissPicker()}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>选择权限模式</DialogTitle>
            <DialogDescription>
              {cliKind === "codex"
                ? "只读模式限制文件写入；工作区读写允许在项目中修改文件；完全访问会关闭沙箱，电脑可能要求再次批准。"
                : "逐次确认会询问工具权限；允许编辑会自动批准文件编辑；跳过确认会自动批准工具操作，电脑可能要求再次批准。"}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Button disabled={opening} onClick={() => void openWithMode("default")}>
              {cliKind === "codex" ? "只读" : "逐次确认"}
            </Button>
            <Button
              disabled={opening}
              variant="outline"
              onClick={() => void openWithMode("acceptEdits")}
            >
              {cliKind === "codex" ? "工作区读写" : "允许编辑"}
            </Button>
            <Button
              disabled={opening}
              variant="outline"
              onClick={() => void openWithMode("bypassPermissions")}
            >
              {cliKind === "codex" ? "完全访问" : "跳过确认"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
