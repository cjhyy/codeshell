import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useCallback,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  ShieldAlert,
  TerminalSquare,
  UserRound,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleSelect } from "@/components/ui/simple-select";
import { Markdown } from "@/Markdown";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";
import {
  collectRoomHistory,
  reduceStream,
  initialChatState,
  type ChatItem,
  type ChatState,
} from "@cjhyy/code-shell-web";
import { roomMsgToEvent, ccHistoryToEvents } from "@cjhyy/code-shell-web";
import { CODESHELL_PATH_DND_MIME } from "../chat/attachments";
import {
  buildMessageWithLocalFilePaths,
  localFileBasename,
  normalizeLocalFilePaths,
  pathForRendererFile,
} from "../chat/localFilePaths";
import { CcAskUserQuestions, type CcAskUserQuestion } from "./CcAskUserQuestions";
import { useStickToBottom } from "../chat/stickToBottom";
import { TranscriptScrollContext, useAnchoredLayoutChange } from "../chat/TranscriptScrollContext";
import { useCcRoomSettings } from "./useCcRoomSettings";
import type { CcTranscriptSnapshot } from "@cjhyy/code-shell-core";
import type { MobilePermissionMode } from "../../shared/mobile-remote";

/**
 * CCConversationView — one resident Claude Code (external CLI) conversation.
 *
 * Renders through the SAME stream reducer + mappers the phone uses
 * (src/renderer/lib), so the desktop and mobile CC views share ONE rendering
 * logic: disk history (ccHistoryToEvents) + live room messages (roomMsgToEvent)
 * fold into ChatItem[], tools pair by id, AskUserQuestion surfaces real options.
 * Thin client: talks only to `window.codeshell.ccRoom.*`.
 */
interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
  tools?: { name: string; summary: string }[];
}
interface RoomMessageWire {
  seq: number;
  from: string;
  type: string;
  text?: string;
  tool?: string;
  summary?: string;
  reason?: string;
  isError?: boolean;
  toolId?: string;
}
interface ApprovalReq {
  roomId: string;
  requestId: string;
  toolName: string;
  displayName?: string;
  input: unknown;
  description?: string;
  /** AskUserQuestion only: parsed by main, so the card renders a choice list.
   *  The chosen label is sent back as the decision's `answer` (or `answers`
   *  when `questions` lists several); main bakes it into the CLI's `answers`. */
  askUser?: CcAskUserQuestion & { questions?: CcAskUserQuestion[] };
}

type SubagentItem = Extract<ChatItem, { kind: "subagent" | "tool" }>;

type ChatAction =
  | { kind: "raw"; raw: unknown }
  | { kind: "replayHistory"; messages: unknown; activity?: CcTranscriptSnapshot["roomActivity"] }
  | { kind: "replayLive"; messages: RoomMessageWire[] };

