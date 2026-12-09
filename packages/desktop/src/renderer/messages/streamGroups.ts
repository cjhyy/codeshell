/**
 * Two-level folding for the chat stream — Codex-style.
 *
 * Level 1 — adjacent tool calls of ANY kind collapse into a single
 * "已处理 N 条命令 ⌄" card. The run ends at the first "hard" non-tool
 * message (user / assistant / agent / system / context_boundary /
 * task_list / ask_user / files_changed). Thinking messages emitted
 * between tools are absorbed into the same group so hidden reasoning
 * doesn't visually shatter a run, but assistant text stays visible as
 * a hard boundary: tools → text → tools renders as three separate
 * blocks, not one giant command group.
 *
 * Level 2 — a whole user-turn that contains any tool collapses into ONE
 * "已处理 X m Y s ⌄" process card spanning from just after the user
 * message through the turn's last tool. Lead-in text and mid-run
 * narration ride INSIDE the card (default-open); only the user bubble
 * and the final summary after the last tool stay outside it. The most
 * recent live turn extends to the turn end so the user watches progress.
 */

import { isBrowserActivityTool } from "@cjhyy/code-shell-web";
import type { AssistantMessage, Message, ThinkingMessage, ToolMessage } from "../types";
import type { AgentGroup } from "./agentGroup";
import { describeActivity } from "../topbar/liveActivity";
import { translate } from "../i18n/translate";
import { UI_LANGUAGE_STORAGE_KEY, type UILanguage } from "../uiLanguage";
import { isSystemReminderText } from "../contextSelection";

/**
 * Active UI language, read without `loadUILanguage` so the pure label helpers
 * here stay usable from the unit tests (which run outside the DOM, with no
 * `localStorage`). Defaults to Chinese when the storage isn't available.
 */
function activeLang(): UILanguage {
  try {
    const raw = globalThis.localStorage?.getItem(UI_LANGUAGE_STORAGE_KEY);
    return raw === "en" ? "en" : "zh";
  } catch {
    return "zh";
  }
}

/**
 * Inner item of a level-1 tool group. Beyond the tool calls themselves
 * we absorb only "transparent" thinking output that lands between
 * tools. Assistant text is intentionally excluded: it is user-visible
 * narration and must split command groups.
 */
export type ToolGroupItem = ToolMessage | ThinkingMessage | AssistantMessage;

export interface ToolGroup {
  kind: "tool_group";
  /** Stable id derived from the first member, so React keys stay stable. */
  id: string;
  /** Inner items, in original order. Always starts and ends with a tool. */
  items: ToolGroupItem[];
  /** One browser task as a single card. Its items may include the assistant's
   *  progress narration between browser steps (see mergeBrowserActivities);
   *  the reply after the last step stays outside as its own message. */
  browser?: true;
}

/**
 * Level-2 fold: a contiguous "process" block spanning one tool run.
 * Assistant text is not included; it splits process groups.
 *
 * Live turns (the most recent one, still streaming) also produce a
 * group so the user sees a live "已处理 5s ⌄" header tick up; the
 * card defaults to OPEN so tool progress is visible.
 */
export interface TurnProcessGroup {
  kind: "turn_process_group";
  id: string;
  /** Frozen whole-run duration; absent when legacy history has no timing. */
  durationMs?: number;
  /** Run start, including model work before the first tool. */
  startedAt?: number;
  /** Earliest tool startedAt; used by the live ticker. */
  firstToolStartedAt: number;
  /** True while the owning turn is still streaming. */
  isLive: boolean;
  /** Abnormal terminal events keep expanded details available. */
  completedCleanly?: boolean;
  /** Number of tool calls inside (across all level-1 groups + inline). */
  toolCount: number;
  /** True when this turn was interrupted (a trailing turn_end reason="stopped"
   *  sits in the turn slice). A stopped turn should NOT collapse behind the
   *  "已处理 Xs ⌄" header — its produced content renders flat instead. */
  stopped?: boolean;
  /** Inner items in original order — Message | ToolGroup. The foldAgentGroups
   *  post-pass produces a widened variant (see RenderedTurnProcessGroup) that
   *  may also hold an AgentGroup; the builder/reconciler only ever emit the
   *  narrow form here. */
  items: Array<Message | ToolGroup>;
}

export type StreamItem = Message | ToolGroup | TurnProcessGroup | AgentGroup;

