/**
 * Session v3: turns and typed items read through one surface.
 *
 * The public protocol entry combines these methods with projects and input receipts.
 */
import { z } from "zod";
import { sessionIdSchema } from "../session/session-id-schema.js";
import { permissionModes } from "../permission-mode.js";
import { compareIds, utf8Length } from "../session/item-fold/utf8.js";
import { sessionItemLimits as limits } from "../session/item-fold/limits.js";
import {
  byteString,
  goalQuestion,
  itemsView,
  largeText,
  sessionItem,
  sessionTurn,
  toolArguments,
  toolImagePage,
  v3Id,
  v3Ordinal,
} from "./session-v3-items.js";

export const sessionVersion3 = 3;
/** Version 3 plus `turn.model` and `updateSettings.expectedModel`. */
export const sessionVersion4 = 4;

const hostId = z.string().min(1).max(256);
const projectId = z.string().min(1).max(256);
const sessionId = sessionIdSchema();
const time = z.number().int().nonnegative();
const revision = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const operationId = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/);
/** Opaque and signed by the Host. A cursor from another incarnation fails with -32021. */
export const v3Cursor = z.string().min(1).max(1024);
const address = { hostId, sessionId };
// The public stream identity returned by open. It confers no access rights.
const incarnation = () => z.string().min(1).max(256);

/** `unknown` only states that the creating surface of a registered Session
 * cannot be proven. It is never a default and never inferred from an id. */
const origin = z.enum([
  "desktop",
  "mobile",
  "hub",
  "automation",
  "cli-room",
  "drive-agent",
  "unknown",
]);
const runtimeName = z.string().min(1).max(128);
export const sessionSource = z.discriminatedUnion("runtime", [
  z.strictObject({
    runtime: z.enum(["native", "codex", "claude-code", "acp"]),
    runtimeName: runtimeName.optional(),
    origin,
  }),
  z.strictObject({ runtime: z.literal("other"), runtimeName, origin }),
]);
export type SessionSource = z.infer<typeof sessionSource>;

const sessionSettings = z.strictObject({
  permission: z.string().min(1).max(128).optional(),
  model: z.string().min(1).max(512).optional(),
  effort: z.string().min(1).max(64).optional(),
});
/** The permission values a Session can store. The Host rejects any other spelling. */
export const sessionPermissionModes = permissionModes;
/** The Session's own choices, or the values in effect. An absent field follows the defaults. */
export type SessionSettingChoices = z.infer<typeof sessionSettings>;
const settingsPatch = {
  permission: sessionSettings.shape.permission.unwrap().nullable().optional(),
  model: sessionSettings.shape.model.unwrap().nullable().optional(),
  effort: sessionSettings.shape.effort.unwrap().nullable().optional(),
};
const teamBinding = z.strictObject({
  id: z.string().min(1).max(256),
  role: z.enum(["lead", "member"]),
});
const modelSource = z.enum(["session", "profile", "default"]);
const profileChoice = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inherit") }),
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({
    kind: z.literal("profile"),
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  }),
]);
const metaPatch = {
  team: teamBinding.nullable().optional(),
  modelSource: modelSource.nullable().optional(),
  /** `null` clears a custom title and falls back to the generated one. */
  customTitle: z.string().min(1).max(512).nullable().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
};
/** An omitted field is left alone. `null` clears it back to the defaults. */
export type SessionSettingsPatch = { [K in keyof SessionSettingChoices]?: string | null };
export type SessionMetaPatch = {
  team?: z.infer<typeof teamBinding> | null;
  modelSource?: z.infer<typeof modelSource> | null;
  customTitle?: string | null;
  pinned?: boolean;
  archived?: boolean;
};

/** A request that still has a live waiter on the Host, so it can be acted on now. */
const pendingRequest = z.strictObject({ requestId: v3Id, turnId: v3Id, itemId: v3Id });
/** Worker-issued, one-use controls. Only in live pending snapshots, never journal items. */
export const sessionSubagentControls = z
  .array(
    z.strictObject({
      itemId: v3Id,
      parentSessionId: sessionId,
      childSessionId: sessionId,
      attempt: z.string().uuid(),
      canGuide: z.boolean(),
      canStop: z.boolean(),
    }),
  )
  .max(limits.pendingRequests);
