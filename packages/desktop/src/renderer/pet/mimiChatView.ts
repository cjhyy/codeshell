import {
  mimiChatRows,
  type MimiChatDelivery,
  type MimiChatEntry,
  type MimiChatView,
  type MimiChatWork,
} from "../../shared/mimi-chat";
import type { PetDelegationReceipt, PetDelegationReceiptGroup } from "../../preload/pet-api";
import type {
  MimiReferenceStatus,
  MimiSessionSelection,
} from "../../shared/mimi-session-references";
import type { Message } from "../types";
import { visiblePetAssistantText } from "./petChatRouting";
import type { PetChatFailure, PetChatSubmission } from "./petChatSubmission";
import type { PetChatReferenceInput } from "./petStateReducer";

/**
 * Tools whose outcome the host confirms: once Mimi used one in a turn, what she
 * says next is not shown live (the host's text is the reply).
 */
export const PET_REPLY_TOOLS: ReadonlySet<string> = new Set([
  "DelegateWork",
  "GatewayReply",
  "SendMessage",
  "BindConversationSession",
]);

export interface PetChatImage {
  path: string;
  name: string;
  mime?: string;
  cwd: string | null;
  sessionId?: string;
  /** The chat row that carries the image. A file outside a Session's own
   * attachments is read through that row. */
  seq?: number;
}

export interface PetChatFile {
  path: string;
  name: string;
}

/** One bubble (or divider) of Mimi's chat. */
export interface PetChatRow {
  id: string;
  role: "user" | "assistant" | "delegation" | "segment-divider" | "system";
  text: string;
  /** A divider that opens a new topic (its text is the earlier topic's brief). */
  topic?: boolean;
  /** Where an owner message came from, when it was not this desktop. */
  source?: string;
  images?: PetChatImage[];
  files?: PetChatFile[];
  delegation?: PetDelegationReceipt;
  inputStatus?: "queued" | "merged";
  referenceStatus?: MimiReferenceStatus;
  /** A send that never reached Mimi's chat. */
  failure?: PetChatFailure;
  /** What Mimi said before a tool call. */
  progress?: boolean;
  /** Still being said: not written to her chat yet. */
  draft?: boolean;
  delivery?: MimiChatDelivery;
  /** Corrected after it was first shown. */
  edited?: boolean;
  /** The Work Session the message is about. */
  work?: MimiChatWork;
  /** A failed turn's raw error. */
  error?: string;
  /** The owner message a failed turn answers, to send again. */
  retry?: { text: string; selection?: MimiSessionSelection; needsReferences?: true };
}

/** A message sent from this window that Mimi's chat does not show yet. */
export interface PetPendingSend extends PetChatSubmission {
  queued?: boolean;
  failure?: Pick<PetChatFailure, "error" | "retryable">;
}

/** What Mimi says in the turn still running; none of it is in her chat yet. */
export interface PetChatDraft {
  /** The message the turn answers (its leader). */
  turnId: string;
  /** What she said so far; `progress` when a tool call followed it. */
  segments: Array<{ text: string; progress: boolean }>;
  /** She used a reply tool: the host's confirmed text will be the reply. */
  confirming: boolean;
}

/**
 * The live draft of `turnId` from the stream folded for that turn alone. It
 * follows the rule the Host writes her rows by: a text something followed
 * (a tool call or more text) is progress, and nothing she says after a reply
 * tool is shown (the host's confirmed text is the reply).
 */
export function petChatDraft(
  turnId: string | undefined,
  messages: readonly Message[],
): PetChatDraft | null {
  if (!turnId) return null;
  const segments: PetChatDraft["segments"] = [];
  let confirming = false;
  const settle = (): void => {
    for (const segment of segments) segment.progress = true;
  };
  for (const message of messages) {
    if (message.kind === "tool") {
      if (PET_REPLY_TOOLS.has(message.toolName)) confirming = true;
      settle();
      continue;
    }
    if (confirming || message.kind !== "assistant") continue;
    const text = visiblePetAssistantText(message.text);
    if (!text) continue;
    settle();
    segments.push({ text, progress: false });
  }
  return { turnId, segments, confirming };
}

const SESSION_ATTACHMENT = /^(.*)[\\/]\.code-shell[\\/]attachments[\\/]([^\\/]+)[\\/]/u;

function attachmentPathContext(path: string): { cwd: string | null; sessionId?: string } {
  const match = SESSION_ATTACHMENT.exec(path);
  if (!match) return { cwd: null };
  return {
    cwd: match[1] || (path.startsWith("/") ? "/" : null),
    ...(match[2] ? { sessionId: match[2] } : {}),
  };
}

function media({ attachments = [], seq }: Pick<MimiChatEntry, "attachments" | "seq">) {
  const images: PetChatImage[] = [];
  const files: PetChatFile[] = [];
  for (const item of attachments) {
    if (item.kind === "image")
      images.push({
        path: item.path,
        name: item.name,
        ...(item.mime && { mime: item.mime }),
        ...attachmentPathContext(item.path),
        seq,
      });
    else files.push({ path: item.path, name: item.name });
  }
  return { ...(images.length && { images }), ...(files.length && { files }) };
}

