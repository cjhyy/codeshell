import { withQuickChat, type QuickChatEndpoints, type QuickChatOperation } from "./quick-chat-views.js";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { QuickChatGrant } from "@cjhyy/code-shell-host/session-v2";
import { externalPromptsReady } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { desktopDirectoryAuthority, type DesktopDirectory } from "./session-directory.js";
import { DirectoryError, directoryMethods, isHostQuickChatId } from "@cjhyy/code-shell-host/session-v2";
import { readLinkedText } from "../mobile-remote/workspace-preview.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { draftTarget, isOrdinaryWorkInput, workRuntimeInput } from "./work-input-fields.js";
import {
  encodeSessionInputIntent,
  isSessionHistoryReadMethod,
  mobileReadWorkspaceFile,
  mobileWorkspaceFile,
  negotiateSessionVersion,
  type MobileHostReadMethod,
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionDraftConflict,
  sessionInputConflict,
  sessionGoalAction,
  sessionQuickChatInput,
  type SessionInput,
  type SessionInputKey,
  type SessionInputReceipt,
  type MobileSessionReadReply,
  sessionHostInitialize,
  sessionUpgradeRequired,
  supportedSessionVersions,
  unassignedSessionProject,
  sessionV3,
  type SessionHistoryReadMethod,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  awaitInputAcceptance,
  BotSelectionError,
  prepareWorkbenchGroup,
  type BotRunFields,
  goalRunFields,
  SessionCommandQueue,
  SessionCommandStopped,
  submitSessionInput,
  type SessionCommandSlot,
  type SessionV2Directory,
  sessionHistoryReply,
  openSessionHistory,
  recoverSessionHistory,
  SessionLiveSource,
  EndedShells,
  readSessionLive,
  type LiveParams,
  type SessionHistoryReadCommand,
  type SessionHistoryReadReply,
} from "@cjhyy/code-shell-host/session-v2";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import { logRevocation } from "./revocation-log.js";
import { InvalidParams, WorkerCommandError, type DesktopHostMethod } from "./server.js";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { readCurrentWorkspace } from "./business-read.js";
import { sessionHistoryAuthority } from "./session-history-authority.js";

interface TrustWatch {
  assertCurrent(): void;
  release(): void;
}

interface ReadWorkspace {
  cwd: string;
  mainRoot?: string;
  rootId?: string | null;
  stamp?: string;
  assertCurrent(): void;
}

export type NativeInputDispatch = (
  params: Record<string, unknown>,
  context: {
    assertCurrent(): void;
    progress: NonNullable<HostRequestContext["progress"]>;
  },
) => Promise<unknown>;

export interface SessionReadAuthority {
  dispatchId?: string;
  hostClaim?: true;
  dispatchToken?: string;
  queueGrant?: string;
  assertGrant?(): void;
  connection?: AbortSignal;
  quickGrant?: QuickChatGrant;
  version?: 3;
  push?: boolean;
  sessionPush?: boolean;
  permit?: Int32Array;
  writable?(id: string): boolean;
  key: string | number;
  principal: string;
  assertCurrent(): void;
  projects(projectId?: string): Promise<readonly ProjectGrant[]>;
  visible(sessionId: string): boolean;
  historyVisible?(sessionId: string): Promise<boolean>;
  capture?(scope: { projectId: string; sessionId: string }): Promise<ReadWorkspace>;
}

export type InputReservation =
  | { kind: "reserved"; token: string }
  | {
      kind: "existing";
      token: string;
      turnId: string | null;
      rejection: string | null;
      /** The input this one was combined into. Its record is the evidence. */
      carrier?: Pick<SessionInputKey, "operationId" | "inputId">;
    }
  | { kind: "missing" | "conflict" };

export type MobileDraftRoot = {
  rootId: string;
  identity: string;
  cwd?: string;
};

export type MobileInputAdmission =
  | { token: string; renewAfterMs?: number; registered?: true; bot?: BotRunFields }
  | { result: { receipt: SessionInputReceipt } }
  | Extract<MobileSessionReadReply, { error: unknown }>;

interface ProjectGrant {
  id: string;
  name: string;
  revision: number;
  roots: readonly { id: string; path: string; identity: string; primary?: boolean }[];
}

export type ProjectRead<T> = (
  rootIds: readonly string[],
  scope: string,
  workspace: ReadWorkspace | undefined,
  assertCurrent: () => void,
  roots: ProjectGrant["roots"],
  checkProject: () => Promise<void>,
) => Promise<T>;

export interface SessionV2Storage {
  quickChat?: QuickChatEndpoints;
  hostId(): Promise<string>;
  registeredProject(sessionId: string): Promise<string | null>;
  historyIdentity?(
    scope: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId">,
    rootIds: readonly string[],
    mainRoot: string,
    quickChat?: QuickChatGrant,
  ): Promise<string | null>;
  readHistory?<Command extends SessionHistoryReadCommand>(
    command: Command,
  ): Promise<SessionHistoryReadReply<Command>>;
  recoverMobileProject?(sessionId: string): Promise<string | null>;
  prepareDesktopDraft?(
    ...args: Parameters<SessionV2Directory["prepareDesktopDraft"]>
  ): Promise<string | null>;
  discardDesktopDraft?(
    ...args: Parameters<SessionV2Directory["discardDesktopDraft"]>
  ): Promise<boolean | null>;
  stageDraftSettings?(
    ...args: Parameters<SessionV2Directory["stageDraftSettings"]>
  ): Promise<boolean | null>;
  inputReservation(
    key: SessionInputKey,
    roots: readonly string[],
    principal: string,
    digest?: string,
    reserve?: boolean,
    draft?: MobileDraftRoot & { draftId?: string },
    rootsWithIdentity?: readonly MobileDraftRoot[],
    hub?: undefined,
    quickChat?: QuickChatGrant,
    queueGrant?: string,
    dispatchToken?: string,
  ): Promise<InputReservation | null>;
  inputEvidence(key: SessionInputKey, token: string): Promise<string | null>;
  /** Records why an input was never accepted. Leaves an accepted one alone. */
  rejectInput(key: SessionInputKey, token: string, message: string): Promise<unknown>;
}

/** Host-local admission ownership shared by native and external hand-offs. */
export type SessionInputControl = Pick<
  ReturnType<typeof sessionV2Methods>,
  "commands" | "takeMobileInput" | "pendingMobileStop"
>;

/** Bounds a lost carrier, not the time its runtime needs to start. */
const MOBILE_ADMISSION_MS = 10_000;

/** The worker replied to the command itself, so it has finished with the input. */
function producerAnswered(error: unknown): boolean {
  if (!(error instanceof WorkerCommandError)) return false;
  const data = error.rpcError.data as { delivery?: unknown } | undefined;
  return data?.delivery !== "unknown";
}

function queueUnavailable(error: unknown) {
  console.warn("[Session queue] Host change failed", error);
}

