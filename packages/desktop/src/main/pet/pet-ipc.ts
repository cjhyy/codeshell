import { parseMimiSegmentRange } from "../../shared/mimi-records.js";
import { dlog } from "../desktop-logger.js";
import type {
  DesktopPetProjectionEvent,
  DesktopPetProjectionSnapshot,
  PetNavigationRequest,
  PetNavigationResult,
} from "./pet-state-aggregator.js";
import type { PetDispatchCommand, PetDispatchResult } from "./pet-dispatch-service.js";
import type { PetAttentionEvent, PetAttentionSnapshot } from "./pet-notice-router.js";
import {
  type PetLongTaskControlRequest,
  type PetLongTaskControlResult,
  type PetLongTaskSnapshot,
} from "@cjhyy/code-shell-pet";
import {
  isPetWorkItemId,
  MAX_PET_WORK_INBOX_DISMISSED_ITEMS,
  type PetWorkInboxSnapshot,
} from "./pet-work-inbox-store.js";
import type { PetMemoryEntry } from "./pet-memory-store.js";
import type { PetJournalEntry } from "./pet-journal-store.js";
import { randomUUID } from "node:crypto";
import type {
  MimiChatImageInput,
  MimiChatPage,
  MimiChatReadInput,
} from "../../shared/mimi-chat.js";
import { isPetChatModelKey } from "../../shared/pet-settings.js";
import type { PetFollowUpControlRequest } from "../../shared/pet-follow-up-control.js";
import type { PetFollowUpSummaryRow } from "./pet-follow-up-service.js";
import { registerPetNoticeIpc, type PetNoticeControls } from "./pet-notice-ipc.js";
import { parseMimiSessionSelection } from "./pet-session-reference-context.js";

export const PET_SNAPSHOT_CHANNEL = "pet:get-snapshot";
export const PET_WORK_MEMORY_CHANNEL = "pet:get-work-memory";
export const PET_EVENT_CHANNEL = "pet:projection-event";
export const PET_OPEN_SESSION_CHANNEL = "pet:open-session";
export const PET_DISPATCH_CHANNEL = "pet:dispatch";
export const PET_ATTENTION_SNAPSHOT_CHANNEL = "pet:get-attention";
export const PET_ATTENTION_EVENT_CHANNEL = "pet:attention-event";
export const PET_ACTIVE_SESSION_CHANNEL = "pet:set-active-session";
export const PET_ATTENTION_RECEIPT_CHANNEL = "pet:attention-receipt";
export const PET_CHAT_EVENT_CHANNEL = "pet:chat-event";
export const PET_CHAT_READ_CHANNEL = "pet:chat-read";
export const PET_CHAT_IMAGE_CHANNEL = "pet:chat-image";
export const PET_WORK_INBOX_SNAPSHOT_CHANNEL = "pet:work-inbox-dismissed-get";
export const PET_WORK_INBOX_UPDATE_CHANNEL = "pet:work-inbox-dismissed-update";
export const PET_WORK_INBOX_EVENT_CHANNEL = "pet:work-inbox-dismissed-changed";
export const PET_LONG_TASK_SNAPSHOT_CHANNEL = "pet:long-tasks-get";
export const PET_LONG_TASK_CONTROL_CHANNEL = "pet:long-task-control";
export const PET_LONG_TASK_CLEAR_TERMINAL_CHANNEL = "pet:long-tasks-clear-terminal";
export const PET_LONG_TASK_CLEAR_ONE_CHANNEL = "pet:long-task-clear";
export const PET_LONG_TASK_EVENT_CHANNEL = "pet:long-tasks-changed";
export const PET_MEMORY_LIST_CHANNEL = "pet:memories-get";
export const PET_MEMORY_ADD_CHANNEL = "pet:memory-add";
export const PET_MEMORY_UPDATE_CHANNEL = "pet:memory-update";
export const PET_MEMORY_REMOVE_CHANNEL = "pet:memory-remove";
export const PET_MEMORY_EVENT_CHANNEL = "pet:memories-changed";
export const PET_LATEST_RESULT_CHANNEL = "pet:session-latest-result";
export const PET_SUMMARIES_CHANNEL = "pet:summaries-get";
export const PET_FOLLOW_UP_CONTROL_CHANNEL = "pet:follow-up-control";
export const PET_FOLLOW_UP_EVENT_CHANNEL = "pet:follow-ups-changed";
export const PET_JOURNAL_LIST_CHANNEL = "pet:journal-get";
export const PET_JOURNAL_EVENT_CHANNEL = "pet:journal-changed";
export const PET_SEGMENT_TRANSCRIPT_CHANNEL = "pet:segment-transcript";
export const PET_PREFS_GET_CHANNEL = "pet:prefs-get";
export const PET_PREFS_SET_AUTO_EXTRACT_CHANNEL = "pet:prefs-set-auto-extract";
export const PET_SESSION_ARCHIVE_CHANNEL = "pet:session-archive";

