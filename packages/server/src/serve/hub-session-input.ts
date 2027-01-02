import { createHash } from "node:crypto";
import { hubWorkspaceIdentity } from "./hub-workspace-identity.js";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { SessionManager } from "@cjhyy/code-shell-core";
import { createWorkspaceContext, readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import {
  botInput,
  encodeSessionInputIntent,
  isSessionMethod,
  negotiateSessionVersion,
  sessionAccessRevoked,
  sessionGoalAction,
  sessionQuickChatInput,
  sessionHostInitialize,
  sessionHostMethodAvailable,
  sessionInputConflict,
  SessionNegotiation,
  sessionUpgradeRequired,
  sessionV3,
  type SessionInput,
  type SessionInputKey,
  type SessionInputReceipt,
  type SessionMetaPatch,
  type SessionSettingsPatch,
  type SupportedSessionVersion,
} from "@cjhyy/code-shell-core/session-v2";
import { hubQuickChats } from "./hub-quick-chat.js";
import { BotSelectionError, teamCreationModel, prepareBotTurn, type BotRunFields, nativeSessionCapabilities, goalRunFields, isHostQuickChatId, type QuickChatGrant, SessionV2Directory, TeamWorkOrders } from "@cjhyy/code-shell-host/session-v2";
import type { SessionIndex } from "../session-index.js";
import { createHubSessionHistory } from "./hub-session-history.js";
import { hubDirectory } from "./hub-session-directory.js";
import { hubRunSettings, hubSettingDefaults } from "./hub-run-settings.js";

const submitMethod = "session-v2/sessions/submitInput";
const receiptMethod = "session-v2/sessions/getInputReceipt";
const projectsMethod = "session-v2/projects/list";
const inputFields = new Set(["task", "displayText", "modelTraceSource", "uploadIds"]);

export function isHubSessionMethod(method: unknown): method is string {
  return isSessionMethod(method);
}

export interface HubSessionConnection {
  version?: SupportedSessionVersion;
  negotiation?: SessionNegotiation;
  directory?: ReturnType<ReturnType<typeof hubDirectory>>;
}

function nativeInput(input: SessionInput["input"]) {
  const { action, bot, ...fields } = input;
  const selection = bot === undefined ? undefined : botInput.safeParse(bot);
  if (selection && (!selection.success || action !== undefined || fields.modelTraceSource !== undefined)) return;
  const goal = action === undefined ? undefined : sessionGoalAction.safeParse(action);
  if (goal && !goal.success) return;
  const { task, displayText, modelTraceSource, uploadIds } = fields;
  const optionalText = (value: unknown, max: number) =>
    value === undefined || (typeof value === "string" && value.length <= max);
  if (
    Object.keys(fields).some((key) => !inputFields.has(key)) ||
    typeof task !== "string" ||
    task.length > 1024 * 1024 ||
    !optionalText(displayText, 1024 * 1024) ||
    !optionalText(modelTraceSource, 512) ||
    (uploadIds !== undefined &&
      (!Array.isArray(uploadIds) ||
        uploadIds.length > 16 ||
        uploadIds.some((id) => typeof id !== "string" || id.length > 128))) ||
    (!task.trim() && (!Array.isArray(uploadIds) || uploadIds.length === 0))
  )
    return;
  return { fields, goal: goal?.data, bot: selection?.data };
}

const error = (code: number, message: string, data?: { delivery: "not_sent" }) => ({
  error: { code, message, ...(data && { data }) },
});
const invalid = () => error(-32602, "Invalid Hub session request");
const denied = () => error(sessionAccessRevoked, "Session is unavailable in this Hub workspace");
const conflict = () =>
  error(sessionInputConflict, "Input identifiers conflict with a previous submission");
const unknown = (key: SessionInputKey): SessionInputReceipt => ({ ...key, status: "unknown" });

/** Why this runtime cannot host a standalone Hub, or undefined when it can.
 * Web input and receipts are durable SQLite records; there is no fallback that
 * could send without them, so the Hub refuses to start instead of degrading. */
export function hubSqliteUnavailable(
  driver: typeof sqliteDriver = sqliteDriver,
): string | undefined {
  if (driver()) return;
  const runtime = process.versions.bun
    ? `Bun ${process.versions.bun}`
    : `Node.js ${process.version}`;
  const disabled = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)].includes(
    "--no-experimental-sqlite",
  );
  return (
    `CodeShell Hub requires SQLite for Web session input and receipts, but ${runtime} has no ` +
    "usable SQLite driver" +
    (disabled ? " (disabled by --no-experimental-sqlite)" : "") +
    ". " +
    "Start the Hub with Node.js 22.13+ or 23.4+ (built-in node:sqlite" +
    (disabled ? "; remove --no-experimental-sqlite" : "") +
    ") or with Bun."
  );
}