/**
 * A TurnProcessGroup after the foldAgentGroups post-pass: its inner items may
 * additionally contain AgentGroups. Kept separate from the canonical
 * TurnProcessGroup so the builder/reconciler (which never produce AgentGroups
 * into items) stay narrowly typed. The render layer accepts this shape.
 */
export interface RenderedTurnProcessGroup extends Omit<TurnProcessGroup, "items"> {
  items: Array<Message | ToolGroup | AgentGroup>;
}

/**
 * Tool names that drive the renderer's pinned task panel rather than
 * the chat stream. The reducer routes the *event* (task_update) into
 * a TaskListMessage, but the underlying tool call itself still arrives
 * as a ToolMessage that would otherwise clutter the transcript with
 * "TodoWrite / TaskCreate / TaskUpdate" rows. Filter them out before
 * folding.
 */
const HIDDEN_TOOL_NAMES = new Set([
  "todowrite",
  "todo_write",
  "taskcreate",
  "task_create",
  "taskupdate",
  "task_update",
  "tasklist",
  "task_list",
  "taskget",
  "task_get",
  "taskstop",
  "task_stop",
  "taskoutput",
  "task_output",
]);

function isHiddenTool(m: Message): boolean {
  if (m.kind !== "tool") return false;
  if (HIDDEN_TOOL_NAMES.has(m.toolName.toLowerCase())) return true;
  return shouldHideBrowserRuntimeTool(m);
}

function isSuccessfulGoalCompletion(message: ToolMessage): boolean {
  if (
    message.toolName.toLowerCase() !== "complete_goal" ||
    message.status !== "succeeded" ||
    message.error
  ) {
    return false;
  }
  // External runtimes can return a rejected completion as a successful tool
  // transport with { ok: false }. That diagnostic must remain inspectable.
  try {
    const result = JSON.parse(message.result ?? "null") as { ok?: boolean } | null;
    return result?.ok !== false;
  } catch {
    // The native tool returns a plain-text acknowledgement.
    return true;
  }
}

/**
 * A successful terminal complete_goal only records completion. Hide it before
 * folding so "final report → complete_goal" leaves the report outside the
 * process card. Keep the original messages for transcript/context consumers,
 * and keep unsuccessful calls or calls followed by more work visible.
 */
function filterStreamMessages(messages: Message[]): Message[] {
  const visible: Message[] = [];
  let atTurnTail = true;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (
      isHiddenTool(message) &&
      !(
        message.kind === "tool" &&
        message.uiVisibility !== "hidden" &&
        isBrowserActivityTool(message.toolName)
      )
    )
      continue;
    if (atTurnTail && message.kind === "tool" && isSuccessfulGoalCompletion(message)) {
      continue;
    }

    if (message.kind === "user" && !message.injected && !isSystemReminderText(message.text)) {
      atTurnTail = true;
    } else if (
      message.kind !== "thinking" &&
      message.kind !== "task_list" &&
      message.kind !== "turn_usage" &&
      message.kind !== "files_changed" &&
      !(message.kind === "goal_progress" && message.status === "met" && !message.waiting) &&
      !((message.kind === "assistant" || message.kind === "system") && !message.text.trim())
    ) {
      atTurnTail = false;
    }
    visible.push(message);
  }
  return visible.reverse();
}

const BROWSER_RUNTIME_TOOL_NAMES = new Set(["browser_observe", "browser_act", "browser_navigate"]);

/**
 * Browser Runtime keeps complete tool messages in state/transcript but projects
 * only useful milestones into the ordinary chat stream. Legacy replayed events
 * have no uiVisibility metadata, so browser calls default to milestones.
 */