export interface PetIpcAggregator {
  getSnapshot(): DesktopPetProjectionSnapshot;
  subscribe(listener: (event: DesktopPetProjectionEvent) => void): () => void;
  resolveNavigation(request: PetNavigationRequest): Promise<PetNavigationResult>;
}

export interface PetIpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): unknown;
  removeHandler(channel: string): unknown;
}

export interface PetIpcWindowLike {
  isDestroyed(): boolean;
  webContents: { send(channel: string, payload: unknown): void };
}

export interface PetIpcDispatcher {
  dispatch(command: PetDispatchCommand, signal?: AbortSignal): Promise<PetDispatchResult>;
}

export interface PetIpcAttention {
  getSnapshot(): PetAttentionSnapshot | Promise<PetAttentionSnapshot>;
  subscribe(listener: (event: PetAttentionEvent) => void): () => void;
  setActiveSession(sessionId: string | null, signal?: AbortSignal): void | Promise<void>;
  markReceipts(
    keys: readonly string[],
    state: "seen" | "dismissed",
    signal?: AbortSignal,
  ): void | Promise<void>;
}

export interface PetIpcWorkInbox {
  getSnapshot(): PetWorkInboxSnapshot | Promise<PetWorkInboxSnapshot>;
  add(
    ids: readonly string[],
    signal?: AbortSignal,
  ): PetWorkInboxSnapshot | Promise<PetWorkInboxSnapshot>;
  clear(signal?: AbortSignal): PetWorkInboxSnapshot | Promise<PetWorkInboxSnapshot>;
  /** Preferred transactional mutation; legacy hosts may omit it. */
  addDurably?(ids: readonly string[]): Promise<PetWorkInboxSnapshot>;
  /** Preferred transactional reset; legacy hosts may omit it. */
  clearDurably?(): Promise<PetWorkInboxSnapshot>;
  /** Resolve only after the latest mutation is durably persisted. */
  flush?(): Promise<void>;
  subscribe?(listener: (snapshot: PetWorkInboxSnapshot) => void): () => void;
}

export interface PetIpcLongTasks {
  getSnapshot(): PetLongTaskSnapshot | Promise<PetLongTaskSnapshot>;
  control(
    request: PetLongTaskControlRequest,
    signal?: AbortSignal,
  ): Promise<PetLongTaskControlResult>;
  clearTerminal(signal?: AbortSignal): Promise<PetLongTaskSnapshot>;
  clearTask(taskId: string, signal?: AbortSignal): Promise<PetLongTaskSnapshot>;
  subscribe(listener: (snapshot: PetLongTaskSnapshot) => void): () => void;
}

/** Session-like ergonomics for Mimi's durable memory: list, add, edit, remove. */
export interface PetIpcMemories {
  list(): Promise<PetMemoryEntry[]>;
  remember(text: string, signal?: AbortSignal): Promise<PetMemoryEntry>;
  update(id: string, text: string, signal?: AbortSignal): Promise<PetMemoryEntry>;
  forget(id: string, signal?: AbortSignal): Promise<PetMemoryEntry>;
  subscribe(listener: () => void): () => void;
}

/**
 * Read-only view of the topic-segment / work-memory state the Mimi chat UI can
 * surface. Backed by PetWorkMemoryStore. `segments` carries chat-message-keyed
 * boundaries; it is empty until the store records a segment start's message id
 * (see PetWorkMemorySegment) — the renderer skips unmatched boundaries.
 */
export interface PetIpcWorkMemory {
  getActiveSegmentId(): string | null;
  getSegments(): { boundaryBeforeMessageId: string; brief?: string }[];
}

/**
 * L2 disclosure reader: the newest assistant text of one on-disk session,
 * surfaced in the Pet work tree without opening the session.
 */
export interface PetIpcLatestResult {
  read(sessionId: string): Promise<{ text: string; truncated: boolean; timestamp?: number } | null>;
}

