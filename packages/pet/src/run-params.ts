import { type PetReusableSessionOption, type PetWorkspaceOption } from "./delegation.js";
import {
  isPetHostActionKind,
  type PetGatewayReplyCapability,
  type PetHostActionKind,
} from "./host-actions.js";
import { parsePetGatewayCatalog, type PetGatewayCatalog } from "./gateway.js";
import type { PetFollowUpItem } from "./follow-ups.js";
import {
  isFollowUpRevision,
  isFollowUpTimestamp,
  isPetFollowUpMutationPayload,
} from "./registered-follow-ups.js";
import type { PetOutboundTargetOption } from "./outbound-message.js";
import { MAX_MIMI_LEDGER_CONTEXT_LENGTH } from "./world-ledger.js";
import { MAX_PENDING_PET_DELEGATIONS } from "./pending-delegations.js";

export const MAX_RUNTIME_CONTEXT_LENGTH = 32_768;
/** Reusable Sessions inactive longer than this are trimmed from the turn snapshot. */
const STALE_REUSABLE_SESSION_THRESHOLD_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_WORKSPACES = 64;
const MAX_REUSABLE_SESSIONS = 32;
const MAX_FOLLOW_UPS = 100;
const MAX_OUTBOUND_TARGETS = 32;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 256;
const MAX_DESCRIPTION_LENGTH = 4_096;
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f]/u;

export interface PetRunOptions {
  workspaces: readonly PetWorkspaceOption[];
  reusableSessions: readonly PetReusableSessionOption[];
  /** Host-action kinds the host declared it can execute this turn. */
  hostActionKinds: readonly PetHostActionKind[];
  /** Exact outbound route contract backing GatewayReply for this turn. */
  gatewayReply?: PetGatewayReplyCapability;
  /** Adapter-owned first-level discovery catalog backing the Gateway tool. */
  gateway?: PetGatewayCatalog;
  /** Host-provided sessions directory backing the Sessions tool. */
  sessionsRootDir?: string;
  /** The actionable rows shown in the desktop Needs follow-up section. */
  followUps: readonly PetFollowUpItem[];
  /** Host-authorized proactive owner destinations. */
  outboundTargets: readonly PetOutboundTargetOption[];
  /** How many delegations may be pending at once in this turn (1–8, default 8). */
  maxPendingDelegations: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validOpaqueId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    value === value.trim() &&
    !CONTROL_CHARACTER_RE.test(value)
  );
}

function normalizedName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_NAME_LENGTH) return undefined;
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized || undefined;
}

function normalizedDescription(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_DESCRIPTION_LENGTH) return null;
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized || undefined;
}

function parseWorkspaces(value: unknown): PetWorkspaceOption[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_WORKSPACES) return undefined;
  const ids = new Set<string>();
  const result: PetWorkspaceOption[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !validOpaqueId(entry.id) || ids.has(entry.id)) return undefined;
    const name = normalizedName(entry.name);
    const description = normalizedDescription(entry.description);
    if (!name || description === null) return undefined;
    ids.add(entry.id);
    result.push({
      id: entry.id,
      name,
      ...(description ? { description } : {}),
    });
  }
  return result;
}

/**
 * When `staleThresholdMs` is set, entries whose `lastActiveAt` is older than
 * `now - staleThresholdMs` are dropped (after shape validation, so a stale
 * entry with a malformed sibling field still fails the whole array closed).
 * Entries without a timestamp are kept — filtering is opt-in per entry.
 */
function parseReusableSessions(
  value: unknown,
  staleThresholdMs?: number,
): PetReusableSessionOption[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_REUSABLE_SESSIONS) return undefined;
  const staleBefore = staleThresholdMs === undefined ? undefined : Date.now() - staleThresholdMs;
  const ids = new Set<string>();
  const result: PetReusableSessionOption[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !validOpaqueId(entry.id) ||
      !validOpaqueId(entry.workspaceId) ||
      ids.has(entry.id) ||
      (entry.lastActiveAt !== undefined &&
        (typeof entry.lastActiveAt !== "number" ||
          !Number.isFinite(entry.lastActiveAt) ||
          entry.lastActiveAt < 0))
    ) {
      return undefined;
    }
    const name = normalizedName(entry.name);
    const description = normalizedDescription(entry.description);
    if (!name || description === null) return undefined;
    ids.add(entry.id);
    if (
      staleBefore !== undefined &&
      typeof entry.lastActiveAt === "number" &&
      entry.lastActiveAt < staleBefore
    ) {
      continue;
    }
    result.push({
      id: entry.id,
      workspaceId: entry.workspaceId,
      name,
      ...(description ? { description } : {}),
      ...(typeof entry.lastActiveAt === "number" ? { lastActiveAt: entry.lastActiveAt } : {}),
    });
  }
  return result;
}

