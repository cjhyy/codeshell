import { approvalDetails, approvalText } from "@cjhyy/code-shell-session-client";
import {
  useEffect,
  useRef,
  useState,
  useCallback,
  useSyncExternalStore,
  type DragEvent,
} from "react";
import { FileText, ShieldAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleSelect } from "@/components/ui/simple-select";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";
import { CODESHELL_PATH_DND_MIME } from "../chat/attachments";
import {
  buildMessageWithLocalFilePaths,
  localFileBasename,
  normalizeLocalFilePaths,
  pathForRendererFile,
} from "../chat/localFilePaths";
import { SessionMessages } from "../messages/session/SessionMessages";
import { useWatchedSession } from "../app/useWatchedSession";
import { CcAskUserQuestions } from "./CcAskUserQuestions";
import { RoomQueue, useRoomQueue } from "./RoomQueue";
import { useCcRoomSettings } from "./useCcRoomSettings";
import type { MobilePermissionMode } from "../../shared/mobile-remote";

/**
 * CCConversationView — one resident Claude Code / Codex (external CLI) room.
 *
 * The room is the Session `room-<roomId>`: the room agent and the transcript
 * follower write its journal in the Host, and this view reads it through the
 * shared Session client like a quick chat, rendered by SessionMessages (tools
 * and child agents included). The renderer keeps only local state: drafts,
 * dropped file paths, pending approval cards and settings. Sends, takeover,
 * settings and approvals talk to `window.codeshell.ccRoom.*`.
 */
type ApprovalReq = import("../../shared/workbench-rooms").RoomApprovalForm & {
  roomId: string;
  turnId: string;
};