/**
 * Pull-based canonical Needs-follow-up feed: one very short actionable reminder
 * per completed session, newest first. The renderer presents these in the same
 * list exposed to Mimi's FollowUps/ManageFollowUp tools; they are not a generic
 * completed-work-tree classification. Backed by the lazy aux summary service +
 * persistent store.
 */
export interface PetIpcSummaries {
  collect(signal?: AbortSignal): Promise<PetFollowUpSummaryRow[]>;
  control?(request: PetFollowUpControlRequest, signal?: AbortSignal): Promise<unknown>;
  subscribe?(listener: () => void): () => void;
}

/** The Mimi event journal: one entry per closed topic segment, newest-first. */
export interface PetIpcJournal {
  list(): Promise<PetJournalEntry[]>;
  subscribe(listener: () => void): () => void;
  /** Read-only原文 of a segment: the pet transcript messages in [start, end). */
  readSegmentMessages(range: {
    start: number;
    end: number;
  }): Promise<Array<{ role: "user" | "assistant"; text: string }>>;
}

/** Mimi feature preferences surfaced to the settings/memory-center UI. */
export interface PetIpcPreferences {
  getAutoExtract(): Promise<boolean>;
  setAutoExtract(enabled: boolean): Promise<boolean>;
}

export interface PetIpcSessionArchive {
  archive(sessionId: string): Promise<{ ok: true }>;
}

function parseMimiChatRead(value: unknown): MimiChatReadInput {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("invalid Mimi chat read");
  const { beforeSeq, limit, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length > 0 ||
    (beforeSeq !== undefined && !Number.isSafeInteger(beforeSeq)) ||
    (limit !== undefined && !Number.isSafeInteger(limit))
  )
    throw Error("invalid Mimi chat read");
  return {
    ...(typeof beforeSeq === "number" && { beforeSeq }),
    ...(typeof limit === "number" && { limit }),
  };
}

function parseMimiChatImage(args: unknown[]): MimiChatImageInput {
  const { seq, path, ...rest } = (args[0] ?? {}) as Record<string, unknown>;
  if (
    args.length !== 1 ||
    Object.keys(rest).length > 0 ||
    !Number.isSafeInteger(seq) ||
    typeof path !== "string" ||
    !path
  )
    throw Error("invalid Mimi chat image");
  return { seq: seq as number, path };
}

function afterReady<T>(ready: Promise<void> | undefined, callback: () => T): T | Promise<T> {
  return ready ? ready.then(callback) : callback();
}

function parseNavigationRequest(value: unknown): PetNavigationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid navigation request");
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set([
    "agentSessionId",
    "snapshotVersion",
    "generation",
    "requestId",
    "routeGeneration",
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    throw new Error("invalid navigation request");
  }
  if (
    typeof record.agentSessionId !== "string" ||
    !record.agentSessionId ||
    typeof record.snapshotVersion !== "number" ||
    !Number.isSafeInteger(record.snapshotVersion) ||
    typeof record.generation !== "number" ||
    !Number.isSafeInteger(record.generation) ||
    (record.requestId !== undefined && typeof record.requestId !== "string") ||
    (record.routeGeneration !== undefined &&
      (typeof record.routeGeneration !== "number" || !Number.isSafeInteger(record.routeGeneration)))
  ) {
    throw new Error("invalid navigation request");
  }
  return record as unknown as PetNavigationRequest;
}

