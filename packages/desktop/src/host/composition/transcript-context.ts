import { join } from "node:path";
import { SessionManager, sessionMainRoot } from "@cjhyy/code-shell-core";
import {
  itemHistoryAttachments,
  splitAttachmentReferences,
  type InputAttachmentMeta,
} from "@cjhyy/code-shell-core/internal";
import { readSessionAttachment } from "@cjhyy/code-shell-host/session-v2";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { assertDesktopSessionId } from "../../main/session-validation.js";
import { getSessionEvents } from "../../main/rawTranscript.js";
import { buildExternalRuntimeHandoffFromEvents } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";

type Input = ShellBusinessOperations["transcripts/context"]["input"];
const MAX_MESSAGE = 12_000;

/** The text of one transcript message (its text blocks); undefined when it has none. */
function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text"
        ? String((block as { text?: unknown }).text ?? "")
        : "",
    )
    .join("")
    .trim();
  return text || undefined;
}

type Message = { id: string; type: string; data: Record<string, unknown> };

function userInput({ type, data }: Message) {
  return (
    type === "message" &&
    data.role === "user" &&
    data.injected !== true &&
    (data.authority === undefined || data.authority === "user")
  );
}

/** Bind the notice to the transcript event before another message arrives. */
export function lastUserMessageIn(events: readonly Message[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (!userInput(event)) continue;
    const text = messageText(event.data.content);
    return event.data.historyAttachments || (text && text.length <= MAX_MESSAGE)
      ? event.id
      : undefined;
  }
  return undefined;
}

type Retry = ShellBusinessOperations["transcripts/retryInput"];
export type RetryInputResult = Retry["result"];
export async function readRetryInput(
  root: string,
  { sessionId, messageId }: Retry["input"],
): Promise<Retry["result"]> {
  assertDesktopSessionId(sessionId);
  const events = (await getSessionEvents(sessionId, undefined, root)).filter(
    (e) => e.id === messageId,
  );
  const event = events[0];
  if (!event || events.length !== 1 || !userInput(event)) return { status: "missing" };
  const { content, historyAttachments } = event.data;
  const raw = messageText(content);
  const history = itemHistoryAttachments(historyAttachments);
  if (historyAttachments === undefined) {
    if (
      (Array.isArray(content) && content.some((block) => block?.type !== "text")) ||
      (raw && splitAttachmentReferences(raw).references.length)
    )
      return { status: "unavailable" };
    return raw && raw.length <= MAX_MESSAGE
      ? { status: "ready", text: raw }
      : { status: "missing" };
  }
  if (!history?.files.length || history.unavailable) return { status: "unavailable" };
  const state = SessionManager.readSessionState(sessionId, root);
  const cwd = state && sessionMainRoot(state);
  if (!cwd) return { status: "unavailable" };
  const text =
    history.text.trim() ||
    (raw && splitAttachmentReferences(raw).text.trim()) ||
    history.files.map((file) => file.name).join(", ");
  if (text.length > MAX_MESSAGE) return { status: "unavailable" };
  const attachments: InputAttachmentMeta[] = [];
  const signal = AbortSignal.timeout(15000);
  for (const file of history.files) {
    const checked = await readSessionAttachment(cwd, sessionId, file, signal);
    if (checked.status !== "ok") return { status: "unavailable" };
    const path = `.code-shell/attachments/${sessionId}/${file.leaf}`;
    attachments.push({
      id: file.attachmentId,
      sessionId,
      kind: file.mime.startsWith("image/") ? "image" : "file",
      origin: "generated",
      path,
      relPath: path,
      absPath: join(cwd, path),
      originalName: file.name,
      createdAt: event.timestamp,
      size: file.size,
      sha256: file.sha256,
      mime: file.mime,
      ...(file.width && file.height && { width: file.width, height: file.height }),
    });
  }
  return { status: "ready", text, attachments };
}

/** Parse the potentially large raw tail in the storage worker; only bounded text crosses the port. */
export async function readTranscriptContext(root: string, input: Input) {
  assertDesktopSessionId(input.sessionId);
  if (input.kind !== "handoff" && input.kind !== "lastUserMessageId")
    throw Error("Unknown transcript context");
  const events = await getSessionEvents(input.sessionId, undefined, root);
  return input.kind === "handoff"
    ? buildExternalRuntimeHandoffFromEvents(events)
    : lastUserMessageIn(events);
}

export function transcriptContextOperation(storage: Promise<StateStorage>) {
  return async (input: Input) => {
    const db = await storage;
    const text = await db.request<string | undefined>("transcripts/context", input);
    if (text === null) throw Error("Transcript storage unavailable");
    return text;
  };
}
