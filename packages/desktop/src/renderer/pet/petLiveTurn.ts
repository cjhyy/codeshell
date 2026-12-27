import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { AssistantMessage, Message, ThinkingMessage, ToolMessage } from "../messageTypes";

/**
 * Mimi's running turn, built only from the live stream of that turn. Her chat
 * history comes from her own chat rows (`mimiChatView`) and Mimi sessions are
 * not in the Session directory (§6), so this is a live notification, not a
 * history read. It keeps exactly what the draft and the activity line use:
 * top-level answer text, thinking and tool calls. Sub-agent events are not
 * shown by either and are dropped.
 */
export interface PetLiveTurn {
  messages: Message[];
  streamingAssistantId: string | null;
  streamingThinkingId: string | null;
}

export const EMPTY_PET_LIVE_TURN: PetLiveTurn = {
  messages: [],
  streamingAssistantId: null,
  streamingThinkingId: null,
};

let sequence = 0;
const freshId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${++sequence}`;

function seal(messages: Message[], ids: ReadonlySet<string | null>, now: number): Message[] {
  return messages.map((message) => {
    if (message.kind === "assistant" && !message.done && ids.has(message.id))
      return { ...message, done: true, doneAt: message.doneAt ?? now };
    if (message.kind === "thinking" && !message.done && ids.has(message.id))
      return { ...message, done: true };
    return message;
  });
}

function patchTool(
  state: PetLiveTurn,
  id: string,
  patch: (tool: ToolMessage) => ToolMessage,
): PetLiveTurn {
  let changed = false;
  const messages = state.messages.map((message) => {
    if (message.kind !== "tool" || message.id !== id) return message;
    changed = true;
    return patch(message);
  });
  return changed ? { ...state, messages } : state;
}

/** Fold one top-level event of the running turn. */
export function petLiveTurnEvent(
  state: PetLiveTurn,
  event: StreamEvent,
  now: number = Date.now(),
): PetLiveTurn {
  if ("agentId" in event && event.agentId !== undefined) return state;
  switch (event.type) {
    case "stream_request_start": {
      const id = event.messageId ?? freshId("assistant");
      const messages = seal(
        state.messages,
        new Set([state.streamingAssistantId, state.streamingThinkingId]),
        now,
      );
      const opened: AssistantMessage = { kind: "assistant", id, text: "", done: false };
      return {
        messages: messages.some((m) => m.kind === "assistant" && m.id === id)
          ? messages
          : [...messages, { ...opened, createdAt: now }],
        streamingAssistantId: id,
        streamingThinkingId: null,
      };
    }
    case "text_delta": {
      if (!state.streamingAssistantId) return state;
      // Answer text means the reasoning before it is over.
      const base =
        event.text.length > 0
          ? seal(state.messages, new Set([state.streamingThinkingId]), now)
          : state.messages;
      const index = base.findIndex(
        (m) => m.kind === "assistant" && m.id === state.streamingAssistantId,
      );
      const current = index < 0 ? undefined : (base[index] as AssistantMessage);
      if (!current || current.done) {
        // One provider stream can carry several segments split by tools.
        const id = freshId("assistant");
        return {
          messages: [
            ...base,
            { kind: "assistant", id, text: event.text, done: false, createdAt: now },
          ],
          streamingAssistantId: id,
          streamingThinkingId: event.text.length > 0 ? null : state.streamingThinkingId,
        };
      }
      const messages = base.slice();
      messages[index] = { ...current, text: current.text + event.text };
      return {
        messages,
        streamingAssistantId: state.streamingAssistantId,
        streamingThinkingId: event.text.length > 0 ? null : state.streamingThinkingId,
      };
    }
    case "thinking_delta": {
      const index = state.messages.findIndex(
        (m) => m.kind === "thinking" && m.id === state.streamingThinkingId && !m.done,
      );
      if (index >= 0) {
        const messages = state.messages.slice();
        const current = messages[index] as ThinkingMessage;
        messages[index] = { ...current, text: current.text + event.text };
        return { ...state, messages };
      }
      const id = freshId("thinking");
      return {
        ...state,
        messages: [...state.messages, { kind: "thinking", id, text: event.text, done: false }],
        streamingThinkingId: id,
      };
    }
    case "assistant_message": {
      const target = event.messageId ?? state.streamingAssistantId;
      if (!target) return state;
      const content = event.message.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((block) =>
                  block && typeof block === "object" && block.type === "text" ? block.text : "",
                )
                .join("")
            : undefined;
      let found = false;
      const messages = state.messages.map((message) => {
        if (message.kind !== "assistant" || message.id !== target) return message;
        found = true;
        return {
          ...message,
          text: text ?? message.text,
          done: true,
          doneAt: message.doneAt ?? now,
        };
      });
      if (!found && event.messageId && text !== undefined)
        messages.push({ kind: "assistant", id: event.messageId, text, done: true, doneAt: now });
      return { ...state, messages };
    }
    case "tool_use_start": {
      const id = event.toolCall.id;
      if (state.messages.some((m) => m.kind === "tool" && m.id === id)) return state;
      const tool: ToolMessage = {
        kind: "tool",
        id,
        toolName: event.toolCall.toolName,
        uiVisibility: event.toolCall.uiVisibility,
        args: JSON.stringify(event.toolCall.args ?? {}),
        status: "running",
        startedAt: now,
      };
      // The answer segment before a tool is over; its id stays the live anchor.
      const messages = seal(
        state.messages,
        new Set([state.streamingAssistantId, state.streamingThinkingId]),
        now,
      );
      return { ...state, messages: [...messages, tool], streamingThinkingId: null };
    }
    case "tool_use_args_delta":
      return patchTool(state, event.toolCallId, (tool) => ({
        ...tool,
        argsLive: { ...(tool.argsLive ?? {}), ...event.args },
      }));
    case "tool_result": {
      const failed = event.result.error !== undefined || event.result.isError === true;
      return patchTool(state, event.result.id, (tool) => ({
        ...tool,
        status: failed ? "failed" : "succeeded",
        endedAt: tool.endedAt ?? now,
      }));
    }
    case "tool_execution_settled": {
      const status = {
        completed: "succeeded",
        failed: "failed",
        denied: "denied",
        skipped: "cancelled",
        cancelled: "cancelled",
      } as const;
      return patchTool(state, event.toolCallId, (tool) =>
        tool.status === "running" || tool.status === "queued"
          ? { ...tool, status: status[event.outcome], endedAt: event.settledAt }
          : tool,
      );
    }
    case "tombstone": {
      // Withdrawn: one tool call, or a reply with all that came after it.
      const from = state.messages.findIndex((m) => m.id === event.messageId);
      if (from < 0) return state;
      const messages = state.messages.slice();
      messages.splice(from, messages[from]!.kind === "tool" ? 1 : messages.length);
      return { ...state, messages };
    }
    case "turn_complete":
    case "error":
      return petLiveTurnEnded(state, now);
    default:
      return state;
  }
}

/** The turn ended (completed, failed or its worker exited): nothing streams. */
export function petLiveTurnEnded(state: PetLiveTurn, now: number = Date.now()): PetLiveTurn {
  if (!state.streamingAssistantId && !state.streamingThinkingId) return state;
  return {
    messages: seal(
      state.messages,
      new Set([state.streamingAssistantId, state.streamingThinkingId]),
      now,
    ),
    streamingAssistantId: null,
    streamingThinkingId: null,
  };
}

/** Her worker exited: the turn is over and a tool still running failed with it. */
export function petLiveTurnExited(state: PetLiveTurn, now: number = Date.now()): PetLiveTurn {
  const ended = petLiveTurnEnded(state, now);
  if (
    !ended.messages.some(
      (m) => m.kind === "tool" && (m.status === "running" || m.status === "queued"),
    )
  )
    return ended;
  return {
    ...ended,
    messages: ended.messages.map((m) =>
      m.kind === "tool" && (m.status === "running" || m.status === "queued")
        ? { ...m, status: "failed", endedAt: m.endedAt ?? now }
        : m,
    ),
  };
}