function parseFollowUps(value: unknown): PetFollowUpItem[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FOLLOW_UPS) return undefined;
  const ids = new Set<string>();
  const result: PetFollowUpItem[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !validOpaqueId(entry.id) ||
      ids.has(entry.id) ||
      (entry.kind !== undefined &&
        entry.kind !== "derived-session" &&
        entry.kind !== "registered") ||
      (entry.workspaceId !== undefined && !validOpaqueId(entry.workspaceId)) ||
      typeof entry.title !== "string" ||
      !entry.title.trim() ||
      entry.title.length > (entry.kind === "registered" ? 512 : 256) ||
      typeof entry.text !== "string" ||
      !entry.text.trim() ||
      entry.text.length > (entry.kind === "registered" ? 8_000 : 2_000) ||
      (entry.workspace !== undefined &&
        (typeof entry.workspace !== "string" || entry.workspace.length > 256))
    ) {
      return undefined;
    }
    ids.add(entry.id);
    if (entry.kind === "registered") {
      if (
        !isPetFollowUpMutationPayload({
          action: "register",
          title: entry.title,
          text: entry.text,
          // A repeating row carries its next occurrence and that occurrence's
          // catch-up deadline; both are checked as plain timestamps below.
          ...(entry.recurrence !== undefined
            ? { recurrence: entry.recurrence, scheduleLabel: entry.scheduleLabel }
            : { wakeAt: entry.wakeAt, catchUpUntil: entry.catchUpUntil }),
          timezone: entry.timezone,
          intent: entry.intent,
          missedPolicy: entry.missedPolicy,
          ...(entry.sourceSessionId !== undefined
            ? { sourceSessionId: entry.sourceSessionId }
            : {}),
          ...(entry.taskId !== undefined && entry.intent === "resume"
            ? { taskId: entry.taskId }
            : {}),
        }) ||
        !isFollowUpRevision(entry.revision) ||
        !isFollowUpTimestamp(entry.wakeAt) ||
        !isFollowUpTimestamp(entry.createdAt) ||
        (entry.missedPolicy !== "skip" && entry.missedPolicy !== "fire-once") ||
        !isFollowUpTimestamp(entry.catchUpUntil) ||
        !["open", "completed", "dismissed", "cancelled"].includes(String(entry.status)) ||
        !["scheduled", "claimed", "notified", "launched", "failed", "unknown"].includes(
          String(entry.wakeState),
        ) ||
        (entry.sessionSelector !== undefined && !validOpaqueId(entry.sessionSelector)) ||
        (entry.taskId !== undefined && !validOpaqueId(entry.taskId)) ||
        (entry.wakeDetail !== undefined &&
          (typeof entry.wakeDetail !== "string" || entry.wakeDetail.length > 8_000))
      )
        return undefined;
      result.push({
        kind: "registered",
        id: entry.id,
        title: entry.title,
        text: entry.text,
        revision: entry.revision,
        wakeAt: Number(entry.wakeAt),
        ...(typeof entry.recurrence === "string"
          ? { recurrence: entry.recurrence, scheduleLabel: String(entry.scheduleLabel) }
          : {}),
        timezone: String(entry.timezone),
        intent: entry.intent as "remind" | "resume",
        missedPolicy: entry.missedPolicy,
        catchUpUntil: entry.catchUpUntil,
        createdAt: entry.createdAt,
        status: entry.status as "open" | "completed" | "dismissed" | "cancelled",
        wakeState: entry.wakeState as
          | "scheduled"
          | "claimed"
          | "notified"
          | "launched"
          | "failed"
          | "unknown",
        ...(typeof entry.sourceSessionId === "string"
          ? { sourceSessionId: entry.sourceSessionId }
          : {}),
        ...(typeof entry.sessionSelector === "string"
          ? { sessionSelector: entry.sessionSelector }
          : {}),
        ...(typeof entry.workspaceId === "string" ? { workspaceId: entry.workspaceId } : {}),
        ...(typeof entry.workspace === "string" ? { workspace: entry.workspace } : {}),
        ...(typeof entry.taskId === "string" ? { taskId: entry.taskId } : {}),
        ...(typeof entry.wakeDetail === "string" ? { wakeDetail: entry.wakeDetail } : {}),
      });
      continue;
    }
    if (!validOpaqueId(entry.sessionSelector) || !Number.isFinite(entry.terminalAt))
      return undefined;
    result.push({
      kind: "derived-session",
      id: entry.id,
      sessionSelector: entry.sessionSelector,
      ...(typeof entry.workspaceId === "string" ? { workspaceId: entry.workspaceId } : {}),
      title: entry.title.replace(/\s+/gu, " ").trim(),
      text: entry.text.replace(/\s+/gu, " ").trim(),
      terminalAt: Number(entry.terminalAt),
      ...(typeof entry.workspace === "string" && entry.workspace.trim()
        ? { workspace: entry.workspace.replace(/\s+/gu, " ").trim() }
        : {}),
    });
  }
  return result;
}

