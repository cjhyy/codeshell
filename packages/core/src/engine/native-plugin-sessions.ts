import { closeSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PluginSessionTranscript } from "../plugin-sdk.js";
import { isContextMessageEvent, isDisplayOnlyMessageEvent } from "../session/context-messages.js";
import { openRegularSessionListFile, readSessionListState } from "../session/session-list.js";
import type { SessionManager } from "../session/session-manager.js";
import { readSessionProfileChoice } from "../session/profile-choice.js";
import { assertSafeSessionId } from "../session/session-paths.js";
import { isEphemeralSessionState, normalizedSessionKind } from "../session/session-state-shape.js";
import { readAppendEvents } from "../session/transcript-append.js";
import type { ToolContext } from "../tool-system/context.js";
import type { SessionState } from "../types.js";
import { canonicalKey } from "../workspace/canonical-key.js";

const MAX_SESSIONS = 50;
const MAX_TRANSCRIPT_BYTES = 512 * 1024;
const MAX_MESSAGES = 32;
const MAX_MESSAGE_CHARS = 1_000;

function sameSessionScope(source: SessionState, target: SessionState): boolean {
  try {
    const sourceChoice = readSessionProfileChoice(source) ?? { kind: "inherit" };
    const targetChoice = readSessionProfileChoice(target) ?? { kind: "inherit" };
    return (
      Boolean(source.cwd && target.cwd) &&
      canonicalKey(source.cwd) === canonicalKey(target.cwd) &&
      source.project?.projectId === target.project?.projectId &&
      source.project?.mainRootId === target.project?.mainRootId &&
      isDeepStrictEqual(sourceChoice, targetChoice)
    );
  } catch {
    return false;
  }
}

export interface NativePluginSessionScopeOptions {
  manager: SessionManager;
  source: SessionState;
  hiddenKinds: readonly string[];
  isProfileCurrent?: () => boolean;
}

export function createNativePluginSessionScope(input: NativePluginSessionScopeOptions) {
  const { manager, hiddenKinds, isProfileCurrent } = input;
  const source = { ...input.source, project: input.source.project && { ...input.source.project } };
  const storage = manager.getStorageDir();
  const readState = (sessionId: string) => {
    try {
      assertSafeSessionId(sessionId);
      return readSessionListState(join(storage, sessionId, "state.json"), sessionId);
    } catch {
      throw new Error("SESSION_UNAVAILABLE");
    }
  };
  const checkSource = () => {
    if (
      isEphemeralSessionState(source) ||
      !manager.isSessionGenerationCurrent(source.sessionId) ||
      isProfileCurrent?.() === false
    )
      throw new Error("PERMISSION_DENIED");
    const latest = readState(source.sessionId);
    if (!sameSessionScope(source, latest) || latest.archivedAt)
      throw new Error("PERMISSION_DENIED");
  };
  const visible = (state: SessionState) =>
    sameSessionScope(source, state) &&
    !isEphemeralSessionState(state) &&
    !hiddenKinds.includes(normalizedSessionKind(state.kind)) &&
    !state.archivedAt &&
    !state.parentSessionId;
  const checkTarget = (sessionId: string, allowSource = false) => {
    const target = readState(sessionId);
    if (allowSource && sessionId === source.sessionId) {
      if (!sameSessionScope(source, target) || isEphemeralSessionState(target) || target.archivedAt)
        throw new Error("SESSION_UNAVAILABLE");
    } else if (!visible(target)) {
      throw new Error("SESSION_UNAVAILABLE");
    }
    return target;
  };
  return { storage, checkSource, visible, checkTarget };
}

export function createNativePluginSessionReader(
  input: NativePluginSessionScopeOptions,
): NonNullable<ToolContext["pluginSessions"]> {
  const { manager } = input;
  const { storage, checkSource, visible, checkTarget } = createNativePluginSessionScope(input);
  return {
    list() {
      checkSource();
      return manager
        .list(MAX_SESSIONS, { includePreview: false, filter: visible })
        .map(({ sessionId, title, lastActiveAt }) => ({
          sessionId,
          ...(typeof title === "string" ? { title: title.slice(0, 200) } : {}),
          lastActiveAt,
        }));
    },
    read(sessionId) {
      checkSource();
      checkTarget(sessionId);
      const file = join(storage, sessionId, "transcript.jsonl");
      const { fd } = openRegularSessionListFile(file);
      try {
        const { events, complete } = readAppendEvents(fd, MAX_TRANSCRIPT_BYTES);
        const messages: PluginSessionTranscript["messages"] = [];
        let truncated = !complete;
        for (let index = events.length - 1; index >= 0; index--) {
          const event = events[index];
          if (
            event?.type !== "message" ||
            !event.data ||
            event.data.injected ||
            isContextMessageEvent(event) ||
            isDisplayOnlyMessageEvent(event)
          )
            continue;
          const { role } = event.data;
          if (role !== "user" && role !== "assistant") continue;
          if (messages.length === MAX_MESSAGES) {
            truncated = true;
            break;
          }
          const content =
            typeof event.data.displayText === "string"
              ? event.data.displayText
              : event.data.content;
          const text = Array.isArray(content)
            ? content.flatMap((block) => (block?.type === "text" ? [block.text] : [])).join("\n")
            : content;
          if (typeof text !== "string" || !text.length) continue;
          if (text.length > MAX_MESSAGE_CHARS) truncated = true;
          messages.push({ role, content: text.slice(0, MAX_MESSAGE_CHARS) });
        }
        checkSource();
        checkTarget(sessionId);
        return { sessionId, messages: messages.reverse(), truncated };
      } finally {
        closeSync(fd);
      }
    },
  };
}
