/** Session v3 item and turn shapes. One definition for every client and the index. */
import {
  browserOperations,
  browserCodes,
  receiptPattern,
  takeoverReasons,
  takeoverStates,
  downloadStates,
} from "../session/item-fold/browser.js";
import { z } from "zod";
import { displayName, executionPath } from "../session/item-fold/capture-source.js";
import { utf8Length } from "../session/item-fold/utf8.js";
import {
  sessionItemChannels,
  sessionItemLimits as limits,
  sessionItemStatuses,
  sessionItemTypes,
  sessionTurnStatuses,
} from "../session/item-fold/limits.js";

export function byteString(max: number) {
  return z
    .string()
    .max(max)
    .refine((value) => utf8Length(value) <= max)
    .meta({ description: `At most ${max} UTF-8 bytes` });
}

export const v3Id = z.string().min(1).max(512);
export const v3Ordinal = z.number().int().nonnegative();
const time = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const flag = z.literal(true).optional();
const line = z.string().max(2048);

/** A field cut to the index limit. `totalLength` is the full length in UTF-8 bytes. */
export const largeText = z
  .strictObject({
    text: byteString(limits.largeField),
    truncated: flag,
    totalLength: count.optional().describe("Full UTF-8 byte length when truncated"),
    /** The resume position differs from the byte total for non-ASCII streams. */
    utf16Length: count.optional(),
    trailingHighSurrogate: flag,
  })
  .refine(({ text, truncated, totalLength, utf16Length, trailingHighSurrogate }) =>
    truncated
      ? totalLength !== undefined &&
        totalLength > utf8Length(text) &&
        (utf16Length === undefined || (utf16Length > text.length && utf16Length <= totalLength))
      : totalLength === undefined && utf16Length === undefined && !trailingHighSurrogate,
  );
export type LargeText = z.infer<typeof largeText>;

/** Tool arguments: the object itself, or a serialized preview once it exceeds the limit. */
export const toolArguments = z.union([
  z
    .strictObject({ value: z.record(z.string(), z.json()) })
    .refine(({ value }) => utf8Length(JSON.stringify(value)) <= limits.largeField),
  z.strictObject({
    preview: byteString(limits.largeField),
    truncated: z.literal(true),
    totalLength: count.min(limits.largeField + 1),
  }),
]);
export type ToolArguments = z.infer<typeof toolArguments>;

export const itemSource = z.strictObject({
  channel: z.enum(sessionItemChannels),
  agentId: v3Id.optional(),
});

const base = {
  itemId: v3Id,
  turnId: v3Id,
  parentItemId: v3Id.optional(),
  /** Journal position where the item first appeared. Display order is
   * `(ordinal, ordinalInFrame, itemId)`. */
  ordinal: v3Ordinal,
  /** Order of first appearance among the items one frame created, from 0. */
  ordinalInFrame: v3Ordinal,
  updatedOrdinal: v3Ordinal,
  status: z.enum(sessionItemStatuses),
  source: itemSource,
  startedAt: time.optional(),
  completedAt: time.optional(),
};