export function shouldHideBrowserRuntimeTool(message: ToolMessage): boolean {
  const name = message.toolName.toLowerCase();
  if (!BROWSER_RUNTIME_TOOL_NAMES.has(name)) return false;
  if (message.result?.startsWith("Browser handoff: ")) return false;
  const visibility = message.uiVisibility ?? "milestones";
  if (visibility === "full") return false;
  if (visibility === "hidden") return true;

  // Failures and takeover signals are milestones even when the tool returned a
  // model-facing error string instead of setting ToolResult.isError.
  const detail = `${message.error ?? ""}\n${message.result ?? ""}`;
  if (
    message.status === "failed" ||
    /(^|\b)error\b|no_progress|needs[ _-]?human|login required|2fa|登录|接管/i.test(detail)
  ) {
    return false;
  }

  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(message.args) as Record<string, unknown>;
  } catch {
    // Malformed legacy args are not a reason to expose low-level calls.
  }
  args = { ...args, ...(message.argsLive ?? {}) };
  // Navigation and visual evidence are useful user-facing milestones. Routine
  // snapshot/read/extract/act/wait/scroll calls stay in the trace only.
  if (name === "browser_navigate") return false;
  if (name === "browser_act" && args.action === "request_takeover") return false;
  if (name === "browser_observe" && (args.mode === "vision" || args.mode === "image")) {
    return false;
  }
  return true;
}

/**
 * End-of-run bookkeeping tools: they record state (e.g. an automation's
 * memory summary) AFTER the visible answer, so the model commonly emits
 * "<report text> → UpdateAutomationMemory" in one turn. If such a tool
 * counted as the turn's `lastTool`, the level-2 process card would swallow
 * the report text that precedes it (only post-lastTool text stays inline).
 * Excluding them from the `lastTool` anchor keeps the report visible outside
 * the card; the tool itself still renders (it isn't hidden).
 */
const BOOKKEEPING_TOOL_NAMES = new Set(["updateautomationmemory", "update_automation_memory"]);

/** True when an item is a tool (or tool group) consisting ONLY of
 *  bookkeeping tools — so it shouldn't anchor the process card's tail. */
function isBookkeepingToolish(item: Message | ToolGroup): boolean {
  const isBk = (name: string) => BOOKKEEPING_TOOL_NAMES.has(name.toLowerCase());
  if (item.kind === "tool") return isBk(item.toolName);
  if (item.kind === "tool_group") {
    return item.items.length > 0 && item.items.every((t) => t.kind === "tool" && isBk(t.toolName));
  }
  return false;
}

/**
 * "Transparent" message kinds — non-user-visible model output that can
 * appear between tool calls without ending a level-1 run. Assistant text
 * is deliberately NOT transparent; it is a hard break that should remain
 * visible between command groups.
 */
function isTransparent(m: Message): m is ThinkingMessage {
  return m.kind === "thinking";
}

/**
 * Build the display list:
 *   0. Drop hidden task/runtime tools and successful terminal goal completion
 *      calls before they can anchor a process card around the final answer.
 *   1. Run level-1 folding: collapse adjacent tool messages into
 *      ToolGroup (regardless of toolName), absorbing transparent
 *      thinking items that land between two tools.
 *   2. Run level-2 folding: wrap each tool-bearing user-turn into one
 *      TurnProcessGroup spanning up to the turn's last tool.
 *      Mark the most recent turn as live so its header ticks.
 */
export function buildStreamItems(
  messages: Message[],
  opts: { liveTurnActive?: boolean } = {},
): StreamItem[] {
  const filtered = filterStreamMessages(messages);
  const level1 = mergeBrowserActivities(foldAdjacentTools(filtered));
  return foldTurnProcess(level1, opts.liveTurnActive ?? false);
}

/**
 * Content signature for a built group, used to decide whether a freshly-built
 * group is structurally identical to the previous render's. buildStreamItems
 * allocates brand-new ToolGroup/TurnProcessGroup objects every call, so even
 * an unchanged group arrives as a new reference and defeats the React.memo on
 * its card — forcing the whole (live-turn) subtree to re-render every 50ms
 * batch. We compare signatures and, when equal, reuse the OLD object so memo
 * sees a stable prop and skips the subtree. (perf: scroll-jank-2026-06-02)
 *
 * The signature captures everything the card renders from the group: the
 * immutable member identities in order, plus the fields that flip its header.
 * A changed leaf must invalidate its wrappers so memoized descendants receive
 * the new message snapshot; an id alone cannot distinguish a tool's result.
 */
/**
 * Messages are immutable reducer snapshots with stable ids. Their object
 * identity changes for nested tool results, text and lifecycle updates, even
 * after completion. Use that identity without hashing large results, so groups
 * expose every updated detail and still reuse unchanged live or settled cards.
 * Weak keys let discarded transcript snapshots be garbage-collected.
 */