export type SessionSubagentControl = z.infer<typeof sessionSubagentControls>[number];
export const sessionPending = z.strictObject({
  subagents: sessionSubagentControls.optional(),
  questions: z.array(pendingRequest).max(limits.pendingRequests),
  approvals: z.array(pendingRequest).max(limits.pendingRequests),
});

/** Whether CodeShell only watches an external CLI, drives it, or is locked out. */
const linkState = z.enum(["observing", "controlled", "occupied"]);

export const directoryEntry = z.strictObject({
  hostId,
  projectId,
  sessionId,
  kind: z.literal("work"),
  source: sessionSource,
  title: z.string().max(512),
  profileChoice: profileChoice.optional(),
  team: teamBinding.optional(),
  modelSource: modelSource.optional(),
  titleSource: z.enum(["custom", "generated", "firstMessage", "sessionId"]),
  createdAt: time,
  /** Time of the newest indexed item, never a file modification time. */
  lastActivityAt: time,
  runState: z.enum(["idle", "running", "waiting", "failed", "unknown"]),
  settings: sessionSettings,
  effective: sessionSettings,
  workspace: z
    .strictObject({
      root: z.string().min(1).max(32_768),
      kind: z.enum(["main", "worktree"]),
      branch: z.string().max(512).optional(),
    })
    .optional(),
  pinnedAt: time.optional(),
  archivedAt: time.optional(),
  pendingQuestions: count,
  pendingApprovals: count,
  /** Linked Sessions are opened from an item and never listed. */
  parentSessionId: sessionId.optional(),
  link: linkState.optional(),
});
export type SessionDirectoryEntry = z.infer<typeof directoryEntry>;

const itemRef = z.strictObject({ turnId: v3Id, itemId: v3Id });
const removedItem = z.strictObject({ turnId: v3Id, itemId: v3Id, removedOrdinal: v3Ordinal });
/** A watermark, or the cursor a previous `changes` page returned. */
const changePosition = z.union([v3Ordinal, v3Cursor]);
const changePage = z
  .strictObject({
    reset: z.literal(false),
    turns: z.array(sessionTurn).max(limits.changesBudgetEntries),
    items: z.array(sessionItem).max(limits.changesBudgetEntries),
    removed: z.array(removedItem).max(limits.changesBudgetEntries),
    next: changePosition,
    more: z.boolean(),
  })
  .refine(({ turns, items, removed, next, more }) => {
    const count = turns.length + items.length + removed.length;
    if (
      count > limits.changesBudgetEntries ||
      more !== (typeof next === "string") ||
      (more && (!count || count === limits.changesBudgetEntries))
    )
      return false;

    // Each array is the ordered subsequence for its kind. The projection holds
    // exactly one current row or removal per address, never both.
    const seen = new Set<string>();
    for (const rows of [turns, items, removed]) {
      let previous: { ordinal: number; turnId: string; itemId: string } | undefined;
      for (const row of rows) {
        const { turnId } = row;
        const itemId = "itemId" in row ? row.itemId : "";
        const ordinal = "removedOrdinal" in row ? row.removedOrdinal : row.updatedOrdinal;
        if (
          !ordinal ||
          (typeof next === "number" && ordinal > next) ||
          ("ordinal" in row && (!row.ordinal || row.ordinal > ordinal)) ||
          ("endOrdinal" in row &&
            row.endOrdinal !== undefined &&
            (row.endOrdinal < row.ordinal || row.endOrdinal > ordinal)) ||
          "items" in row ||
          "itemsView" in row
        )
          return false;
        const key = JSON.stringify([turnId, itemId]);
        if (seen.has(key)) return false;
        seen.add(key);
        if (
          previous &&
          (ordinal - previous.ordinal ||
            compareIds(turnId, previous.turnId) ||
            compareIds(itemId, previous.itemId)) <= 0
        )
          return false;
        previous = { ordinal, turnId, itemId };
      }
    }
    return true;
  });
const turnsPage = {
  limit: z.number().int().min(1).max(limits.turnsPageMax).optional(),
  itemsView: itemsView.optional(),
};
const rangeField = z.enum([
  "text",
  "result",
  "error",
  "command",
  "diff",
  "args",
  "action",
  "objective",
  "gaps",
  "openQuestion",
  "waitingForUser",
  "transferSummary",
  "answer",
  "image",
]);

