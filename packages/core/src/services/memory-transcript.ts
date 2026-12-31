import { sealMemoryPromptPieces } from "./memory-prompt-segments.js";

const MAX_CONVERSATION_CHARS = 30_000;
const MESSAGE_OMISSION = "\n[... middle of message omitted ...]\n";
const CONVERSATION_OMISSION = "[... earlier conversation omitted ...]";
const SEPARATOR = "\n\n";
/**
 * When the conversation outgrows the budget, drop this much more than strictly
 * needed. The window start then stays put for the next ~10k characters of
 * conversation instead of moving on every call, so consecutive memory prompts
 * for one session keep a byte-identical beginning (provider prompt cache).
 */
const WINDOW_STEP_CHARS = 10_000;

/**
 * A bounded transcript rendering split at positions that survive appends.
 * `sealed.join("") + open` is the full text. Rendering a longer transcript
 * yields the same sealed pieces followed by more, until the window start
 * moves or an earlier message changes.
 */
export interface MemoryTranscriptLayout {
  sealed: string[];
  /** Newest messages that do not fill a piece yet. */
  open: string;
}

/**
 * Replay each overflow in steps so an append within the free space leaves
 * sealed prefixes intact. Keep the opening reference and newest outcome.
 * Discard old tool traces before responses, and requests last.
 */
function windowIndices(
  parts: readonly string[],
  messages: readonly MemoryTranscriptMessage[],
): number[] {
  const kept = parts.map((_, index) => index);
  if (parts.length < 2) return kept;
  function queue() {
    const indices: number[] = [];
    let next = 0;
    return {
      add: (index: number) => indices.push(index),
      take: () => (next < indices.length ? indices[next++] : undefined),
    };
  }
  const tools = queue();
  const responses = queue();
  const requests = queue();
  let size = parts[0]!.length;
  let omitted = false;
  for (let index = 1; index < parts.length; index++) {
    if (index > 1) {
      const role = messages[index - 1]!.role;
      const group = role === "user" ? requests : role === "tool" ? tools : responses;
      group.add(index - 1);
    }
    size += parts[index]!.length + SEPARATOR.length;
    if (size <= MAX_CONVERSATION_CHARS) continue;
    if (!omitted) {
      size += CONVERSATION_OMISSION.length + SEPARATOR.length;
      omitted = true;
    }
    while (size > MAX_CONVERSATION_CHARS - WINDOW_STEP_CHARS) {
      const drop = tools.take() ?? responses.take() ?? requests.take();
      if (drop === undefined) break;
      size -= parts[drop]!.length + SEPARATOR.length;
      kept[drop] = -1;
    }
  }
  if (!omitted) return kept;
  // -1 represents the omission marker. Retained messages stay chronological.
  return [0, -1, ...kept.filter((index) => index > 0)];
}

/** One conversation message as the memory prompts render it. */
export interface MemoryTranscriptMessage {
  role: string;
  content: string;
  /**
   * An assistant message that ends a turn (no tool call). A run normally ends
   * on one, so a piece is sealed after it: the next run's prompt then still
   * has a message boundary where this run's transcript ended, and its cache
   * save point stays reusable. Without it only the size rule seals pieces.
   */
  endsTurn?: boolean;
}

/** Keep the original intent and recent outcomes inside the memory prompt budget. */
export function layoutMemoryTranscript(
  messages: readonly MemoryTranscriptMessage[],
  maxMessageChars: number,
): MemoryTranscriptLayout {
  const parts = messages.map(({ role, content }) => {
    if (content.length > maxMessageChars) {
      const headChars = Math.ceil((maxMessageChars - MESSAGE_OMISSION.length) / 2);
      const tailChars = maxMessageChars - MESSAGE_OMISSION.length - headChars;
      content = `${content.slice(0, headChars)}${MESSAGE_OMISSION}${content.slice(-tailChars)}`;
    }
    return `[${role}]: ${content}`;
  });
  const kept = windowIndices(parts, messages);
  const items = kept.map((index) => (index < 0 ? CONVERSATION_OMISSION : parts[index]!));

  // The separator leads, so a sealed piece never depends on what follows it.
  return sealMemoryPromptPieces(
    items.map((item, index) => (index === 0 ? item : `${SEPARATOR}${item}`)),
    (index) => messages[kept[index]!]?.endsTurn === true,
  );
}