const messageTokens = new WeakMap<Message, number>();
let nextMessageToken = 0;
function innerItemToken(it: Message | ToolGroup): string {
  if (it.kind === "tool_group")
    return "tg(" + JSON.stringify(it.browser) + it.items.map(innerItemToken).join(",") + ")";
  // Reducer messages are immutable. Identity catches args/results, streaming
  // text and same-length steer corrections without hashing large payloads.
  let token = messageTokens.get(it);
  if (token === undefined) {
    token = ++nextMessageToken;
    messageTokens.set(it, token);
  }
  return `${it.kind}(${it.id}:${token})`;
}

// Built groups are never mutated, and reused ones survive into the next
// reconcile as `prev`. Caching their signature avoids rebuilding a joined
// string per group for both lists on every 50ms stream batch.
const groupSignatures = new WeakMap<StreamItem, string>();
function groupSignature(item: StreamItem): string {
  let signature = groupSignatures.get(item);
  if (signature === undefined) {
    signature = computeGroupSignature(item);
    groupSignatures.set(item, signature);
  }
  return signature;
}

function computeGroupSignature(item: StreamItem): string {
  if (item.kind === "tool_group") {
    return innerItemToken(item);
  }
  if (item.kind === "turn_process_group") {
    const inner = item.items.map(innerItemToken).join(",");
    return `p:${item.isLive ? 1 : 0}:${item.stopped ? 1 : 0}:${item.completedCleanly}:${item.startedAt}:${item.firstToolStartedAt}:${item.durationMs}:${item.toolCount}:${inner}`;
  }
  return item.kind + ":" + item.id;
}

/**
 * Reuse previous-render group objects whose content signature is unchanged, so
 * downstream React.memo'd cards keep a stable `group` prop. Returns a list the
 * same length/order as `next`; only changed (or new) groups get the fresh
 * object. Plain Message items pass through untouched (their identity is already
 * stable from the reducer).
 */
export function reconcileStreamItems(prev: StreamItem[], next: StreamItem[]): StreamItem[] {
  if (prev.length === 0) return next;
  const prevBySig = new Map<string, StreamItem>();
  for (const p of prev) {
    if (p.kind === "tool_group" || p.kind === "turn_process_group") {
      prevBySig.set(groupSignature(p), p);
    }
  }
  let reused = false;
  const out = next.map((n) => {
    if (n.kind !== "tool_group" && n.kind !== "turn_process_group") return n;
    const hit = prevBySig.get(groupSignature(n));
    if (hit) {
      reused = true;
      return hit;
    }
    return n;
  });
  // If nothing was reused the new array is fine as-is; return it to avoid an
  // extra allocation churn on the no-overlap path.
  return reused ? out : next;
}

// ── Level 1: adjacent tools → ToolGroup ───────────────────────────────

/**
 * Scan forward from `from` (exclusive) until we hit a tool or a hard
 * break, allowing only transparent items in between. Returns true if
 * the next non-transparent item is a tool — meaning the current run
 * can absorb [from..next_tool) as inner items.
 *
 * The lookahead only walks past transparent messages; the moment it
 * sees anything else (user, system, agent, etc.) it answers "no,
 * flush the run". This keeps the heuristic O(n) overall: each message
 * is visited at most twice (once by the outer loop, once by lookahead).
 */
function nextNonTransparentIsTool(messages: Message[], from: number): boolean {
  for (let j = from; j < messages.length; j++) {
    const m = messages[j]!;
    if (m.kind === "tool") return true;
    if (!isTransparent(m)) return false;
  }
  return false;
}