// Only whole descriptor pages can precede a continuation.
const imagePageAddress = {
  offset: count.positive().multipleOf(limits.toolImages),
  updatedOrdinal: v3Ordinal.positive(),
};
const imageAddress = {
  imageIndex: count.optional(),
  updatedOrdinal: v3Ordinal.positive().optional(),
};
function addressed({
  field,
  imageIndex,
  updatedOrdinal,
}: {
  field: string;
  imageIndex?: number;
  updatedOrdinal?: number;
}) {
  return field === "image"
    ? imageIndex !== undefined && updatedOrdinal !== undefined
    : imageIndex === undefined && updatedOrdinal === undefined;
}

export const sessionV3Methods = {
  "session-v2/sessions/list": {
    params: z.strictObject({
      hostId,
      projectId,
      cursor: v3Cursor.optional(),
      limit: z.number().int().min(1).max(64).optional(),
      includeArchived: z.boolean().optional(),
    }),
    result: z.strictObject({
      hostId,
      projectId,
      directoryVersion: revision,
      sessions: z.array(directoryEntry).max(64),
      nextCursor: v3Cursor.optional(),
    }),
  },
  "session-v2/sessions/open": {
    params: z.strictObject({
      ...address,
      initialTurnsPage: z.strictObject(turnsPage).optional(),
    }),
    result: z.strictObject({
      session: directoryEntry,
      incarnation: incarnation(),
      turns: z.array(sessionTurn).max(limits.turnsPageMax),
      backwardsCursor: v3Cursor.optional(),
      /** The ordinal the index was projected to. Start `subscribe` and `changes` here. */
      watermark: v3Ordinal,
      pending: sessionPending,
    }),
  },
  "session-v2/turns/list": {
    params: z.strictObject({
      ...address,
      cursor: v3Cursor.optional(),
      sortDirection: z.enum(["asc", "desc"]).optional(),
      ...turnsPage,
    }),
    result: z.strictObject({
      data: z.array(sessionTurn).max(limits.turnsPageMax),
      nextCursor: v3Cursor.optional(),
      backwardsCursor: v3Cursor.optional(),
    }),
  },
  "session-v2/items/list": {
    params: z.strictObject({
      ...address,
      turnId: v3Id.optional(),
      /** Absent lists top-level items only. */
      parentItemId: v3Id.optional(),
      /** Only sub-agents. An older Host refuses it, and the client filters pages itself. */
      type: z.literal("subAgent").optional(),
      cursor: v3Cursor.optional(),
      limit: z.number().int().min(1).max(limits.itemsPageMax).optional(),
      /** Leave command output, results and diffs out; titles and status only. */
      deferOutput: z.boolean().optional(),
    }),
    result: z.strictObject({
      data: z.array(sessionItem).max(limits.itemsPageMax),
      nextCursor: v3Cursor.optional(),
      backwardsCursor: v3Cursor.optional(),
    }),
  },
  "session-v2/items/read": {
    params: z
      .strictObject({
        ...address,
        turnId: v3Id,
        itemIds: z.array(v3Id).min(1).max(limits.itemsReadMax),
        /** Continue just the descriptors. Image ranges always use absolute indices. */
        imagePage: z.strictObject(imagePageAddress).optional(),
        /** Continue this revision's file evidence without splicing different captures. */
        filePage: z.strictObject({ offset: count, updatedOrdinal: v3Ordinal }).optional(),
        /** One slice of one large field, read back from the journal. */
        range: z
          .strictObject({
            ...imageAddress,
            field: rangeField,
            /** For `diff`: which file. */
            path: z.string().min(1).max(4096).optional(),
            offset: count.describe("UTF-8 byte offset"),
            length: z.number().int().min(1).max(limits.readRangeBytes),
          })
          .refine(addressed)
          .refine((r) => (r.field === "diff") === (r.path !== undefined))
          .optional(),
      })
      .refine(
        ({ imagePage, filePage, range, itemIds }) =>
          !imagePage || (!filePage && !range && itemIds.length === 1),
      )
      .refine(({ filePage, range, itemIds }) => !filePage || (!range && itemIds.length === 1))
      .refine(({ range, itemIds }) => !range || itemIds.length === 1),
    result: z
      .strictObject({
        data: z.array(sessionItem).max(limits.itemsReadMax),
        missing: z.array(v3Id).max(limits.itemsReadMax),
        imagePage: z
          .discriminatedUnion("status", [
            z.strictObject({ status: z.literal("ok"), ...imagePageAddress, images: toolImagePage }),
            z.strictObject({ status: z.enum(["archived", "withheld", "missing"]) }),
          ])
          .optional(),
        range: z
          .discriminatedUnion("status", [
            z
              .strictObject({
                status: z.literal("ok"),
                ...imageAddress,
                field: rangeField,
                offset: count,
                text: byteString(limits.readRangeBytes),
                totalLength: count,
                end: z.boolean(),
              })
              .refine(addressed)
              .refine(({ field, offset, text, totalLength, end }) => {
                if (
                  field === "image" &&
                  (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) ||
                    (!text && !end) ||
                    (text.includes("=") && offset + text.indexOf("=") < totalLength - 2))
                )
                  return false;
                const through = offset + utf8Length(text);
                return end ? through === totalLength : through < totalLength;
              }),
            /** The journal segment was retired; only the indexed 64 KiB remains. */
            z.strictObject({ status: z.enum(["archived", "withheld", "missing"]) }),
          ])
          .optional(),
      })
      .refine(({ data, missing, range, imagePage }) => {
        if (imagePage) {
          if (range || data.length + missing.length !== 1) return false;
          const item = data[0];
          if (!item) return imagePage.status === "missing";
          if ("withheld" in item && item.withheld) return imagePage.status === "withheld";
          if (!("images" in item && item.images && item.imageCount))
            return imagePage.status === "missing";
          return imagePage.status === "archived"
            ? item.imageCount > limits.toolImages
            : imagePage.status === "ok" &&
                item.updatedOrdinal === imagePage.updatedOrdinal &&
                imagePage.images.length ===
                  Math.min(limits.toolImages, item.imageCount - imagePage.offset);
        }
        if (range?.status !== "ok" || range.field !== "image") return true;
        const item = data[0];
        return (
          data.length === 1 &&
          !missing.length &&
          item !== undefined &&
          "images" in item &&
          item.updatedOrdinal === range.updatedOrdinal &&
          item.imageCount !== undefined &&
          range.imageIndex! < item.imageCount &&
          (range.imageIndex! < limits.toolImages
            ? item.images?.[range.imageIndex!]?.totalLength === range.totalLength
            : range.totalLength > 0 &&
              range.totalLength <= limits.toolImageBytes &&
              range.totalLength % 4 === 0)
        );
      }),
  },
  "session-v2/sessions/changes": {
    params: z.strictObject({
      ...address,
      incarnation: incarnation(),
      since: changePosition,
      limit: z.number().int().min(1).max(limits.changesBudgetEntries).optional(),
    }),
    result: z.discriminatedUnion("reset", [
      changePage,
      /** Too much changed to replay: drop local state and `open` the newest page. */
      z.strictObject({ reset: z.literal(true), watermark: v3Ordinal }),
    ]),
  },
  /**
   * Both writes replay by `operationId`: the same intent returns the result it
   * first committed, without overriding later changes; another intent under
   * the same id fails with -32022.
   */
  "session-v2/sessions/updateSettings": {
    params: z
      .strictObject({
        ...address,
        operationId,
        ...settingsPatch,
        /**
         * From version 4: the model setting (`null`: none) this change was made
         * from. When the Session holds another one by now, nothing is written
         * and the call fails with -32021.
         */
        expectedModel: z.string().min(1).max(512).nullable().optional(),
      })
      // Presence, not truthiness: a lone `null` is a change.
      .refine(
        (value) =>
          value.permission !== undefined || value.model !== undefined || value.effort !== undefined,
      ),
    result: z.strictObject({
      settings: sessionSettings,
      effective: sessionSettings,
      directoryVersion: revision,
    }),
  },
  "session-v2/sessions/updateMeta": {
    params: z
      .strictObject({
        ...address,
        operationId,
        ...metaPatch,
      })
      .refine(
        (value) =>
          value.team !== undefined ||
          value.modelSource !== undefined ||
          value.customTitle !== undefined ||
          value.pinned !== undefined ||
          value.archived !== undefined,
      ),
    result: z.strictObject({ session: directoryEntry, directoryVersion: revision }),
  },
  "session-v2/sessions/subscribe": {
    params: z.strictObject({
      ...address,
      incarnation: incarnation(),
      since: v3Ordinal,
      /** `summary` leaves out tool, output and reasoning deltas. */
      view: z.enum(["summary", "full"]).optional(),
      /** Under `summary`: turns the user expanded, delivered in full. */
      fullTurnIds: z.array(v3Id).max(limits.turnsPageMax).optional(),
    }),
    result: z.strictObject({
      subscriptionId: v3Id,
      /** Changes with the Host process. A different epoch means resubscribe. */
      epoch: z.string().min(1).max(256),
      watermark: v3Ordinal,
      /** A connection over its limit loses its oldest subscription. */
      evicted: sessionId.optional(),
    }),
  },
  "session-v2/sessions/unsubscribe": {
    params: z.strictObject({ hostId, subscriptionId: v3Id }),
    result: z.strictObject({}),
  },
  "session-v2/sessions/subscribeDirectory": {
    params: z.strictObject({ hostId, projectId: projectId.optional() }),
    result: z.strictObject({
      subscriptionId: v3Id,
      epoch: z.string().min(1).max(256),
      directoryVersion: revision,
    }),
  },
  "session-v2/sessions/unsubscribeDirectory": {
    params: z.strictObject({ hostId, subscriptionId: v3Id }),
    result: z.strictObject({}),
  },
  /** Open the external CLI transcript behind a DriveAgent item, read-only. */
  "session-v2/sessions/openLinked": {
    params: z.strictObject({ ...address, turnId: v3Id, itemId: v3Id }),
    result: z.discriminatedUnion("status", [
      z.strictObject({ status: z.literal("ready"), sessionId, projectId }),
      /** The external session id is not known yet. */
      z.strictObject({ status: z.literal("starting") }),
      z.strictObject({
        status: z.literal("unavailable"),
        reason: z.enum(["not-linked", "denied", "transcript-missing", "discarded"]),
      }),
    ]),
  },
} as const;
export type SessionV3OnlyMethod = keyof typeof sessionV3Methods;
export const sessionV3ReadMethods = Object.keys(sessionV3Methods) as SessionV3OnlyMethod[];

