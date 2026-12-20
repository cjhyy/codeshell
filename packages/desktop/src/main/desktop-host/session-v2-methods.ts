import { externalPromptsReady } from "../external-runtime-approval-turn.js";
import { desktopDirectoryAuthority, type DesktopDirectory } from "./session-directory.js";
import { DirectoryError, directoryMethods } from "@cjhyy/code-shell-host/session-v2";
import { readLinkedText } from "../mobile-remote/workspace-preview.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isOrdinaryWorkInput } from "./work-input-fields.js";
import {
  encodeSessionInputIntent,
  isSessionHistoryReadMethod,
  mobileReadWorkspaceFile,
  mobileWorkspaceFile,
  negotiateSessionVersion,
  type MobileHostReadMethod,
  type SessionAttachmentParams,
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionInputConflict,
  type SessionInput,
  type SessionInputKey,
  type SessionInputReceipt,
  type MobileActivity,
  type MobileSessionReadReply,
  type MobileSessionReadRoute,
  sessionHostInitialize,
  sessionUpgradeRequired,
  supportedSessionVersions,
  unassignedSessionProject,
  sessionV2,
  sessionV3,
  type SessionHistoryReadMethod,
  type SessionReadMethod,
  type SessionV2Method,
  type SessionV2Params,
  type SessionV2Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  readSessionAttachment,
  sessionHistoryReply,
  openSessionHistory,
  recoverSessionHistory,
  SessionLiveSource,
  readSessionLive,
  type LiveParams,
  type SessionHistoryReadCommand,
  type SessionHistoryReadReply,
  type SessionV2Directory,
} from "@cjhyy/code-shell-host/session-v2";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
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