function parseDispatchCommand(value: unknown): PetDispatchCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid pet command");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string") throw new Error("invalid pet command");
  switch (record.type) {
    case "get_global_status":
    case "list_pending":
      if (Object.keys(record).length !== 1) throw new Error("invalid pet command");
      return { type: record.type };
    case "stop_chat":
      if (
        Object.keys(record).some((key) => key !== "type" && key !== "clientMessageId") ||
        (record.clientMessageId !== undefined &&
          (typeof record.clientMessageId !== "string" || !record.clientMessageId.trim()))
      ) {
        throw new Error("invalid pet command");
      }
      return {
        type: "stop_chat",
        ...(typeof record.clientMessageId === "string"
          ? { clientMessageId: record.clientMessageId }
          : {}),
      };
    case "chat":
      if (
        Object.keys(record).some(
          (key) =>
            key !== "type" &&
            key !== "message" &&
            key !== "clientMessageId" &&
            key !== "model" &&
            key !== "preferredProjectPath" &&
            key !== "recentSessions",
        ) ||
        typeof record.message !== "string" ||
        !record.message.trim() ||
        (record.clientMessageId !== undefined &&
          (typeof record.clientMessageId !== "string" || !record.clientMessageId.trim())) ||
        (record.model !== undefined &&
          (!isPetChatModelKey(record.model) || record.model.length > 256)) ||
        (record.preferredProjectPath !== undefined &&
          (typeof record.preferredProjectPath !== "string" ||
            !record.preferredProjectPath.trim() ||
            record.preferredProjectPath.length > 4_096)) ||
        (record.recentSessions !== undefined && record.message.trim().toLowerCase() === "/clear")
      ) {
        throw new Error("invalid pet command");
      }
      return {
        type: "chat",
        message: record.message,
        ...(typeof record.clientMessageId === "string"
          ? { clientMessageId: record.clientMessageId }
          : {}),
        ...(typeof record.model === "string" ? { model: record.model } : {}),
        ...(record.recentSessions !== undefined
          ? { recentSessions: parseMimiSessionSelection(record.recentSessions) }
          : {}),
        ...(typeof record.preferredProjectPath === "string"
          ? { preferredProjectPath: record.preferredProjectPath }
          : {}),
      };
    case "open_session":
      if (Object.keys(record).some((key) => key !== "type" && key !== "target")) {
        throw new Error("invalid pet command");
      }
      return { type: "open_session", target: parseNavigationRequest(record.target) };
    default:
      if (Object.keys(record).length !== 1) throw new Error("invalid pet command");
      return { type: record.type } as PetDispatchCommand;
  }
}

function parseWorkInboxUpdate(
  value: unknown,
): { action: "add"; ids: string[] } | { action: "clear" } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid work inbox update");
  }
  const record = value as Record<string, unknown>;
  if (record.action === "clear") {
    if (Object.keys(record).length !== 1) throw new Error("invalid work inbox update");
    return { action: "clear" };
  }
  if (
    record.action !== "add" ||
    Object.keys(record).some((key) => key !== "action" && key !== "ids") ||
    !Array.isArray(record.ids) ||
    record.ids.length > MAX_PET_WORK_INBOX_DISMISSED_ITEMS ||
    record.ids.some((id) => !isPetWorkItemId(id))
  ) {
    throw new Error("invalid work inbox update");
  }
  return { action: "add", ids: record.ids as string[] };
}

function parseFollowUpControl(value: unknown): PetFollowUpControlRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid follow-up control");
  }
  const row = value as Record<string, unknown>;
  const reschedule = row.action === "reschedule";
  const keys = reschedule
    ? ["action", "followUpId", "expectedRevision", "wakeAt", "timezone"]
    : ["action", "followUpId", "expectedRevision"];
  if (
    Object.keys(row).some((key) => !keys.includes(key)) ||
    !["cancel", "complete", "dismiss", "reschedule"].includes(String(row.action)) ||
    typeof row.followUpId !== "string" ||
    // Registered follow-ups are schedule rules: the id is the rule id.
    !/^rule-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(row.followUpId) ||
    !Number.isSafeInteger(row.expectedRevision) ||
    Number(row.expectedRevision) < 1 ||
    (reschedule &&
      (!Number.isSafeInteger(row.wakeAt) ||
        Number(row.wakeAt) <= Date.now() ||
        typeof row.timezone !== "string" ||
        row.timezone.length > 100))
  )
    throw new Error("invalid follow-up control");
  return row as PetFollowUpControlRequest;
}

function parseLongTaskControl(value: unknown): PetLongTaskControlRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid Pet long-task control");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== "taskId" && key !== "action") ||
    typeof record.taskId !== "string" ||
    !/^pet-task-[a-f0-9]{24}$/u.test(record.taskId) ||
    (record.action !== "pause" &&
      record.action !== "resume" &&
      record.action !== "retry" &&
      record.action !== "cancel")
  ) {
    throw new Error("invalid Pet long-task control");
  }
  return { taskId: record.taskId, action: record.action };
}

function parseLongTaskClear(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid Pet long-task cleanup");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== "taskId") ||
    typeof record.taskId !== "string" ||
    !/^pet-task-[a-f0-9]{24}$/u.test(record.taskId)
  ) {
    throw new Error("invalid Pet long-task cleanup");
  }
  return record.taskId;
}