export function sessionV2Methods(
  storage: SessionV2Storage,
  projects: (ctx: HostRequestContext, projectId?: string) => Promise<readonly ProjectGrant[]>,
  canReadOutput: (ctx: HostRequestContext, id: string) => boolean,
  fence: OutputHistoryFence,
  visibilityRevision: () => number,
  watchTrust?: (path: string) => TrustWatch,
  workspace?: (
    scope: SessionInputKey | Pick<SessionInputKey, "projectId" | "sessionId">,
    requireUnarchived: boolean,
    directoryRead?: boolean,
  ) => Promise<ReadWorkspace>,
  dispatchDesktop?: (
    channel: "native" | "external",
    params: Record<string, unknown>,
    ctx: HostRequestContext,
  ) => Promise<unknown>,
  directory?: DesktopDirectory,
  /** One order per Session for what the window and the phone send to it. */
  commands = new SessionCommandQueue((id) => {
    void directory?.service.decideQueue(id, "hold").catch(queueUnavailable);
  }),
) {
  const handlers = new Map<
    string,
    (ctx: SessionReadAuthority, params: unknown) => Promise<unknown>
  >();
  const desktop = (ctx: HostRequestContext, input = false): SessionReadAuthority => ({
    key: ctx.identity.webContentsId,
    connection: ctx.documentSignal,
    principal: "desktop",
    version: ctx.sessionProtocol,
    push: true,
    sessionPush: true,
    assertCurrent: () => ctx.assertCurrent(),
    projects: (id) => projects(ctx, id),
    visible: (id) => canReadOutput(ctx, id),
    ...(input && workspace && { capture: (scope) => workspace(scope, true) }),
  });
  const desktopHistoryAuthority = (
    ctx: HostRequestContext,
    directoryRead = true,
  ): SessionReadAuthority => ({
    ...desktop(ctx),
    capture: workspace && ((scope) => workspace(scope, false, directoryRead)),
  });

  function parse<M extends SessionV3Method>(method: M, params: unknown): SessionV3Params<M> {
    const validated = sessionV3[method].params.safeParse(params);
    if (!validated.success) throw new InvalidParams();
    return validated.data as SessionV3Params<M>;
  }

  async function assertHost(hostId: string, ctx: SessionReadAuthority) {
    if ((await storage.hostId()) !== hostId) throw new HostRevokedError();
    ctx.assertCurrent();
  }

  async function projectRead<T>(
    input: { hostId: string; projectId: string; sessionId?: string },
    ctx: SessionReadAuthority,
    read: ProjectRead<T>,
    history?: () => void,
  ) {
    await assertHost(input.hostId, ctx);
    const checkHistory = history ?? (input.sessionId ? fence.capture(input.sessionId) : undefined);
    const checkSession = input.sessionId
      ? await ctx.capture?.({ projectId: input.projectId, sessionId: input.sessionId })
      : undefined;
    const own =
      checkSession?.rootId ??
      (checkSession && input.projectId === unassignedSessionProject ? input.projectId : undefined);
    // Only what grants this read. A project's name, or a folder that is not the
    // Session's own, may change meanwhile without ending it.
    const lookup = async () => {
      const project = (await ctx.projects(input.projectId)).find((p) => p.id === input.projectId);
      const roots = own
        ? project?.roots.flatMap(({ id, path, identity }) =>
            id === own ? [{ id, path, identity }] : [],
          )
        : project?.roots;
      if (!roots?.length) throw new HostRevokedError();
      return { id: input.projectId, roots };
    };
    const trust: TrustWatch[] = [];
    let visibility: number | undefined;
    try {
      const result = await readCurrentWorkspace(lookup, ctx, (project) => {
        checkSession?.assertCurrent();
        if (input.sessionId === undefined) visibility = visibilityRevision();
        for (const root of project.roots) {
          if (!watchTrust || input.projectId === unassignedSessionProject) break;
          const watcher = watchTrust(root.path);
          trust.push(watcher);
          watcher.assertCurrent();
        }
        const scope = createHash("sha256")
          .update(JSON.stringify([ctx.key, project, visibility]))
          .digest("hex");
        return read(
          project.roots.map(({ id }) => id),
          scope,
          checkSession,
          () => {
            ctx.assertCurrent();
            checkHistory?.();
            checkSession?.assertCurrent();
            for (const watcher of trust) watcher.assertCurrent();
          },
          project.roots,
          async () => {
            if (!isDeepStrictEqual(project, await lookup())) throw new HostRevokedError();
          },
        );
      });
      if (visibility !== undefined && visibility !== visibilityRevision()) throw directoryChanged();
      for (const watcher of trust) watcher.assertCurrent();
      checkHistory?.();
      checkSession?.assertCurrent();
      return result;
    } catch (error) {
      // A Session that moved meanwhile, or lost its folder, is still the caller's.
      if (error instanceof HostRevokedError) checkSession?.assertCurrent();
      throw error;
    } finally {
      for (const watcher of trust) watcher.release();
    }
  }

  function directoryChanged() {
    return new WorkerCommandError({
      code: sessionDirectoryChanged,
      message: "Session directory changed. Start a new listing.",
    });
  }

  async function requireSession<T>(result: Promise<T | null>): Promise<T> {
    const value = await result;
    if (!value) throw new HostRevokedError();
    return value;
  }

  function read<M extends "session-v2/projects/list">(
    method: M,
    run: (input: SessionV3Params<M>, ctx: SessionReadAuthority) => Promise<SessionV3Result<M>>,
  ): readonly [M, DesktopHostMethod] {
    const handle = async (ctx: SessionReadAuthority, params: unknown) =>
      sessionV3[method].result.parse(await run(parse(method, params), ctx));
    handlers.set(method, handle);
    return [
      method,
      {
        run: (ctx, params) => handle(desktop(ctx), params),
      },
    ];
  }

  const history = sessionHistoryAuthority(storage, projectRead, fence);
  const liveSource =
    directory?.decisions && workspace && storage.readHistory && storage.historyIdentity
      ? new SessionLiveSource()
      : undefined;
  if (liveSource) directory?.decisions?.onChange((id) => liveSource.invalidate(id));
  const endedShells =
    liveSource && directory?.publish
      ? new EndedShells({
          publish: directory.publish,
          advanced: (id) => liveSource.invalidate(id),
          log: (event, data) => console.info("[Session live]", event, data),
        })
      : undefined;
  async function liveRead(ctx: SessionReadAuthority, params: LiveParams, refresh: boolean) {
    if (!directory?.decisions || !liveSource) throw new HostRevokedError();
    const decisions = directory.decisions;
    const ready = () => {
      if (!externalPromptsReady(params.sessionId))
        throw new DirectoryError(-32012, "等待审批请求确认");
    };
    try {
      return await history.withRegisteredHistory(params, ctx, async (context, local) => {
        // withRegisteredHistory has just bound the registration and rechecked
        // the project. No await or I/O separates that check from this read.
        // Storage checks the bound identity, and the outer scope revalidates
        // registration and mount after the read. Keep the delivery fence below.
        ready();
        const batch = await readSessionLive(
          params,
          {
            context,
            service: directory.service,
            authority: desktopDirectoryAuthority(directory, local.directory),
            decisions,
            subagents: liveSource.subagents,
            read: (command) => storage.readHistory!(command),
            assertCurrent() {
              local.checkDelivery();
              ready();
            },
          },
          refresh,
        );
        endedShells?.observe(params.sessionId, batch.state);
        return batch;
      });
    } catch (error) {
      if (error instanceof HostRevokedError) throw new DirectoryError(-32010, "会话访问已失效");
      throw error;
    }
  }
  const historyMethods: SessionHistoryReadMethod[] = [];
  function canReadHistory(capture: SessionReadAuthority["capture"] | typeof workspace) {
    return (
      typeof storage.readHistory === "function" &&
      typeof storage.historyIdentity === "function" &&
      typeof capture === "function"
    );
  }

  async function initializeRead(ctx: SessionReadAuthority, params: unknown) {
    const hello = parse("initialize", params);
    const version = negotiateSessionVersion(hello.sessionVersions);
    if (!version)
      throw new WorkerCommandError({
        code: sessionUpgradeRequired,
        message: "Session protocol mismatch. Upgrade the client or Host.",
        data: { supportedSessionVersions },
      });
    const hostId = await storage.hostId();
    ctx.assertCurrent();
    const enabled = canReadHistory(ctx.capture) ? historyMethods : [];
    return sessionHostInitialize(
      version,
      hostId,
      hello,
      enabled,
      directory && ctx.capture ? { push: ctx.push === true } : undefined,
      !!liveSource && ctx.sessionPush === true && canReadHistory(ctx.capture),
    );
  }
  handlers.set("initialize", initializeRead);
  const initialize: DesktopHostMethod = {
    run: (ctx, params) => initializeRead(desktopHistoryAuthority(ctx), params),
  };
  const reads = new Map<string, DesktopHostMethod>([
    read("session-v2/projects/list", async ({ hostId }, ctx) => {
      await assertHost(hostId, ctx);
      const authorized = await ctx.projects();
      ctx.assertCurrent();
      return {
        hostId,
        projects: authorized.map(({ id, name }) => ({ projectId: id, name: name.slice(0, 512) })),
      };
    }),
  ]);
  const deliveries = new WeakMap<object, () => void>();
  function checkDelivery(result: unknown) {
    if (result && typeof result === "object") deliveries.get(result)?.();
  }
  for (const operation of [
    "sessions/open",
    "turns/list",
    "items/list",
    "items/read",
    "sessions/changes",
  ] as const) {
    if (operation === "sessions/open" && !directory?.decisions) continue;
    const method = `session-v2/${operation}` as const;
    const parseHistory = (params: unknown) => {
      const parsed = sessionV3[method].params.safeParse(params);
      if (!parsed.success) throw new InvalidParams();
      return parsed.data;
    };
    const handle = async (
      ctx: SessionReadAuthority,
      params: unknown,
      historyEnvelopeBytes?: number,
    ) => {
      const input = parseHistory(params);
      let guard: (() => void) | undefined;
      const sent = await history
        .withRegisteredHistory(input, ctx, async (context, local) => {
          await local.assertCurrent();
          if (!storage.readHistory) throw new HostRevokedError();
          if (operation === "sessions/open") {
            if (!directory?.decisions || ctx.version !== 3) throw new HostRevokedError();
            const ready = () => {
              if (!externalPromptsReady(context.sessionId))
                throw new DirectoryError(-32012, "等待审批请求确认");
            };
            ready();
            const opened = await openSessionHistory({
              context: { ...context, historyEnvelopeBytes },
              params: input,
              service: directory.service,
              authority: desktopDirectoryAuthority(directory, local.directory),
              decisions: directory.decisions,
              subagents: liveSource?.subagents,
              read: (command) => storage.readHistory!(command),
              log: (event, data) => console.warn("[Session history]", event, data),
            });
            guard = () => {
              local.checkDelivery();
              ready();
              opened.assertCurrent();
            };
            return opened.answer;
          }
          if (operation === "sessions/changes") {
            if (ctx.version !== 3) throw new HostRevokedError();
            guard = local.checkDelivery;
            return recoverSessionHistory({ ...context, historyEnvelopeBytes }, input, (command) =>
              storage.readHistory!(command),
            );
          }
          const command = {
            read: operation,
            params: input,
            context:
              historyEnvelopeBytes === undefined ? context : { ...context, historyEnvelopeBytes },
          };
          return sessionHistoryReply(command, await storage.readHistory(command));
        })
        .catch((error: unknown) => {
          if (error instanceof HostRevokedError || error instanceof DirectoryError) throw error;
          throw new WorkerCommandError({ code: -32603, message: "会话历史暂时无法读取" });
        });
      // 错误应答也要通过登记和权限复核后才能交付。
      guard?.();
      if ("error" in sent) throw new WorkerCommandError(sent.error);
      if (guard) deliveries.set(sent.result, guard);
      return sent.result;
    };
    handlers.set(method, handle);
    historyMethods.push(method);
    if (canReadHistory(workspace))
      reads.set(method, {
        historyRead: "session-v2",
        sessionId: (params) => parseHistory(params).sessionId,
        run: (ctx, params) =>
          handle(desktopHistoryAuthority(ctx), params, ctx.historyEnvelopeBytes),
      });
  }

  const directoryReads = new Map<string, DesktopHostMethod>();
  if (directory && workspace) {
    for (const method of [
      directoryMethods.list,
      directoryMethods.bots,
      directoryMethods.queue,
      directoryMethods.settings,
      directoryMethods.meta,
    ] as const) {
      const write = method !== directoryMethods.list && method !== directoryMethods.bots;
      directoryReads.set(method, {
        ...(write && {
          ...(method === directoryMethods.queue ? { historyRead: "session-v2" as const } : { admission: true }),
          sessionId(params) {
            const parsed = sessionV3[method].params.safeParse(params);
            if (!parsed.success || !("sessionId" in parsed.data)) throw new InvalidParams();
            return parsed.data.sessionId;
          },
        }),
        async run(ctx, params) {
          const lease = write ? directory.reserve(ctx) : undefined;
          try {
            const authority = desktopDirectoryAuthority(directory, {
              ...desktopHistoryAuthority(ctx, !write),
              permit: lease?.permit,
            });
            return await directory.service.read(method, params, authority);
          } finally {
            lease?.release();
          }
        },
      });
    }
  }
  if (directory?.writers && workspace) {
    const { writers, service } = directory;
    const method = "session-v2/sessions/resolveWriter";
    const handle = async (authority: SessionReadAuthority, params: unknown) => {
      const input = parse(method, params);
      const { hostId, sessionId } = input;
      if (authority.version !== 3 || isHostQuickChatId(sessionId) ||
          (authority.principal !== "desktop" && !authority.writable?.(sessionId)))
        throw new HostRevokedError();
      return commands.run(sessionId, slot =>
        history.withRegisteredHistory(input, {
          ...authority, capture: scope => workspace(scope, true),
        }, async (context, local) => {
          const check = () => {
            slot.assertCurrent();
            local.checkDelivery();
            if (authority.writable?.(sessionId) === false) throw new HostRevokedError();
          };
          const { session } = await service.single(
            desktopDirectoryAuthority(directory, local.directory),
            sessionId,
            context.expectedCoverageIdentity,
          );
          await local.assertCurrent();
          check();
          try {
            const outcome = await writers.resolve(input, session, check, local.assertCurrent);
            if (outcome.kind === "forked") service.announce(hostId, session.projectId, outcome.sessionId);
            return { hostId, sessionId, outcome };
          } catch (error) {
            check();
            if (error instanceof HostRevokedError || error instanceof DirectoryError) throw error;
            return { hostId, sessionId, outcome: { kind: "failed" } };
          }
        }),
      );
    };
    handlers.set(method, handle);
    reads.set(method, {
      admission: true,
      sessionId: params => parse(method, params).sessionId,
      run: (ctx, params) => handle(desktop(ctx, true), params),
    });
  }

  async function directorySnapshot(ctx: SessionReadAuthority, projectId?: string) {
    if (!directory) throw new HostRevokedError();
    return directory.service.snapshot(desktopDirectoryAuthority(directory, ctx), projectId);
  }

  function keyOf({
    hostId,
    projectId,
    sessionId,
    operationId,
    inputId,
  }: SessionInputKey): SessionInputKey {
    return { hostId, projectId, sessionId, operationId, inputId };
  }

  // Hash the checked intent before a producer can stage files or start a run.
  // Object key order is an encoding detail of the transport.
  const digest = ({ channel, input }: SessionInput) =>
    createHash("sha256").update(encodeSessionInputIntent({ channel, input })).digest("hex");

  async function reservation(
    input: SessionInputKey,
    ctx: SessionReadAuthority,
    roots: readonly string[],
    fingerprint?: string,
    reserve?: boolean,
    draft?: MobileDraftRoot & { draftId?: string },
    allowed?: ProjectGrant["roots"],
  ) {
    const result = await requireSession(
      storage.inputReservation(
        input,
        roots,
        ctx.principal,
        fingerprint,
        reserve,
        draft,
        allowed?.map(({ id, identity }) => ({ rootId: id, identity })),
        undefined,
        ctx.quickGrant,
        ctx.queueGrant,
        ctx.dispatchToken,
      ),
    );
    if (result.kind === "conflict")
      throw new WorkerCommandError({
        code: sessionInputConflict,
        message: "Input operation conflicts with a previous submission",
      });
    return result;
  }

  /**
   * Claims the input. When that fails and a read then finds no record of it, the
   * error says so, and the client may offer the same message again. A failed
   * read, or any record, proves nothing and leaves the error as it was.
   */
  async function claimInput(
    input: SessionInputKey,
    ctx: SessionReadAuthority,
    roots: readonly string[],
    fingerprint: string,
    draft?: MobileDraftRoot & { draftId?: string },
    allowed?: ProjectGrant["roots"],
  ) {
    try {
      // An older client or a delayed send can miss the live restriction. Only
      // gate new inputs; an existing operation keeps its original receipt.
      if (!draft && directory?.writers?.tracks(input.sessionId)) {
        const prior = await reservation(input, ctx, roots, fingerprint, false, draft, allowed);
        if (prior.kind !== "missing") return prior;
        const occupied = await history.withRegisteredHistory(input, ctx, async (context, local) => {
          const { session } = await directory.service.single(
            desktopDirectoryAuthority(directory, local.directory),
            input.sessionId,
            context.expectedCoverageIdentity,
          );
          return session.link === "occupied";
        });
        if (occupied) throw new WorkerCommandError({
          code: -32012, message: "Session open in another app", data: { delivery: "not_sent" },
        });
      }
      return await reservation(input, ctx, roots, fingerprint, true, draft, allowed);
    } catch (error) {
      if (error instanceof WorkerCommandError) throw error;
      const record = await reservation(
        ...[input, ctx, roots, fingerprint, false, draft, allowed] as const,
      ).catch(() => undefined);
      if (record?.kind !== "missing") throw error;
      throw new WorkerCommandError({
        ...(error instanceof HostRevokedError
          ? { code: sessionAccessRevoked, message: "Session authority was revoked" }
          : { code: -32603, message: "The Host could not register this input" }),
        data: { delivery: "not_sent" },
      });
    }
  }

  async function receipt(
    key: SessionInputKey,
    record: InputReservation,
  ): Promise<SessionInputReceipt> {
    if (record.kind === "missing") return { ...key, status: "missing" };
    if (record.kind === "existing" && record.rejection)
      return { ...key, status: "rejected", message: record.rejection };
    if (!("token" in record)) return { ...key, status: "unknown" };
    const turnId =
      (record.kind === "existing" && record.turnId) ||
      (await storage.inputEvidence(
        { ...key, ...("carrier" in record && record.carrier) },
        record.token,
      ));
    return turnId ? { ...key, status: "accepted", turnId } : { ...key, status: "unknown" };
  }

  const canDraft = !!(storage.prepareDesktopDraft && storage.stageDraftSettings && dispatchDesktop);
  function primaryRoot(roots: ProjectGrant["roots"]) {
    const primary = roots.find((root) => root.primary) ??
      (roots.length === 1 && roots[0]?.primary === undefined ? roots[0] : undefined);
    if (!primary) throw new HostRevokedError();
    return { rootId: primary.id, cwd: primary.path, identity: primary.identity };
  }

  const quick = dispatchDesktop && liveSource ? storage.quickChat : undefined;
  if (quick) {
    const open = "session-v2/sessions/openQuickChat";
    const close = "session-v2/sessions/closeQuickChat";
    const stop = "session-v2/sessions/stop";
    const openView = async (authority: SessionReadAuthority, params: unknown) => {
      const { ref, draftId, ...scope } = parse(open, params);
      const { connection } = authority;
      if (
        !connection ||
        authority.writable?.(scope.sessionId) === false ||
        (authority.historyVisible && !(await authority.historyVisible(scope.sessionId)))
      )
        throw new HostRevokedError();
      const { authority: ctx } = await draftAuthority(authority, scope.sessionId);
      return projectRead(scope, ctx, async (_ids, _scope, workspace, current, roots, recheck) => {
        const root = workspace?.rootId ? roots.find((r) => r.id === workspace.rootId) : undefined;
        if (workspace?.rootId && !root) throw new HostRevokedError();
        current();
        const client = {
          ...scope,
          ...(root
            ? { rootId: root.id, identity: root.identity, cwd: root.path }
            : primaryRoot(roots)),
          principal: ctx.principal,
          connection,
          draftId,
        };
        const view = await quick.service.open(client, ref);
        if (view.kind === "unsupported") return view;
        try {
          await recheck();
          current();
          return {
            ...scope,
            kind: view.kind,
            childSessionId: view.sessionId,
            viewId: view.viewId,
            ref: view.ref,
          };
        } catch (error) {
          await quick.service.close(client, view);
          throw error;
        }
      });
    };
    const closeView = async (ctx: SessionReadAuthority, params: unknown) => {
      const scope = parse(close, params);
      if (!ctx.connection) throw new HostRevokedError();
      await assertHost(scope.hostId, ctx);
      await quick.service.close(
        { ...scope, principal: ctx.principal, connection: ctx.connection },
        scope,
      );
      return { closed: true };
    };
    const stopView = async (authority: SessionReadAuthority, params: unknown) => {
      const { target, expectedRunId, ...scope } = parse(stop, params);
      if (!target) throw new InvalidParams();
      return withQuickChat(quick, authority, scope.sessionId, { kind: "stop", ref: target.ref }, async (ctx, { grant }) =>
        projectRead(scope, ctx, async (_ids, _scope, _workspace, current) => {
          if (scope.projectId !== grant.access.projectId) throw new HostRevokedError();
          current();
          const settle = commands.beginStop({ sessionId: scope.sessionId, expectedRunId });
          let result: { stopped: boolean } | undefined;
          try {
            result = await quick.stop({ assertCurrent: current }, scope.sessionId, expectedRunId);
            return result;
          } finally {
            settle?.(result);
          }
        }),
      );
    };
    reads.set(open, {
      historyRead: "session-v2",
      sessionId: (p) => parse(open, p).sessionId,
      run: (context, params) => openView(desktop(context, true), params),
    });
    reads.set(close, { run: (context, params) => closeView(desktop(context), params) });
    reads.set(stop, {
      admission: true,
      sessionId: (params) => parse(stop, params).sessionId,
      run: (context, params) => stopView(desktop(context, true), params),
    });
    handlers.set(open, (ctx, params) => {
      if (!ctx.writable || parse(open, params).draftId !== undefined) throw new HostRevokedError();
      return openView(ctx, params);
    });
    handlers.set(close, closeView);
    handlers.set(stop, stopView);
  }

  handlers.set("session-v2/sessions/inputCapabilities", async (ctx, params) => {
    const { hostId } = parse("session-v2/sessions/inputCapabilities", params);
    await assertHost(hostId, ctx);
    return { hostId, drafts: false, goals: true, quickChat: !!quick && !!ctx.capture };
  });
  reads.set("session-v2/sessions/inputCapabilities", {
    async run(context, params) {
      const { hostId } = parse("session-v2/sessions/inputCapabilities", params);
      await assertHost(hostId, desktop(context));
      return { hostId, drafts: canDraft, goals: !!dispatchDesktop, quickChat: !!quick };
    },
  });
  reads.set("session-v2/sessions/prepareDraft", {
    admission: true,
    sessionId: (p) => parse("session-v2/sessions/prepareDraft", p).sessionId,
    async run(context, params) {
      if (!canDraft) throw new InvalidParams();
      const request = parse("session-v2/sessions/prepareDraft", params);
      const { hostId, projectId, sessionId } = request;
      const scope = { hostId, projectId, sessionId };
      if ("settings" in request && !request.draftId) throw new InvalidParams();
      return projectRead(scope, desktop(context), async (_ids, _scope, _workspace, current, roots) => {
        current();
        const draftId = await storage.prepareDesktopDraft!(scope, {
          ...primaryRoot(roots),
          ...("settings" in request && { draftId: request.draftId, settings: request.settings }),
        });
        if (!draftId) throw new DirectoryError(sessionDraftConflict, "Draft unavailable");
        return { ...scope, draftId };
      });
    },
  });

  const discard = "session-v2/sessions/discardDraft";
  reads.set(discard, {
    admission: true,
    sessionId: (p) => parse(discard, p).sessionId,
    async run(context, params) {
      if (!canDraft || !storage.discardDesktopDraft) throw new InvalidParams();
      const scope = parse(discard, params);
      return projectRead(scope, desktop(context), async (_ids, _scope, _workspace, current, roots) => {
        const root = primaryRoot(roots);
        current();
        if (!(await storage.discardDesktopDraft!(scope, root, "begin")))
          throw new DirectoryError(sessionDraftConflict, "Cannot discard draft");
        // Once sealed, finish cleanup even if this document disconnects.
        const finish = async () => {
          if (!(await storage.discardDesktopDraft!(scope, root, "finish")))
            throw new DirectoryError(sessionDraftConflict, "Cannot finish draft discard");
          return { discarded: true as const };
        };
        return quick ? quick.service.deleteParent(scope.sessionId, finish) : finish();
      });
    },
  });

  async function draftAuthority(
    ctx: SessionReadAuthority,
    sessionId: string,
    draft?: MobileDraftRoot,
  ) {
    // Storage still requires a selected fresh root to create, or the original durable
    // draft principal for a provisional receipt. Registered Sessions keep disk authority.
    return (await storage.registeredProject(sessionId)) === null
      ? { authority: { ...ctx, capture: undefined }, draft }
      : { authority: ctx, draft: undefined };
  }

  async function getReceipt(ctx: SessionReadAuthority, params: unknown, draft?: MobileDraftRoot): Promise<SessionInputReceipt> {
    const { inputDigest, ...key } = parse("session-v2/sessions/getInputReceipt", params);
    if (quick && key.sessionId.startsWith("qchat-") && !ctx.quickGrant)
      return withQuickChat(quick, ctx, key.sessionId, { kind: "read" }, (bound) => getReceipt(bound, params));
    const { authority, draft: provisional } = await draftAuthority(ctx, key.sessionId, draft);
    return projectRead(key, authority, async (roots, _scope, _workspace, current, allowed) => {
      current();
      const record = await reservation(key, ctx, roots, inputDigest, false, provisional, allowed);
      return receipt(key, record);
    });
  }

  function command(
    method: "session-v2/sessions/submitInput" | "session-v2/sessions/getInputReceipt",
    run: DesktopHostMethod["run"],
  ): DesktopHostMethod {
    return {
      admission: true,
      sessionId: (params) => parse(method, params).sessionId,
      run,
    };
  }

  handlers.set("session-v2/sessions/getInputReceipt", getReceipt);
  reads.set(
    "session-v2/sessions/getInputReceipt",
    command("session-v2/sessions/getInputReceipt", (ctx, params) =>
      getReceipt(desktop(ctx, true), params),
    ),
  );
  const submit = async (
    params: unknown,
    caller: { desktop: HostRequestContext; dispatchToken?: string } | { phone: SessionReadAuthority }
      | { local: SessionReadAuthority; send: NativeInputDispatch },
  ) => {
    const input = parse("session-v2/sessions/submitInput", params);
    if (input.channel === "work" && (!isOrdinaryWorkInput("work", input.input) ||
        (input.input.projectId !== undefined && input.input.projectId !== input.projectId)))
      throw new InvalidParams("Invalid work Session input");
    const { channel, input: fields } = input.channel === "work" ? workRuntimeInput(input.input) : input;
    // External runtimes can still use a team's standing brief. They do not
    // implement the native message tool that enforces ordered steps.
    if (channel !== "native" && (input.input.botDraft !== undefined ||
        (input.input.sessionMessagePlan as { steps?: unknown } | undefined)?.steps !== undefined))
      throw new InvalidParams("分步工作流需要跨会话消息工具，请为团长选择原生模型。");
    if (channel === "work" || channel === "mobile" || (!dispatchDesktop && !("local" in caller)))
      throw new InvalidParams();
    if ("local" in caller && channel !== "native") throw new InvalidParams();
    const side = channel === "session";
    if (
      "phone" in caller &&
      (!side || input.input.attachments !== undefined || input.input.displayText !== undefined)
    )
      throw new InvalidParams("Phone Quick Chat accepts text only");
    if (side !== input.sessionId.startsWith("qchat-") || (side && !quick))
      throw new InvalidParams();
    const draftId = draftTarget(fields);
    const { target: _target, action, botDraft, botReply, ...intent } = fields;
    const queued = "desktop" in caller ? caller.dispatchToken :
      "local" in caller && caller.local.hostClaim && caller.local.dispatchToken;
    if (botDraft !== undefined && (!("desktop" in caller) || queued || botReply !== undefined))
      throw new InvalidParams();
    if ((botDraft !== undefined || botReply !== undefined) &&
        (channel !== "native" || !directory || (!("desktop" in caller) && !queued)))
      throw new InvalidParams();
    if (
      (draftId && !canDraft) ||
      (channel !== "session" && !isOrdinaryWorkInput(channel, fields))
    )
      throw new InvalidParams("Expected ordinary work session input");
    const goal = action === undefined ? undefined : sessionGoalAction.parse(action);
    const text = channel === "native" ? intent.task : intent.text;
    if (
      typeof text !== "string" ||
      text.length > 512 * 1024 ||
      (!text.trim() && (!Array.isArray(intent.attachments) || !intent.attachments.length)) ||
      Buffer.byteLength(JSON.stringify(intent)) > 2 * 1024 * 1024
    )
      throw new InvalidParams("Invalid session input");
    if (
      channel === "native" &&
      intent.projectId !== undefined &&
      intent.projectId !== input.projectId
    )
      throw new HostRevokedError();
    const key = keyOf(input);
    const run = (
      slot: SessionCommandSlot,
      ctx: SessionReadAuthority,
      operation?: QuickChatOperation,
    ) =>
      projectRead(
        key,
        ctx,
        async (roots, _scope, currentWorkspace, authorized, allowed, recheck) => {
          const draft = draftId ? { ...primaryRoot(allowed), draftId } : undefined;
          let record!: InputReservation;
          const assertCurrent = () => {
            authorized();
            slot.assertCurrent();
          };
          const { receipt: answer, error } = await submitSessionInput({
            async reserve() {
              record = await claimInput(key, ctx, roots, digest(input), draft, allowed);
              return record.kind === "reserved"
                ? { token: record.token }
                : { receipt: await receipt(key, record) };
            },
            dispatch: (token) =>
              awaitInputAcceptance(async (progress) => {
                assertCurrent();
                let binding: BotRunFields | undefined;
                if (botDraft !== undefined || botReply !== undefined) {
                  const turn = {
                    projectId: key.projectId,
                    sessionId: key.sessionId,
                    workspaceRoot: draft?.cwd ?? currentWorkspace?.mainRoot ?? currentWorkspace?.cwd ?? "",
                    creating: !!draft,
                    text: typeof intent.displayText === "string" ? intent.displayText : text,
                    choice: botDraft ?? { kind: "reply", teamId: botReply },
                  };
                  binding = botDraft !== undefined
                    ? prepareWorkbenchGroup(turn, intent.sessionMessageTargets)
                    : await directory!.service.botTurn(desktopDirectoryAuthority(directory!, ctx), turn, !queued);
                  assertCurrent();
                }
                const send = (
                  params: Record<string, unknown>,
                  progress: NonNullable<HostRequestContext["progress"]>,
                ) => {
                  const request = { assertCurrent, progress };
                  if (channel !== "session") {
                    if ("local" in caller) return caller.send(params, request);
                    if (!("desktop" in caller) || !dispatchDesktop) throw new HostRevokedError();
                    return dispatchDesktop(channel, params, { ...caller.desktop, ...request });
                  }
                  if (!quick || !operation) throw new HostRevokedError();
                  return quick.dispatch(
                    "desktop" in caller ? { ...caller.desktop, ...request } : request,
                    operation,
                    params,
                  );
                };
                return send(
                  {
                    ...intent,
                    ...binding,
                    ...(goal && goalRunFields(goal)),
                    ...(channel === "external" &&
                      intent.startup !== undefined && {
                        cwd: draft?.cwd ?? currentWorkspace?.cwd,
                      }),
                    ...(channel === "native" && {
                      projectId:
                        key.projectId === unassignedSessionProject ? undefined : key.projectId,
                      cwd: draft?.cwd ?? currentWorkspace?.cwd,
                      ...(!draft && { requireExisting: true, requireUnarchived: true }),
                    }),
                    sessionId: key.sessionId,
                    clientMessageId: key.inputId,
                    sessionInputToken: token,
                  },
                  {
                    pendingStop: slot.pendingStop,
                    ...(goal && { goal }),
                    ...(draft && {
                      draftToken: token,
                      async stageCreation(event: import("./session-creation.js").NativeCreation) {
                        assertCurrent();
                        if (
                          event.sessionId !== key.sessionId ||
                          event.projectId !== key.projectId ||
                          event.rootId !== draft.rootId ||
                          event.cwd !== draft.cwd ||
                          !(await storage.stageDraftSettings!(
                            event.sessionId,
                            token,
                            event.settings ?? {},
                            {
                              ...event,
                              runtime: "native",
                            },
                          ))
                        )
                          throw new HostRevokedError();
                        await recheck();
                        assertCurrent();
                      },
                    }),
                    handedOff() {
                      progress.handedOff();
                      slot.release();
                    },
                    accepted: progress.accepted,
                  },
                );
              }, producerAnswered),
            async reject(token, message) {
              await storage.rejectInput(key, token, message);
              record = await reservation(key, ctx, roots, undefined, false, draft, allowed);
            },
            receipt: () => receipt(key, record),
          });
          // Nothing proves what became of the input: report the cause, as for any command.
          if (answer.status === "unknown" && error) throw error;
          return { receipt: answer };
        },
      );
    const ctx = "desktop" in caller ? { ...desktop(caller.desktop, !draftId), dispatchToken: caller.dispatchToken }
      : "local" in caller ? caller.local : caller.phone;
    return commands.run(key.sessionId, (slot) => {
      if (!side || !quick) return run(slot, ctx);
      const { target } = sessionQuickChatInput.parse(input.input);
      return withQuickChat(quick, ctx, key.sessionId, { kind: "submit", ref: target.ref }, (bound, operation) =>
        run(slot, bound, operation),
      );
    });
  };
  reads.set(
    "session-v2/sessions/submitInput",
    command("session-v2/sessions/submitInput", (context, params) =>
      submit(params, { desktop: context }),
    ),
  );
  if (quick)
    handlers.set("session-v2/sessions/submitInput", (phone, params) => submit(params, { phone }));

  async function mobileRead(
    method: MobileHostReadMethod,
    params: unknown,
    authority: SessionReadAuthority,
    draft?: MobileDraftRoot,
  ): Promise<MobileSessionReadReply> {
    try {
      if (authority.version !== 3 && (method === "session-v2/sessions/inputCapabilities" ||
          method === "session-v2/sessions/openQuickChat" || method === "session-v2/sessions/closeQuickChat" ||
          method === "session-v2/sessions/stop" || method === "session-v2/sessions/submitInput"))
        throw new InvalidParams("Session v3 required");
      if (method === mobileReadWorkspaceFile) {
        const parsed = mobileWorkspaceFile.safeParse(params);
        if (!parsed.success) throw new InvalidParams();
        const { target, workspace, ...detail } = parsed.data;
        const result = await projectRead(
          detail,
          authority,
          async (_roots, _scope, session, current) => {
            const check = () => {
              current();
              if (
                detail.projectId === unassignedSessionProject ||
                !authority.visible(detail.sessionId)
              )
                throw new HostRevokedError();
            };
            check();
            if (!session || session.cwd !== workspace) throw new HostRevokedError();
            const read = "session-v2/items/read";
            const load = handlers.get(read);
            if (!load || authority.version !== 3 || !canReadHistory(authority.capture))
              throw new HostRevokedError();
            const { hostId, sessionId, turnId, itemId } = detail;
            const response = await load(authority, {
              hostId,
              sessionId,
              turnId,
              itemIds: [itemId],
            });
            checkDelivery(response);
            check();
            const item = sessionV3[read].result
              .parse(response)
              .data.find((row) => row.itemId === itemId && row.turnId === turnId);
            if (!item || (item.type !== "userMessage" && item.type !== "agentMessage"))
              return { status: "denied" };
            const file = await readLinkedText(session.cwd, item.text.text, target, check);
            checkDelivery(response);
            check();
            return file;
          },
        );
        authority.assertCurrent();
        return { result };
      }
      if (
        authority.version === 3 &&
        directory &&
        (method === directoryMethods.list ||
          method === directoryMethods.bots ||
          method === directoryMethods.settings ||
          method === directoryMethods.queue ||
          method === directoryMethods.meta)
      ) {
        // These rows also feed Desktop's phone grants. A phone may restrict
        // itself but cannot acquire a grant by writing a mode or clearing it
        // back to a more permissive default. Elevation uses composer.setMode.
        if (method === directoryMethods.settings) {
          const parsed = sessionV3[method].params.safeParse(params);
          if (!parsed.success) throw new InvalidParams();
          const { permission } = parsed.data;
          if (
            permission !== undefined &&
            permission !== "default" &&
            permission !== "plan" &&
            permission !== "dontAsk"
          )
            throw new HostRevokedError();
        }
        const result = await directory.service.read(
          method,
          params,
          desktopDirectoryAuthority(directory, authority),
        );
        return { result };
      }
      const run = handlers.get(method);
      const historyRead = isSessionHistoryReadMethod(method);
      if (!run || (historyRead && !canReadHistory(authority.capture)))
        return { error: { code: -32601, message: "Session read method not found" } };
      if (historyRead) {
        const result = await run(authority, params);
        checkDelivery(result);
        try {
          authority.assertCurrent();
        } catch {
          throw new HostRevokedError();
        }
        return { result };
      }
      const result =
        method === "session-v2/sessions/getInputReceipt"
          ? await getReceipt(authority, params, draft)
          : await run(authority, params);
      authority.assertCurrent();
      return { result };
    } catch (error) {
      return { error: mobileError(error, method, params) };
    }
  }

  function mobileError(error: unknown, method: string, params: unknown) {
    const code = error instanceof WorkerCommandError ? error.rpcError.code : undefined;
    if (
      error instanceof HostRevokedError ||
      (error instanceof DirectoryError && error.code === sessionAccessRevoked) ||
      code === sessionAccessRevoked
    )
      logRevocation({
        source: "phone_session",
        method,
        reason: error instanceof HostRevokedError ? error.reason : "access_denied",
        sessionId: (params as { sessionId?: unknown } | null | undefined)?.sessionId,
      });
    if (error instanceof DirectoryError) return { code: error.code, message: error.message };
    if (error instanceof WorkerCommandError) {
      const { code, message, data } = error.rpcError;
      const proven = (data as { delivery?: unknown } | undefined)?.delivery === "not_sent";
      return { code, message, ...(proven && { data: { delivery: "not_sent" as const } }) };
    }
    if (error instanceof HostRevokedError)
      return { code: sessionAccessRevoked, message: "Session authority was revoked" };
    if (error instanceof InvalidParams)
      return { code: -32602, message: "Invalid session parameters" };
    throw error;
  }
  // A phone input is dispatched by Main. It keeps its Session's place in the
  // queue until hand-off, explicit rejection, Stop or lease expiry. Reads never release it.
  const mobileGrants = new Map<string, () => void>();
  const mobileSlots = new Map<string, Awaited<ReturnType<SessionCommandQueue["lease"]>>>();
  function releaseMobileInput(token: string) {
    mobileSlots.get(token)?.release();
    mobileSlots.delete(token);
    mobileGrants.delete(token);
  }
  /** The runtime is about to receive this input. Throws if it was stopped first. */
  function takeMobileInput(token: string) {
    const slot = mobileSlots.get(token);
    if (!slot) throw new SessionCommandStopped();
    try {
      slot.assertCurrent();
      mobileGrants.get(token)?.();
    } finally {
      releaseMobileInput(token);
    }
  }

  async function mobileReserve(
    params: unknown,
    ctx: SessionReadAuthority,
    draft?: MobileDraftRoot,
  ): Promise<MobileInputAdmission> {
    try {
      const input = parse("session-v2/sessions/submitInput", params);
      if (input.channel !== "mobile") throw new InvalidParams();
      const key = keyOf(input);
      const { authority, draft: provisional } = draft
        ? await draftAuthority(ctx, key.sessionId, draft)
        : { authority: ctx, draft: undefined };
      return await projectRead(
        key,
        authority,
        async (roots, _scope, workspace, current, allowed) => {
          current();
          const bound = provisional && {
            rootId: provisional.rootId,
            identity: provisional.identity,
            cwd: allowed.find(({ id }) => id === provisional.rootId)?.path,
          };
          let token: string | undefined;
          const slot = await commands.lease(key.sessionId, MOBILE_ADMISSION_MS, () => {
            if (!token || !mobileSlots.delete(token)) return;
            mobileGrants.delete(token);
            // Only an untaken slot can expire. Neither runtime may consume
            // this token now, even if Main disconnected before its reply.
            void storage.rejectInput(key, token, "消息交接超时，未发送。").catch(() => {
              // An unavailable store must leave the receipt unknown.
            });
          });
          let held = false;
          try {
            current();
            const record = await claimInput(key, ctx, roots, digest(input), bound, allowed);
            if (record.kind !== "reserved")
              return { result: { receipt: await receipt(key, record) } };
            let bot: BotRunFields | undefined;
            try {
              slot.assertCurrent();
              if (input.input.bot !== undefined) {
                if (!directory || typeof input.input.text !== "string")
                  throw new BotSelectionError("数字人服务不可用。");
                bot = await directory.service.botTurn(desktopDirectoryAuthority(directory, authority), {
                  projectId: key.projectId,
                  sessionId: key.sessionId,
                  text: input.input.text,
                  choice: input.input.bot,
                  creating: !!bound,
                  workspaceRoot: bound?.cwd ?? workspace?.mainRoot ?? workspace?.cwd ?? "",
                });
                current();
                slot.assertCurrent();
              }
            } catch (error) {
              if (!(error instanceof SessionCommandStopped) && input.input.bot === undefined) throw error;
              const message = error instanceof SessionCommandStopped || error instanceof BotSelectionError
                ? error.message : "群聊或项目授权已变化，请刷新后再发送。";
              await storage.rejectInput(key, record.token, message);
              const saved = await reservation(key, ctx, roots, undefined, false, bound, allowed);
              return { result: { receipt: await receipt(key, saved) } };
            }
            token = record.token;
            mobileSlots.set(token, slot);
            if (ctx.assertGrant) mobileGrants.set(token, ctx.assertGrant);
            held = true;
            return {
              token: record.token,
              renewAfterMs: MOBILE_ADMISSION_MS / 3,
              ...(bot && { bot }),
              ...(draft && !bound && { registered: true as const }),
            };
          } finally {
            if (!held) slot.release();
          }
        },
      );
    } catch (error) {
      return { error: mobileError(error, "session-v2/sessions/submitInput", params) };
    }
  }

  return {
    initialize,
    liveSource,
    /** Published output. What its run never read goes back even if no window is left. */
    observeOutput(sessionId: string, event: unknown) {
      const { type, items } = (event ?? {}) as Partial<
        Extract<StreamEvent, { type: "steer_undelivered" }>
      >;
      if (type === "steer_undelivered" && items)
        void directory?.service.decideQueue(sessionId, { unread: items }).catch(queueUnavailable);
    },
    liveRead,
    desktopLiveRead: (ctx: HostRequestContext, params: LiveParams, refresh: boolean) =>
      liveRead({ ...desktopHistoryAuthority(ctx), version: 3 }, params, refresh),
    directoryReads,
    onRestore: directory?.service.onRestore.bind(directory.service),
    checkDelivery,
    directorySnapshot,
    async queuedHistory(authority: SessionReadAuthority, hostId: string, sessionId: string) {
      const method = "session-v2/sessions/open";
      const read = handlers.get(method);
      if (!read) throw new HostRevokedError();
      const result = await read(authority, {
        hostId, sessionId, initialTurnsPage: { itemsView: "full", limit: 10 },
      });
      checkDelivery(result);
      const { session, turns } = sessionV3[method].result.parse(result);
      if (session.sessionId !== sessionId || session.hostId !== hostId || session.parentSessionId)
        throw new HostRevokedError();
      // Backwards history pages are newest first. A handoff is chronological.
      return turns.sort((a, b) => a.ordinal - b.ordinal).flatMap(turn => turn.items ?? []);
    },
    async boundQueue(
      local: SessionReadAuthority,
      input: SessionV3Params<"session-v2/sessions/queue">,
      verifyIdle: (sessionId: string) => Promise<boolean>,
    ) {
      if (!directory) throw new HostRevokedError();
      return directory.service.read(directoryMethods.queue, input, {
        ...desktopDirectoryAuthority(directory, local),
        verifyIdle,
      });
    },
    async pendingQueues(authority: SessionReadAuthority) {
      authority.assertCurrent();
      if (!directory) throw new HostRevokedError();
      return directory.service.pendingQueues(authority.principal);
    },
    async recordBoundNotice(
      authority: SessionReadAuthority,
      { sessionId, hostId, generation }: SessionV3Result<"session-v2/sessions/queue">,
      { inputId, status }: SessionV3Result<"session-v2/sessions/queue">["items"][number],
      reason: string,
    ) {
      authority.assertCurrent();
      if (!directory) throw new HostRevokedError();
      await directory.service.decideQueue(sessionId, {
        notified: { hostId, generation, principal: authority.principal, inputId, status, reason },
      });
    },
    submitQueuedDesktop(
      key: SessionInputKey, input: Record<string, unknown>,
      caller: { desktop: HostRequestContext; dispatchToken: string } | { local: SessionReadAuthority; send: NativeInputDispatch },
    ) {
      return submit({ ...key, channel: "work", input }, caller);
    },
    async submitBoundInput(
      local: SessionReadAuthority, sessionId: string, inputId: string,
      text: string, send: NativeInputDispatch,
      action?: import("@cjhyy/code-shell-core/session-v2").SessionGoalAction,
      shown?: { displayText?: string; attachments?: unknown[] },
    ) {
      const projectId = await storage.registeredProject(sessionId);
      if (!projectId) throw new HostRevokedError();
      return submit({
        hostId: await storage.hostId(), projectId, sessionId, inputId, operationId: inputId,
        channel: "native", input: { task: text, displayText: text, ...shown, ...(action && {action}) },
      }, { local, send });
    },
    desktopSnapshot: (ctx: HostRequestContext, projectId?: string) =>
      directorySnapshot(desktopHistoryAuthority(ctx), projectId),
    reads,
    commands,
    mobileRead,
    mobileReserve,
    renewMobileInput: (token: string) => mobileSlots.get(token)?.renew() ?? false,
    releaseMobileInput,
    takeMobileInput,
    pendingMobileStop: (token: string) => mobileSlots.get(token)?.pendingStop(),
    desktopHistoryAuthority,
    hasQuickChatView(context: HostRequestContext, sessionId: string) {
      const ctx = desktop(context);
      const view = quick?.service.viewFor(context.documentSignal, ctx.principal, sessionId);
      return !!view && ctx.visible(sessionId) && ctx.visible(view.client.sessionId);
    },
    async withQuickChatAccess<T>(
      context: HostRequestContext,
      sessionId: string,
      work: (cwd: string, checkDelivery: () => void) => Promise<T>,
    ): Promise<T> {
      if (!quick || !isHostQuickChatId(sessionId)) throw new HostRevokedError();
      const hostId = await storage.hostId();
      return history.withRegisteredHistory(
        { hostId, sessionId },
        { ...desktop(context, true), version: 3 },
        async (_projection, local) => {
          await local.assertCurrent();
          return work(local.cwd, local.checkDelivery);
        },
      );
    },
    ...history,
  };
}