/** Attachment bytes are addressed by item; the Host checks the item carries the attachment. */
export const sessionAttachmentParamsV3 = z.strictObject({
  ...address,
  turnId: v3Id,
  itemId: v3Id,
  attachmentId: z.string().regex(/^att_[0-9a-f]{16}_[0-9a-f-]{36}$/),
});
export type SessionAttachmentParamsV3 = z.infer<typeof sessionAttachmentParamsV3>;

/** Every notification of one subscription carries the next `n`, starting at 1. */
const notice = { subscriptionId: v3Id, n: z.number().int().positive() };
const textDelta = z.strictObject({
  ...notice,
  ...itemRef.shape,
  /** Where `delta` starts in the item's text. Equal to the local length means append. */
  offset: count.describe("UTF-16 code unit offset"),
  delta: byteString(limits.relayDeltaBytes),
});

export const sessionStatus = z.strictObject({
  sessionId,
  runState: directoryEntry.shape.runState,
  thread: z.enum(["waiting_approval", "waiting_input", "active", "system_error"]).optional(),
  backgroundTasks: z
    .array(z.strictObject({ id: v3Id, kind: z.enum(["shell", "subagent", "other"]) }))
    .max(limits.pendingRequests)
    .optional(),
  backgroundTerminals: z
    .array(z.strictObject({ processId: v3Id, pid: z.number().int().positive().optional() }))
    .max(limits.pendingRequests)
    .optional(),
  /** Live progress of background work, matched to items by `workId`. Never in history. */
  backgroundWork: z
    .array(
      z.strictObject({
        workId: v3Id,
        phase: z.string().max(128).optional(),
        lastActivity: z.string().max(2048).optional(),
        waitingApproval: z.boolean().optional(),
        permissionDenials: count.optional(),
        sandboxBlocked: count.optional(),
      }),
    )
    .max(limits.pendingRequests)
    .optional(),
  /** The latest live reading the Host holds in memory (never history, never on disk). */
  context: z
    .strictObject({
      /** Prompt tokens of the most recent model request: the context in use. */
      promptTokens: count.optional(),
      cacheReadTokens: count.optional(),
      cacheCreationTokens: count.optional(),
      /** Totals of the current submission's requests. */
      singleTurnPromptTokens: count.optional(),
      singleTurnCacheReadTokens: count.optional(),
      singleTurnCacheCreationTokens: count.optional(),
      /** Totals across the Session's foreground requests. */
      cumulativePromptTokens: count.optional(),
      cumulativeCacheReadTokens: count.optional(),
      cumulativeCacheCreationTokens: count.optional(),
    })
    .optional(),
  /** Only the authorized live session gets its private Goal. Null explicitly clears it. */
  activeGoal: z
    .strictObject({
      objective: byteString(limits.largeField),
      goalId: v3Id,
      revision: count,
      paused: z.boolean(),
      setAtMs: time.optional(),
      pauseReason: z
        .enum([
          "time_budget",
          "token_budget",
          "turn_limit",
          "no_progress",
          "user_stop",
          "start_failed",
        ])
        .optional(),
      progress: z
        .strictObject({ rounds: count, activeMs: time, runningSinceMs: time.optional() })
        .optional(),
      waitingForUser: byteString(limits.largeField).optional(),
      waitingForUserDetail: goalQuestion.optional(),
      openQuestion: byteString(limits.largeField).optional(),
      openQuestionDetail: goalQuestion.optional(),
      /** The process driving it, or holding the work it waits on, is gone. */
      interrupted: z.literal(true).optional(),
    })
    .nullable()
    .optional(),
  pending: sessionPending,
  link: linkState.optional(),
});