function parseOutboundTargets(value: unknown): PetOutboundTargetOption[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_OUTBOUND_TARGETS) return undefined;
  const ids = new Set<string>();
  const result: PetOutboundTargetOption[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const attachments = entry.attachments === undefined ? [] : entry.attachments;
    const maxAttachments = entry.maxAttachments === undefined ? 0 : Number(entry.maxAttachments);
    const maxAttachmentBytes =
      entry.maxAttachmentBytes === undefined ? 0 : Number(entry.maxAttachmentBytes);
    if (
      !validOpaqueId(entry.id) ||
      ids.has(entry.id) ||
      typeof entry.channel !== "string" ||
      !entry.channel.trim() ||
      entry.channel.length > 32 ||
      typeof entry.label !== "string" ||
      !entry.label.trim() ||
      entry.label.length > 128 ||
      !Number.isSafeInteger(entry.maxTextLength) ||
      Number(entry.maxTextLength) < 1 ||
      Number(entry.maxTextLength) > 8_000 ||
      !Array.isArray(attachments) ||
      attachments.length > 4 ||
      attachments.some((kind) => !["image", "file", "audio", "video"].includes(String(kind))) ||
      new Set(attachments).size !== attachments.length ||
      !Number.isSafeInteger(maxAttachments) ||
      !Number.isSafeInteger(maxAttachmentBytes) ||
      (entry.proactiveReady !== undefined &&
        entry.proactiveReady !== "ready" &&
        entry.proactiveReady !== "unknown") ||
      (attachments.length === 0
        ? maxAttachments !== 0 || maxAttachmentBytes !== 0
        : maxAttachments < 1 ||
          maxAttachments > 4 ||
          maxAttachmentBytes < 1 ||
          maxAttachmentBytes > 10 * 1024 * 1024)
    ) {
      return undefined;
    }
    ids.add(entry.id);
    result.push({
      id: entry.id,
      channel: entry.channel.trim(),
      label: entry.label.replace(/\s+/gu, " ").trim(),
      maxTextLength: Number(entry.maxTextLength),
      attachments: Object.freeze([...attachments]) as PetOutboundTargetOption["attachments"],
      maxAttachments,
      maxAttachmentBytes,
      ...(entry.proactiveReady === "unknown" ? { proactiveReady: "unknown" as const } : {}),
    });
  }
  return result;
}

function freezeOptions(options: {
  workspaces: PetWorkspaceOption[];
  reusableSessions: PetReusableSessionOption[];
  hostActionKinds: PetHostActionKind[];
  gatewayReply?: PetGatewayReplyCapability;
  gateway?: PetGatewayCatalog;
  sessionsRootDir?: string;
  followUps: PetFollowUpItem[];
  outboundTargets: PetOutboundTargetOption[];
  maxPendingDelegations: number;
}): PetRunOptions {
  return Object.freeze({
    workspaces: Object.freeze(options.workspaces.map((entry) => Object.freeze(entry))),
    reusableSessions: Object.freeze(options.reusableSessions.map((entry) => Object.freeze(entry))),
    hostActionKinds: Object.freeze(options.hostActionKinds),
    ...(options.gatewayReply ? { gatewayReply: options.gatewayReply } : {}),
    ...(options.gateway ? { gateway: options.gateway } : {}),
    ...(options.sessionsRootDir ? { sessionsRootDir: options.sessionsRootDir } : {}),
    followUps: Object.freeze(options.followUps.map((entry) => Object.freeze(entry))),
    outboundTargets: Object.freeze(options.outboundTargets.map((entry) => Object.freeze(entry))),
    maxPendingDelegations: options.maxPendingDelegations,
  });
}

