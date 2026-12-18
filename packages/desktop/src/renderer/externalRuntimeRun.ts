import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
/**
 * Running one turn on an external Agent Runtime (Codex / Claude Code).
 *
 * The renderer treats these exactly like a model choice: the user picks
 * `codex/gpt-5.6-sol` from the ordinary dropdown and sends. This module is the only
 * place that knows the turn goes somewhere else, and it exists to make the
 * external path return the SAME shape as `window.codeshell.run`, so the caller's
 * bookkeeping — busy clearing, error surfacing, logging — stays shared.
 *
 * Duplicating that bookkeeping is how one path ends up permanently stuck
 * "busy" after a failure the other path handles, so the seam is deliberately
 * this narrow.
 */
import type { InputAttachmentMeta } from "../preload/types";
import { requiresExternalRuntimeTurnStart } from "../shared/external-runtime-models.js";
import type { Message } from "./types";

type ProfileChoice = import("@cjhyy/code-shell-core").SessionState["profileChoice"];

/** The subset of the preload surface this needs. Injected for testability. */
export interface ExternalRuntimeBridge {
  start(payload: {
    sessionId: string;
    cwd: string;
    modelKey: string;
    permissionMode?: string;
    planMode?: boolean;
    hasGoal?: boolean;
    initialContext?: string;
    developerInstructions?: string;
    workspaceProfile?: string;
    profileChoice?: ProfileChoice;
  }): Promise<
    | {
        ok?: true;
        kind: string;
        runtimeSessionId: string | null;
        tools: string[];
        submissionTarget?: string;
        profileSwitch?: "changed" | "legacy";
      }
    | { ok: false; code?: string; text?: string }
  >;
  send(payload: {
    sessionId: string;
    text: string;
    submissionTarget?: string;
    goal?: string;
    disableGoal?: boolean;
    goalReplyKey?: string;
    clientMessageId?: string;
    attachments?: InputAttachmentMeta[];
  }): Promise<ExternalRuntimeRunResult | void>;
}

export interface ExternalRuntimeTurnArgs {
  sessionId: string;
  cwd: string;
  modelKey: string;
  text: string;
  /** Establish a new goal only when this send explicitly requests one. */
  goal?: string;
  /** Exclude the session's persistent goal from this turn. */
  disableGoal?: boolean;
  goalReplyKey?: string;
  clientMessageId?: string;
  attachments?: InputAttachmentMeta[];
  permissionMode?: string;
  planMode?: boolean;
  hasGoal?: boolean;
  initialContext?: string;
  developerInstructions?: string;
  /** Changes in the local catalog trigger a fresh Host context read. */
  sessionContextKey?: string;
  /** Digital human selected for this Session; Main pins it on the canonical Session. */
  workspaceProfile?: string;
  /** Three-state choice (inherit / none / named); wins over `workspaceProfile`. */
  profileChoice?: ProfileChoice;
  runtime: ExternalRuntimeBridge;
}

/**
 * Mirrors the engine's RunResult closely enough for the shared `.then` handler:
 * it reads `ok`/`reason`/`text` to decide whether to surface an early failure.
 */
export interface ExternalRuntimeRunResult {
  ok: boolean;
  code?: string;
  reason?: string;
  text?: string;
  streamed?: boolean;
}

type ExternalRuntimeTurnResult = ExternalRuntimeRunResult & {
  startupFailed?: true;
  /** The Host left an older persona thread behind for this start. */
  profileSwitch?: "changed" | "legacy";
};

/**
 * Cache matching starts for runtimes that can keep using their connection.
 * Described Claude runtimes ask the Host to ensure the session each turn
 * because the next print process needs a current launch admission.
 *
 * This renderer cache is deliberately in-memory. Desktop persists the real
 * runtime thread binding beside the canonical Session transcript, so after an
 * app restart the first `start` call resumes that thread (or falls back to the
 * bounded transcript handoff supplied by the renderer). Keeping this map
 * durable as well would create a second, stale source of truth.
 */
const startedSessions = new Map<string, { configurationKey: string; submissionTarget?: string }>();
/** Serializes the renderer's start-if-needed + send transaction per session. */
const turnTails = new Map<string, Promise<void>>();
/** Invalidates queued/in-flight cache updates when a session is forgotten. */
const sessionEpochs = new Map<string, number>();

