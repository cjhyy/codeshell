import { isOperationBatchAuthorityFrame } from "@cjhyy/code-shell-core/internal";
import type { ParsedRpc } from "./agent-bridge-fallback.js";
import type { WorkerFrameMeta } from "@cjhyy/code-shell-server/worker";
import { canonicalKey, type WorkspaceContext } from "@cjhyy/code-shell-core/internal";
import type { SessionCwdIndexEntry } from "./session-cwd-index.js";
import type { RunAdmission, RunSettingsRequest } from "@cjhyy/code-shell-host/session-v2";
import { isExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";

export interface PreparedAgentRunMetadata {
  parsed: ParsedRpc;
  outLine: string;
  cwd?: string;
  sessionId?: string;
  bucket?: string;
  browserPartition?: string;
  meta: WorkerFrameMeta;
  resolvedProjectId?: string;
  tentative?: Omit<SessionCwdIndexEntry, "sessionId" | "status">;
}

export interface ResolvedAgentProjectRun {
  cwd: string;
  trustCwd: string;
  projectId: string;
  mainRootId: string;
  projectPrimaryRootId: string;
  workspaceContext: WorkspaceContext;
}

export interface AgentRunMetadataDeps {
  isProjectTrusted: (cwd: string) => boolean;
  isTrustedOperationBatchRequest?: (id: unknown) => boolean;
  resolveProjectRun?: (
    projectId: string,
    sessionId: string,
    session: SessionCwdIndexEntry | undefined,
    rootId?: string,
  ) => ResolvedAgentProjectRun;
  resolveExactRoot?: (cwd: string) => ResolvedAgentProjectRun | undefined;
  lookupSession?: (sessionId: string, refresh: boolean) => SessionCwdIndexEntry | undefined;
  validatePersistedRoot?: (cwd: string) => void;
  isNoRepoCwd?: (cwd: string) => boolean;
  hostReservation?: (sessionId: string) => HostReservation | undefined;
}

export class AgentRunMetadataError extends Error {
  readonly code = -32602;
}

export interface HostReservation {
  cwd: string;
  /** Host-authorized project binding when execution runs from a worktree. */
  mainRoot?: string;
  /** The only panel this Session can use; any when absent. */
  panelId?: string;
  producer: string;
  reservedAt: number;
}

export function reserveHostSessionMaps(
  sessionCwd: Map<string, string>,
  reservations: Map<string, HostReservation>,
  sessionId: string,
  cwd: string,
  producer: string,
  reservedAt = Date.now(),
  mainRoot?: string,
  panelId?: string,
): void {
  sessionCwd.set(sessionId, cwd);
  reservations.set(sessionId, {
    cwd,
    producer,
    reservedAt,
    ...(mainRoot ? { mainRoot } : {}),
    ...(panelId ? { panelId } : {}),
  });
}

export function forgetHostSessionMaps(
  sessionCwd: Map<string, string>,
  reservations: Map<string, HostReservation>,
  sessionId: string,
): void {
  sessionCwd.delete(sessionId);
  reservations.delete(sessionId);
}

export function prepareAgentRunMetadata(
  line: string,
  meta: WorkerFrameMeta,
  deps: AgentRunMetadataDeps,
): PreparedAgentRunMetadata {
  // sendLine is consumed as NDJSON by the worker. One Main ingress call must
  // authorize exactly one physical frame, including replies without a method.
  if (typeof line !== "string" || /[\r\n]/.test(line))
    throw new AgentRunMetadataError("Agent ingress requires one JSON frame");
  if (isOperationBatchAuthorityFrame(line))
    throw new AgentRunMetadataError("Operation batch authority is a private Host channel");
  let parsed: ParsedRpc;
  try {
    parsed = JSON.parse(line) as ParsedRpc;
  } catch {
    throw new AgentRunMetadataError("Agent ingress requires one JSON frame");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new AgentRunMetadataError("Agent ingress requires one JSON object frame");
  if (
    parsed.method === "agent/subagentControl" &&
    !(meta.origin === "mobile" && meta.producer === "mobile-subagent")
  )
    throw new AgentRunMetadataError("Subagent control requires the selected mobile Session");
  if (parsed.method === "agent/backgroundWorkCancel" && meta.origin !== "host") {
    throw new AgentRunMetadataError("Background task controls require host authority");
  }
  if (parsed.method !== "agent/run") return { parsed, outLine: line, meta };

  const paramsRecord =
    parsed.params && typeof parsed.params === "object"
      ? (parsed.params as Record<string, unknown>)
      : undefined;
  const requestedCwd = typeof paramsRecord?.cwd === "string" ? paramsRecord.cwd : undefined;
  let cwd = requestedCwd;
  const sessionId =
    typeof paramsRecord?.sessionId === "string" ? paramsRecord.sessionId : undefined;
  const bucket = typeof paramsRecord?.bucket === "string" ? paramsRecord.bucket : undefined;
  const browserPartition =
    typeof paramsRecord?.browserPartition === "string" ? paramsRecord.browserPartition : undefined;

  if (paramsRecord) {
    if (
      Object.hasOwn(paramsRecord, "operationBatchToken") &&
      (meta.origin !== "host" || !deps.isTrustedOperationBatchRequest?.(parsed.id))
    )
      throw new AgentRunMetadataError("Operation batch Run requires private Native admission");
    delete paramsRecord.bucket;
    delete paramsRecord.browserPartition;
    delete paramsRecord.workspaceContext;
    delete paramsRecord.projectTrusted;
    delete paramsRecord.hostApprovalPolicy;
    delete paramsRecord.captureSessionV2Creation;
    const projectId =
      typeof paramsRecord.projectId === "string" && paramsRecord.projectId.length > 0
        ? paramsRecord.projectId
        : undefined;
    const hasRootId = Object.prototype.hasOwnProperty.call(paramsRecord, "rootId");
    const rootId =
      typeof paramsRecord.rootId === "string" && paramsRecord.rootId.length > 0
        ? paramsRecord.rootId
        : undefined;
    if (hasRootId && !rootId) throw new AgentRunMetadataError("invalid project rootId");
    if (projectId) {
      if (!sessionId) throw new AgentRunMetadataError("project run requires a sessionId");
      if (!deps.resolveProjectRun) {
        throw new AgentRunMetadataError("project registry is unavailable");
      }
      let session = deps.lookupSession?.(sessionId, false);
      if (!session) session = deps.lookupSession?.(sessionId, true);
      if (meta.origin === "renderer" && !session && hasRootId) {
        throw new AgentRunMetadataError("renderer cannot specify rootId for a new Session");
      }
      if (
        meta.origin === "renderer" &&
        session?.mainRootId &&
        rootId &&
        rootId !== session.mainRootId
      ) {
        throw new AgentRunMetadataError(
          "requested root does not match persisted Session authority",
        );
      }
      try {
        const resolution = deps.resolveProjectRun(projectId, sessionId, session, rootId);
        return prepareResolvedProject({
          parsed,
          paramsRecord,
          resolution,
          sessionId,
          bucket,
          browserPartition,
          meta,
          isTrusted: deps.isProjectTrusted(resolution.trustCwd),
          tentative: session?.status !== "confirmed",
        });
      } catch (error) {
        throw new AgentRunMetadataError(
          error instanceof Error ? error.message : "project run could not be resolved",
        );
      }
    }

    if (rootId) throw new AgentRunMetadataError("rootId requires projectId");

    if (!sessionId) throw new AgentRunMetadataError("agent run requires a sessionId");
    let session = deps.lookupSession?.(sessionId, false);
    let refreshed = false;
    if (!session) {
      session = deps.lookupSession?.(sessionId, true);
      refreshed = true;
    }
    if (session) {
      if (
        meta.origin !== "host" &&
        requestedCwd !== undefined &&
        !matchesSessionCwd(requestedCwd, session)
      ) {
        session = refreshed ? session : deps.lookupSession?.(sessionId, true);
        if (!session || !matchesSessionCwd(requestedCwd, session)) {
          throw new AgentRunMetadataError(
            "requested cwd does not match persisted Session workspace",
          );
        }
      }
      if (session.projectId) {
        if (!deps.resolveProjectRun)
          throw new AgentRunMetadataError("project registry is unavailable");
        try {
          const resolution = deps.resolveProjectRun(session.projectId, sessionId, session);
          return prepareResolvedProject({
            parsed,
            paramsRecord,
            resolution,
            sessionId,
            bucket,
            browserPartition,
            meta,
            isTrusted: deps.isProjectTrusted(resolution.trustCwd),
            tentative: session.status === "tentative",
          });
        } catch (error) {
          throw new AgentRunMetadataError(
            error instanceof Error ? error.message : "bound project run could not be resolved",
          );
        }
      }

      try {
        deps.validatePersistedRoot?.(session.cwd);
      } catch (error) {
        throw new AgentRunMetadataError(
          error instanceof Error ? error.message : "persisted Session root could not be validated",
        );
      }

      cwd = session.workspaceRoot ?? session.cwd;
      paramsRecord.cwd = cwd;
      delete paramsRecord.projectId;
      delete paramsRecord.rootId;
      paramsRecord.projectTrusted = deps.isProjectTrusted(session.cwd);
      return {
        parsed,
        outLine: JSON.stringify(parsed),
        cwd,
        sessionId,
        bucket,
        browserPartition,
        meta,
        ...(session.status === "tentative" ? { tentative: tentativeFromSession(session) } : {}),
      };
    }

    if (!requestedCwd) {
      throw new AgentRunMetadataError("new agent run requires an authorized cwd or projectId");
    }
    if (deps.isNoRepoCwd?.(requestedCwd)) {
      return prepareLegacyNew(
        parsed,
        paramsRecord,
        requestedCwd,
        sessionId,
        bucket,
        browserPartition,
        meta,
        deps,
      );
    }
    const root = deps.resolveExactRoot?.(requestedCwd);
    if (root) {
      if (root.mainRootId === root.projectPrimaryRootId) {
        return prepareResolvedProject({
          parsed,
          paramsRecord,
          resolution: root,
          sessionId,
          bucket,
          browserPartition,
          meta,
          isTrusted: deps.isProjectTrusted(root.trustCwd),
          tentative: true,
        });
      }
      return prepareLegacyNew(
        parsed,
        paramsRecord,
        root.cwd,
        sessionId,
        bucket,
        browserPartition,
        meta,
        deps,
      );
    }
    const reservation = meta.origin === "host" ? deps.hostReservation?.(sessionId) : undefined;
    if (reservation && canonicalKey(reservation.cwd) === canonicalKey(requestedCwd)) {
      return prepareLegacyNew(
        parsed,
        paramsRecord,
        reservation.cwd,
        sessionId,
        bucket,
        browserPartition,
        meta,
        deps,
      );
    }
    throw new AgentRunMetadataError("new agent run cwd is not authorized");
  }

  return { parsed, outLine: line, cwd, sessionId, bucket, browserPartition, meta };
}

function prepareResolvedProject(args: {
  parsed: ParsedRpc;
  paramsRecord: Record<string, unknown>;
  resolution: ResolvedAgentProjectRun;
  sessionId: string;
  bucket?: string;
  browserPartition?: string;
  meta: WorkerFrameMeta;
  isTrusted: boolean;
  tentative: boolean;
}): PreparedAgentRunMetadata {
  const { resolution } = args;
  args.paramsRecord.cwd = resolution.cwd;
  args.paramsRecord.projectId = resolution.projectId;
  args.paramsRecord.rootId = resolution.mainRootId;
  args.paramsRecord.workspaceContext = resolution.workspaceContext;
  args.paramsRecord.projectTrusted = args.isTrusted;
  return {
    parsed: args.parsed,
    outLine: JSON.stringify(args.parsed),
    cwd: resolution.cwd,
    sessionId: args.sessionId,
    bucket: args.bucket,
    browserPartition: args.browserPartition,
    meta: args.meta,
    resolvedProjectId: resolution.projectId,
    ...(args.tentative
      ? {
          tentative: {
            cwd: resolution.trustCwd,
            workspaceRoot: resolution.cwd,
            projectId: resolution.projectId,
            mainRootId: resolution.mainRootId,
          },
        }
      : {}),
  };
}

function prepareLegacyNew(
  parsed: ParsedRpc,
  paramsRecord: Record<string, unknown>,
  cwd: string,
  sessionId: string,
  bucket: string | undefined,
  browserPartition: string | undefined,
  meta: WorkerFrameMeta,
  deps: AgentRunMetadataDeps,
): PreparedAgentRunMetadata {
  paramsRecord.cwd = cwd;
  delete paramsRecord.projectId;
  delete paramsRecord.rootId;
  delete paramsRecord.workspaceContext;
  paramsRecord.projectTrusted = deps.isProjectTrusted(cwd);
  return {
    parsed,
    outLine: JSON.stringify(parsed),
    cwd,
    sessionId,
    bucket,
    browserPartition,
    meta,
    tentative: { cwd, workspaceRoot: cwd },
  };
}

function matchesSessionCwd(cwd: string, entry: SessionCwdIndexEntry): boolean {
  const key = canonicalKey(cwd);
  return (
    key === canonicalKey(entry.cwd) ||
    (entry.workspaceRoot !== undefined && key === canonicalKey(entry.workspaceRoot))
  );
}

function tentativeFromSession(
  entry: SessionCwdIndexEntry,
): Omit<SessionCwdIndexEntry, "sessionId" | "status"> {
  return {
    cwd: entry.cwd,
    ...(entry.workspaceRoot ? { workspaceRoot: entry.workspaceRoot } : {}),
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.mainRootId ? { mainRootId: entry.mainRootId } : {}),
  };
}

/** The settings fields a sender put on a native run. The Host decides from these. */
export function requestedRunSettings(params: Record<string, unknown>): RunSettingsRequest {
  return {
    permission: params.permissionMode,
    model: params.model,
    effort: params.effort,
    planMode: params.planMode,
  };
}

/**
 * Replace a native run's permission and model with the Host's decision. The
 * sender's own values never reach the worker. A Session whose chosen model
 * belongs to an external runtime is not run by the native engine.
 */
export function applyNativeRunAdmission(
  prepared: PreparedAgentRunMetadata,
  admission: RunAdmission,
): PreparedAgentRunMetadata {
  const params = prepared.parsed.params;
  if (prepared.parsed.method !== "agent/run" || !params || typeof params !== "object")
    throw new AgentRunMetadataError("Run settings apply to an agent run");
  const record = params as Record<string, unknown>;
  if (admission.modelExplicit && isExternalRuntimeModelKey(admission.model))
    throw new AgentRunMetadataError("会话当前选择的是外部运行时模型，请重新打开会话后再发送。");
  record.permissionMode = admission.permissionMode;
  record.planMode = admission.planMode;
  delete record.model;
  delete record.effort;
  // Only the private Host and reserved mobile dispatchers can bind these selectors.
  delete record.configuredModel;
  delete record.turnModel;
  if (admission.modelExplicit) record.model = admission.model;
  if (admission.effort !== undefined) record.effort = admission.effort;
  return { ...prepared, outLine: JSON.stringify(prepared.parsed) };
}

export function resolveCredentialSessionCwd(
  sessionId: string,
  sessionCwd: ReadonlyMap<string, string>,
  readPersistedCwd: (sessionId: string) => string | undefined,
): string {
  const cwd = sessionCwd.get(sessionId) ?? readPersistedCwd(sessionId);
  if (!cwd) {
    throw new Error(`no cwd registered for session ${sessionId}`);
  }
  return cwd;
}