export const sessionV3Notifications = {
  "session-v2/turn/started": z.strictObject({ ...notice, turn: sessionTurn }),
  "session-v2/turn/completed": z.strictObject({ ...notice, turn: sessionTurn }),
  "session-v2/item/started": z.strictObject({ ...notice, item: sessionItem }),
  "session-v2/item/completed": z.strictObject({ ...notice, item: sessionItem }),
  "session-v2/item/updated": z.strictObject({ ...notice, item: sessionItem }),
  "session-v2/item/removed": z.strictObject({
    ...notice,
    turnId: v3Id,
    itemIds: z.array(v3Id).min(1).max(limits.itemsPageMax),
    removedOrdinal: v3Ordinal,
  }),
  "session-v2/item/agentMessage/delta": textDelta,
  "session-v2/item/reasoning/delta": textDelta,
  "session-v2/item/toolCall/argsDelta": z.strictObject({
    ...notice,
    ...itemRef.shape,
    /** The producer sends cumulative objects. Replace from zero, never concatenate JSON. */
    offset: z.literal(0),
    args: toolArguments,
  }),
  "session-v2/item/commandExecution/outputDelta": z.strictObject({
    ...notice,
    ...itemRef.shape,
    offset: count,
    delta: byteString(limits.relayDeltaBytes),
    /** Past the live budget only the running total is sent. */
    suppressedBytes: count.optional(),
  }),
  "session-v2/item/fileChange/patchUpdated": z.strictObject({
    ...notice,
    ...itemRef.shape,
    path: z.string().min(1).max(4096),
    diff: largeText,
  }),
  "session-v2/session/status": z.strictObject({ ...notice, status: sessionStatus }),
  /** Everything after the subscription's watermark has been sent; what follows is live. */
  "session-v2/synchronized": z.strictObject({ ...notice, watermark: v3Ordinal }),
  "session-v2/session/unsubscribed": z.strictObject({
    ...notice,
    sessionId,
    reason: z.enum(["limit", "revoked", "removed"]),
  }),
  "session-v2/session/upserted": z.strictObject({
    ...notice,
    session: directoryEntry,
    directoryVersion: revision,
  }),
  "session-v2/session/removed": z.strictObject({
    ...notice,
    hostId,
    sessionId,
    directoryVersion: revision,
  }),
} as const;
export type SessionV3NotificationName = keyof typeof sessionV3Notifications;
export type SessionV3Notification<N extends SessionV3NotificationName> = z.infer<
  (typeof sessionV3Notifications)[N]
>;

export const sessionV3CapabilityFields = {
  /** This connection can receive server-initiated messages. Otherwise poll `changes`. */
  push: z.boolean(),
  maxTurnsPage: z.number().int().min(1).max(limits.turnsPageMax),
  maxItemsPage: z.number().int().min(1).max(limits.itemsPageMax),
};