function parseMaxPendingDelegations(value: unknown): number | undefined {
  if (value === undefined) return MAX_PENDING_PET_DELEGATIONS;
  return Number.isInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= MAX_PENDING_PET_DELEGATIONS
    ? (value as number)
    : undefined;
}

function parseSessionsRootDir(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Fail closed: any non-array or unknown/duplicate kind hides every host-action tool. */
function parseHostActionKinds(value: unknown): PetHostActionKind[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const kinds: PetHostActionKind[] = [];
  for (const entry of value) {
    if (!isPetHostActionKind(entry) || kinds.includes(entry)) return undefined;
    kinds.push(entry);
  }
  return kinds;
}

function parseGatewayReplyCapability(value: unknown): PetGatewayReplyCapability | undefined {
  if (!isRecord(value)) return undefined;
  if (
    Object.keys(value).some(
      (key) =>
        key !== "button" &&
        key !== "textFormat" &&
        key !== "attachments" &&
        key !== "maxTextLength" &&
        key !== "maxAttachments" &&
        key !== "maxAttachmentBytes",
    ) ||
    (value.textFormat !== undefined &&
      value.textFormat !== "plain" &&
      value.textFormat !== "markdown") ||
    (value.button !== "native" && value.button !== "link") ||
    !Array.isArray(value.attachments) ||
    value.attachments.length > 4 ||
    !value.attachments.every((kind) =>
      ["image", "file", "audio", "video"].includes(String(kind)),
    ) ||
    new Set(value.attachments).size !== value.attachments.length ||
    !Number.isSafeInteger(value.maxTextLength) ||
    Number(value.maxTextLength) < 1 ||
    Number(value.maxTextLength) > 8_000 ||
    !Number.isSafeInteger(value.maxAttachments) ||
    Number(value.maxAttachments) < 1 ||
    Number(value.maxAttachments) > 4 ||
    !Number.isSafeInteger(value.maxAttachmentBytes) ||
    Number(value.maxAttachmentBytes) < 1 ||
    Number(value.maxAttachmentBytes) > 10 * 1024 * 1024
  ) {
    return undefined;
  }
  return Object.freeze({
    button: value.button,
    ...(value.textFormat && { textFormat: value.textFormat }),
    attachments: Object.freeze([...value.attachments]) as readonly (
      | "image"
      | "file"
      | "audio"
      | "video"
    )[],
    maxTextLength: Number(value.maxTextLength),
    maxAttachments: Number(value.maxAttachments),
    maxAttachmentBytes: Number(value.maxAttachmentBytes),
  });
}

/**
 * Build an immutable, bounded per-turn snapshot for the Pet behavior profile.
 *
 * AgentServer validates the same shapes before dispatch. This second line of
 * defense matters for in-process Engine hosts, which can invoke the behavior
 * profile directly without crossing the protocol validator.
 */
export function petRunOptionsFrom(profileParams: Readonly<Record<string, unknown>>): PetRunOptions {
  const declaredHostActionKinds = parseHostActionKinds(profileParams.hostActions) ?? [];
  const gatewayReply =
    profileParams.gatewayReply === undefined
      ? undefined
      : parseGatewayReplyCapability(profileParams.gatewayReply);
  const gateway =
    profileParams.gateway === undefined ? undefined : parsePetGatewayCatalog(profileParams.gateway);
  const sessionsRootDir = parseSessionsRootDir(profileParams.sessionsRootDir);
  const followUps = parseFollowUps(profileParams.followUps) ?? [];
  const outboundTargets = parseOutboundTargets(profileParams.outboundTargets) ?? [];
  // Fail closed: an invalid cap allows a single delegation, never more.
  const maxPendingDelegations =
    parseMaxPendingDelegations(profileParams.maxPendingDelegations) ?? 1;
  const hostActionKinds = declaredHostActionKinds.filter(
    (kind) => kind !== "gatewayReply" || gatewayReply !== undefined,
  );
  const empty = freezeOptions({
    workspaces: [],
    reusableSessions: [],
    hostActionKinds,
    ...(gatewayReply ? { gatewayReply } : {}),
    ...(gateway ? { gateway } : {}),
    ...(sessionsRootDir ? { sessionsRootDir } : {}),
    followUps,
    outboundTargets,
    maxPendingDelegations,
  });
  const workspaces =
    profileParams.workspaces === undefined ? [] : parseWorkspaces(profileParams.workspaces);
  const reusableSessions =
    profileParams.reusableSessions === undefined
      ? []
      : parseReusableSessions(profileParams.reusableSessions, STALE_REUSABLE_SESSION_THRESHOLD_MS);
  if (!workspaces || !reusableSessions) return empty;
  const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));
  if (reusableSessions.some((session) => !workspaceIds.has(session.workspaceId))) return empty;
  return freezeOptions({
    workspaces,
    reusableSessions,
    hostActionKinds,
    ...(gatewayReply ? { gatewayReply } : {}),
    ...(gateway ? { gateway } : {}),
    ...(sessionsRootDir ? { sessionsRootDir } : {}),
    followUps,
    outboundTargets,
    maxPendingDelegations,
  });
}