export const itemAttachment = z.strictObject({
  attachmentId: z.string().regex(/^att_[0-9a-f]{16}_[0-9a-f-]{36}$/),
  name: z.string().min(1).max(512),
  mime: z.string().max(128),
  size: z.number().int().nonnegative().max(limits.attachmentBytes),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

const worktree = z.strictObject({
  path: z.string().max(4096).optional(),
  branch: z.string().max(512).optional(),
  disposition: z.enum(["kept", "detached", "discarded"]).optional(),
});

export const toolImagePage = z
  .array(
    z.strictObject({
      mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
      /** UTF-8 bytes in the original Base64 text. */
      totalLength: count.positive().max(limits.toolImageBytes).multipleOf(4),
    }),
  )
  .min(1)
  .max(limits.toolImages);

const receiptId = z.string().max(128).regex(receiptPattern);
const browserActivity = z.strictObject({
  operation: z.enum(browserOperations),
  milestone: z.boolean(),
  code: z.enum(browserCodes).optional(),
  failed: flag,
  takeover: z
    .strictObject({ id: receiptId, state: z.enum(takeoverStates), reason: z.enum(takeoverReasons) })
    .optional(),
  downloads: z
    .array(z.strictObject({ id: receiptId, state: z.enum(downloadStates) }))
    .min(1)
    .max(16)
    .optional(),
});
const tool = {
  /** Absent only for background work whose launching call was never recorded. */
  toolCallId: v3Id.optional(),
  toolName: z.string().min(1).max(256).optional(),
  args: toolArguments.optional(),
  result: largeText.optional(),
  error: largeText.optional(),
  isError: z.boolean().optional(),
  /** The body was removed before it reached the journal; there is nothing more to read. */
  withheld: flag,
  images: toolImagePage.optional(),
  imageCount: count.positive().optional(),
  summary: line.optional(),
  sandbox: z
    .strictObject({
      backend: z.enum(["off", "seatbelt", "bwrap"]),
      network: z.enum(["allow", "deny"]).optional(),
    })
    .optional(),
  /** Still running after the launching tool call returned. */
  background: flag,
  workId: v3Id.optional(),
  cancelled: flag,
  /** The turn ended before a result arrived. */
  unfinished: flag,
};

const captureLabel = z.string().min(1).max(4096).refine(displayName);
const capturePath = z.string().min(1).max(4096).refine(executionPath);
const turnSource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("unavailable"),
    reason: z.enum(["outside", "unauthorized", "unverified", "not-git", "changed"]),
  }),
  z.strictObject({
    kind: z.literal("git"),
    scope: z.literal("turn-files"),
    worktree: capturePath,
    repository: capturePath,
    branch: captureLabel.nullable(),
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  }),
]);
const changedFile = z.strictObject({
  path: z.string().min(1).max(4096),
  status: z.enum(["added", "modified", "deleted"]).optional(),
  /** The new path of a moved file. */
  movePath: z.string().min(1).max(4096).optional(),
  diff: largeText.optional(),
  /** `content` is a whole added or deleted body; `unified` a unified diff. */
  diffFormat: z.enum(["content", "unified"]).optional(),
  /** The diff exists but did not fit this item; read it per file with `items/read`. */
  diffDeferred: flag,
  added: count.optional(),
  removed: count.optional(),
});

export const goalQuestion = z.strictObject({
  level: z.enum(["preference", "consent"]),
  questions: z
    .array(
      z.strictObject({
        id: z.string().max(256),
        header: line.optional(),
        question: z.string().max(8192),
        options: z
          .array(z.strictObject({ label: line, description: z.string().max(8192).optional() }))
          .max(16),
        default: line.optional(),
      }),
    )
    .max(8)
    .optional(),
});