export interface SessionReadAuthority {
  activity?(value: MobileActivity): void;
  version?: 2 | 3;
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
  | { kind: "existing"; token: string; turnId: string | null; rejection: string | null }
  | { kind: "missing" | "conflict" };

export type MobileDraftRoot = {
  rootId: string;
  identity: string;
  cwd?: string;
};

export type MobileInputAdmission =
  | { token: string }
  | { result: { receipt: SessionInputReceipt } }
  | Extract<MobileSessionReadReply, { error: unknown }>;

interface ProjectGrant {
  id: string;
  name: string;
  revision: number;
  roots: readonly { id: string; path: string; identity: string }[];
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
  hostId(): Promise<string>;
  registeredProject(sessionId: string): Promise<string | null>;
  historyIdentity?(
    scope: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId">,
    rootIds: readonly string[],
    mainRoot: string,
  ): Promise<string | null>;
  readHistory?<Command extends SessionHistoryReadCommand>(
    command: Command,
  ): Promise<SessionHistoryReadReply<Command>>;
  recoverMobileProject?(sessionId: string): Promise<string | null>;
  inputReservation(
    key: SessionInputKey,
    roots: readonly string[],
    principal: string,
    digest?: string,
    reserve?: boolean,
    draft?: MobileDraftRoot,
    rootsWithIdentity?: readonly MobileDraftRoot[],
  ): Promise<InputReservation | null>;
  inputEvidence(key: SessionInputKey, token: string): Promise<string | null>;
  list(
    params: SessionV2Params<"session-v2/sessions/list">,
    access: { rootIds: readonly string[]; scope: string; mobile?: boolean },
  ): Promise<(SessionV2Result<"session-v2/sessions/list"> & { activity?: MobileActivity }) | null>;
  output(
    params: SessionV2Params<"session-v2/sessions/readOutput">,
    rootIds: readonly string[],
    mobile?: boolean,
  ): Promise<
    (SessionV2Result<"session-v2/sessions/readOutput"> & { activity?: MobileActivity }) | null
  >;
  attachment: (
    ...args: Parameters<SessionV2Directory["attachment"]>
  ) => Promise<ReturnType<SessionV2Directory["attachment"]>>;
  item(
    params: SessionV2Params<"session-v2/sessions/readItem">,
    rootIds: readonly string[],
  ): Promise<SessionV2Result<"session-v2/sessions/readItem"> | null>;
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
) {
  const handlers = new Map<
    string,
    (ctx: SessionReadAuthority, params: unknown) => Promise<unknown>
  >();
  const desktop = (ctx: HostRequestContext, input = false): SessionReadAuthority => ({
    key: ctx.identity.webContentsId,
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

  function parse<M extends SessionV2Method>(method: M, params: unknown): SessionV2Params<M> {
    const validated = sessionV2[method].params.safeParse(params);
    if (!validated.success) throw new InvalidParams();
    return validated.data as SessionV2Params<M>;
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
    const lookup = async () => {
      const project = (await ctx.projects(input.projectId)).find((p) => p.id === input.projectId);
      if (!project?.roots.length) throw new HostRevokedError();
      return project;
    };
    const checkHistory = history ?? (input.sessionId ? fence.capture(input.sessionId) : undefined);
    const checkSession = input.sessionId
      ? await ctx.capture?.({ projectId: input.projectId, sessionId: input.sessionId })
      : undefined;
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

  function read<M extends SessionReadMethod>(
    method: M,
    run: (input: SessionV2Params<M>, ctx: SessionReadAuthority) => Promise<SessionV2Result<M>>,
    scoped = false,
  ): readonly [M, DesktopHostMethod] {
    const handle = async (ctx: SessionReadAuthority, params: unknown) =>
      sessionV2[method].result.parse(await run(parse(method, params), ctx));
    handlers.set(method, handle);
    return [
      method,
      {
        ...(scoped && {
          historyRead: "session-v2" as const,
          sessionId: (params) => (parse(method, params) as { sessionId?: string }).sessionId,
        }),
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
  async function liveRead(ctx: SessionReadAuthority, params: LiveParams, refresh: boolean) {
    if (!directory?.decisions || !liveSource) throw new HostRevokedError();
    const decisions = directory.decisions;
    const ready = () => {
      if (!externalPromptsReady(params.sessionId))
        throw new DirectoryError(-32012, "等待审批请求确认");
    };
    try {
      return await history.withRegisteredHistory(params, ctx, async (context, local) => {
        await local.assertCurrent();
        ready();
        return readSessionLive(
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
        message:
          "Session protocol version mismatch. Upgrade the client and Host to matching versions.",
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
      const authorized = await readCurrentWorkspace(
        () => ctx.projects(),
        ctx,
        async (rows) => rows,
      );
      return {
        hostId,
        projects: authorized.map(({ id, name }) => ({ projectId: id, name: name.slice(0, 512) })),
      };
    }),
    read("session-v2/sessions/list", async (input, ctx) => {
      const result = await projectRead(input, ctx, (rootIds, scope) =>
        storage.list(input, { rootIds, scope, ...(ctx.activity && { mobile: true }) }),
      );
      if (!result) throw directoryChanged();
      const { activity, ...page } = result;
      const sessions = page.sessions.filter(({ sessionId }) => ctx.visible(sessionId));
      const allowed = new Set(sessions.map((s) => s.sessionId));
      if (activity?.sessions)
        ctx.activity?.({ sessions: activity.sessions.filter((row) => allowed.has(row.sessionId)) });
      return { ...page, sessions };
    }),
    read(
      "session-v2/sessions/readOutput",
      async (input, ctx) => {
        const { activity, ...output } = await projectRead(input, ctx, (roots) =>
          requireSession(storage.output(input, roots, !!ctx.activity)),
        );
        if (activity?.steps)
          ctx.activity?.({
            steps: activity.steps,
            ...(activity.media?.length && { media: activity.media }),
          });
        return output;
      },
      true,
    ),
    read(
      "session-v2/sessions/readItem",
      (input, ctx) =>
        projectRead(input, ctx, (roots) => requireSession(storage.item(input, roots))),
      true,
    ),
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
      directoryMethods.settings,
      directoryMethods.meta,
    ] as const) {
      const write = method !== directoryMethods.list;
      directoryReads.set(method, {
        ...(write && {
          admission: true,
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
  async function directorySnapshot(ctx: SessionReadAuthority, projectId?: string) {
    if (!directory) throw new HostRevokedError();
    return directory.service.snapshot(desktopDirectoryAuthority(directory, ctx), projectId);
  }

  async function resolveSession(
    ctx: SessionReadAuthority,
    params: unknown,
  ): Promise<MobileSessionReadRoute> {
    const { hostId, sessionId } = parse("session-v2/resolve", params);
    await assertHost(hostId, ctx);
    const projectId = await storage.registeredProject(sessionId);
    ctx.assertCurrent();
    if (projectId === null) return { kind: "legacy" };
    if (!ctx.visible(sessionId)) throw new HostRevokedError();
    const cwd = await projectRead(
      { hostId, projectId, sessionId },
      ctx,
      async (_roots, _scope, current) => current?.cwd,
    );
    return { kind: "v2", projectId, ...(cwd && { cwd }) };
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
    draft?: MobileDraftRoot,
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
      ),
    );
    if (result.kind === "conflict")
      throw new WorkerCommandError({
        code: sessionInputConflict,
        message: "Input operation conflicts with a previous submission",
      });
    return result;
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
      (await storage.inputEvidence(key, record.token));
    return turnId ? { ...key, status: "accepted", turnId } : { ...key, status: "unknown" };
  }

  async function mobileDraftAuthority(ctx: SessionReadAuthority, sessionId: string) {
    // Storage still requires a selected fresh root to create, or the original durable
    // draft principal for a provisional receipt. Registered Sessions keep disk authority.
    return (await storage.registeredProject(sessionId)) === null
      ? { ...ctx, capture: undefined }
      : ctx;
  }

  async function getReceipt(ctx: SessionReadAuthority, params: unknown, draft?: MobileDraftRoot) {
    const { inputDigest, ...key } = parse("session-v2/sessions/getInputReceipt", params);
    const authority = ctx.principal.startsWith("mobile:")
      ? await mobileDraftAuthority(ctx, key.sessionId)
      : ctx;
    return projectRead(key, authority, async (roots, _scope, _workspace, current, allowed) => {
      current();
      return receipt(key, await reservation(key, ctx, roots, inputDigest, false, draft, allowed));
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

  handlers.set("session-v2/resolve", resolveSession);
  handlers.set("session-v2/sessions/getInputReceipt", getReceipt);
  reads.set("session-v2/resolve", { run: (ctx, params) => resolveSession(desktop(ctx), params) });
  reads.set(
    "session-v2/sessions/getInputReceipt",
    command("session-v2/sessions/getInputReceipt", (ctx, params) =>
      getReceipt(desktop(ctx, true), params),
    ),
  );
  reads.set(
    "session-v2/sessions/submitInput",
    command("session-v2/sessions/submitInput", async (context, params) => {
      const input = parse("session-v2/sessions/submitInput", params);
      const { channel } = input;
      if (channel === "mobile" || !dispatchDesktop) throw new InvalidParams();
      const intent = input.input;
      if (!isOrdinaryWorkInput(channel, intent))
        throw new InvalidParams("Expected ordinary work session input");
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
      const ctx = desktop(context, true);
      const key = keyOf(input);
      return projectRead(key, ctx, async (roots, _scope, currentWorkspace, assertCurrent) => {
        const record = await reservation(key, ctx, roots, digest(input));
        if (record.kind !== "reserved") return { receipt: await receipt(key, record) };
        assertCurrent();
        let execution: unknown;
        try {
          execution = await dispatchDesktop(
            channel,
            {
              ...intent,
              ...(channel === "native" && {
                projectId: key.projectId === unassignedSessionProject ? undefined : key.projectId,
                cwd: currentWorkspace?.cwd,
                requireExisting: true,
                requireUnarchived: true,
              }),
              sessionId: key.sessionId,
              clientMessageId: key.inputId,
              sessionInputToken: record.token,
            },
            { ...context, assertCurrent },
          );
        } catch (error) {
          assertCurrent();
          // A failed transport or executor can have written the input already.
          const recovered = await receipt(key, record);
          if (recovered.status === "accepted") return { receipt: recovered };
          throw error;
        }
        return {
          receipt: await receipt(key, record),
          ...(execution !== undefined && { execution: JSON.parse(JSON.stringify(execution)) }),
        };
      });
    }),
  );

  async function mobileRead(
    method: MobileHostReadMethod,
    params: unknown,
    authority: SessionReadAuthority,
    draft?: MobileDraftRoot,
  ): Promise<MobileSessionReadReply> {
    try {
      if (method === mobileReadWorkspaceFile) {
        const parsed = mobileWorkspaceFile.safeParse(params);
        if (!parsed.success) throw new InvalidParams();
        const { target, workspace, ...detail } = parsed.data;
        const result = await projectRead(
          detail,
          authority,
          async (roots, _scope, session, current) => {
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
            const item = await requireSession(storage.item(detail, roots));
            check();
            if (item.status !== "ok" || !item.text) return { status: "denied" };
            const file = await readLinkedText(session.cwd, item.text, target, check);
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
          method === directoryMethods.settings ||
          method === directoryMethods.meta)
      ) {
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
      let activity: MobileActivity | undefined;
      const result =
        method === "session-v2/sessions/getInputReceipt"
          ? await getReceipt(authority, params, draft)
          : await run(
              {
                ...authority,
                activity: (value) => {
                  activity = value;
                },
              },
              params,
            );
      authority.assertCurrent();
      return { result, ...(activity && { activity }) };
    } catch (error) {
      return { error: mobileError(error) };
    }
  }

  function mobileError(error: unknown) {
    if (error instanceof DirectoryError) return { code: error.code, message: error.message };
    if (error instanceof WorkerCommandError)
      return { code: error.rpcError.code, message: error.rpcError.message };
    if (error instanceof HostRevokedError)
      return { code: sessionAccessRevoked, message: "Session authority was revoked" };
    if (error instanceof InvalidParams)
      return { code: -32602, message: "Invalid session parameters" };
    throw error;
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
      const authority = draft ? await mobileDraftAuthority(ctx, key.sessionId) : ctx;
      return await projectRead(
        key,
        authority,
        async (roots, _scope, _workspace, current, allowed) => {
          current();
          const bound = draft && {
            rootId: draft.rootId,
            identity: draft.identity,
            cwd: allowed.find(({ id }) => id === draft.rootId)?.path,
          };
          const record = await reservation(key, ctx, roots, digest(input), true, bound, allowed);
          return record.kind === "reserved"
            ? { token: record.token }
            : { result: { receipt: await receipt(key, record) } };
        },
      );
    } catch (error) {
      return { error: mobileError(error) };
    }
  }

  async function mobileAttachment(
    input: SessionAttachmentParams,
    authority: SessionReadAuthority,
    signal: AbortSignal,
  ) {
    try {
      return await projectRead(
        input,
        authority,
        async (roots, _scope, workspace, assertCurrent) => {
          if (!workspace || !authority.visible(input.sessionId)) throw new HostRevokedError();
          const resolved = await requireSession(storage.attachment(input, roots));
          assertCurrent();
          if (resolved.status !== "ok") return resolved;
          const result = await readSessionAttachment(
            workspace.cwd,
            input.sessionId,
            resolved.file,
            signal,
          );
          assertCurrent();
          if (!authority.visible(input.sessionId)) throw new HostRevokedError();
          return result;
        },
      );
    } catch (error) {
      if (error instanceof HostRevokedError) return { status: "denied" as const };
      throw error;
    }
  }
  return {
    initialize,
    liveSource,
    liveRead,
    desktopLiveRead: (ctx: HostRequestContext, params: LiveParams, refresh: boolean) =>
      liveRead({ ...desktopHistoryAuthority(ctx), version: 3 }, params, refresh),
    directoryReads,
    checkDelivery,
    directorySnapshot,
    desktopSnapshot: (ctx: HostRequestContext, projectId?: string) =>
      directorySnapshot(desktopHistoryAuthority(ctx), projectId),
    reads,
    mobileRead,
    mobileReserve,
    mobileAttachment,
    desktopHistoryAuthority,
    ...history,
  };
}