function foldAdjacentTools(messages: Message[]): Array<Message | ToolGroup> {
  const out: Array<Message | ToolGroup> = [];

  // Items being collected for the current run. The run always opens
  // with a tool; once it has ≥2 tools we emit a ToolGroup, otherwise
  // we splay the buffer back into `out` so a single tool stays a plain
  // ToolMessage row (matches pre-existing behavior).
  let buf: ToolGroupItem[] = [];

  const toolCountInBuf = (): number => buf.reduce((n, it) => (it.kind === "tool" ? n + 1 : n), 0);

  // Drop any trailing transparent items hanging off the end of the
  // run — a run must end on a tool, not on thinking. Those
  // trailing items get pushed back to `out` so they render inline.
  const dropTrailingTransparent = (): ToolGroupItem[] => {
    const trailing: ToolGroupItem[] = [];
    while (buf.length > 0 && buf[buf.length - 1]!.kind !== "tool") {
      trailing.unshift(buf.pop()!);
    }
    return trailing;
  };

  const flushRun = (): void => {
    if (buf.length === 0) return;
    const trailing = dropTrailingTransparent();
    const firstTool = buf[0] as ToolMessage;
    const browser = isBrowserActivityTool(firstTool.toolName);
    if (browser || toolCountInBuf() >= 2) {
      out.push({
        kind: "tool_group",
        id: `group-${firstTool.id}`,
        items: buf,
        ...(browser && { browser: true as const }),
      });
    } else {
      // Single tool (with possibly some transparent items wedged in)
      // — splay everything back so it renders inline.
      for (const it of buf) out.push(it);
    }
    for (const it of trailing) out.push(it);
    buf = [];
  };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.kind === "tool") {
      const previous = buf[0] as ToolMessage | undefined;
      if (
        previous &&
        (isBrowserActivityTool(previous.toolName) !== isBrowserActivityTool(m.toolName) ||
          // One card owns at most one handoff: a second one starts a new card.
          (isBrowserHandoffTool(m) && buf.some(isBrowserHandoffTool)))
      )
        flushRun();
      buf.push(m);
      continue;
    }
    if (buf.length > 0 && isTransparent(m) && nextNonTransparentIsTool(messages, i + 1)) {
      // Absorb the transparent item — another tool is coming before
      // any hard break, so this is just inline model chatter inside
      // an otherwise contiguous run.
      buf.push(m);
      continue;
    }
    flushRun();
    out.push(m);
  }
  flushRun();
  return out;
}

// ── Level 1b: one browser task across its progress narration ─────────

/** A browser call that hands the page to the user (pending or settled). */
export function isBrowserHandoffTool(item: Message | ToolGroupItem): boolean {
  if (item.kind !== "tool" || !isBrowserActivityTool(item.toolName)) return false;
  if (item.result?.startsWith("Browser handoff: ")) return true;
  if (item.argsLive?.action === "request_takeover") return true;
  try {
    return (JSON.parse(item.args) as { action?: unknown }).action === "request_takeover";
  } catch {
    return false;
  }
}

/** Main-agent progress text or reasoning that may sit inside one browser task. */
function isBrowserNarration(item: Message | ToolGroup): item is AssistantMessage | ThinkingMessage {
  if (item.kind === "assistant") return true;
  // Sub-agent reasoning belongs to another scope.
  return item.kind === "thinking" && item.agentId === undefined;
}

/**
 * Browser tool messages carry no task id, so a task is bounded conservatively:
 * two level-1 browser groups join only when nothing but main-agent narration
 * (assistant text / thinking) separates them. Any user message (including steer
 * and wakeups), turn end, agent, question, system notice or other tool ends
 * the task, and two handoffs never share a card. The first group's id is kept,
 * so the card keeps its React identity while later steps append.
 */
function mergeBrowserActivities(items: Array<Message | ToolGroup>): Array<Message | ToolGroup> {
  const out: Array<Message | ToolGroup> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind !== "tool_group" || !item.browser) {
      out.push(item);
      continue;
    }
    let merged: ToolGroup | undefined;
    let handoff = item.items.some(isBrowserHandoffTool);
    let next = i + 1;
    for (;;) {
      let k = next;
      while (k < items.length && isBrowserNarration(items[k]!)) k++;
      const candidate = items[k];
      if (
        k === next ||
        candidate?.kind !== "tool_group" ||
        !candidate.browser ||
        (handoff && candidate.items.some(isBrowserHandoffTool))
      )
        break;
      merged ??= { ...item, items: [...item.items] };
      for (let j = next; j < k; j++) merged.items.push(items[j] as ToolGroupItem);
      merged.items.push(...candidate.items);
      handoff ||= candidate.items.some(isBrowserHandoffTool);
      next = k + 1;
    }
    out.push(merged ?? item);
    i = next - 1;
  }
  return out;
}

// ── Level 2: per-turn process group ───────────────────────────────────