const itemShape = z.discriminatedUnion("type", [
  z.strictObject({
    ...base,
    type: z.literal("userMessage"),
    text: largeText,
    attachments: z.array(itemAttachment).max(limits.attachmentsPerMessage).optional(),
    attachmentsUnavailable: flag,
    clientMessageId: v3Id.optional(),
    /** Injected into a running turn. Never a turn's first user message. */
    steer: flag,
    /** A Goal answer kept inside the run that asked. */
    withinRun: flag,
    /** The `question` item this message answers. */
    answers: v3Id.optional(),
    authority: z.enum(["user", "agent", "system", "policy"]).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("agentMessage"),
    text: largeText,
    final: flag,
  }),
  z.strictObject({ ...base, type: z.literal("reasoning"), text: largeText }),
  z.strictObject({
    ...base,
    ...tool,
    type: z.literal("commandExecution"),
    command: largeText.optional(),
    cwd: z.string().max(4096).optional(),
    exitCode: z.number().int().optional(),
    signal: z.string().max(64).optional(),
  }),
  z
    .strictObject({
      ...base,
      ...tool,
      type: z.literal("fileChange"),
      /** One tool call, the whole turn's summary, or files attributed to background work. */
      scope: z.enum(["tool", "turn", "work"]),
      files: z
        .array(changedFile)
        .max(limits.filesPerChange)
        .refine(
          (files) =>
            files.reduce((sum, file) => sum + (file.diff ? utf8Length(file.diff.text) : 0), 0) <=
            limits.itemDiffBudget,
        )
        .optional(),
      filesTruncated: flag,
      cwd: z.string().max(4096).optional(),
      complete: z.boolean().optional(),
      omitted: count.optional(),
      capturedAt: time.optional(),
      captureSource: turnSource.optional(),
      trackedPaths: z.array(capturePath).max(limits.filesPerChange).optional(),
      toolCallIds: z.array(v3Id.refine(displayName)).max(limits.turnToolCalls).optional(),
      omissions: z
        .array(
          z.strictObject({
            path: captureLabel,
            reason: captureLabel,
          }),
        )
        .max(limits.filesPerChange + 1)
        .optional(),
      /** Whole entries in order: files, omissions, tracked paths, tool call ids. */
      fileWindow: z
        .strictObject({
          offset: count,
          total: count.max(limits.filesPerChange * 3 + 1 + limits.turnToolCalls),
        })
        .optional(),
      /** Present when the files live in an isolated worktree, never merged with the workspace. */
      worktree: worktree.optional(),
    })
    .refine((row) => {
      const page = row.fileWindow;
      if (
        !page &&
        !row.omissions &&
        !row.captureSource &&
        !row.trackedPaths &&
        !row.toolCallIds &&
        row.capturedAt === undefined
      )
        return true;
      if (
        row.scope !== "turn" ||
        row.parentItemId !== undefined ||
        row.source.agentId !== undefined
      )
        return false;
      if (row.complete && (row.omitted || row.omissions?.length)) return false;
      if (!page) return true;
      const size =
        (row.files?.length ?? 0) +
        (row.omissions?.length ?? 0) +
        (row.trackedPaths?.length ?? 0) +
        (row.toolCallIds?.length ?? 0);
      return size > 0 && page.offset + size <= page.total && !row.files?.some((file) => file.diff);
    }),
  z.strictObject({ ...base, ...tool, type: z.literal("fileRead") }),
  z.strictObject({ ...base, ...tool, type: z.literal("search") }),
  z.strictObject({ ...base, ...tool, type: z.literal("webSearch") }),
  z.strictObject({
    ...base,
    ...tool,
    type: z.literal("mcpToolCall"),
    server: z.string().max(256).optional(),
  }),
  z.strictObject({
    ...base,
    ...tool,
    type: z.literal("toolCall"),
    uiVisibility: z.enum(["milestones", "full"]).optional(),
    browser: browserActivity.optional(),
    browserBoundary: v3Ordinal.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("subAgent"),
    agentKind: z.enum(["native", "externalCli"]),
    agentId: v3Id.optional(),
    workId: v3Id.optional(),
    toolCallId: v3Id.optional(),
    name: z.string().max(256).optional(),
    agentType: z.string().max(256).optional(),
    description: z.string().max(8192),
    cli: z.string().max(64).optional(),
    externalSessionId: v3Id.optional(),
    /** Set only when the child Session has its own registered journal. */
    childSessionId: v3Id.optional(),
    background: flag,
    isolation: z.enum(["none", "worktree"]).optional(),
    worktree: worktree.optional(),
    cwd: z.string().max(4096).optional(),
    childCount: count,
    lastActivity: line.optional(),
    result: largeText.optional(),
    error: largeText.optional(),
    cancelled: flag,
    changedFileCount: count.optional(),
    permissionDenials: count.optional(),
    sandboxBlocked: count.optional(),
    originClientMessageId: v3Id.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("todoList"),
    tasks: z
      .array(
        z.strictObject({
          id: z.string().max(256),
          subject: z.string().max(8192),
          activeForm: z.string().max(8192).optional(),
          status: z.enum(["pending", "in_progress", "completed", "stopped"]),
        }),
      )
      .max(limits.todoItems),
    tasksTruncated: flag,
  }),
  z.strictObject({
    ...base,
    type: z.literal("question"),
    toolCallId: v3Id.optional(),
    toolName: z.string().max(256).optional(),
    requestId: v3Id.optional(),
    asynchronous: flag,
    /** The question as asked: the tool's own arguments. */
    args: toolArguments.optional(),
    outcome: z
      .enum([
        "answered",
        "timedOut",
        "skipped",
        "cancelled",
        "withdrawn",
        "sessionClosed",
        "expired",
      ])
      .optional(),
    answer: largeText.optional(),
    /** The `userMessage` that carried an asynchronous answer. */
    answeredBy: v3Id.optional(),
    /** Exact full display text, never inferred from two equal previews. */
    answerMatchesText: flag,
  }),
  z.strictObject({
    ...base,
    type: z.literal("approval"),
    requestId: v3Id,
    toolName: z.string().max(256),
    toolCallId: v3Id.optional(),
    action: largeText,
    risk: z.enum(["low", "medium", "high"]).optional(),
    decision: z.enum(["approved", "denied", "expired", "cancelled"]).optional(),
    decidedBy: z
      .discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("user"),
          surface: z.enum(["desktop", "mobile", "hub", "tui", "im", "other"]),
        }),
        z.strictObject({ kind: z.literal("timeout") }),
        z.strictObject({ kind: z.literal("host") }),
      ])
      .optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("goal"),
    event: z.enum(["set", "updated", "cleared", "progress"]),
    goalId: v3Id.optional(),
    revision: count.optional(),
    objective: largeText.optional(),
    replaced: z.boolean().optional(),
    paused: z.boolean().optional(),
    progress: z.enum(["not_met", "met", "exhausted", "approaching_limit"]).optional(),
    round: count.optional(),
    gaps: largeText.optional(),
    turnsRemaining: count.optional(),
    stopBlocksRemaining: count.optional(),
    nearest: z.enum(["turns", "stopBlocks"]).optional(),
    waitingForUser: largeText.optional(),
    waitingForUserDetail: goalQuestion.optional(),
    openQuestion: largeText.optional(),
    openQuestionDetail: goalQuestion.optional(),
    pauseReason: z
      .enum(["time_budget", "token_budget", "turn_limit", "no_progress", "user_stop"])
      .optional(),
    waitingOnBackground: z
      .strictObject({
        sinceMs: time,
        tasks: z
          .array(z.strictObject({ kind: line, label: line, id: v3Id.optional() }))
          .max(limits.statNames)
          .optional(),
      })
      .optional(),
    accounting: z.strictObject({ rounds: count, activeMs: time, atMs: time }).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("contextCompaction"),
    boundary: z.enum(["compact", "transfer"]),
    strategy: z
      .enum(["micro", "summary", "window", "snip", "emergency", "compacted", "range", "notes"])
      .optional(),
    before: count.optional(),
    after: count.optional(),
    transferSummary: largeText.optional(),
    sourceSessionId: v3Id.optional(),
    sourceEventCount: count.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("notice"),
    level: z.enum(["error", "info"]),
    notice: z.enum(["error", "memoryRecalled"]),
    text: largeText,
  }),
]);
export const sessionItem = itemShape.refine((item) => {
  if (
    item.type === "toolCall" &&
    item.browser &&
    (!item.uiVisibility || !item.toolCallId || item.source.channel !== "native" || item.withheld)
  )
    return false;
  if (!("images" in item && item.images))
    return !("imageCount" in item && item.imageCount !== undefined);
  return (
    !!item.toolCallId &&
    !item.withheld &&
    (item.type !== "fileChange" || item.scope === "tool") &&
    item.imageCount !== undefined &&
    item.images.length === Math.min(item.imageCount, limits.toolImages)
  );
});
export type SessionItem = z.infer<typeof sessionItem>;
export type SessionItemOf<T extends SessionItem["type"]> = Extract<SessionItem, { type: T }>;