function entryRow(
  entry: MimiChatEntry,
  view: MimiChatView,
  sourceLabel: (from: string) => string | undefined,
  referenceInputs: ReadonlyMap<string, PetChatReferenceInput> | undefined,
): PetChatRow {
  const base = { id: entry.id, text: entry.text, ...media(entry) };
  if (entry.who === "you") {
    const source = entry.from ? sourceLabel(entry.from) : undefined;
    const referenceStatus = referenceInputs?.get(entry.id)?.status;
    return {
      ...base,
      role: "user",
      ...(source && { source }),
      ...(entry.input && { inputStatus: entry.input }),
      ...(referenceStatus && { referenceStatus }),
    };
  }
  if (entry.kind === "divider")
    return { ...base, role: "segment-divider", ...(entry.before && { topic: true }) };
  if (entry.kind === "work" && entry.work)
    return {
      ...base,
      role: "delegation",
      delegation: {
        clientMessageId: entry.id,
        task: entry.text || entry.work.title,
        workspacePath: entry.work.workspace ?? null,
        sessionId: entry.work.sessionId,
        ...(entry.work.taskId && { taskId: entry.work.taskId }),
        reusedSession: entry.work.resumed === true,
      },
    };
  if (entry.who === "system") {
    const owner = entry.answers ? view.entries.get(entry.answers) : undefined;
    const selection = owner && referenceInputs?.get(owner.id)?.selection;
    return {
      ...base,
      role: "system",
      ...(entry.error && { error: entry.error }),
      ...(entry.error &&
        owner?.who === "you" &&
        owner.from === "desktop" &&
        owner.text.trim() && {
          retry: {
            text: owner.text,
            ...(selection
              ? { selection }
              : owner.hadSessionReferences
                ? { needsReferences: true }
                : {}),
          },
        }),
    };
  }
  return {
    ...base,
    role: "assistant",
    ...(entry.kind === "progress" && { progress: true }),
    ...(entry.delivery && { delivery: entry.delivery }),
    ...(entry.edited && { edited: true }),
    ...(entry.work && { work: entry.work }),
  };
}

/**
 * Whether a send still has something to show: her chat does not have it, or
 * has the message but nothing that answers it while the turn is known to have
 * failed (its closing row is on the way, or could not be written).
 */
export function isPetSendPending(view: MimiChatView, send: PetPendingSend): boolean {
  if (!view.entries.has(send.clientMessageId)) return true;
  if (!send.failure || send.failure.retryable) return false;
  for (const entry of view.entries.values())
    if (entry.answers === send.clientMessageId) return false;
  return true;
}

function pendingRow(send: PetPendingSend, referenceStatus?: MimiReferenceStatus): PetChatRow {
  const { failure, queued, ...submission } = send;
  return {
    id: send.clientMessageId,
    role: "user",
    text: send.message,
    ...(referenceStatus && { referenceStatus }),
    ...(queued && !failure && { inputStatus: "queued" as const }),
    ...(failure && { failure: { ...submission, ...failure } }),
  };
}

/**
 * Mimi's chat as bubbles: one row per row of her chat, in the order they were
 * written; then this window's sends that her chat does not show yet; then
 * what she is saying right now, until the rows that answer it arrive.
 */
export function selectMimiChatRows(input: {
  view: MimiChatView;
  pending?: readonly PetPendingSend[];
  draft?: PetChatDraft | null;
  sourceLabel?: (from: string) => string | undefined;
  referenceSessionId?: string | null;
  referenceInputs?: ReadonlyMap<string, PetChatReferenceInput>;
}): PetChatRow[] {
  const { view, pending = [], draft, referenceSessionId, referenceInputs } = input;
  const sourceLabel = input.sourceLabel ?? (() => undefined);
  const entries = mimiChatRows(view);
  const rows = entries.map((entry) => entryRow(entry, view, sourceLabel, referenceInputs));
  for (const send of pending) {
    const shown = rows.find((row) => row.id === send.clientMessageId);
    if (shown) {
      if (isPetSendPending(view, send)) shown.failure = pendingRow(send).failure;
      continue;
    }
    if (
      referenceSessionId === undefined ||
      !send.recentSessions ||
      send.recentSessions.petSessionId === referenceSessionId
    )
      rows.push(pendingRow(send, referenceInputs?.get(send.clientMessageId)?.status));
  }
  if (!draft?.segments.length) return rows;
  // Only an owner message's turn is drafted: internal turns show as busy.
  const owned =
    view.entries.get(draft.turnId)?.who === "you" ||
    pending.some((send) => send.clientMessageId === draft.turnId);
  if (!owned || entries.some((entry) => entry.answers === draft.turnId)) return rows;
  draft.segments.forEach(({ text, progress }, index) =>
    rows.push({
      id: `draft:${draft.turnId}:${index}`,
      role: "assistant",
      text,
      draft: true,
      ...(progress && { progress: true }),
    }),
  );
  return rows;
}

/** The work Mimi started, grouped by the message that asked for it. */
export function mimiDelegationGroups(view: MimiChatView): PetDelegationReceiptGroup[] {
  const groups = new Map<string, PetDelegationReceiptGroup>();
  for (const entry of mimiChatRows(view)) {
    if (entry.kind !== "work" || !entry.work) continue;
    const origin = entry.answers ?? entry.id;
    const group = groups.get(origin) ?? {
      originClientMessageId: origin,
      delegations: [],
      createdAt: entry.at,
    };
    group.delegations.push({
      clientMessageId: entry.id,
      task: entry.text || entry.work.title,
      workspacePath: entry.work.workspace ?? null,
      sessionId: entry.work.sessionId,
      ...(entry.work.taskId && { taskId: entry.work.taskId }),
      reusedSession: entry.work.resumed === true,
    });
    groups.set(origin, group);
  }
  return [...groups.values()];
}
