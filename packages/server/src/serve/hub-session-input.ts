import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SessionManager } from "@cjhyy/code-shell-core";
import { createWorkspaceContext } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import {
  encodeSessionInputIntent,
  isSessionMethod,
  negotiateSessionVersion,
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionHostInitialize,
  sessionHostMethodAvailable,
  sessionInputConflict,
  SessionNegotiation,
  sessionUpgradeRequired,
  sessionV2,
  sessionVersion,
  type SessionInput,
  type SessionInputKey,
  type SessionInputReceipt,
  type SessionMetaPatch,
  type SessionSettingsPatch,
  type SupportedSessionVersion,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import type { SessionIndex } from "../session-index.js";
import { createHubSessionHistory } from "./hub-session-history.js";
import { hubDirectory } from "./hub-session-directory.js";
import { hubRunSettings, hubSettingDefaults } from "./hub-run-settings.js";

const submitMethod = "session-v2/sessions/submitInput";
const receiptMethod = "session-v2/sessions/getInputReceipt";
const projectsMethod = "session-v2/projects/list";
const resolveMethod = "session-v2/resolve";
const listMethod = "session-v2/sessions/list";
const outputMethod = "session-v2/sessions/readOutput";
const itemMethod = "session-v2/sessions/readItem";
const inputFields = new Set(["task", "displayText", "modelTraceSource", "uploadIds"]);

export function isHubSessionMethod(method: unknown): method is string {
  return isSessionMethod(method);
}

export interface HubSessionConnection {
  /** Legacy tabs can send v2 requests without a hello. A failed first hello grants nothing. */
  version?: SupportedSessionVersion | null;
  negotiation?: SessionNegotiation;
  directory?: ReturnType<ReturnType<typeof hubDirectory>>;
}

function nativeInput(input: SessionInput["input"]) {
  const { task, displayText, modelTraceSource, uploadIds } = input;
  const optionalText = (value: unknown, max: number) =>
    value === undefined || (typeof value === "string" && value.length <= max);
  if (
    Object.keys(input).some((key) => !inputFields.has(key)) ||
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
  return input;
}

const error = (code: number, message: string) => ({ error: { code, message } });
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
    ") or with Bun. " +
    "Other code-shell-serve modes and packages keep their Node.js 20.10+ support."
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
  const workspaceIdentity = () => {
    const path = realpathSync(workspaceCwd);
    const stat = statSync(path, { bigint: true });
    if (!stat.isDirectory()) throw new Error("Hub workspace is unavailable");
    return JSON.stringify([path, String(stat.dev), String(stat.ino)]);
  };
  const identity = workspaceIdentity();
  const rootId = createHash("sha256").update(identity).digest("hex");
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
  const { hostId } = directory;
  const current = () => {
    try {
      return workspaceIdentity() === identity;
    } catch {
      return false;
    }
  };
  const history = getSessionIndex
    ? createHubSessionHistory({
        directory,
        projectId,
        rootId,
        workspaceCwd,
        sessionsRoot: sessions.getStorageDir(),
        current,
        getSessionIndex,
      })
    : undefined;
  const fresh = (sessionId: string) =>
    !sessionId.startsWith("qchat-") && !sessions.exists(sessionId);
  const reserve = (key: SessionInputKey, principal: string, digest?: string, write = false) =>
    directory.inputReservation(
      key,
      rootIds,
      principal,
      digest,
      write,
      write ? authorizedRoots[0] : undefined,
      authorizedRoots,
      { allowFresh: fresh(key.sessionId) },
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
      directory.confirmInputFromTranscript(key, row.token, workspaceCwd);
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
    fresh,
    settingDefaults,
  );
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
    });
  return {
    current,
    history,
    connectDirectory,
    directoryChanged(ids: string[]) {
      void connectDirectory?.refresh(ids).catch(() => {});
    },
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
    hostRun(sessionId: string, hostMode: import("@cjhyy/code-shell-core").PermissionMode) {
      const denied = () => {
        throw Error("Hub automation Session is unavailable");
      };
      const prepare = () => {
        if (!current() || !sessions.exists(sessionId)) return denied();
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
        const settings = runSettings(sessionId, 3, hostMode);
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
    observeFirstInput(sessionId: string) {
      if (current() && !directory.registeredProject(sessionId)) recover(sessionId);
    },
    close: () => directory.close(),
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
    ) {
      if (!isHubSessionMethod(method)) return;
      if (method === "initialize") connection.version ??= null;
      if (!current()) return denied();
      if (method === "initialize") {
        const parsed = sessionV2.initialize.params.safeParse(params);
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
        if (version !== 3) connection.directory?.close();
        connection.version = version;
        return { result };
      }
      if (connection.version === null)
        return error(-32600, "Initialize the session protocol first");
      const version = connection.version ?? sessionVersion;
      if (!sessionHostMethodAvailable(method, version))
        return error(-32601, "Session method is not available in Hub");
      if (method === projectsMethod) {
        const parsed = sessionV2[projectsMethod].params.safeParse(params);
        if (!parsed.success) return invalid();
        if (parsed.data.hostId !== hostId) return denied();
        return { result: { hostId, projects: [{ projectId, name: "Hub" }] } };
      }
      const principal = `hub:${username}`;
      if (method === listMethod) {
        const parsed = sessionV2[listMethod].params.safeParse(params);
        if (!parsed.success) return invalid();
        if (parsed.data.hostId !== hostId || parsed.data.projectId !== projectId) return denied();
        const result = directory.list(parsed.data, {
          rootIds,
          scope: JSON.stringify([principal, identity]),
          cwd: workspaceCwd,
        });
        return result
          ? { result }
          : error(sessionDirectoryChanged, "Hub session directory changed");
      }
      if (method === outputMethod || method === itemMethod) {
        const parsed =
          sessionV2[method === itemMethod ? itemMethod : outputMethod].params.safeParse(params);
        if (!parsed.success) return invalid();
        if (parsed.data.hostId !== hostId || parsed.data.projectId !== projectId) return denied();
        if (!directory.registeredProject(parsed.data.sessionId))
          recover(parsed.data.sessionId, principal);
        const result =
          "itemId" in parsed.data
            ? directory.item(parsed.data, rootIds, workspaceCwd)
            : directory.output(parsed.data, rootIds, workspaceCwd);
        return result && current() ? { result } : denied();
      }
      if (method === resolveMethod) {
        const parsed = sessionV2[resolveMethod].params.safeParse(params);
        if (!parsed.success) return invalid();
        if (parsed.data.hostId !== hostId) return denied();
        const { sessionId, allowFresh } = parsed.data;
        if (
          !allowFresh &&
          directory.canRead({ hostId, projectId, sessionId }, rootIds, workspaceCwd)
        )
          return { result: { kind: "v2", projectId } };
        const state = recover(sessionId, principal);
        if (state === "registered") return { result: { kind: "v2", projectId } };
        if (state === "denied") return denied();
        if (state === "pending") return error(-32009, "首次消息的送达结果待核对，请稍后重试。");
        return {
          result:
            allowFresh && fresh(sessionId) ? { kind: "fresh", projectId } : { kind: "legacy" },
        };
      }
      if (method === receiptMethod) {
        const parsed = sessionV2[receiptMethod].params.safeParse(params);
        if (!parsed.success) return invalid();
        const { inputDigest, ...key } = parsed.data;
        if (key.hostId !== hostId || key.projectId !== projectId) return denied();
        const result = receipt(key, reserve(key, principal, inputDigest));
        return "error" in result ? result : { result };
      }
      if (method !== submitMethod) return error(-32601, "Session method is not available in Hub");
      const parsed = sessionV2[submitMethod].params.safeParse(params);
      if (!parsed.success || parsed.data.channel !== "native") return invalid();
      const { input, channel, ...key } = parsed.data;
      const command = nativeInput(input);
      if (!command) return invalid();
      if (key.hostId !== hostId || key.projectId !== projectId) return denied();
      const digest = createHash("sha256")
        .update(encodeSessionInputIntent({ input, channel }))
        .digest("hex");
      const row = reserve(key, principal, digest, true);
      if (row?.kind !== "reserved") {
        const result = receipt(key, row);
        return "error" in result ? result : { result: { receipt: result } };
      }
      const { token } = row;
      const prepare = () => runSettings(key.sessionId, connection.version === 3 ? 3 : 2);
      const settings = prepare();
      if (
        !settings.admission ||
        (settings.admission.creating &&
          !directory.stageDraftSettings(key.sessionId, token, settings.admission.initial ?? {}))
      ) {
        const message = settings.rejection ?? "会话草稿已失效。";
        directory.rejectInput(key, token, message);
        return { result: { receipt: { ...key, status: "rejected", message } } };
      }
      return {
        run: {
          params: {
            ...command,
            ...settings.params,
            sessionId: key.sessionId,
            clientMessageId: key.inputId,
          },
          workerParams: {
            workspaceContext,
            captureSessionV2Creation: true,
            sessionInputToken: token,
          },
          // Upload preparation and authentication both yield. Check the original
          // reservation, disk binding and settings together before taking ownership.
          checkDispatch(): string | undefined {
            if (!current()) return "工作区授权已改变。";
            const held = reserve(key, principal, digest);
            if (held?.kind !== "existing" || held.token !== token || held.rejection || held.turnId)
              return "会话输入已失效。";
            const now = prepare();
            if (now.revision !== settings.revision || !current())
              return now.rejection ?? "会话设置或身份已改变，请重新发送。";
          },
          finish(rejection?: string) {
            if (rejection) directory.rejectInput(key, token, rejection);
            return {
              receipt: rejection
                ? { ...key, status: "rejected", message: rejection.slice(0, 1024) }
                : unknown(key),
            };
          },
        },
      };
    },
  };
}