export function CCConversationView({
  roomId,
  cwd,
  sessionId,
  mode,
  modelKey,
  cliKind = "claude-code",
  cliLabel = "Claude Code",
  active = true,
  observing = false,
  hideHeader = false,
  latestRequest,
  observeHint,
  onTakeOver,
  onBack,
  onSettingsApplied,
}: {
  roomId: string;
  cwd: string | null;
  sessionId: string;
  mode: string;
  modelKey?: string | null;
  onSettingsApplied?: (settings: {
    permissionMode: MobilePermissionMode;
    modelKey: string | null;
  }) => void;
  /** Which external CLI drives this room. The transcript follower reads its
   *  on-disk records: codex sessions live in a different store/format than
   *  claude. */
  cliKind?: "claude-code" | "codex";
  /** Which external CLI drives this room ("Claude Code" | "Codex") — labels the
   *  header + composer so a Codex room isn't mislabeled "Claude Code". */
  cliLabel?: string;
  /** Only the visible tab watches the room Session. The Host owns file tracking. */
  active?: boolean;
  /** Observe-only linked rooms tail transcript history but cannot send until
   * the user explicitly takes over the exact external session. */
  observing?: boolean;
  /** Task details supply their own status/navigation header. */
  hideHeader?: boolean;
  /** A new progress-link click jumps to the latest output in a resident view. */
  latestRequest?: number;
  observeHint?: string;
  onTakeOver?: () => Promise<void>;
  onBack: () => void;
}) {
  const { t } = useT();
  const toast = useToast();
  const feedbackRef = useRef({ t, toast });
  feedbackRef.current = { t, toast };
  const [input, setInput] = useState("");
  const [localFilePaths, setLocalFilePaths] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [takingOver, setTakingOver] = useState(false);
  const takeOverRequestRef = useRef<object | null>(null);
  const [sending, setSending] = useState(false);
  const sendRequestRef = useRef<object | null>(null);
  const draftRevisionRef = useRef(0);
  /** Sent, but its answer was lost. Only asking about it may follow. */
  const [unconfirmed, setUnconfirmed] = useState<{
    text: string;
    inputId: string;
    draftRevision: number;
  }>();
  const queue = useRoomQueue(roomId, active);
  const [stopping, setStopping] = useState(false);
  const approvalRequestsRef = useRef(new Map<string, object>());
  const [resolvingApprovals, setResolvingApprovals] = useState(new Set<string>());
  // The room's history is its Session, watched while this tab is visible.
  const room = useWatchedSession("room-" + roomId, active);
  const { client, view } = room;
  const history = useSyncExternalStore(
    useCallback((notify: () => void) => client?.observe(notify) ?? (() => {}), [client]),
    () => {
      const state = view?.state;
      if (!state) return room.failure === undefined ? "loading" : "failed";
      if (state.phase === "failed") return "failed";
      return state.turns.at(-1)?.status === "inProgress" ? "running" : "idle";
    },
  );
  const pending = useSyncExternalStore(
    useCallback((notify: () => void) => client?.observe(notify) ?? (() => {}), [client]),
    () => {
      const state = active ? view?.state : undefined;
      return state?.session?.sessionId === "room-" + roomId && state.phase !== "failed"
        ? state.pending?.approvals
        : undefined;
    },
  );
  const historyLoading = history === "loading";
  const historyFailed = history === "failed";
  const settings = useCcRoomSettings({
    roomId,
    sessionId,
    cwd,
    kind: cliKind,
    mode,
    modelKey,
    active,
    observing,
    isSending: () => sendRequestRef.current !== null,
    onApplied: onSettingsApplied,
    localBlock: historyFailed
      ? "恢复会话记录后可调整。"
      : historyLoading
        ? "正在读取会话记录…"
        : sending
          ? "正在发送消息，完成后可调整。"
          : pending?.length || resolvingApprovals.size
            ? "先处理待确认的操作，再调整设置。"
            : history === "running"
              ? "任务完成或停止后可调整模型和权限。"
              : undefined,
  });
  const permissionOptions = [
    { value: "default", label: cliKind === "codex" ? "只读" : "逐次确认" },
    { value: "acceptEdits", label: cliKind === "codex" ? "工作区读写" : "允许编辑" },
    { value: "bypassPermissions", label: cliKind === "codex" ? "完全访问" : "跳过确认" },
  ];
  useEffect(() => {
    setInput("");
    setLocalFilePaths([]);
    setSending(false);
    setUnconfirmed(undefined);
    setStopping(false);
    setTakingOver(false);
    setResolvingApprovals(new Set());
    return () => {
      sendRequestRef.current = null;
      takeOverRequestRef.current = null;
      approvalRequestsRef.current.clear();
    };
  }, [roomId, sessionId, cwd, cliKind]);

  /** Act on what the Host said about one message. */
  const settle = useCallback(
    (
      message: NonNullable<typeof unconfirmed>,
      result: import("../../shared/workbench-rooms").RoomSendResult,
    ) => {
      void queue.refresh();
      if (result.status === "unknown") {
        setUnconfirmed(message);
        return;
      }
      setUnconfirmed(undefined);
      if (result.status === "rejected") {
        toast({
          message: t("panels.room.sendFailedWithReason", { error: result.message }),
          variant: "error",
        });
        return;
      }
      // The user can compose the next message while the current send is in
      // flight; its acknowledgement must never erase that newer draft.
      if (draftRevisionRef.current === message.draftRevision) {
        setInput("");
        setLocalFilePaths([]);
      }
    },
    [queue.refresh, t, toast],
  );

  const check = useCallback(async () => {
    if (!unconfirmed || sendRequestRef.current) return;
    const request = {};
    sendRequestRef.current = request;
    setSending(true);
    try {
      const { text, inputId } = unconfirmed;
      const result = await window.codeshell.ccRoom.checkInput(roomId, text, inputId);
      if (sendRequestRef.current === request) settle(unconfirmed, result);
    } catch {
      // Still unknown: the notice stays.
    } finally {
      if (sendRequestRef.current === request) {
        sendRequestRef.current = null;
        setSending(false);
      }
    }
  }, [roomId, settle, unconfirmed]);

  useEffect(() => {
    if (!unconfirmed || !active) return;
    const timer = setInterval(() => void check(), 3_000);
    return () => clearInterval(timer);
  }, [active, check, unconfirmed]);

  const stopTurn = async () => {
    setStopping(true);
    try {
      if (!(await window.codeshell.ccRoom.stopTurn(roomId)))
        toast({ message: t("panels.room.stopTurnUnsupported"), variant: "error" });
    } catch (error) {
      toast({
        message: t("panels.room.stopTurnFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
        variant: "error",
      });
    } finally {
      setStopping(false);
    }
  };

  const send = useCallback(async () => {
    const text = buildMessageWithLocalFilePaths(
      input,
      localFilePaths,
      t("panels.room.localFilePaths"),
    );
    if (
      !text ||
      observing ||
      historyFailed ||
      historyLoading ||
      settings.isChanging() ||
      unconfirmed ||
      sendRequestRef.current
    )
      return;
    const request = {};
    const message = {
      text,
      inputId: crypto.randomUUID(),
      draftRevision: draftRevisionRef.current,
    };
    sendRequestRef.current = request;
    setSending(true);
    // NO local echo: RoomManager.send writes the user message into the room
    // Session's journal, and the watched Session shows it from there.
    try {
      const result = await window.codeshell.ccRoom.send(roomId, text, message.inputId);
      if (sendRequestRef.current === request) settle(message, result);
    } catch (error) {
      if (sendRequestRef.current === request)
        settle(message, { status: "unknown", message: String(error) });
    } finally {
      if (sendRequestRef.current === request) {
        sendRequestRef.current = null;
        setSending(false);
      }
    }
  }, [
    input,
    localFilePaths,
    observing,
    historyFailed,
    historyLoading,
    settings.isChanging,
    roomId,
    settle,
    t,
    unconfirmed,
  ]);

  const dragHasFiles = (dataTransfer: DataTransfer | null): boolean => {
    if (!dataTransfer || observing) return false;
    if (Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")) return true;
    return Array.from(dataTransfer.types ?? []).includes(CODESHELL_PATH_DND_MIME);
  };

  const onDropFiles = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragOver(false);
    if (observing) return;
    const candidates: string[] = [];
    const internalPath = event.dataTransfer.getData(CODESHELL_PATH_DND_MIME);
    if (internalPath) candidates.push(internalPath);
    for (const file of Array.from(event.dataTransfer.files ?? [])) {
      const path = pathForRendererFile(file);
      if (path) candidates.push(path);
    }
    const paths = normalizeLocalFilePaths(candidates);
    if (paths.length === 0) {
      toast({ message: t("panels.room.filePathUnavailable"), variant: "error" });
      return;
    }
    draftRevisionRef.current += 1;
    setLocalFilePaths((current) => normalizeLocalFilePaths([...current, ...paths]));
  };

  const takeOver = useCallback(async () => {
    if (!onTakeOver || takeOverRequestRef.current) return;
    const request = {};
    takeOverRequestRef.current = request;
    setTakingOver(true);
    try {
      await onTakeOver();
    } catch {
      // The owner surfaces a translated toast; retain observe-only state.
    } finally {
      if (takeOverRequestRef.current === request) {
        takeOverRequestRef.current = null;
        setTakingOver(false);
      }
    }
  }, [onTakeOver]);

  const resolve = useCallback(
    async (
      req: ApprovalReq,
      decision:
        | {
            behavior: "allow";
            updatedInput?: unknown;
            answer?: string;
            answers?: Record<string, string>;
          }
        | { behavior: "deny"; message: string },
    ) => {
      if (
        req.roomId !== roomId ||
        approvalRequestsRef.current.has(req.requestId) ||
        !view?.state.pending?.approvals.some(
          (p) => p.requestId === req.requestId && p.turnId === req.turnId,
        )
      )
        return;
      const request = {};
      approvalRequestsRef.current.set(req.requestId, request);
      setResolvingApprovals((current) => new Set([...current, req.requestId]));
      try {
        await window.codeshell.ccRoom.respondApproval(
          req.roomId,
          req.turnId,
          req.requestId,
          decision,
        );
      } catch (error) {
        if (approvalRequestsRef.current.get(req.requestId) !== request) return;
        feedbackRef.current.toast({
          message: feedbackRef.current.t("panels.room.approvalFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
          variant: "error",
        });
      } finally {
        if (approvalRequestsRef.current.get(req.requestId) === request) {
          approvalRequestsRef.current.delete(req.requestId);
          setResolvingApprovals((current) => {
            const next = new Set(current);
            next.delete(req.requestId);
            return next;
          });
        }
      }
    },
    [roomId, view],
  );

  const approvals = pending?.length ? (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4">
      {pending.map((req) => (
        <RoomApproval
          key={JSON.stringify([roomId, req.turnId, req.itemId, req.requestId])}
          roomId={roomId}
          turnId={req.turnId}
          requestId={req.requestId}
          resolving={resolvingApprovals.has(req.requestId)}
          onResolve={resolve}
        />
      ))}
    </div>
  ) : null;

  return (
    <div
      className={cn("flex h-full flex-col", dragOver && "ring-2 ring-inset ring-primary/40")}
      onDragEnter={(event) => {
        if (!dragHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDragOver(true);
      }}
      onDragOver={(event) => {
        if (!dragHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!next || !event.currentTarget.contains(next)) setDragOver(false);
      }}
      onDrop={onDropFiles}
    >
      {!hideHeader && (
        <div className="flex items-center justify-between border-b border-border p-2">
          <div className="text-sm font-medium">
            {cliLabel} 会话 ·{" "}
            <code className="text-xs text-muted-foreground">
              {(sessionId || roomId).slice(0, 8)}
            </code>{" "}
            ·{" "}
            {permissionOptions.find((option) => option.value === settings.mode)?.label ??
              settings.mode}
          </div>
          <Button variant="ghost" size="sm" onClick={onBack}>
            返回
          </Button>
        </div>
      )}

      {observing && (
        <div
          data-cc-room-state="observing"
          className="flex items-center justify-between gap-3 border-b border-border bg-muted/35 px-3 py-2"
        >
          <p className="text-xs text-muted-foreground">
            {observeHint ?? t("panels.room.observingDescription")}
          </p>
          <Button
            type="button"
            data-cc-room-takeover="true"
            size="sm"
            disabled={takingOver || !onTakeOver}
            onClick={() => void takeOver()}
          >
            {takingOver ? t("panels.room.takingOver") : t("panels.room.takeOver")}
          </Button>
        </div>
      )}

      <div data-cc-room-history className="flex min-h-0 flex-1 flex-col">
        {client && view ? (
          <SessionMessages
            client={client}
            inspection={view}
            sendEpoch={latestRequest}
            trailing={approvals}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto py-4">
            {room.failure !== undefined && (
              <div
                role="alert"
                className="mx-auto mb-4 flex w-full max-w-3xl items-center gap-2 px-4 text-sm text-destructive"
              >
                <span className="min-w-0 flex-1">
                  {t("panels.room.loadFailed", {
                    error:
                      room.failure instanceof Error ? room.failure.message : String(room.failure),
                  })}
                </span>
                <Button variant="outline" size="sm" onClick={room.retry}>
                  {t("panels.room.retryHistory")}
                </Button>
              </div>
            )}
            {approvals}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2 border-t border-border p-2">
        <div className="relative flex flex-wrap items-center gap-2" data-cc-room-settings>
          <SimpleSelect
            ariaLabel="CLI 模型"
            name="cc-room-model"
            size="sm"
            value={settings.modelKey ?? ""}
            disabled={!!settings.blocked}
            triggerProps={{ "data-cc-room-model": true, title: settings.blocked }}
            className="max-w-72"
            options={[
              { value: "", label: "CLI 默认模型" },
              ...(settings.modelKey &&
              !settings.models.some((entry) => entry.key === settings.modelKey)
                ? [
                    {
                      value: settings.modelKey,
                      label: `${settings.modelKey} · 当前模型`,
                      disabled: true,
                    },
                  ]
                : []),
              ...settings.models.map((entry) => ({ value: entry.key, label: entry.label })),
            ]}
            onOpenChange={settings.onModelMenuOpenChange}
            onChange={(next) => void settings.change({ modelKey: next || null })}
          />
          <SimpleSelect
            ariaLabel="权限模式"
            name="cc-room-permission"
            size="sm"
            className="w-32"
            value={settings.mode}
            disabled={!!settings.blocked}
            triggerProps={{ "data-cc-room-permission": true, title: settings.blocked }}
            options={permissionOptions}
            onChange={(next) => {
              if (settings.blocked || next === settings.mode) return;
              if (
                next === "bypassPermissions" &&
                !window.confirm(
                  cliKind === "codex"
                    ? "Codex 会关闭沙箱，命令执行和文件修改不再逐次确认。电脑可能要求再次批准。是否继续？"
                    : "Claude Code 会跳过工具操作确认。电脑可能要求再次批准。是否继续？",
                )
              )
                return;
              void settings.change({ mode: next as MobilePermissionMode });
            }}
          />
          {!observing && (
            <Button
              size="sm"
              variant="ghost"
              disabled={!!settings.blocked || settings.modelsLoading}
              onClick={settings.refreshModels}
            >
              重新检测模型
            </Button>
          )}
          <span className="text-xs text-muted-foreground" role="status">
            {settings.blocked ??
              (settings.modelsLoading ? "正在读取可用模型…" : "切换后从下一条消息开始生效。")}
          </span>
          {settings.error && settings.error !== settings.blocked && (
            <span role="alert" className="text-xs text-destructive">
              {settings.error}
            </span>
          )}
        </div>
        {localFilePaths.length > 0 && (
          <div className="flex flex-wrap gap-1.5" data-cc-room-path-attachments="true">
            {localFilePaths.map((path) => (
              <span
                key={path}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs"
                title={path}
              >
                <FileText size={12} className="shrink-0 text-primary" aria-hidden="true" />
                <span className="min-w-0 max-w-80">
                  <span className="block truncate font-medium">{localFileBasename(path)}</span>
                  <span className="block truncate text-[10px] text-muted-foreground">{path}</span>
                </span>
                <button
                  type="button"
                  className="rounded-sm text-muted-foreground hover:text-foreground"
                  aria-label={t("panels.room.removeFile", { name: localFileBasename(path) })}
                  onClick={() => {
                    draftRevisionRef.current += 1;
                    setLocalFilePaths((current) => current.filter((item) => item !== path));
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}
        <RoomQueue roomId={roomId} queue={queue} />
        {unconfirmed && (
          <div
            role="status"
            data-cc-room-unconfirmed
            className="flex items-center gap-2 text-xs text-status-warn"
          >
            <span className="min-w-0 flex-1">{t("panels.room.sendUnknown")}</span>
            <Button variant="ghost" size="sm" disabled={sending} onClick={() => void check()}>
              {t("panels.room.sendCheck")}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setUnconfirmed(undefined)}>
              {t("panels.room.sendDismiss")}
            </Button>
          </div>
        )}
        <div className="flex gap-2">
          <Input
            data-cc-room-composer="true"
            className="flex-1"
            value={input}
            disabled={observing}
            onChange={(e) => {
              draftRevisionRef.current += 1;
              setInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent?.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder={observing ? t("panels.room.observingComposer") : `发消息给 ${cliLabel}…`}
          />
          {history === "running" && !observing && (
            <Button
              size="sm"
              variant="outline"
              data-cc-room-stop-turn
              disabled={stopping}
              onClick={() => void stopTurn()}
            >
              {t("panels.room.stopTurn")}
            </Button>
          )}
          <Button
            size="sm"
            data-cc-room-send
            disabled={
              observing ||
              !!unconfirmed ||
              sending ||
              settings.switching ||
              historyLoading ||
              historyFailed ||
              (!input.trim() && localFilePaths.length === 0)
            }
            onClick={() => void send()}
          >
            发送
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── approval card (allow/deny + AskUserQuestion options) ─────────────────────
// Only a current open/status address mounts this control. A late form reply
// cannot restore a withdrawn request, even when another room reuses its id.
function RoomApproval({
  roomId,
  turnId,
  requestId,
  ...props
}: {
  roomId: string;
  turnId: string;
  requestId: string;
} & Omit<React.ComponentProps<typeof CcApprovalCard>, "req">) {
  const [req, setReq] = useState<ApprovalReq>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const { t } = useT();
  useEffect(() => {
    let current = true;
    void window.codeshell.ccRoom.approval(roomId, turnId, requestId).then(
      (form) => {
        if (current && form?.requestId === requestId) setReq({ ...form, roomId, turnId });
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [roomId, turnId, requestId, attempt]);
  if (failed)
    return (
      <Button
        type="button"
        onClick={() => {
          setFailed(false);
          retry((n) => n + 1);
        }}
      >
        {t("panels.room.retryHistory")}
      </Button>
    );
  return req ? <CcApprovalCard {...props} req={req} /> : null;
}

function CcApprovalCard({
  req,
  resolving,
  onResolve,
}: {
  req: ApprovalReq;
  resolving: boolean;
  onResolve: (
    req: ApprovalReq,
    decision:
      | {
          behavior: "allow";
          updatedInput?: unknown;
          answer?: string;
          answers?: Record<string, string>;
        }
      | { behavior: "deny"; message: string },
  ) => void;
}) {
  const { t } = useT();
  const ask = req.askUser;
  const details = approvalDetails(req.input, req.description);
  const [free, setFree] = useState("");
  // multiSelect: accumulate chosen labels, confirm together (joined with ", ").
  const [picked, setPicked] = useState<string[]>([]);
  const answer = (label: string) => onResolve(req, { behavior: "allow", answer: label });

  return (
    <div
      data-cc-room-approval={req.requestId}
      className="rounded-xl border border-status-warn/50 bg-status-warn/5 p-3"
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="grid size-7 place-items-center rounded-lg bg-status-warn/15 text-status-warn">
          <ShieldAlert className="size-4" />
        </span>
        <span className="font-mono text-sm font-semibold">{approvalText(req.displayName ?? req.toolName)}</span>
      </div>
      {details.description && <p className="mb-2 text-xs text-muted-foreground">{details.description}</p>}

      {ask?.questions && ask.questions.length > 1 ? (
        <CcAskUserQuestions
          questions={ask.questions}
          resolving={resolving}
          onAnswer={(answers) => onResolve(req, { behavior: "allow", answers })}
          onCancel={() => onResolve(req, { behavior: "deny", message: "用户取消" })}
        />
      ) : ask ? (
        <div className="flex flex-col gap-2">
          {ask.question && <p className="text-sm">{ask.question}</p>}
          <div className="flex flex-wrap gap-2">
            {ask.options.map((opt) =>
              ask.multiSelect ? (
                <Button
                  key={opt}
                  disabled={resolving}
                  size="sm"
                  variant={picked.includes(opt) ? "default" : "outline"}
                  onClick={() =>
                    setPicked((p) => (p.includes(opt) ? p.filter((x) => x !== opt) : [...p, opt]))
                  }
                >
                  {opt}
                </Button>
              ) : (
                <Button
                  key={opt}
                  disabled={resolving}
                  size="sm"
                  variant="outline"
                  onClick={() => answer(opt)}
                >
                  {opt}
                </Button>
              ),
            )}
          </div>
          {ask.multiSelect && (
            <Button
              size="sm"
              disabled={resolving || picked.length === 0}
              onClick={() => answer(picked.join(", "))}
            >
              确认所选 ({picked.length})
            </Button>
          )}
          <div className="flex gap-2">
            <Input
              className="flex-1"
              value={free}
              disabled={resolving}
              onChange={(e) => setFree(e.target.value)}
              placeholder="或输入自定义回答…"
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  free.trim() &&
                  !e.nativeEvent?.isComposing &&
                  e.keyCode !== 229
                )
                  answer(free.trim());
              }}
            />
            <Button
              size="sm"
              disabled={resolving || !free.trim()}
              onClick={() => answer(free.trim())}
            >
              回答
            </Button>
          </div>
          <Button
            size="sm"
            variant="ghost"
            disabled={resolving}
            onClick={() => onResolve(req, { behavior: "deny", message: "用户取消" })}
          >
            取消
          </Button>
        </div>
      ) : (
        <>
          {details.tooLong ? <p role="alert">{t("auto.approvalCard.tooLong")}</p> : <>
            <p className="mb-2 text-sm break-all">{details.summary}</p>
            <pre tabIndex={0} className="mb-3 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono text-[11px]">
              {details.parameters}
            </pre>
          </>}
          <div className="flex gap-2">
            <Button
              size="sm"
              className="flex-1"
              disabled={resolving || details.tooLong}
              onClick={() =>
                onResolve(req, {
                  behavior: "allow",
                  updatedInput: (req.input as Record<string, unknown>) ?? {},
                })
              }
            >
              允许
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="flex-1"
              disabled={resolving}
              onClick={() => onResolve(req, { behavior: "deny", message: "denied by user" })}
            >
              拒绝
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