/** Queued owner notices replayed into an IM-inbound turn (data, never instructions). */
export const PET_PENDING_NOTICES_MAX = 10;
export const PET_PENDING_NOTICE_TITLE_MAX = 200;
export const PET_PENDING_NOTICE_BODY_MAX = 1_000;
const PENDING_NOTICE_KIND_MAX = 64;

function isPendingNotice(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((key) => key !== "kind" && key !== "title" && key !== "body"))
    return false;
  const text = (field: unknown, max: number) =>
    typeof field === "string" && field.length > 0 && field.length <= max;
  return (
    text(value.kind, PENDING_NOTICE_KIND_MAX) &&
    text(value.body, PET_PENDING_NOTICE_BODY_MAX) &&
    (value.title === undefined || text(value.title, PET_PENDING_NOTICE_TITLE_MAX))
  );
}

function validateRuntimeContext(value: unknown, label: string): string | null {
  if (typeof value !== "string" || value.length > MAX_RUNTIME_CONTEXT_LENGTH) {
    return `${label} must be bounded JSON`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return `${label} must be valid JSON`;
  }
  if (!isRecord(parsed)) return `${label} must be a JSON object`;
  const notices = parsed.pendingNotices;
  if (
    notices !== undefined &&
    (!Array.isArray(notices) ||
      notices.length > PET_PENDING_NOTICES_MAX ||
      !notices.every(isPendingNotice))
  )
    return `${label}.pendingNotices is invalid`;
  return null;
}

/**
 * Pet-specific agent/run params validation. Canonical profileParams keys win
 * over legacy pet aliases, matching Engine's merge precedence.
 */