/**
 * Walk items from each `user` message forward. A turn that contains at
 * least one tool collapses into ONE TurnProcessGroup spanning from the
 * item right after the `user` message through the LAST tool of the turn.
 * That outer card holds everything in between — lead-in text, mid-run
 * narration, thinking, and the level-1 tool groups — so a turn reads as
 * a single "已处理 …" card.
 *
 * Two things stay OUTSIDE the card:
 *   - the `user` bubble itself (it anchors the turn);
 *   - the final summary text AFTER the last tool (the assistant's answer
 *     to the user, which should remain plainly visible).
 *
 * A turn with no tools (purely conversational) emits its items inline —
 * no empty "已处理 0s" card.
 *
 * The most recent turn is marked `isLive: true` while the engine is
 * streaming; for it the span extends to the end of the turn so in-flight
 * trailing text stays inside the card until the next user message lands.
 */
function foldTurnProcess(items: Array<Message | ToolGroup>, liveTurnActive: boolean): StreamItem[] {
  // Turn boundaries are USER messages — but NOT engine-injected ones. A steer /
  // goal wakeup / cron续接 splices in a user message with injected:true; that is
  // a continuation of the CURRENT turn, not a new user-initiated turn. Counting
  // it as a boundary would move `lastTurnStart` forward and demote the prior
  // (still-streaming) turn from isLive→false, folding it mid-flight. So injected
  // user messages are NOT boundaries: they fall inside the preceding turn's slice
  // and render inline as a user bubble there.
  // A non-injected user message is always a turn boundary. An injected one
  // (steer / goal wakeup / cron续接) usually is NOT — it continues the current
  // turn (see the comment above). EXCEPTION: a wakeup that arrives AFTER the
  // prior turn already finished (a done assistant sits before it) is really the
  // start of NEW work; treating it as a boundary keeps that new streaming work
  // live instead of folding it into the completed prior turn's card.
  const userIdxs: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind !== "user") continue;
    const injected = it.injected === true || isSystemReminderText(it.text);
    if (!injected) {
      userIdxs.push(i);
      continue;
    }
    if (it.steerId) continue;
    // Injected: only a boundary if a done assistant precedes it since the last
    // real boundary (i.e. the prior turn completed before this wakeup).
    const priorStart = userIdxs.length ? userIdxs[userIdxs.length - 1]! : -1;
    if (turnHasCompleted(items, priorStart, i)) userIdxs.push(i);
  }
  if (userIdxs.length === 0) return items.slice();

  // Only the most recent turn can be "live", AND only while the
  // engine is actively streaming. Once turn_complete fires the
  // ticker should stop and the card becomes a normal closed group.
  const lastTurnStart = userIdxs[userIdxs.length - 1]!;

  const out: StreamItem[] = [];
  // Keep durable session-preface items before the first user turn. Summary
  // forks begin with a context_transfer card; dropping this prefix made the
  // forwarded context disappear as soon as the user sent the first message.
  for (let i = 0; i < userIdxs[0]!; i++) out.push(items[i]!);
  for (let k = 0; k < userIdxs.length; k++) {
    const start = userIdxs[k]!;
    const end = k + 1 < userIdxs.length ? userIdxs[k + 1]! : items.length;
    const isLive =
      liveTurnActive && start === lastTurnStart && !turnHasCompleted(items, start, end);
    // A turn the user interrupted carries a trailing turn_end reason="stopped"
    // (a flat sibling after the last tool). Such a turn must render flat, not
    // behind the elapsed-time fold header.
    const stopped = turnWasStopped(items, start, end);

    // user bubble stays outside the card.
    out.push(items[start]!);

    // Find the last tool-bearing item within (start, end). Bookkeeping-only
    // toolish items (e.g. a trailing UpdateAutomationMemory) are skipped so
    // they don't anchor the card's tail and swallow the report text that
    // precedes them — that text then stays inline after the real last tool.
    let firstToolId: string | undefined;
    let lastTool = -1;
    for (let i = start + 1; i < end; i++) {
      const item = items[i]!;
      if (item.kind !== "tool" && item.kind !== "tool_group") continue;
      // Tool call IDs survive transcript replay and grouping. Lead-in text and
      // thinking get fresh IDs when a subagent transcript is read again.
      firstToolId ??= item.kind === "tool_group" ? item.items[0]!.id : item.id;
      if (!isBookkeepingToolish(item)) lastTool = i;
    }

    if (lastTool < 0) {
      // No tools in this turn → render everything inline (live turn
      // before any tool fires, or a purely conversational turn).
      for (let i = start + 1; i < end; i++) out.push(items[i]!);
      continue;
    }

    // Card spans [start+1 .. lastTool] for closed turns. For the live
    // turn we extend to `end` so in-flight trailing chatter stays inside
    // the card until the next user message solidifies the summary.
    const innerEnd = isLive ? end : lastTool + 1;
    const innerItems = items.slice(start + 1, innerEnd);
    const turnItems = items.slice(start, end);
    const user = items[start]!;
    const timing = user.kind === "user" ? user.turnTiming : undefined;
    // Closed-turn duration is the WHOLE turn's wall time, not just the tool
    // span: a turn whose tools each return instantly (a 0ms Skill, fast local
    // reads) still spent real time in the model. Prefer the user→assistant
    // stamp span over the slice [start..end) (which includes the trailing
    // summary that lives outside innerItems), and never report less than the
    // actual tool span. Replayed transcripts carry no stamps → tool span only.
    out.push({
      kind: "turn_process_group",
      id: `process-${firstToolId}`,
      durationMs: isLive ? 0 : (validStamp(timing?.durationMs) ?? turnSpanMs(turnItems)),
      startedAt: validToolStamp(timing?.startedAt) ?? turnStartMs(turnItems),
      firstToolStartedAt: firstToolStart(innerItems),
      isLive,
      completedCleanly:
        timing?.completedCleanly ?? !turnItems.some((item) => item.kind === "turn_end"),
      toolCount: countToolsRecursive(innerItems),
      stopped,
      items: innerItems,
    });

    // Closed turn: the final summary after the last tool stays inline.
    if (!isLive) {
      for (let i = lastTool + 1; i < end; i++) out.push(items[i]!);
    }
  }
  return out;
}