/** The most conversation text a freshly started external runtime is handed. */
export const MAX_HANDOFF_CHARS = 48_000;
/** A session that starts from a summary has nothing else; never trim it away. */
const SUMMARY_PREFIX = "BACKGROUND SUMMARY OF THE PREVIOUS SESSION: ";

/** Bounded renderer projection used only when no durable runtime thread resumes. */
export function buildExternalRuntimeHandoff(
  messages: readonly Message[],
  currentClientMessageId?: string,
): string | undefined {
  const lines = messages.flatMap((message): string[] => {
    switch (message.kind) {
      case "user":
        // Optimistic, echoed and recovered rows can share this submission's
        // identity. The current input travels separately from the prior turns.
        return currentClientMessageId && message.clientMessageId === currentClientMessageId
          ? []
          : [`USER: ${message.text}`];
      case "assistant":
        return message.text ? [`ASSISTANT: ${message.text}`] : [];
      case "system":
        return message.text ? [`SYSTEM NOTE: ${message.text}`] : [];
      case "tool": {
        const result = message.error ?? message.result;
        return result
          ? [`TOOL ${message.toolName}: ${result}`]
          : [`TOOL ${message.toolName} called with ${message.args}`];
      }
      default:
        return [];
    }
  });
  // The summary a forwarded session starts from is its whole background: it is
  // the oldest line, so newest-first trimming alone would drop it first.
  const summaries = messages.flatMap((message) =>
    message.kind === "context_boundary" && message.contextTransfer?.summary.trim()
      ? [`${SUMMARY_PREFIX}${message.contextTransfer.summary}`.slice(0, MAX_HANDOFF_CHARS / 2)]
      : [],
  );
  return formatHandoff(lines, summaries);
}

export function buildItemHandoff(items: readonly SessionItem[], inputId: string) {
  const lines: string[] = [],
    summaries: string[] = [];
  for (const item of items) {
    if (item.parentItemId) continue;
    if (item.type === "contextCompaction" && item.transferSummary?.text)
      summaries.push((SUMMARY_PREFIX + item.transferSummary.text).slice(0, MAX_HANDOFF_CHARS / 2));
    if (item.type === "userMessage" && item.clientMessageId !== inputId)
      lines.push("USER: " + item.text.text);
    if (item.type === "agentMessage") lines.push("ASSISTANT: " + item.text.text);
    if (item.type === "notice") lines.push("SYSTEM NOTE: " + item.text.text);
    if ("toolName" in item && item.toolName && "result" in item && item.result?.text)
      lines.push("TOOL " + item.toolName + ": " + item.result.text);
  }
  return formatHandoff(lines, summaries);
}

function formatHandoff(lines: string[], summaries: string[]) {
  if (lines.length === 0 && summaries.length === 0) return undefined;
  const selected: string[] = [];
  let used = summaries.reduce((total, summary) => total + summary.length, 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.slice(0, 12_000);
    if (used + line.length > MAX_HANDOFF_CHARS) break;
    selected.unshift(line);
    used += line.length;
  }
  return [
    "<codeshell_conversation_handoff>",
    "Continue the existing CodeShell task using this recent conversation. Do not ask the user to repeat context already present here.",
    ...summaries,
    ...selected,
    "</codeshell_conversation_handoff>",
  ].join("\n\n");
}

/** Forget a session's runtime binding (session deleted, or runtime stopped). */
export function forgetExternalRuntimeSession(sessionId: string): void {
  startedSessions.delete(sessionId);
  turnTails.delete(sessionId);
  sessionEpochs.set(sessionId, (sessionEpochs.get(sessionId) ?? 0) + 1);
}

/**
 * Main reported that a runtime for this session stopped (a Panel App submission
 * replaced it, or it was closed elsewhere). Only the start binding is dropped:
 * the session itself lives on, so the next send re-runs start() and lets main
 * decide whether the current runtime already matches this renderer's config.
 */
export function noteExternalRuntimeStopped(sessionId: string): void {
  startedSessions.delete(sessionId);
}

/** Test seam — the module-level cache would otherwise leak between cases. */
export function resetExternalRuntimeSessions(): void {
  startedSessions.clear();
  turnTails.clear();
  sessionEpochs.clear();
}

/**
 * Provider-side thread ids must never become CodeShell business session ids.
 * External runs are anchored to the stable UI id; native legacy sessions keep
 * honoring their existing engine binding.
 */
export function resolveRunSessionId(
  uiSessionId: string,
  boundEngineSessionId: string | undefined,
  externalRuntime: boolean,
): string {
  return externalRuntime ? uiSessionId : (boundEngineSessionId ?? uiSessionId);
}