export function createHubSessionInput(
  dataDir: string,
  workspaceCwd: string,
  projectId: string,
  sessions: SessionManager,
  driver: typeof sqliteDriver = sqliteDriver,
  getSessionIndex?: () => Pick<SessionIndex, "readHistory" | "projectDirectory"> &
    Partial<Pick<SessionIndex, "changed">>,
  settingDefaults = () => hubSettingDefaults(workspaceCwd),
) {
  const directoryPath = join(dataDir, "session-v2");
  const unavailable = hubSqliteUnavailable(driver);
  if (unavailable) throw new Error(unavailable);
  const {identity,rootId,current,migrateRoot} = hubWorkspaceIdentity(dataDir,workspaceCwd,projectId,sessions);
  const workspaceContext = createWorkspaceContext({
    projectId,
    projectRevision: 1,
    sessionMainRootId: rootId,
    roots: [{ id: rootId, path: workspaceCwd, role: "primary" }],
  });
  const workspace = { rootId, identity, cwd: workspaceCwd };
  const rootIds = [rootId];
  const authorizedRoots = [workspace];
  const directory = new SessionV2Directory(directoryPath, sessions.getStorageDir());
  directory.directory.onReconcileRoot(migrateRoot);
  const { hostId } = directory;
  const history = getSessionIndex
    ? createHubSessionHistory({
        directory,
        projectId,
        rootId,
        workspaceCwd,
        sessionsRoot: sessions.getStorageDir(),
        current,
        getSessionIndex,
        quickGrant: (connection, user, id) => quick.grant(connection, user, id),
      })
    : undefined;
  const isFresh = (sessionId: string) =>
    !sessionId.startsWith("qchat-") && !sessions.exists(sessionId);
  const reserve = (key: SessionInputKey, principal: string, digest?: string, write = false, grant?: QuickChatGrant, fresh = write, dispatchToken?: string) =>
    directory.inputReservation(
      key,
      rootIds,
      principal,
      digest,
      write,
      fresh && !grant ? authorizedRoots[0] : undefined,
      authorizedRoots,
      grant ? undefined : { allowFresh: isFresh(key.sessionId) },
      grant, undefined, dispatchToken,
    );
  const receipt = (
    key: SessionInputKey,
    row: ReturnType<typeof reserve>,
  ): SessionInputReceipt | ReturnType<typeof denied> => {
    if (!row) return denied();
    if (row.kind === "conflict") return conflict();
    if (row.kind === "missing") return { ...key, status: "missing" };
    if (row.kind === "existing" && row.rejection)
      return { ...key, status: "rejected", message: row.rejection };
    const turnId =
      (row.kind === "existing" && row.turnId) ||
      directory.confirmInputFromTranscript(
        { ...key, ...("carrier" in row && row.carrier) },
        row.token,
        workspaceCwd,
      );
    return turnId ? { ...key, status: "accepted", turnId } : unknown(key);
  };

  const writer = (username: string) => ({
    principal: `hub:${username}`,
    rootIds,
    cwd: workspaceCwd,
  });
  const recover = (sessionId: string, principal?: string) =>
    directory.recoverHubInput({ projectId, sessionId }, workspace, principal);
  // The Hub decides each turn's permission and model; the browser sends neither.
  const runSettings = hubRunSettings(
    (sessionId) => directory.sessionRecord({ hostId, sessionId }, rootIds, workspaceCwd),
    isFresh,
    settingDefaults,
  );
  const observeFirstInput = (sessionId: string) => {
    if (current() && !directory.registeredProject(sessionId)) recover(sessionId);
  };
  const teams = new TeamWorkOrders({
    run(command) {
      if ((command.kind === "decide" || command.kind === "wake") && !current()) return;
      const { answer, changed } = directory.workOrders.apply(command);
      void connectDirectory?.follow(changed).catch(() => {});
      return answer;
    },
    register: observeFirstInput,
  });
  const quick = hubQuickChats({ sessions, directory, projectId, workspace, current, runSettings });
  type Idle = (sessionId: string) => Promise<boolean>;
  let bindIdle!: (idle: Idle) => void;
  const idle = new Promise<Idle>((resolve) => (bindIdle = resolve));
  const connectDirectory =
    getSessionIndex &&
    hubDirectory({
      directory,
      projectId,
      rootId,
      workspaceCwd,
      current,
      index: getSessionIndex,
      defaults: settingDefaults,
      authorize: history?.authorize,
      idle: async (sessionId) => (await idle)(sessionId),
    });
  return {
    current,
    history,
    quick,
    deleteSession: directory.deleteSession.bind(directory),
    resumeDeletion: (id: string) => current() && directory.resumeDeletion(id),
    connectDirectory,
    /** How to tell that nothing runs a Session, once everything that could run one exists. */
    bindIdle,
    directoryChanged(ids: string[]) {
      void connectDirectory?.refresh(ids).catch(() => {});
    },
    /** A Stop for this Session: its waiting messages stay until someone resumes them. */
    holdQueue: async (sessionId: string) => connectDirectory?.holdQueue(sessionId),
    archiveState: (sessionId: string) => directory.archiveState(sessionId),
    archive(sessionId: string, archived: boolean) {
      if (!current()) throw Error("Workspace changed");
      const project = directory.registeredProject(sessionId);
      if (!project) return false;
      if (
        project !== projectId ||
        !directory.historyIdentity({ hostId, projectId, sessionId }, rootIds, workspaceCwd)
      )
        throw Error("Session access denied");
      return directory.archiveRegistered(sessionId, archived);
    },
    registerMember(message: unknown) {
      if (!message || typeof message !== "object" || !current()) return false;
      const event = message as Record<string, unknown>;
      const { sessionId, proofId, createdAt } = event;
      if (typeof sessionId !== "string" || !/^s-bot-[a-f0-9-]{36}$/.test(sessionId) ||
          typeof proofId !== "string" || !proofId || typeof createdAt !== "number" ||
          event.projectId !== projectId || event.rootId !== rootId || event.cwd !== workspaceCwd)
        return false;
      try {
        const grant = directory.directory.issuedBotMember(projectId, rootId, sessionId);
        const state = sessions.readSessionState(sessionId);
        const proof = state?.sessionV2Creation;
        if (!grant || grant.teamId !== event.teamId || !state || state.ephemeral ||
            state.sessionMessageTeamId !== grant.teamId || state.workspaceProfile !== grant.profile ||
            !proof || proof.id !== proofId || proof.origin !== "hub" || !current()) return false;
        const binding = teamCreationModel(event);
        if (!binding) return false;
        const answer = directory.commitCreation({
          ...binding,
          sessionId, proofId, createdAt, incarnation: proof.coverage,
          projectId, rootId, cwd: workspaceCwd, source: { origin: "hub", runtime: "native" },
        });
        if (answer !== "created") return false;
        void connectDirectory?.refresh([sessionId]).catch(() => {});
        return true;
      } catch {
        return false;
      }
    },
    hostRun(
      sessionId: string,
      hostMode?: import("@cjhyy/code-shell-core").PermissionMode,
      continues?: true,
    ) {
      const denied = () => {
        throw Error("This Session is archived or unavailable in the Hub");
      };
      const prepare = () => {
        if (!current()) return denied();
        if (!sessions.exists(sessionId)) {
          const grant = continues && hostMode &&
            directory.directory.issuedBotMember(projectId, rootId, sessionId);
          if (!grant || !/^s-bot-[a-f0-9-]{36}$/.test(sessionId) ||
              !directory.historyIdentity({ hostId, projectId, sessionId: grant.leader }, rootIds, workspaceCwd))
            return denied();
          const settings = runSettings(sessionId, 3, hostMode, continues);
          if (!settings.admission?.creating) return denied();
          return { settings, startedAt: grant.teamId };
        }
        const state = sessions.readSessionState(sessionId);
        const archive = directory.archiveState(sessionId);
        if (
          !state ||
          state.outputRecoveryIncomplete ||
          (archive.registered ? archive.archivedAt : state.archivedAt) !== undefined ||
          realpathSync(state.cwd) !== realpathSync(workspaceCwd) ||
          (directory.ownsSession(sessionId) && recover(sessionId) !== "registered")
        )
          return denied();
        const settings = runSettings(sessionId, 3, hostMode, continues);
        if (!settings.admission) throw Error(settings.rejection);
        return { settings, startedAt: state.startedAt };
      };
      const first = prepare();
      return {
        admission: first.settings.admission!,
        assertCurrent() {
          const now = prepare();
          if (
            first.startedAt !== now.startedAt ||
            first.settings.revision !== now.settings.revision
          )
            denied();
        },
      };
    },
    ownsSession: (id: string) => directory.ownsSession(id),
    observeFirstInput,
    teams,
    close() {
      // Its storage is synchronous: what the worker still has out is recorded first.
      void teams.close();
      directory.close();
    },
    /** Trusted Host commands. Sockets enter through connectDirectory. */
    settings: {
      record: (sessionId: string) =>
        current() ? directory.sessionRecord({ hostId, sessionId }, rootIds, workspaceCwd) : null,
      update: (
        username: string,
        key: { sessionId: string; operationId: string },
        patch: SessionSettingsPatch,
      ) =>
        current() ? directory.updateSettings({ hostId, ...key }, patch, writer(username)) : null,
      updateMeta: (
        username: string,
        key: { sessionId: string; operationId: string },
        patch: SessionMetaPatch,
      ) => (current() ? directory.updateMeta({ hostId, ...key }, patch, writer(username)) : null),
    },
    handle(
      method: string | undefined,
      params: unknown,
      username: string,
      connection: HubSessionConnection = {},
      dispatchToken?: string,
    ) {
      if (!isHubSessionMethod(method)) return;
      if (!current()) return denied();
      if (method === "initialize") {
        const parsed = sessionV3.initialize.params.safeParse(params);
        if (!parsed.success) return invalid();
        const version = negotiateSessionVersion(parsed.data.sessionVersions);
        if (!version)
          return error(sessionUpgradeRequired, "Hub and Web require a compatible session protocol");
        const { inputReceipts, ordinaryInput } = parsed.data;
        const result = sessionHostInitialize(
          version,
          hostId,
          { inputReceipts, ordinaryInput: inputReceipts && ordinaryInput },
          connection.directory?.open ? history?.allMethods : history?.methods,
          connection.directory && { push: true },
          !!connection.directory?.sessions,
        );
        if (history) {
          const negotiation = (connection.negotiation ??= new SessionNegotiation());
          negotiation.begin(parsed.data)(result, hostId);
        }
        connection.directory?.sessions?.close();
        connection.version = version;
        return { result };
      }
      if (!connection.version) return error(-32600, "Initialize the session protocol first");
      const version = connection.version;
      if (!sessionHostMethodAvailable(method, version))
        return error(-32601, "Session method is not available in Hub");
      if (method === "session-v2/sessions/runtimeCapabilities") {
        const parsed = sessionV3[method].params.safeParse(params);
        if (!parsed.success) return invalid();
        const { hostId: owner, target, model } = parsed.data;
        if (owner !== hostId || ("projectId" in target ? target.projectId !== projectId
          : !("sessionId" in target) || isHostQuickChatId(target.sessionId) ||
            !directory.historyIdentity({ hostId, projectId, sessionId: target.sessionId }, rootIds, workspaceCwd)))
          return denied();
        // Hub runs with workspace settings. No browser-selected runtime or
        // direct worker steering, even if the underlying worker can do it.
        return { result: { hostId, capabilities: model === null ? {
          ...nativeSessionCapabilities(), append: false, effort: false,
          quickChat: quick.authorized(connection, username),
        } : null } };
      }
      if (method === "session-v2/sessions/control") {
        const parsed = sessionV3[method].params.safeParse(params);
        if (!parsed.success) return invalid();
        const { hostId: owner, sessionId, action } = parsed.data;
        if (owner !== hostId || isHostQuickChatId(sessionId)) return denied();
        if (action.kind !== "stop" || action.keepGoal) return { result: { kind: "unsupported" as const } };
        // The worker policy below the route verifies membership including
        // running drafts without a durable row. Never allow arbitrary RPCs.
        return { cancel: { sessionId, ...(action.expectedRunId && { expectedRunId: action.expectedRunId }) } };
      }
      if (method === "session-v2/sessions/inputCapabilities") {
        const request = sessionV3[method].params.safeParse(params);
        if (!request.success) return invalid();
        if (request.data.hostId !== hostId) return denied();
        return { result: { hostId, drafts: false, goals: true, quickChat: quick.authorized(connection, username) } };
      }
      if (method === projectsMethod) {
        const parsed = sessionV3[projectsMethod].params.safeParse(params);
        if (!parsed.success) return invalid();
        if (parsed.data.hostId !== hostId) return denied();
        return { result: { hostId, projects: [{ projectId, name: "Hub" }] } };
      }
      const principal = `hub:${username}`;
      if (method === receiptMethod) {
        const parsed = sessionV3[receiptMethod].params.safeParse(params);
        if (!parsed.success) return invalid();
        const { inputDigest, ...key } = parsed.data;
        if (key.hostId !== hostId || key.projectId !== projectId) return denied();
        const grant = quick.grant(connection, username, key.sessionId);
        if (isHostQuickChatId(key.sessionId) && !grant) return denied();
        const result = receipt(key, reserve(key, principal, inputDigest, false, grant));
        return "error" in result ? result : { result };
      }
      if (method !== submitMethod) return error(-32601, "Session method is not available in Hub");
      const parsed = sessionV3[submitMethod].params.safeParse(params);
      if (!parsed.success || !["work", "session", "native"].includes(parsed.data.channel)) return invalid();
      const { input, channel, ...key } = parsed.data;
      const side = channel === "session" ? sessionQuickChatInput.parse(input) : undefined;
      if (side?.attachments !== undefined || side?.displayText !== undefined) return invalid();
      const grant = side && quick.grant(connection, username, key.sessionId);
      if (side ? !grant || grant.ref !== side.target.ref : isHostQuickChatId(key.sessionId))
        return denied();
      const command = nativeInput(side ? { task: side.text } : input);
      if (!command || (command.bot && (channel !== "work" || !!grant))) return invalid();
      if (key.hostId !== hostId || key.projectId !== projectId) return denied();
      const digest = createHash("sha256")
        .update(encodeSessionInputIntent({ input, channel }))
        .digest("hex");
      const heldInput = (write = false, fresh = write) => {
        if (grant && quick.grant(connection, username, key.sessionId)?.ref !== grant.ref) return null;
        return reserve(key, principal, digest, write, grant, fresh, dispatchToken);
      };
      let row: ReturnType<typeof heldInput>;
      try {
        row = heldInput(true);
      } catch (cause) {
        // Only a read that finds no record proves that nothing was registered.
        if (heldInput(false, true)?.kind !== "missing") throw cause;
        return error(-32000, "Hub 无法登记这条消息，消息没有发送。", { delivery: "not_sent" });
      }
      if (row?.kind !== "reserved") {
        const result = receipt(key, row);
        return "error" in result ? result : { result: { receipt: result } };
      }
      const { token } = row;
      const prepare = () => runSettings(grant?.access.sessionId ?? key.sessionId, 3);
      const goal = command.goal;
      const refuse = (message: string) => {
        directory.rejectInput(key, token, message);
        return { result: { receipt: { ...key, status: "rejected" as const, message } } };
      };
      let bot: BotRunFields | undefined;
      const scope = { projectId, sessionId: key.sessionId };
      const group = () => {
        const view = directory.directory.run({ kind: "botGroup", ...scope });
        if (view.kind !== "botGroup" || !view.lead || !view.conversation ||
            ![view.lead, ...(view.registered ?? [])].every((peer) =>
              peer.rootId === rootId && peer.projectId === projectId &&
              directory.historyIdentity({ hostId, projectId, sessionId: peer.sessionId }, rootIds, workspaceCwd)))
          throw new BotSelectionError("群成员或项目授权已变化，请刷新后再发送。");
        return view.conversation;
      };
      const botTurn = (creating: boolean) => prepareBotTurn({
        ...scope, creating, workspaceRoot: workspaceCwd,
        choice: command.bot, text: String(command.fields.displayText ?? command.fields.task),
      }, creating ? undefined : group());
      let settings: ReturnType<typeof prepare>;
      try {
        settings = prepare();
        const invalidGoal = settings.admission?.creating && goal &&
          (goal.kind !== "startGoal" || goal.expected !== null);
        if (invalidGoal || !settings.admission)
          return refuse(invalidGoal ? "新会话不能继续或替换已有目标。" : settings.rejection ?? "会话草稿已失效。");
        if (command.bot) bot = botTurn(!!settings.admission.creating);
        if (settings.admission.creating &&
            !directory.stageDraftSettings(key.sessionId, token, {
              ...settings.admission.initial,
              ...(bot?.model && { model:bot.model }),
              ...(bot?.effort && { effort:bot.effort }),
            })) return refuse("会话草稿已失效。");
      } catch (error) {
        if (error instanceof BotSelectionError) return refuse(error.message);
        // Registered but never handed to a worker: record that, or it stays unconfirmed.
        return refuse("无法准备这次发送，消息没有发送，请重试。");
      }
      return {
        run: {
          params: {
            ...command.fields,
            ...settings.params,
            sessionId: key.sessionId,
            clientMessageId: key.inputId,
          },
          workerParams: {
            ...bot,
            workspaceContext,
            ...(grant
              ? { requireExisting: true, requireUnarchived: true, behaviorMode: "quickChatRestricted" }
              : { captureSessionV2Creation: true }),
            sessionInputToken: token,
            ...(goal && goalRunFields(goal)),
          },
          // Upload preparation and authentication both yield. Check the original
          // reservation, disk binding and settings together before taking ownership.
          checkDispatch(): string | undefined {
            if (!current()) return "工作区授权已改变。";
            const held = heldInput();
            if (held?.kind !== "existing" || held.token !== token || held.rejection || held.turnId)
              return "会话输入已失效。";
            if (command.bot?.kind === "reply") {
              try {
                if (JSON.stringify(botTurn(false)) !== JSON.stringify(bot)) return "群成员已变化，请重新发送。";
              } catch {
                return "群成员已变化，请重新发送。";
              }
            }
            const now = prepare();
            if (now.revision !== settings.revision || !current())
              return now.rejection ?? "会话设置或身份已改变，请重新发送。";
          },
          token,
          /** Records a refusal, if there is one, and reads what the input became. */
          finish(rejection?: string): { receipt: SessionInputReceipt } {
            if (rejection) directory.rejectInput(key, token, rejection.slice(0, 1024));
            const result = receipt(key, heldInput());
            return { receipt: "error" in result ? unknown(key) : result };
          },
        },
      };
    },
  };
}

/** The new Session's user bubble may precede the state lock and the journal itself.
 * Join only the first two durable frames, pinned to the start already received on stdio. */
export function firstJournaledInput(
  root: string,
  sessionId: string,
  startCursor: string,
  runId: unknown,
  input: Record<string, unknown>,
) {
  if (typeof runId !== "string") return;
  const page = readOutputJournal(root, sessionId, { through: startCursor, maxFrames: 2 });
  const [anchor, start] = page.frames;
  if (
    page.status !== "ok" ||
    !page.complete ||
    start?.cursor !== startCursor ||
    start.event?.type !== "session_started" ||
    start.event.sessionId !== sessionId ||
    start.runId !== runId ||
    anchor?.runId !== runId ||
    anchor.event?.type !== "session_user_message" ||
    anchor.event.clientMessageId !== input.clientMessageId
  )
    return;
  return { ...input, ...anchor.event, outputCursor: anchor.cursor };
}