export const turnUsage = z.strictObject({
  promptTokens: count.optional(),
  completionTokens: count.optional(),
  cacheReadTokens: count.optional(),
  cacheCreationTokens: count.optional(),
  totalTokens: count.optional(),
});

/** What answered a turn. Offered from Session version 4 on; see `sessionPayload`. */
export const turnModel = z.strictObject({
  id: z.string().min(1).max(512),
  name: z.string().min(1).max(512).optional(),
  effort: z.string().min(1).max(64).optional(),
});

/** A web page a turn or its sub-agents found or opened. Offered from Session version 4 on. */
export const webSource = z.strictObject({
  url: z.string().min(1).max(limits.sourceUrl),
  title: z
    .string()
    .min(1)
    .max(limits.sourceTitle * 2)
    .optional(),
  from: z.array(z.string().min(1).max(limits.sourceUrl)).max(limits.sourceRedirects).optional(),
});
export type WebSource = z.infer<typeof webSource>;

/** Totals over a turn's top-level items. The same on every path that folds the journal. */
export const turnStats = z.strictObject({
  /** Tool-like top-level items: commands, file tools, searches, MCP and generic calls. */
  operations: count,
  subAgents: count,
  byType: z.partialRecord(z.enum(sessionItemTypes), count),
  changedFiles: z
    .strictObject({
      count,
      added: count.optional(),
      removed: count.optional(),
      names: z.array(z.string().max(4096)).max(limits.statNames),
    })
    .optional(),
  /** Files attributed to background work, one group per work; isolated ones stay separate. */
  workChanges: z
    .array(
      z.strictObject({
        workId: v3Id,
        files: count,
        isolated: z.boolean(),
        worktree: worktree.optional(),
      }),
    )
    .max(limits.statNames)
    .optional(),
  /** Background work this turn launched that has not finished. */
  backgroundRunning: count,
});
export type TurnStats = z.infer<typeof turnStats>;

