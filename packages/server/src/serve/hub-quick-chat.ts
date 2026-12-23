import { randomUUID } from "node:crypto";
import type { SessionManager } from "@cjhyy/code-shell-core";
import { sessionAccessRevoked, sessionOperationUnsupported, sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import {
  DirectoryError,
  isHostQuickChatId,
  nativeQuickChatStopResult,
  QuickChatService,
  quickChatSnapshots,
  type QuickChatGrant,
  type SessionV2Directory,
} from "@cjhyy/code-shell-host/session-v2";
import type { WorkerBridgeCore } from "../worker-bridge-core.js";
import { deleteSessionDir } from "../sessions-service.js";
import type { HubInputDispatcher } from "./hub-input-dispatch.js";
import type { HubSessionConnection } from "./hub-session-input.js";
import type { hubRunSettings } from "./hub-run-settings.js";

const open = "session-v2/sessions/openQuickChat";
const close = "session-v2/sessions/closeQuickChat";
const stop = "session-v2/sessions/stop";
const denied = () => new DirectoryError(sessionAccessRevoked, "快聊访问已失效");
const invalid = () => new DirectoryError(-32602, "快聊参数无效");

type Worker = {
  bridge: Pick<WorkerBridgeCore, "hasLiveWorker" | "request">;
  dispatcher: HubInputDispatcher;
  purge(id: string): Promise<void>;
  revoke(id: string): void;
};

type Options = {
  sessions: SessionManager;
  directory: SessionV2Directory;
  projectId: string;
  workspace: { rootId: string; identity: string; cwd: string };
  current(): boolean;
  runSettings: ReturnType<typeof hubRunSettings>;
};

/** The Hub has a single native executor. Only this adapter interprets its
 * binding. Settings come from the parent on each dispatch, never from catalog rows. */
export function hubQuickChats(options: Options) {
  const { sessions, directory, projectId, workspace, current, runSettings } = options;
  const root = sessions.getStorageDir();
  const { hostId } = directory;
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const snapshot = new URL(`./hub-quick-chat-snapshot-worker${ext}`, import.meta.url);
  let worker: Worker | undefined;
  function active() {
    if (!worker || !current()) throw denied();
    return worker;
  }

  async function command(
    method: "agent/cancel" | "agent/closeSession",
    sessionId: string,
    expectedRunId?: string,
  ) {
    const { bridge, dispatcher } = active();
    if (!bridge.hasLiveWorker()) return { stopped: false };
    const params = { sessionId, ...(expectedRunId && { expectedRunId }) };
    const settle = method === "agent/cancel" ? dispatcher.beginStop(params) : undefined;
    let result: { ok?: boolean; stopped?: boolean } | undefined;
    try {
      const reply = await bridge.request(method, params, {
        id: "hub-quick-chat-" + randomUUID(),
        timeoutMs: 30_000,
        consume: true,
        settleOnExit: true,
        failFast: true,
        meta: { origin: "host", producer: "hub-quick-chat" },
      });
      if (method === "agent/cancel") result = nativeQuickChatStopResult(reply, expectedRunId);
      else if (reply.status === "result") result = reply.result as typeof result;
      if (result?.ok !== true) throw Error("Quick Chat command not confirmed");
      return { stopped: result.stopped === true };
    } finally {
      settle?.(result);
    }
  }

  async function dispose(id: string, runtime: Worker) {
    if (!current() || !isHostQuickChatId(id)) throw denied();
    await deleteSessionDir(id, root);
    await runtime.purge(id);
    directory.purgeQuickChats(id);
    runtime.revoke(id);
  }

  const service = new QuickChatService(directory.quickChats, {
    supports(parent, access) {
      active();
      if (
        parent.draft ||
        (parent.source.origin !== "unknown" && parent.source.runtime !== "native")
      )
        return false;
      return !!runSettings(access.sessionId, 3).admission;
    },
    create: quickChatSnapshots(snapshot, root, {
      async quickChatFork(sessionId, proofId) {
        active();
        const state = sessions.readSessionState(sessionId);
        const proof = state?.sessionV2Creation;
        if (
          !state?.ephemeral ||
          !proof ||
          proof.id !== proofId ||
          directory.commitCreation({
            sessionId,
            projectId,
            proofId,
            createdAt: state.startedAt,
            incarnation: proof.coverage,
            cwd: workspace.cwd,
            rootId: workspace.rootId,
            // Core's native fork emits this creation proof on both transports.
            source: { origin: "desktop", runtime: "native" },
          }) !== "created"
        )
          throw denied();
      },
    }),
    async stop(id) {
      await command("agent/cancel", id);
    },
    async dispose(id) {
      await command("agent/closeSession", id);
      await dispose(id, active());
    },
  });

  function authorized(connection: HubSessionConnection, username: string) {
    const socket = connection.directory?.quickChat;
    return (
      !!worker &&
      !!socket &&
      socket.login.username === username &&
      !socket.signal.aborted &&
      socket.login.isAuthorized() &&
      current() &&
      connection.version === 3 &&
      !!connection.negotiation?.readGrant("session-v2/sessions/open")
    );
  }

  function view(connection: HubSessionConnection, username: string, sessionId: string) {
    if (!authorized(connection, username)) return;
    const signal = connection.directory!.quickChat.signal;
    return service.viewFor(signal, "hub:" + username, sessionId);
  }

  function grant(
    connection: HubSessionConnection,
    username: string,
    sessionId: string,
  ): QuickChatGrant | undefined {
    if (!isHostQuickChatId(sessionId)) return;
    const found = view(connection, username, sessionId);
    if (!found) return;
    const { connection: _connection, ...access } = found.client;
    return { access, ref: found.ref };
  }

  return {
    grant,
    authorized,
    async start(runtime: Worker) {
      if (worker || !current()) throw denied();
      for (const id of directory.quickChats.retireWorkspace({ projectId, ...workspace }))
        await dispose(id, runtime);
      worker = runtime;
    },
    deleteParent: (id: string, remove: () => Promise<void>) => service.deleteParent(id, remove),
    /** Count preparation through handoff as an in-flight child operation.
     * Parent deletion waits for this interval, never for the model's response. */
    async dispatch(
      connection: HubSessionConnection,
      username: string,
      sessionId: string,
      run: () => Promise<void>,
    ) {
      const held = view(connection, username, sessionId);
      if (!held) throw denied();
      const result = await service.withView(held.client, held, "submit", async ({ signal }) => {
        if (signal.aborted || !authorized(connection, username)) throw denied();
        await run();
        return true;
      });
      if (result !== true)
        throw new DirectoryError(sessionOperationUnsupported, "快聊不支持当前的执行设置");
    },
    handles(method: string) {
      return method === open || method === close || method === stop;
    },
    async control(
      method: string,
      params: unknown,
      username: string,
      connection: HubSessionConnection,
    ) {
      if (!authorized(connection, username)) throw denied();
      const client = (address: { hostId: string; projectId: string; sessionId: string }) => {
        if (address.hostId !== hostId || address.projectId !== projectId) throw denied();
        return {
          hostId,
          projectId,
          sessionId: address.sessionId,
          ...workspace,
          principal: "hub:" + username,
          connection: connection.directory!.quickChat.signal,
        };
      };
      if (method === open) {
        const parsed = sessionV3[open].params.safeParse(params);
        if (!parsed.success || parsed.data.draftId !== undefined) throw invalid();
        const { ref, draftId: _draftId, ...parent } = parsed.data;
        const access = client(parent);
        const result = await service.open(access, ref);
        if (result.kind === "unsupported") return result;
        if (!authorized(connection, username)) {
          await service.close(access, result);
          throw denied();
        }
        return {
          ...parent,
          kind: "open",
          childSessionId: result.sessionId,
          ref: result.ref,
          viewId: result.viewId,
        };
      }
      if (method === close) {
        const parsed = sessionV3[close].params.safeParse(params);
        if (!parsed.success) throw invalid();
        const owner = client(parsed.data);
        const child = directory.quickChats.resolve(owner, parsed.data.ref);
        await service.close(owner, parsed.data);
        if (child && !view(connection, username, child.sessionId))
          connection.directory?.sessions?.revoke(child.sessionId);
        return { closed: true };
      }
      const parsed = sessionV3[stop].params.safeParse(params);
      if (!parsed.success || !parsed.data.target) throw invalid();
      const { target, expectedRunId, sessionId } = parsed.data;
      client(parsed.data);
      const held = view(connection, username, sessionId);
      if (!held || held.ref !== target.ref) throw denied();
      const result = await service.withView(held.client, held, "stop", async ({ signal }) => {
        if (signal.aborted || !authorized(connection, username)) throw denied();
        return command("agent/cancel", sessionId, expectedRunId);
      });
      if (!("stopped" in result) || !authorized(connection, username)) throw denied();
      return result;
    },
  };
}