/**
 * Start the session if needed, then send one turn.
 *
 * Resolves when the turn completes, matching `agent/run`: the caller treats
 * resolution as "the turn is over", and resolving early would clear busy while
 * the model is still streaming.
 */
export function runExternalRuntimeTurn(
  args: ExternalRuntimeTurnArgs,
): Promise<ExternalRuntimeTurnResult> {
  const { sessionId } = args;
  const epoch = sessionEpochs.get(sessionId) ?? 0;
  const previous = turnTails.get(sessionId) ?? Promise.resolve();
  const result = previous.then(
    () => runExternalRuntimeTurnExclusive(args, epoch),
    () => runExternalRuntimeTurnExclusive(args, epoch),
  );
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  turnTails.set(sessionId, tail);
  void tail.then(() => {
    if (turnTails.get(sessionId) === tail) turnTails.delete(sessionId);
  });
  return result;
}

async function runExternalRuntimeTurnExclusive(
  {
    sessionId,
    cwd,
    modelKey,
    text,
    goal,
    disableGoal,
    goalReplyKey,
    clientMessageId,
    attachments,
    permissionMode,
    planMode,
    hasGoal,
    initialContext,
    developerInstructions,
    sessionContextKey,
    workspaceProfile,
    profileChoice,
    runtime,
  }: ExternalRuntimeTurnArgs,
  epoch: number,
): Promise<ExternalRuntimeTurnResult> {
  let starting = false;
  let profileSwitch: "changed" | "legacy" | undefined;
  try {
    if ((sessionEpochs.get(sessionId) ?? 0) !== epoch) {
      return {
        ok: false,
        reason: "external_runtime_error",
        text: "External runtime session was closed before its queued turn started.",
      };
    }
    // Restart only when a startup-relevant setting changed. Switching Codex →
    // Claude, permissions, plan/goal state, or session instructions has to
    // rebuild the backend; an identical follow-up must not lose live context.
    const configurationKey = JSON.stringify({
      cwd,
      modelKey,
      permissionMode,
      planMode,
      hasGoal,
      developerInstructions,
      sessionContextKey,
      workspaceProfile,
      profileChoice,
    });
    let started = startedSessions.get(sessionId);
    if (started?.configurationKey !== configurationKey || requiresExternalRuntimeTurnStart(modelKey)) {
      starting = true;
      const result = await runtime.start({
        sessionId,
        cwd,
        modelKey,
        ...(permissionMode ? { permissionMode } : {}),
        ...(planMode !== undefined ? { planMode } : {}),
        ...(hasGoal !== undefined ? { hasGoal } : {}),
        ...(initialContext ? { initialContext } : {}),
        ...(developerInstructions ? { developerInstructions } : {}),
        ...(profileChoice ? { profileChoice } : workspaceProfile ? { workspaceProfile } : {}),
      });
      if ((sessionEpochs.get(sessionId) ?? 0) !== epoch) {
        return {
          ok: false,
          reason: "external_runtime_error",
          text: "External runtime session was closed while it was starting.",
        };
      }
      if (result.ok === false) {
        startedSessions.delete(sessionId);
        return { ...result, reason: "external_runtime_error", startupFailed: true };
      }
      started = { configurationKey, submissionTarget: result.submissionTarget };
      profileSwitch = result.profileSwitch;
      startedSessions.set(sessionId, started);
      starting = false;
    }
    const result = await runtime.send({
      sessionId,
      text,
      ...(started.submissionTarget ? { submissionTarget: started.submissionTarget } : {}),
      ...(goal !== undefined ? { goal } : {}),
      ...(disableGoal !== undefined ? { disableGoal } : {}),
      ...(goalReplyKey ? { goalReplyKey } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
    if (result && !result.ok && (sessionEpochs.get(sessionId) ?? 0) === epoch) {
      startedSessions.delete(sessionId);
    }
    const turn = result ?? { ok: true };
    return profileSwitch ? { ...turn, profileSwitch } : turn;
  } catch (error) {
    // A failed start leaves no usable session — drop the binding so the next
    // attempt retries the start instead of sending into a runtime that is not
    // there.
    const ownsSession = (sessionEpochs.get(sessionId) ?? 0) === epoch;
    if (ownsSession) startedSessions.delete(sessionId);
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: "external_runtime_error",
      text: message,
      ...(starting && ownsSession ? { startupFailed: true } : {}),
    };
  }
}