/** Neighbouring steps of a turn, named by the first of them. */
export const sessionStepGroup = z.strictObject({
  itemId: v3Id,
  ordinal: v3Ordinal,
  ordinalInFrame: v3Ordinal,
  /** Steps only: reasoning is in `byType` and adds none. */
  count,
  byType: z.partialRecord(z.enum(sessionItemTypes), count),
  failed: count.optional(),
  declined: count.optional(),
  /** Steps that had not finished. Later item updates settle them. */
  open: z.array(v3Id).max(limits.stepOpenItems).optional(),
  startedAt: time.optional(),
  completedAt: time.optional(),
});
export type SessionStepGroup = z.infer<typeof sessionStepGroup>;

/**
 * Where the steps of a summarized turn are, without the steps. Offered from
 * Session version 4 on; see `sessionPayload`.
 */
export const turnSteps = z.strictObject({
  /** Every item that first appeared up to here is counted. */
  through: v3Ordinal,
  groups: z.array(sessionStepGroup).max(limits.stepGroups),
  /** Steps of groups older than the first one listed. */
  earlier: count.optional(),
  /** The turn's sub-agents, each cut to its task and state. */
  agents: z
    .array(sessionItem.refine((item) => item.type === "subAgent" && !item.result && !item.error))
    .max(limits.summaryAgents)
    .optional(),
});
export type TurnSteps = z.infer<typeof turnSteps>;

export const itemsView = z.enum(["notLoaded", "summary", "full"]);
export type ItemsView = z.infer<typeof itemsView>;

export const sessionTurn = z
  .strictObject({
    turnId: v3Id,
    ordinal: v3Ordinal,
    endOrdinal: v3Ordinal.optional(),
    updatedOrdinal: v3Ordinal,
    status: z.enum(sessionTurnStatuses),
    /** The `TerminalReason` the run ended with. */
    reason: z.string().max(128).optional(),
    modelStop: z.enum(["refused", "filtered"]).optional(),
    completionKind: z.enum(["background_wait", "goal_control_stop", "limit_stop"]).optional(),
    error: largeText.optional(),
    startedAt: time.optional(),
    completedAt: time.optional(),
    durationMs: time.optional(),
    trigger: z.enum(["user", "hostMessage", "backgroundWake"]).optional(),
    /** For a `backgroundWake` turn: the finished work it continues from. */
    wakeWorkIds: z.array(v3Id).max(limits.statNames).optional(),
    firstUserItemId: v3Id.optional(),
    finalAgentItemId: v3Id.optional(),
    model: turnModel.optional(),
    usage: turnUsage.optional(),
    stats: turnStats,
    /** Each page once, in order of first appearance. */
    sources: z.array(webSource).max(limits.turnSources).optional(),
    steps: turnSteps.optional(),
    /** Absent for `notLoaded`. `summary` texts are cut to the summary budget. */
    items: z.array(sessionItem).max(limits.itemsPageMax).optional(),
    itemsView: itemsView.optional(),
  })
  .refine((turn) => !turn.modelStop || (turn.status === "completed" && turn.reason === "completed"))
  .refine(
    (turn) =>
      turn.itemsView !== "summary" ||
      !turn.items ||
      turn.items.every((item) => {
        switch (item.type) {
          case "userMessage":
            return utf8Length(item.text.text) <= limits.summaryUserText;
          case "agentMessage":
            return utf8Length(item.text.text) <= limits.summaryAgentText;
          case "notice":
            return item.level === "error";
          case "question":
            return item.status === "waiting" || item.status === "inProgress";
          case "approval":
            return item.status === "waiting";
          default:
            return false;
        }
      }),
  );
export type SessionTurn = z.infer<typeof sessionTurn>;