export function registerPetIpc(options: {
  ipcMain: PetIpcMainLike;
  aggregator: PetIpcAggregator;
  windows: () => readonly PetIpcWindowLike[];
  dispatcher?: PetIpcDispatcher;
  attention?: PetIpcAttention;
  workInbox?: PetIpcWorkInbox;
  workMemory?: PetIpcWorkMemory;
  longTasks?: PetIpcLongTasks;
  memories?: PetIpcMemories;
  recordAuthority?: (event: unknown) => AbortSignal;
  recordWindows?: () => readonly PetIpcWindowLike[];
  latestResult?: PetIpcLatestResult;
  summaries?: PetIpcSummaries;
  journal?: PetIpcJournal;
  preferences?: PetIpcPreferences;
  sessionArchive?: PetIpcSessionArchive;
  /** Mimi's chat log (pet:chat-read); new lines arrive on pet:chat-event. */
  chat?: {
    read(input: MimiChatReadInput): Promise<MimiChatPage>;
    /** Reads an image the chat row names (pet:chat-image). */
    image(path: string): Promise<string | null>;
  };
  /** Session bell, system rule and notification settings state (pet:notices:*). */
  notices?: PetNoticeControls;
  /** Register handlers immediately while their backing indexes hydrate. */
  ready?: Promise<void>;
}): () => void {
  options.ipcMain.handle(PET_SNAPSHOT_CHANNEL, (_event, ...args) => {
    if (args.length > 0) throw new Error("pet:getSnapshot does not accept arguments");
    return afterReady(options.ready, () => options.aggregator.getSnapshot());
  });
  options.ipcMain.handle(PET_WORK_MEMORY_CHANNEL, (_event, ...args) => {
    if (args.length > 0) throw new Error("pet:get-work-memory does not accept arguments");
    return afterReady(options.ready, () => ({
      activeSegmentId: options.workMemory?.getActiveSegmentId() ?? null,
      segments: options.workMemory?.getSegments() ?? [],
    }));
  });
  options.ipcMain.handle(PET_OPEN_SESSION_CHANNEL, (_event, ...args) => {
    if (args.length !== 1) throw new Error("invalid navigation request");
    const request = parseNavigationRequest(args[0]);
    return afterReady(options.ready, () => options.aggregator.resolveNavigation(request));
  });
  if (options.dispatcher) {
    options.ipcMain.handle(PET_DISPATCH_CHANNEL, (_event, ...args) => {
      if (args.length !== 1) throw new Error("invalid pet command");
      const signal = options.recordAuthority?.(_event);
      const parsed = parseDispatchCommand(args[0]);
      return afterReady(options.ready, async () => {
        signal?.throwIfAborted();
        if (parsed.type !== "chat") return options.dispatcher!.dispatch(parsed, signal);
        // The Desktop Host writes the message and Mimi's answer to her chat;
        // every window shows them from there.
        return options.dispatcher!.dispatch(
          { ...parsed, clientMessageId: parsed.clientMessageId ?? `pet-${randomUUID()}` },
          signal,
        );
      });
    });
  }
  if (options.attention) {
    options.ipcMain.handle(PET_ATTENTION_SNAPSHOT_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) throw new Error("pet attention snapshot does not accept arguments");
      return afterReady(options.ready, () => options.attention!.getSnapshot());
    });
    options.ipcMain.handle(PET_ACTIVE_SESSION_CHANNEL, (_event, ...args) => {
      if (args.length !== 1 || (args[0] !== null && typeof args[0] !== "string")) {
        throw new Error("invalid active session");
      }
      const sessionId = args[0] as string | null;
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, async () => {
        signal?.throwIfAborted();
        await options.attention!.setActiveSession(sessionId, signal);
        return { ok: true };
      });
    });
    options.ipcMain.handle(PET_ATTENTION_RECEIPT_CHANNEL, (_event, ...args) => {
      const payload = args[0] as { keys?: unknown; state?: unknown } | undefined;
      if (
        args.length !== 1 ||
        !payload ||
        !Array.isArray(payload.keys) ||
        payload.keys.length > 1_000 ||
        payload.keys.some((key) => typeof key !== "string" || !key.length || key.length > 4_096) ||
        (payload.state !== "seen" && payload.state !== "dismissed")
      ) {
        throw new Error("invalid attention receipt");
      }
      const keys = payload.keys as string[];
      const receiptState = payload.state as "seen" | "dismissed";
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, async () => {
        signal?.throwIfAborted();
        await options.attention!.markReceipts(keys, receiptState, signal);
        return { ok: true };
      });
    });
  }
  if (options.workInbox) {
    options.ipcMain.handle(PET_WORK_INBOX_SNAPSHOT_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) throw new Error("work inbox snapshot does not accept arguments");
      return afterReady(options.ready, () => options.workInbox!.getSnapshot());
    });
    options.ipcMain.handle(PET_WORK_INBOX_UPDATE_CHANNEL, (_event, ...args) => {
      if (args.length !== 1) throw new Error("invalid work inbox update");
      const signal = options.recordAuthority?.(_event);
      const update = parseWorkInboxUpdate(args[0]);
      return afterReady(options.ready, async () => {
        let snapshot: PetWorkInboxSnapshot;
        if (update.action === "clear") {
          snapshot = options.workInbox!.clearDurably
            ? await options.workInbox!.clearDurably!()
            : await options.workInbox!.clear(signal);
        } else {
          snapshot = options.workInbox!.addDurably
            ? await options.workInbox!.addDurably!(update.ids)
            : await options.workInbox!.add(update.ids, signal);
        }
        if (
          (update.action === "clear" && !options.workInbox!.clearDurably) ||
          (update.action === "add" && !options.workInbox!.addDurably)
        ) {
          await options.workInbox!.flush?.();
        }
        if (!options.workInbox!.subscribe) {
          for (const window of options.windows()) {
            if (!window.isDestroyed())
              window.webContents.send(PET_WORK_INBOX_EVENT_CHANNEL, snapshot);
          }
        }
        return snapshot;
      });
    });
  }
  if (options.longTasks) {
    options.ipcMain.handle(PET_LONG_TASK_SNAPSHOT_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) throw new Error("Pet long-task snapshot does not accept arguments");
      options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.longTasks!.getSnapshot());
    });
    options.ipcMain.handle(PET_LONG_TASK_CONTROL_CHANNEL, (_event, ...args) => {
      if (args.length !== 1) throw new Error("invalid Pet long-task control");
      const request = parseLongTaskControl(args[0]);
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.longTasks!.control(request, signal));
    });
    options.ipcMain.handle(PET_LONG_TASK_CLEAR_TERMINAL_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) {
        throw new Error("Pet ended long-task cleanup does not accept arguments");
      }
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.longTasks!.clearTerminal(signal));
    });
    options.ipcMain.handle(PET_LONG_TASK_CLEAR_ONE_CHANNEL, (_event, ...args) => {
      if (args.length !== 1) throw new Error("invalid Pet long-task cleanup");
      const taskId = parseLongTaskClear(args[0]);
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.longTasks!.clearTask(taskId, signal));
    });
  }
  if (options.memories) {
    options.ipcMain.handle(PET_MEMORY_LIST_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) throw new Error("Pet memory list does not accept arguments");
      options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.memories!.list());
    });
    options.ipcMain.handle(PET_MEMORY_ADD_CHANNEL, (_event, ...args) => {
      if (args.length !== 1 || typeof args[0] !== "string") {
        throw new Error("invalid Pet memory text");
      }
      const text = args[0];
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.memories!.remember(text, signal));
    });
    options.ipcMain.handle(PET_MEMORY_UPDATE_CHANNEL, (_event, ...args) => {
      const payload = args[0] as { id?: unknown; text?: unknown } | undefined;
      if (
        args.length !== 1 ||
        !payload ||
        typeof payload !== "object" ||
        typeof payload.id !== "string" ||
        typeof payload.text !== "string"
      ) {
        throw new Error("invalid Pet memory update");
      }
      const { id, text } = payload as { id: string; text: string };
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.memories!.update(id, text, signal));
    });
    options.ipcMain.handle(PET_MEMORY_REMOVE_CHANNEL, (_event, ...args) => {
      if (args.length !== 1 || typeof args[0] !== "string") {
        throw new Error("invalid Pet memory id");
      }
      const id = args[0];
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.memories!.forget(id, signal));
    });
  }
  if (options.latestResult) {
    options.ipcMain.handle(PET_LATEST_RESULT_CHANNEL, (_event, ...args) => {
      if (
        args.length !== 1 ||
        typeof args[0] !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(args[0])
      ) {
        throw new Error("invalid session id");
      }
      const sessionId = args[0];
      return afterReady(options.ready, () => options.latestResult!.read(sessionId));
    });
  }
  if (options.summaries) {
    options.ipcMain.handle(PET_SUMMARIES_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) throw new Error("pet:summaries-get does not accept arguments");
      const signal = options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.summaries!.collect(signal));
    });
    if (options.summaries.control) {
      options.ipcMain.handle(PET_FOLLOW_UP_CONTROL_CHANNEL, (_event, ...args) => {
        if (args.length !== 1) throw new Error("invalid follow-up control");
        const request = parseFollowUpControl(args[0]);
        const signal = options.recordAuthority?.(_event);
        return afterReady(options.ready, () => options.summaries!.control!(request, signal));
      });
    }
  }
  if (options.chat) {
    options.ipcMain.handle(PET_CHAT_READ_CHANNEL, (_event, ...args) => {
      if (args.length > 1) throw Error("invalid Mimi chat read");
      const input = parseMimiChatRead(args[0]);
      return afterReady(options.ready, () => options.chat!.read(input));
    });
    options.ipcMain.handle(PET_CHAT_IMAGE_CHANNEL, (_event, ...args) => {
      const { seq, path } = parseMimiChatImage(args);
      return afterReady(options.ready, async () => {
        // The Host's own log says which files a row carries, never the window.
        const { entries } = await options.chat!.read({ beforeSeq: seq + 1, limit: 1 });
        const image = entries.find(
          (entry) =>
            entry.seq === seq &&
            entry.attachments?.some((item) => item.kind === "image" && item.path === path),
        );
        return image ? options.chat!.image(path) : null;
      });
    });
  }
  if (options.journal) {
    options.ipcMain.handle(PET_JOURNAL_LIST_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) throw new Error("pet:journal-get does not accept arguments");
      options.recordAuthority?.(_event);
      return afterReady(options.ready, () => options.journal!.list());
    });
    options.ipcMain.handle(PET_SEGMENT_TRANSCRIPT_CHANNEL, (_event, ...args) => {
      if (args.length !== 1) throw Error("invalid segment transcript range");
      const range = parseMimiSegmentRange(args[0]);
      return afterReady(options.ready, () => options.journal!.readSegmentMessages(range));
    });
  }
  if (options.preferences) {
    options.ipcMain.handle(PET_PREFS_GET_CHANNEL, (_event, ...args) => {
      if (args.length !== 0) throw new Error("pet:prefs-get does not accept arguments");
      return afterReady(options.ready, async () => ({
        autoExtract: await options.preferences!.getAutoExtract(),
      }));
    });
    options.ipcMain.handle(PET_PREFS_SET_AUTO_EXTRACT_CHANNEL, (_event, ...args) => {
      if (args.length !== 1 || typeof args[0] !== "boolean") {
        throw new Error("invalid Pet auto-extract preference");
      }
      const enabled = args[0];
      return afterReady(options.ready, () => options.preferences!.setAutoExtract(enabled));
    });
  }
  if (options.sessionArchive) {
    options.ipcMain.handle(PET_SESSION_ARCHIVE_CHANNEL, (_event, ...args) => {
      if (
        args.length !== 1 ||
        typeof args[0] !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(args[0])
      ) {
        throw new Error("invalid Pet session archive request");
      }
      return afterReady(options.ready, () => options.sessionArchive!.archive(args[0] as string));
    });
  }
  const disposeNotices = options.notices
    ? registerPetNoticeIpc({
        ipcMain: options.ipcMain,
        windows: options.windows,
        controls: options.notices,
        document: options.recordAuthority,
      })
    : undefined;
  const unsubscribeMemories = options.memories?.subscribe(() => {
    void Promise.resolve(options.memories!.list())
      .then((entries) => {
        for (const window of (options.recordWindows ?? options.windows)()) {
          if (!window.isDestroyed()) window.webContents.send(PET_MEMORY_EVENT_CHANNEL, entries);
        }
      })
      .catch((err) => dlog("main", "pet.memories.refresh.failed", { error: String(err) }));
  });
  const unsubscribeFollowUps = options.summaries?.subscribe?.(() => {
    for (const window of options.windows()) {
      if (!window.isDestroyed()) window.webContents.send(PET_FOLLOW_UP_EVENT_CHANNEL, null);
    }
  });
  const unsubscribeJournal = options.journal?.subscribe(() => {
    void Promise.resolve(options.journal!.list())
      .then((entries) => {
        for (const window of (options.recordWindows ?? options.windows)()) {
          if (!window.isDestroyed()) window.webContents.send(PET_JOURNAL_EVENT_CHANNEL, entries);
        }
      })
      .catch((err) => dlog("main", "pet.journal.refresh.failed", { error: String(err) }));
  });
  const unsubscribe = options.aggregator.subscribe((event) => {
    for (const window of options.windows()) {
      if (!window.isDestroyed()) window.webContents.send(PET_EVENT_CHANNEL, event);
    }
  });
  const unsubscribeAttention = options.attention?.subscribe((event) => {
    for (const window of options.windows()) {
      if (!window.isDestroyed()) window.webContents.send(PET_ATTENTION_EVENT_CHANNEL, event);
    }
  });
  const unsubscribeLongTasks = options.longTasks?.subscribe((snapshot) => {
    for (const window of options.windows()) {
      if (!window.isDestroyed()) window.webContents.send(PET_LONG_TASK_EVENT_CHANNEL, snapshot);
    }
  });
  const unsubscribeWorkInbox = options.workInbox?.subscribe?.((snapshot) => {
    for (const window of (options.recordWindows ?? options.windows)()) {
      if (!window.isDestroyed()) window.webContents.send(PET_WORK_INBOX_EVENT_CHANNEL, snapshot);
    }
  });
  return () => {
    unsubscribe();
    disposeNotices?.();
    unsubscribeAttention?.();
    unsubscribeLongTasks?.();
    unsubscribeWorkInbox?.();
    unsubscribeMemories?.();
    unsubscribeFollowUps?.();
    unsubscribeJournal?.();
    options.ipcMain.removeHandler(PET_SNAPSHOT_CHANNEL);
    options.ipcMain.removeHandler(PET_WORK_MEMORY_CHANNEL);
    options.ipcMain.removeHandler(PET_OPEN_SESSION_CHANNEL);
    if (options.dispatcher) options.ipcMain.removeHandler(PET_DISPATCH_CHANNEL);
    if (options.attention) {
      options.ipcMain.removeHandler(PET_ATTENTION_SNAPSHOT_CHANNEL);
      options.ipcMain.removeHandler(PET_ACTIVE_SESSION_CHANNEL);
      options.ipcMain.removeHandler(PET_ATTENTION_RECEIPT_CHANNEL);
    }
    if (options.workInbox) {
      options.ipcMain.removeHandler(PET_WORK_INBOX_SNAPSHOT_CHANNEL);
      options.ipcMain.removeHandler(PET_WORK_INBOX_UPDATE_CHANNEL);
    }
    if (options.longTasks) {
      options.ipcMain.removeHandler(PET_LONG_TASK_SNAPSHOT_CHANNEL);
      options.ipcMain.removeHandler(PET_LONG_TASK_CONTROL_CHANNEL);
      options.ipcMain.removeHandler(PET_LONG_TASK_CLEAR_TERMINAL_CHANNEL);
      options.ipcMain.removeHandler(PET_LONG_TASK_CLEAR_ONE_CHANNEL);
    }
    if (options.memories) {
      options.ipcMain.removeHandler(PET_MEMORY_LIST_CHANNEL);
      options.ipcMain.removeHandler(PET_MEMORY_ADD_CHANNEL);
      options.ipcMain.removeHandler(PET_MEMORY_UPDATE_CHANNEL);
      options.ipcMain.removeHandler(PET_MEMORY_REMOVE_CHANNEL);
    }
    if (options.latestResult) options.ipcMain.removeHandler(PET_LATEST_RESULT_CHANNEL);
    if (options.summaries) options.ipcMain.removeHandler(PET_SUMMARIES_CHANNEL);
    if (options.summaries?.control) options.ipcMain.removeHandler(PET_FOLLOW_UP_CONTROL_CHANNEL);
    if (options.chat) {
      options.ipcMain.removeHandler(PET_CHAT_READ_CHANNEL);
      options.ipcMain.removeHandler(PET_CHAT_IMAGE_CHANNEL);
    }
    if (options.journal) {
      options.ipcMain.removeHandler(PET_JOURNAL_LIST_CHANNEL);
      options.ipcMain.removeHandler(PET_SEGMENT_TRANSCRIPT_CHANNEL);
    }
    if (options.preferences) {
      options.ipcMain.removeHandler(PET_PREFS_GET_CHANNEL);
      options.ipcMain.removeHandler(PET_PREFS_SET_AUTO_EXTRACT_CHANNEL);
    }
    if (options.sessionArchive) {
      options.ipcMain.removeHandler(PET_SESSION_ARCHIVE_CHANNEL);
    }
  };
}