function latestAssistantIsDone(
  items: Array<Message | ToolGroup>,
  start: number,
  end: number,
): boolean {
  for (let i = end - 1; i > start; i--) {
    const item = items[i]!;
    if (item.kind === "assistant") return item.done;
  }
  return false;
}

function turnHasCompleted(items: Array<Message | ToolGroup>, start: number, end: number): boolean {
  for (let i = start + 1; i < end; i++) {
    if (items[i]!.kind === "turn_end") return true;
  }
  const anchor = items[start];
  if (anchor?.kind === "user" && anchor.turnTiming) {
    return anchor.turnTiming.completed === true || anchor.turnTiming.completedAt !== undefined;
  }
  // Compatibility for old snapshots without lifecycle metadata. A completed
  // commentary segment before an in-flight tool cannot finish the whole run.
  let runningTool = false;
  forEachTool(items.slice(start + 1, end), (tool) => {
    if (tool.status === "running" || tool.status === "queued") runningTool = true;
  });
  return !runningTool && latestAssistantIsDone(items, start, end);
}

/** True when the turn slice [start+1, end) contains a turn_end reason="stopped"
 *  — i.e. the user interrupted this turn. */
function turnWasStopped(items: Array<Message | ToolGroup>, start: number, end: number): boolean {
  for (let i = start + 1; i < end; i++) {
    const item = items[i]!;
    if (item.kind === "turn_end" && item.reason === "stopped") return true;
  }
  return false;
}

function forEachTool(items: Array<Message | ToolGroup>, visit: (t: ToolMessage) => void): void {
  for (const it of items) {
    if (it.kind === "tool") visit(it);
    else if (it.kind === "tool_group") {
      for (const inner of it.items) {
        if (inner.kind === "tool") visit(inner);
      }
    }
  }
}

function firstToolStart(items: Array<Message | ToolGroup>): number {
  let earliest = Infinity;
  forEachTool(items, (t) => {
    if (validToolStamp(t.startedAt) !== undefined && t.startedAt < earliest) earliest = t.startedAt;
  });
  return isFinite(earliest) ? earliest : 0;
}

function countToolsRecursive(items: Array<Message | ToolGroup>): number {
  let n = 0;
  forEachTool(items, () => {
    n += 1;
  });
  return n;
}