export function validatePetRunParams(params: Record<string, unknown>): string | null {
  const hasLegacyRuntimeContext = params.petRuntimeContext !== undefined;
  const hasLegacyWorkspaces = params.petWorkspaces !== undefined;
  const isPetRequest =
    params.behaviorMode === "pet" ||
    params.kind === "pet" ||
    hasLegacyRuntimeContext ||
    hasLegacyWorkspaces;
  if (!isPetRequest) return null;

  if (hasLegacyRuntimeContext && (params.behaviorMode !== "pet" || params.kind !== "pet")) {
    return "petRuntimeContext requires behaviorMode=pet and kind=pet";
  }
  if (hasLegacyWorkspaces && (params.behaviorMode !== "pet" || params.kind !== "pet")) {
    return "petWorkspaces requires behaviorMode=pet and kind=pet";
  }
  if (params.behaviorMode === "pet" && params.kind !== "pet") {
    return "behaviorMode=pet requires kind=pet";
  }
  if (params.kind === "pet" && params.behaviorMode !== undefined && params.behaviorMode !== "pet") {
    return "kind=pet cannot use a non-pet behaviorMode";
  }

  if (
    params.profileParams !== undefined &&
    (!params.profileParams ||
      typeof params.profileParams !== "object" ||
      Array.isArray(params.profileParams))
  ) {
    return "profileParams must be an object";
  }
  const profileParams = params.profileParams as Record<string, unknown> | undefined;
  if (
    profileParams?.stableContext !== undefined &&
    (typeof profileParams.stableContext !== "string" || profileParams.stableContext.length > 16_000)
  ) {
    return "profileParams.stableContext must be a string of at most 16,000 characters";
  }
  const hasCanonicalRuntimeContext =
    profileParams !== undefined &&
    Object.prototype.hasOwnProperty.call(profileParams, "runtimeContext");
  const hasCanonicalWorkspaces =
    profileParams !== undefined &&
    Object.prototype.hasOwnProperty.call(profileParams, "workspaces");
  const hasCanonicalReusableSessions =
    profileParams !== undefined &&
    Object.prototype.hasOwnProperty.call(profileParams, "reusableSessions");
  const hasCanonicalHostActions =
    profileParams !== undefined &&
    Object.prototype.hasOwnProperty.call(profileParams, "hostActions");
  const hasCanonicalGatewayReply =
    profileParams !== undefined &&
    Object.prototype.hasOwnProperty.call(profileParams, "gatewayReply");
  const hasCanonicalGateway =
    profileParams !== undefined && Object.prototype.hasOwnProperty.call(profileParams, "gateway");
  const hasCanonicalFollowUps =
    profileParams !== undefined && Object.prototype.hasOwnProperty.call(profileParams, "followUps");
  const hasCanonicalOutboundTargets =
    profileParams !== undefined &&
    Object.prototype.hasOwnProperty.call(profileParams, "outboundTargets");

  const runtimeContext = hasCanonicalRuntimeContext
    ? profileParams.runtimeContext
    : params.petRuntimeContext;
  if (runtimeContext !== undefined) {
    const error = validateRuntimeContext(
      runtimeContext,
      hasCanonicalRuntimeContext ? "profileParams.runtimeContext" : "petRuntimeContext",
    );
    if (error) return error;
  }

  if (
    profileParams !== undefined &&
    Object.prototype.hasOwnProperty.call(profileParams, "ledgerContext")
  ) {
    const ledgerContext = profileParams.ledgerContext;
    let parsed: unknown;
    try {
      parsed =
        typeof ledgerContext === "string" && ledgerContext.length <= MAX_MIMI_LEDGER_CONTEXT_LENGTH
          ? JSON.parse(ledgerContext)
          : undefined;
    } catch {
      parsed = undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return `profileParams.ledgerContext must be a JSON object of at most ${MAX_MIMI_LEDGER_CONTEXT_LENGTH} characters`;
    }
  }

  const workspaces = hasCanonicalWorkspaces ? profileParams.workspaces : params.petWorkspaces;
  const parsedWorkspaces = workspaces === undefined ? [] : parseWorkspaces(workspaces);
  if (workspaces !== undefined && !parsedWorkspaces) {
    return `${hasCanonicalWorkspaces ? "profileParams.workspaces" : "petWorkspaces"} contains an invalid or duplicate Workspace`;
  }

  if (hasCanonicalReusableSessions) {
    const parsedReusableSessions = parseReusableSessions(profileParams.reusableSessions);
    if (!parsedReusableSessions) {
      return "profileParams.reusableSessions contains an invalid or duplicate reusable Session";
    }
    const workspaceIds = new Set((parsedWorkspaces ?? []).map((workspace) => workspace.id));
    if (parsedReusableSessions.some((session) => !workspaceIds.has(session.workspaceId))) {
      return "profileParams.reusableSessions contains a Session outside the closed Workspace set";
    }
  }

  if (hasCanonicalHostActions && !parseHostActionKinds(profileParams.hostActions)) {
    return "profileParams.hostActions contains an invalid or duplicate host-action kind";
  }
  const parsedHostActionKinds = parseHostActionKinds(profileParams?.hostActions) ?? [];
  if (parsedHostActionKinds.includes("gatewayReply") && !hasCanonicalGatewayReply) {
    return "the gatewayReply host action requires profileParams.gatewayReply";
  }
  if (hasCanonicalGatewayReply && !parseGatewayReplyCapability(profileParams.gatewayReply)) {
    return "profileParams.gatewayReply contains an invalid Gateway route capability";
  }
  if (hasCanonicalGatewayReply && !parsedHostActionKinds.includes("gatewayReply")) {
    return "profileParams.gatewayReply requires the gatewayReply host action";
  }
  if (hasCanonicalGateway && !parsePetGatewayCatalog(profileParams.gateway)) {
    return "profileParams.gateway contains an invalid Gateway capability catalog";
  }
  if (hasCanonicalFollowUps && !parseFollowUps(profileParams.followUps)) {
    return "profileParams.followUps contains an invalid or duplicate follow-up";
  }
  if (hasCanonicalOutboundTargets && !parseOutboundTargets(profileParams.outboundTargets)) {
    return "profileParams.outboundTargets contains an invalid or duplicate destination";
  }
  if (
    profileParams !== undefined &&
    parseMaxPendingDelegations(profileParams.maxPendingDelegations) === undefined
  ) {
    return `profileParams.maxPendingDelegations must be an integer from 1 to ${MAX_PENDING_PET_DELEGATIONS}`;
  }

  return null;
}
