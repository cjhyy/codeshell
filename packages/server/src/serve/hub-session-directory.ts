import { realpathSync } from "node:fs";
import {
  sessionAccessRevoked,
  isSessionSubscriptionMethod,
  sessionV3,
  type SessionV3Result,
  sessionPayload,
} from "@cjhyy/code-shell-core/session-v2";
import {
  isHostQuickChatId,
  DirectoryError,
  directoryMethods,
  directoryModels,
  SessionDirectoryService,
  SessionDirectorySubscriptions,
  SessionLiveConnection,
  readSessionLive,
  type EndedShells,
  type SessionLiveSource,
  type DirectoryAuthority,
  type DirectoryCandidate,
  type DirectoryView,
  type SessionV2Directory,
  type SessionSettingDefaults,
} from "@cjhyy/code-shell-host/session-v2";
import type { SessionIndex } from "../session-index.js";
import type { HubHistoryLogin } from "./hub-session-history.js";
import type { HubSessionConnection } from "./hub-session-input.js";
import { SessionNoticeFlow } from "../session-notice-flow.js";
import { hostQueryError } from "./worker-request-policy.js";

type Options = {
  authorize?(
    address: { hostId: string; sessionId: string },
    login: HubHistoryLogin,
    connection: HubSessionConnection,
  ):
    | {
        context: {
          hostId: string;
          sessionId: string;
          access: string;
          expectedCoverageIdentity: string;
        };
        valid(): boolean;
      }
    | undefined;
  directory: SessionV2Directory;
  projectId: string;
  rootId: string;
  workspaceCwd: string;
  current(): boolean;
  defaults(): SessionSettingDefaults;
  index(): Pick<SessionIndex, "projectDirectory" | "readHistory"> &
    Partial<Pick<SessionIndex, "changed">>;
  /** Whether nothing in this Hub runs the Session. */
  idle?(sessionId: string): Promise<boolean>;
};
export type HubViewConnection = { login: HubHistoryLogin; signal: AbortSignal };
type Socket = {
  interrupt?: DirectoryAuthority["interrupt"];
  login: HubHistoryLogin;
  send(line: string, drained?: () => void): boolean;
  source?: SessionLiveSource;
  backlogged(): boolean;
  decisions?: import("@cjhyy/code-shell-host/session-v2").SessionLiveDecisions;
  /** Closes background commands whose owner died without recording their end. */
  endedShells?: Pick<EndedShells, "observe">;
  live(id: string): Pick<DirectoryView, "pendingQuestions" | "pendingApprovals" | "running">;
};
export function hubDirectory(options: Options) {
  const { directory, projectId, rootId, workspaceCwd } = options;
  const service = new SessionDirectoryService({
    hostId: async () => directory.hostId,
    project: async (id) => directory.registeredProject(id) ?? null,
    request: async (command) => directory.directory.run(command),
    repair: async (ids) => {
      await options.index().projectDirectory?.(ids);
    },
    changed: (id) => {
      void options
        .index()
        .changed?.(id)
        .catch(() => {});
    },
    idle: options.idle,
  });
  // The single startup pass that replaces list-time file proofs for this Hub.
  const reconciled = service.reconcile();
  void reconciled.catch(() => {});
  return Object.assign(connect, {
    // Readers that require completed legacy migration can wait for this pass.
    // The interactive directory still serves committed rows between batches.
    reconciled,
    /** After state.json commits: prove those Sessions so lists follow. */
    refresh: (ids: string[]) => service.refresh(ids),
    follow: service.follow.bind(service),
    onRestore: service.onRestore.bind(service),
    heads: () => service.dispatchHeads(),
    queue: async (
      head: import("@cjhyy/code-shell-host/session-v2").DispatchHead,
      assertCurrent: () => void,
      live: Socket["live"],
      action: import("@cjhyy/code-shell-core/session-v2").SessionV3Params<"session-v2/sessions/queue">["action"],
    ) => {
      const result = await service.read(
        directoryMethods.queue,
        {
          hostId: directory.hostId,
          sessionId: head.sessionId,
          action,
        },
        {
          ...directoryAuthority(head.principal, assertCurrent, live, head.dispatchId),
          hostClaim: true,
          verifyIdle: options.idle,
        },
      );
      return sessionV3[directoryMethods.queue].result.parse(result);
    },
    holdQueue: (sessionId: string) => service.decideQueue(sessionId, "hold"),
  });
  function directoryAuthority(
    principal: string,
    assertCurrent: () => void,
    live: Socket["live"],
    dispatchId?: string,
  ): DirectoryAuthority {
    let defaults: SessionSettingDefaults | undefined;
    const unavailable = new Map<string, string[]>();
    const canonicalPaths = new Map<string, string | undefined>();
    const canonical = (path: string) => {
      if (!canonicalPaths.has(path)) {
        let actual: string | undefined;
        try {
          actual = realpathSync(path);
        } catch {
          actual = undefined;
        }
        canonicalPaths.set(path, actual);
      }
      return canonicalPaths.get(path);
    };
    const present = (row: DirectoryCandidate, model?: string): DirectoryView => {
      defaults ??= options.defaults();
      const cacheKey = JSON.stringify([model, row.model]);
      const unavailableModels =
        unavailable.get(cacheKey) ??
        directoryModels(workspaceCwd, [
          model,
          row.model,
          defaults.user?.model,
          defaults.project?.model,
        ]);
      unavailable.set(cacheKey, unavailableModels);
      return { ...row, ...live(row.sessionId), defaults, unavailableModels };
    };
    return {
      principal,
      dispatchId,
      assertCurrent,
      async projects(id) {
        assertCurrent();
        defaults = undefined;
        unavailable.clear();
        canonicalPaths.clear();
        if (id !== undefined && id !== projectId)
          throw new DirectoryError(sessionAccessRevoked, "会话访问已失效");
        return { ids: [projectId], scope: JSON.stringify([principal, projectId, rootId]) };
      },
      async authorize(row, write, model) {
        if (write && isHostQuickChatId(row.sessionId)) return;
        if (row.projectId !== projectId || row.rootId !== rootId) return;
        try {
          const root = realpathSync(workspaceCwd);
          if (realpathSync(row.cwd) !== root || realpathSync(row.mainRoot) !== root) return;
        } catch {
          return;
        }
        return { view: present(row, model), assertCurrent };
      },
      async present(row) {
        // Committed facts only; the fixed workspace is this Hub's grant.
        const root = canonical(workspaceCwd);
        if (
          row.projectId !== projectId ||
          row.rootId !== rootId ||
          root === undefined ||
          canonical(row.cwd) !== root ||
          canonical(row.mainRoot) !== root
        )
          return;
        return present(row);
      },
      async release(row) {
        // Independent Hub accepts only its fixed main workspace.
        assertCurrent();
        if (live(row.sessionId).running) throw new DirectoryError(-32012, "会话仍在运行");
      },
    };
  }
  function connect(connection: HubSessionConnection, socket: Socket) {
    const lifetime = new AbortController();
    const quickChat: HubViewConnection = { login: socket.login, signal: lifetime.signal };
    const current = () => !!connection.version && options.current() && socket.login.isAuthorized();
    const principal = "hub:" + socket.login.username;
    function authority(method: string): DirectoryAuthority {
      const grant = connection.negotiation?.readGrant(method);
      const assertCurrent = () => {
        if (!grant || !current() || connection.negotiation?.readGrant(method) !== grant)
          throw new DirectoryError(sessionAccessRevoked, "会话访问已失效");
      };
      return {
        ...directoryAuthority(principal, assertCurrent, socket.live, socket.login.loginId),
        interrupt: socket.interrupt,
        connection: lifetime.signal,
      };
    }
    const flow = new SessionNoticeFlow({
      current,
      write: socket.send,
      backlogged: socket.backlogged,
      retire() {
        subscriptions.close();
        sessions?.close();
      },
    });
    const { decisions, source } = socket;
    const sub = "session-v2/sessions/subscribe";
    const sessions =
      source && decisions && options.authorize
        ? new SessionLiveConnection({
            hostId: directory.hostId,
            remote: true,
            source,
            current: () => current() && !!connection.negotiation?.readGrant(sub),
            send: (notice) =>
              flow.send({ ...notice, params: sessionPayload(connection.version, notice.params) }),
            resync: () => flow.resync(),
            read: async (params, refresh) => {
              const grant = options.authorize!(params, socket.login, connection);
              const assertCurrent = () => {
                if (!grant?.valid())
                  throw new DirectoryError(sessionAccessRevoked, "会话访问已失效");
              };
              assertCurrent();
              const batch = await readSessionLive(
                params,
                {
                  context: grant!.context,
                  decisions,
                  subagents: source.subagents,
                  service,
                  authority: authority(sub),
                  assertCurrent,
                  read: (command) => options.index().readHistory(command),
                },
                refresh,
              );
              socket.endedShells?.observe(params.sessionId, batch.state);
              return batch;
            },
          })
        : undefined;
    const subscriptions = new SessionDirectorySubscriptions({
      hostId: directory.hostId,
      current: () => current() && !!connection.negotiation?.readGrant(directoryMethods.subscribe),
      send: (notice) => flow.send(notice),
      snapshot: (project) => service.snapshot(authority(directoryMethods.subscribe), project),
    });
    return {
      quickChat,
      open: socket.decisions && {
        service,
        decisions: socket.decisions,
        subagents: source?.subagents,
        authority: () => authority("session-v2/sessions/open"),
      },
      sessions,
      close() {
        subscriptions.close();
        sessions?.close();
      },
      disconnect() {
        lifetime.abort();
        subscriptions.close();
        sessions?.close();
        flow.close();
      },
      handles(method: string) {
        return (
          !!connection.version &&
          (isSessionSubscriptionMethod(method) ||
            Object.values(directoryMethods).some((name) => name === method))
        );
      },
      async handle(method: string, id: string | number, params: unknown) {
        try {
          const grant = connection.negotiation?.readGrant(method);
          if (!grant) return socket.send(hostQueryError(id, -32601, "会话方法不可用"));
          if (isSessionSubscriptionMethod(method) && sessions) {
            const answer = await sessions.request(method, params);
            if ("error" in answer)
              return socket.send(hostQueryError(id, answer.error.code, answer.error.message));
            try {
              answer.assertCurrent();
              if (
                !current() ||
                !connection.negotiation?.acceptsResult(method, answer.result, grant)
              )
                throw new DirectoryError(sessionAccessRevoked, "会话访问已失效");
              const line = JSON.stringify({ jsonrpc: "2.0", id, result: answer.result });
              if (Buffer.byteLength(line) > 1024 * 1024) {
                answer.cancel();
                return socket.send(hostQueryError(null, -32600, "Invalid request"));
              }
              if (!socket.send(line)) {
                answer.cancel();
                return false;
              }
              answer.delivered();
              return true;
            } catch (error) {
              answer.cancel();
              throw error;
            }
          }
          const name = Object.values(directoryMethods).find((m) => m === method)!;
          const delivered =
            name === directoryMethods.list ? subscriptions.captureList() : undefined;
          const result =
            name === directoryMethods.subscribe || name === directoryMethods.unsubscribe
              ? await subscriptions.handle(name, params)
              : await service.read(name, params, authority(name));
          if (!current() || !connection.negotiation?.acceptsResult(name, result, grant))
            throw new DirectoryError(sessionAccessRevoked, "会话访问已失效");
          const sent = socket.send(
            JSON.stringify({ jsonrpc: "2.0", id, result: sessionV3[name].result.parse(result) }),
          );
          if (sent) delivered?.(result as SessionV3Result<typeof directoryMethods.list>);
          return sent;
        } catch (error) {
          return socket.send(
            error instanceof DirectoryError
              ? hostQueryError(id, error.code, error.message)
              : hostQueryError(id, -32603, "会话目录暂不可用"),
          );
        }
      },
    };
  }
}