function validStamp(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function validToolStamp(value: number | undefined): number | undefined {
  // Older history used 0 as the missing wall-clock timestamp sentinel.
  return value === 0 ? undefined : validStamp(value);
}

/** Legacy fallback only: never replace missing history with the current clock. */
function turnSpan(turnItems: Array<Message | ToolGroup>): { start?: number; end?: number } {
  let earliest = Infinity;
  let latest = -Infinity;
  const note = (start?: number, end?: number): void => {
    if (validToolStamp(start) !== undefined) earliest = Math.min(earliest, start!);
    if (validToolStamp(end) !== undefined) latest = Math.max(latest, end!);
  };
  for (const it of turnItems) {
    if (it.kind === "user") {
      note(it.createdAt);
      note(it.turnTiming?.startedAt, it.turnTiming?.completedAt);
    } else if (it.kind === "assistant") note(it.createdAt, it.doneAt);
    else if (it.kind === "tool")
      note(validToolStamp(it.startedAt), validToolStamp(it.endedAt ?? it.startedAt));
    else if (it.kind === "tool_group") {
      for (const inner of it.items) {
        if (inner.kind === "tool")
          note(validToolStamp(inner.startedAt), validToolStamp(inner.endedAt ?? inner.startedAt));
      }
    }
  }
  return {
    start: Number.isFinite(earliest) ? earliest : undefined,
    end: Number.isFinite(latest) ? latest : undefined,
  };
}

function turnStartMs(items: Array<Message | ToolGroup>): number | undefined {
  return turnSpan(items).start;
}

function turnSpanMs(items: Array<Message | ToolGroup>): number | undefined {
  const { start, end } = turnSpan(items);
  return start !== undefined && end !== undefined ? Math.max(0, end - start) : undefined;
}

// ── Header labels ─────────────────────────────────────────────────────

export function toolGroupLabel(count: number): string {
  return translate(activeLang(), "msg.process.toolGroupCommands", { count });
}

function latestToolInToolGroup(group: ToolGroup): ToolMessage | null {
  for (let i = group.items.length - 1; i >= 0; i--) {
    const item = group.items[i]!;
    if (item.kind === "tool") return item;
  }
  return null;
}

function latestToolInProcessGroup(group: TurnProcessGroup): ToolMessage | null {
  let latest: ToolMessage | null = null;
  forEachTool(group.items, (tool) => {
    latest = tool;
  });
  return latest;
}

export function toolGroupActivityLabel(group: ToolGroup): string {
  const tool = latestToolInToolGroup(group);
  return describeActivity({
    lastToolName: tool?.toolName ?? "",
    lastTool: tool,
    toolCount: toolGroupToolCount(group),
    turnStartedAt: tool?.startedAt ?? 0,
    toolInFlight: tool?.status === "running",
  });
}

export function processGroupActivityLabel(group: TurnProcessGroup): string {
  const tool = latestToolInProcessGroup(group);
  return describeActivity({
    lastToolName: tool?.toolName ?? "",
    lastTool: tool,
    toolCount: group.toolCount,
    turnStartedAt: group.firstToolStartedAt,
    toolInFlight: tool?.status === "running",
  });
}

export function processGroupDuration(durationMs: number | undefined): string | undefined {
  const duration = validStamp(durationMs);
  if (duration === undefined || duration < 1000) return undefined;
  const totalSec = Math.floor(duration / 1000);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return [
    days && `${days}d`,
    hours && `${hours}h`,
    minutes && `${minutes}m`,
    seconds && `${seconds}s`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function processGroupLabel(durationMs: number | undefined): string {
  const lang = activeLang();
  const duration = validStamp(durationMs);
  if (duration === undefined || duration < 1000)
    return translate(lang, "msg.process.elapsedUnknown");
  const totalSec = Math.max(0, Math.floor(duration / 1000));
  if (totalSec >= 3600) {
    const days = Math.floor(totalSec / 86_400);
    const hours = Math.floor((totalSec % 86_400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    const time = [
      days && `${days}d`,
      hours && `${hours}h`,
      minutes && `${minutes}m`,
      seconds && `${seconds}s`,
    ]
      .filter(Boolean)
      .join(" ");
    return translate(lang, "msg.process.elapsedLong", { time });
  }
  if (totalSec < 60) return translate(lang, "msg.process.elapsedSec", { sec: totalSec });
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s === 0
    ? translate(lang, "msg.process.elapsedMin", { min: m })
    : translate(lang, "msg.process.elapsedMinSec", { min: m, sec: s });
}

/** Count tool calls inside a level-1 group (excludes transparent items). */
export function toolGroupToolCount(group: ToolGroup): number {
  let n = 0;
  for (const it of group.items) if (it.kind === "tool") n += 1;
  return n;
}