function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.kind) {
    case "raw":
      return reduceStream(state, action.raw);
    case "replayHistory":
      // Disk backlog (the original CC transcript) is the conversation's base —
      // a full reset, so it must be dispatched before the live replay.
      return ccHistoryToEvents(action.messages, action.activity).reduce(
        reduceStream,
        initialChatState(),
      );
    case "replayLive":
      // A plain room's full backlog is a replacement snapshot, including when
      // a kept-mounted tab becomes active again.
      return action.messages.map(roomMsgToEvent).reduce(reduceStream, initialChatState());
  }
}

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
  /** Which external CLI drives this room. Selects the on-disk history reader:
   *  codex sessions live in a different store/format than claude (see
   *  readCodexRecentHistory) — reading a codex thread via the claude reader
   *  finds nothing, so the backlog comes back empty. */
  cliKind?: "claude-code" | "codex";
  /** Which external CLI drives this room ("Claude Code" | "Codex") — labels the
   *  header + composer so a Codex room isn't mislabeled "Claude Code". */
  cliLabel?: string;
  /** PanelArea keeps inactive tabs mounted. Only the visible tab owns a main-
   * process transcript subscription; switching tabs tears it down. */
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
  const [chat, dispatch] = useReducer(chatReducer, undefined, initialChatState);
  const [pending, setPending] = useState<ApprovalReq[]>([]);
  const [input, setInput] = useState("");
  const [localFilePaths, setLocalFilePaths] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [takingOver, setTakingOver] = useState(false);
  const takeOverRequestRef = useRef<object | null>(null);
  const [sending, setSending] = useState(false);
  const sendRequestRef = useRef<object | null>(null);
  const draftRevisionRef = useRef(0);
  const [historyError, setHistoryError] = useState<string | null>(null);
  // Follows the history scroll only when rendered history changes.
  const historyTrigger = useMemo(
    () => [chat.items, pending, historyError] as const,
    [chat.items, pending, historyError],
  );
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyRevision, setHistoryRevision] = useState(0);
  const approvalRequestsRef = useRef(new Map<string, object>());
  const [resolvingApprovals, setResolvingApprovals] = useState(new Set<string>());
  const [selectedAgent, setSelectedAgent] = useState<SubagentItem | null>(null);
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
    localBlock: historyError
      ? "恢复会话记录后可调整。"
      : historyLoading
        ? "正在读取会话记录…"
        : sending
          ? "正在发送消息，完成后可调整。"
          : pending.length || resolvingApprovals.size
            ? "先处理待确认的操作，再调整设置。"
            : chat.run === "running" || chat.run === "waiting"
              ? "任务完成或停止后可调整模型和权限。"
              : undefined,
  });
  const permissionOptions = [
    { value: "default", label: cliKind === "codex" ? "只读" : "逐次确认" },
    { value: "acceptEdits", label: cliKind === "codex" ? "工作区读写" : "允许编辑" },
    { value: "bypassPermissions", label: cliKind === "codex" ? "完全访问" : "跳过确认" },
  ];
  useEffect(() => {
    setSelectedAgent(null);
    setInput("");
    setLocalFilePaths([]);
    setPending([]);
    setSending(false);
    setTakingOver(false);
    setResolvingApprovals(new Set());
    dispatch({ kind: "replayLive", messages: [] });
    return () => {
      sendRequestRef.current = null;
      takeOverRequestRef.current = null;
      approvalRequestsRef.current.clear();
    };
  }, [roomId, sessionId, cwd, cliKind]);

  // Approval delivery is independent of transcript tailing. PanelArea keeps
  // inactive tabs mounted, so retain these lightweight listeners and do not
  // miss a prompt merely because the user glanced at another panel.
  useEffect(() => {
    const offRequest = window.codeshell.ccRoom.onApprovalRequest((req) => {
      if (req.roomId === roomId) {
        setPending((current) =>
          current.some((item) => item.requestId === req.requestId) ? current : [...current, req],
        );
      }
    });
    const offResolved = window.codeshell.ccRoom.onApprovalResolved(({ roomId: rid, requestId }) => {
      if (rid !== roomId) return;
      setPending((current) => current.filter((item) => item.requestId !== requestId));
    });
    return () => {
      offRequest();
      offResolved();
    };
  }, [roomId]);

  useEffect(() => {
    if (!active) return;
    setHistoryError(null);
    setHistoryLoading(true);
    let cancelled = false;
    let ready = false;
    let booted = false;
    let blocked = false;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let seenSeq = 0;
    const pending = new Map<number, RoomMessageWire>();

    const applyLive = (messages: RoomMessageWire[]) => {
      for (const msg of messages) pending.set(msg.seq, msg);
      for (const msg of [...pending.values()].sort((a, b) => a.seq - b.seq)) {
        if (!Number.isSafeInteger(msg.seq) || msg.seq <= seenSeq) {
          pending.delete(msg.seq);
          continue;
        }
        if (msg.seq !== seenSeq + 1) {
          setHistoryError(
            "Room history has a sequence gap; retry to recover the missing messages.",
          );
          ready = false;
          pending.set(msg.seq, msg);
          return;
        }
        pending.delete(msg.seq);
        seenSeq = msg.seq;
        dispatch({ kind: "raw", raw: roomMsgToEvent(msg) });
      }
    };

    const readCatchup = async (sinceSeq: number): Promise<RoomMessageWire[]> => {
      if (!window.codeshell.ccRoom.roomHistoryPage)
        throw new Error("This Host does not support complete room history");
      return (await collectRoomHistory(async (request) => {
        if (cancelled) throw new Error("Room history view was cancelled");
        if (blocked) throw new Error("Room transcript recovery is required");
        const page = await window.codeshell.ccRoom.roomHistoryPage(roomId, request);
        if (cancelled) throw new Error("Room history view was cancelled");
        if (blocked) throw new Error("Room transcript recovery is required");
        return page;
      }, sinceSeq)) as RoomMessageWire[];
    };

    let recovering = false;
    let resumeRequested = false;
    const recover = async () => {
      if (recovering || cancelled || blocked || !booted) return;
      recovering = true;
      resumeRequested = false;
      try {
        const messages = await readCatchup(seenSeq);
        if (cancelled || blocked) return;
        applyLive(messages);
        ready = pending.size === 0;
        if (ready) setHistoryError(null);
      } catch (error) {
        if (!cancelled && !blocked && !resumeRequested) {
          blocked = true;
          setHistoryError(String(error));
        }
      } finally {
        recovering = false;
        // A live suffix can overtake this frozen capture. Continue from the
        // same contiguous boundary after this read releases ownership.
        if (!cancelled && !blocked && resumeRequested) {
          void recover();
        } else if (!cancelled && !blocked && pending.size && !recoveryTimer) {
          recoveryTimer = setTimeout(() => {
            recoveryTimer = undefined;
            void recover();
          }, 50);
        }
      }
    };

    const offRecovery = window.codeshell.ccRoom.onTranscriptRecovery?.((event) => {
      if (event.roomId !== roomId) return;
      ready = false;
      blocked = true;
      setHistoryError(event.message);
    });
    const offResumed = window.codeshell.ccRoom.onTranscriptResumed?.((resumedRoom) => {
      if (resumedRoom !== roomId || !booted) return;
      // A dead Host may have persisted room messages before it could publish
      // them. Resume from the rendered boundary even without a new live event.
      resumeRequested = true;
      blocked = false;
      ready = false;
      void recover();
    });
    const offMsg = window.codeshell.ccRoom.onRoomMessage(({ roomId: rid, msg }) => {
      if (rid !== roomId || blocked) return;
      const message = msg as RoomMessageWire;
      if (pending.size >= 10_000 && !pending.has(message.seq)) {
        blocked = true;
        ready = false;
        setHistoryError("Room catchup live buffer exceeds its limit; retry to recover");
        return;
      }
      if (!ready) {
        if (Number.isSafeInteger(message.seq)) pending.set(message.seq, message);
        if (booted && !blocked) {
          applyLive([]);
          ready = pending.size === 0;
          if (ready) setHistoryError(null);
          else void recover();
        }
        return;
      }
      applyLive([message]);
      if (!ready) void recover();
    });
    // A bound room uses its CLI backlog plus Host-only notices and refusals.
    // Ordinary room rows already mirrored to the transcript stay out of that snapshot.
    const boot = async () => {
      if (sessionId && cwd) {
        // subscribeTranscript takes the snapshot and EOF cursor atomically.
        // Any lines appended while the Host response travels are persisted in
        // room history after roomCursor and merged below by seq.
        const snapshot = await window.codeshell.ccRoom.subscribeTranscript(
          roomId,
          cwd,
          sessionId,
          cliKind,
          50,
        );
        if (cancelled) return;
        if (blocked) throw new Error("Room transcript recovery is required");
        if (!snapshot.active) throw new Error("External transcript is not being followed");
        // Approval prompts are pushed once; restore those this view missed
        // while unmounted. The CLI is still waiting for them.
        const missed = (snapshot.approvals ?? []).map((req) => ({ ...req, roomId }));
        if (missed.length)
          setPending((current) => [
            ...current,
            ...missed.filter((req) => !current.some((item) => item.requestId === req.requestId)),
          ]);
        dispatch({
          kind: "replayHistory",
          messages: snapshot.messages as HistoryMessage[],
          activity: snapshot.roomActivity,
        });
        seenSeq = snapshot.roomCursor;
        booted = true;
        await recover();
      } else {
        const live = await readCatchup(0);
        if (cancelled || blocked) return;
        dispatch({ kind: "replayLive", messages: live });
        seenSeq = live.at(-1)?.seq ?? 0;
        applyLive([...pending.values()]);
        booted = true;
        ready = pending.size === 0;
        if (!ready) void recover();
      }
    };
    void boot()
      .then(() => {
        if (!cancelled) setHistoryLoading(false);
      })
      .catch((error) => {
        if (cancelled || blocked) return;
        setHistoryLoading(false);
        blocked = true;
        setHistoryError(
          feedbackRef.current.t("panels.room.historyFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        // Preserve the failed boundary. A partial transcript or tail window must
        // not replace the missing range and make the conversation look current.
      });
    return () => {
      cancelled = true;
      if (recoveryTimer) clearTimeout(recoveryTimer);
      offMsg();
      offRecovery?.();
      offResumed?.();
      if (sessionId && cwd) {
        // The window may already be disconnected during teardown.
        void window.codeshell.ccRoom.unsubscribeTranscript(roomId).catch(() => undefined);
      }
    };
  }, [active, roomId, cwd, sessionId, cliKind, historyRevision]);

  const send = useCallback(async () => {
    const text = buildMessageWithLocalFilePaths(
      input,
      localFilePaths,
      t("panels.room.localFilePaths"),
    );
    if (
      !text ||
      observing ||
      historyError ||
      historyLoading ||
      settings.isChanging() ||
      sendRequestRef.current
    )
      return;
    const request = {};
    const draftRevision = draftRevisionRef.current;
    sendRequestRef.current = request;
    setSending(true);
    // NO local echo: RoomManager.send persists the user line and broadcasts it
    // back as a `room.message`, which onRoomMessage folds into the feed. Echoing
    // locally too would render the user bubble twice (the desktop "1 条消息变 2
    // 条" bug). The broadcast round-trips over loopback ~instantly.
    try {
      const sent = await window.codeshell.ccRoom.send(roomId, text);
      if (sendRequestRef.current !== request) return;
      if (!sent) {
        toast({ message: t("panels.room.sendFailed"), variant: "error" });
        return;
      }
      // The user can compose the next message while the current send is in
      // flight; its acknowledgement must never erase that newer draft.
      if (draftRevisionRef.current === draftRevision) {
        setInput("");
        setLocalFilePaths([]);
      }
    } catch (error) {
      if (sendRequestRef.current !== request) return;
      toast({
        message: t("panels.room.sendFailedWithReason", {
          error: error instanceof Error ? error.message : String(error),
        }),
        variant: "error",
      });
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
    historyError,
    historyLoading,
    settings.isChanging,
    roomId,
    t,
    toast,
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
      if (req.roomId !== roomId || approvalRequestsRef.current.has(req.requestId)) return;
      const request = {};
      approvalRequestsRef.current.set(req.requestId, request);
      setResolvingApprovals((current) => new Set([...current, req.requestId]));
      try {
        await window.codeshell.ccRoom.respondApproval(req.roomId, req.requestId, decision);
        if (approvalRequestsRef.current.get(req.requestId) !== request) return;
        setPending((p) => p.filter((r) => r.requestId !== req.requestId));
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
    [roomId],
  );

  if (selectedAgent) {
    // Room history stores Agent/Task requests and result summaries, but does
    // not currently capture external child transcripts. Keep this view within
    // its external room; external IDs must never query the native session store.
    const current = chat.items.find((item) => item.id === selectedAgent.id) as
      | SubagentItem
      | undefined;
    const selected = current ?? selectedAgent;
    const scopedItems =
      selected.kind === "subagent"
        ? chat.items.filter(
            (item) =>
              (item.kind === "assistant" || item.kind === "tool") &&
              item.agentId === selected.agentId,
          )
        : [];
    return (
      <section aria-label={t("msg.agent.showDetails")} className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b border-border p-2">
          <Button variant="ghost" size="sm" onClick={() => setSelectedAgent(null)}>
            {t("msg.agent.back")}
          </Button>
          <span className="min-w-0 truncate text-sm font-medium">{subagentLabel(selected)}</span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
          {selected.kind === "tool" && <CcToolCard tool={selected} defaultOpen />}
          {scopedItems.map((item) => (
            <MessageRow key={item.id} item={item} />
          ))}
          {scopedItems.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {t("msg.agent.externalTraceUnavailable")}
            </p>
          )}
        </div>
      </section>
    );
  }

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

      <ConversationHistory
        jumpKey={`${roomId}:${sessionId}:${active}:${latestRequest ?? 0}`}
        trigger={historyTrigger}
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {historyError && (
            <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <span className="min-w-0 flex-1">{historyError}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setHistoryRevision((revision) => revision + 1)}
              >
                {t("panels.room.retryHistory")}
              </Button>
            </div>
          )}
          {chat.items.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              还没有消息。发条消息开始对话。
            </p>
          ) : (
            chat.items.map((item) => (
              <MessageRow key={item.id} item={item} onViewSubagent={setSelectedAgent} />
            ))
          )}
          {pending.map((req) => (
            <CcApprovalCard
              key={req.requestId}
              req={req}
              resolving={resolvingApprovals.has(req.requestId)}
              onResolve={resolve}
            />
          ))}
        </div>
      </ConversationHistory>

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
          <Button
            size="sm"
            data-cc-room-send
            disabled={
              observing ||
              sending ||
              settings.switching ||
              historyLoading ||
              !!historyError ||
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

/** Mount separately so returning from a subagent view restores scroll listeners. */
function ConversationHistory({
  children,
  jumpKey,
  trigger,
}: {
  children: ReactNode;
  jumpKey: string;
  /** Changes only when the rendered history does. `children` is a new element
   *  on every render, including each composer keystroke, and each snap forces
   *  a synchronous layout read. */
  trigger: unknown;
}) {
  const { t } = useT();
  const stick = useStickToBottom<HTMLDivElement>({ trigger, jumpKey });
  // The snapshot arrives asynchronously. Position it before paint, just like
  // opening a resident view, instead of flashing the oldest visible message.
  useLayoutEffect(() => {
    if (stick.following) stick.scrollToBottom();
  }, [trigger, stick.following, stick.scrollToBottom]);
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={stick.ref} data-cc-room-history className="h-full overflow-y-auto p-4">
        <TranscriptScrollContext.Provider value={stick.preserveScrollOnChange}>
          {children}
        </TranscriptScrollContext.Provider>
      </div>
      {stick.showJump && (
        <Button
          variant="outline"
          size="sm"
          className="absolute bottom-3 right-3 rounded-full shadow-md"
          aria-label={t("chat.stream.jumpToBottomAria")}
          onClick={stick.scrollToBottom}
        >
          <ChevronDown size={14} />
          {t("chat.stream.jumpToBottomTitle")}
        </Button>
      )}
    </div>
  );
}

// ── one chat row ───────────────────────────────────────────────────────────
// Memoized: chat items are immutable reducer snapshots, so unchanged rows
// skip re-rendering on each keystroke and room event.
export const MessageRow = memo(function MessageRow({
  item,
  onViewSubagent,
}: {
  item: ChatItem;
  onViewSubagent?: (item: SubagentItem) => void;
}) {
  switch (item.kind) {
    case "user":
      return (
        <div className="flex justify-end gap-2">
          <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary px-3.5 py-2 text-sm text-primary-foreground">
            {item.text}
            {item.attachments?.length ? (
              <ul aria-label="附件" className="mt-1 text-xs">
                {item.attachments.map(({ name }, index) => (
                  <li key={index}>{name}</li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full border border-primary/30 bg-primary/15 text-primary">
            <UserRound className="size-3.5" />
          </div>
        </div>
      );
    case "assistant":
      return (
        <div className="flex justify-start gap-2">
          <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full border border-status-ok/25 bg-status-ok/10 text-status-ok">
            <Bot className="size-3.5" />
          </div>
          <div className="min-w-0 max-w-[90%] rounded-xl rounded-tl-md bg-muted/40 px-3 py-2 text-sm">
            {item.done && item.text ? (
              <Markdown text={item.text} />
            ) : (
              <div className="whitespace-pre-wrap break-words">
                {item.text}
                {!item.done && <span className="ml-0.5 inline-block animate-pulse">▋</span>}
              </div>
            )}
          </div>
        </div>
      );
    case "tool":
      if (onViewSubagent && /^(agent|task)$/i.test(item.name)) {
        return <CcSubagentButton item={item} onView={() => onViewSubagent(item)} />;
      }
      return (
        <div className="ml-9 max-w-[90%]">
          <CcToolCard tool={item} />
        </div>
      );
    case "subagent":
      return <CcSubagentButton item={item} onView={() => onViewSubagent?.(item)} />;
    case "system":
      return (
        <div
          role="status"
          className="ml-9 min-w-0 whitespace-pre-wrap break-words rounded-lg bg-muted/40 px-3 py-2 text-sm leading-relaxed text-muted-foreground"
        >
          {item.text}
        </div>
      );
    case "system_error":
      return (
        <div
          role="alert"
          className="ml-9 rounded-lg border border-status-err/40 bg-status-err/10 px-3 py-2 text-xs text-status-err"
        >
          {item.text}
          {item.detail && (
            <details className="mt-1">
              <summary className="cursor-pointer">CLI 诊断</summary>
              <pre className="whitespace-pre-wrap break-all">{item.detail}</pre>
            </details>
          )}
        </div>
      );
  }
});

function subagentLabel(item: SubagentItem): string {
  if (item.kind === "subagent") return item.label;
  return typeof item.args?.description === "string"
    ? item.args.description
    : item.summary || item.name;
}

function CcSubagentButton({ item, onView }: { item: SubagentItem; onView: () => void }) {
  const status =
    item.kind === "subagent"
      ? item.status
      : item.error
        ? "error"
        : item.done
          ? "recorded"
          : "running";
  return (
    <button
      type="button"
      onClick={onView}
      data-cc-subagent={item.id}
      className="ml-9 flex items-center gap-2 rounded-full border border-border bg-muted/30 px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          status === "running"
            ? "animate-pulse bg-status-running"
            : status === "error"
              ? "bg-status-err"
              : status === "recorded"
                ? "bg-muted-foreground"
                : "bg-status-ok",
        )}
      />
      <span className="font-medium">子代理</span>
      <span className="truncate">{subagentLabel(item)}</span>
      <ChevronRight className="ml-auto size-3.5 shrink-0" />
    </button>
  );
}

function CcToolCard({
  tool,
  defaultOpen = false,
}: {
  tool: Extract<ChatItem, { kind: "tool" }>;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const anchoredChange = useAnchoredLayoutChange();
  const argStr = tool.args ? JSON.stringify(tool.args) : "";
  const hasBody = Boolean(argStr && argStr !== "{}") || Boolean(tool.result);
  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border border-border text-xs",
        tool.error && "border-status-err/40",
      )}
    >
      <button
        type="button"
        onClick={(event) => {
          if (hasBody) anchoredChange(event.currentTarget, () => setOpen((o) => !o));
        }}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <TerminalSquare className="size-3.5 shrink-0 text-muted-foreground" />
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            !tool.done
              ? "animate-pulse bg-status-running"
              : tool.error
                ? "bg-status-err"
                : "bg-status-ok",
          )}
        />
        <span className="font-mono font-medium text-foreground">{tool.name}</span>
        {tool.summary && <span className="truncate text-muted-foreground">· {tool.summary}</span>}
        {hasBody && (
          <span className="ml-auto text-muted-foreground">
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </span>
        )}
      </button>
      {open && hasBody && (
        <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
          {argStr && argStr !== "{}" && (
            <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono text-[11px] text-muted-foreground">
              {argStr}
            </pre>
          )}
          {tool.result && (
            <pre
              className={cn(
                "overflow-x-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono text-[11px]",
                tool.error ? "text-status-err" : "text-foreground/80",
              )}
            >
              {tool.result.length > 4000
                ? tool.result.slice(0, 4000) + "\n… (truncated)"
                : tool.result}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// ── approval card (allow/deny + AskUserQuestion options) ─────────────────────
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
  const ask = req.askUser;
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
        <span className="font-mono text-sm font-semibold">{req.displayName ?? req.toolName}</span>
      </div>
      {req.description && <p className="mb-2 text-xs text-muted-foreground">{req.description}</p>}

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
          <pre className="mb-3 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono text-[11px]">
            {(JSON.stringify(req.input, null, 2) ?? "{}").slice(0, 600)}
          </pre>
          <div className="flex gap-2">
            <Button
              size="sm"
              className="flex-1"
              disabled={resolving}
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
