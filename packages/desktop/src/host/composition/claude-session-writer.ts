import type { ChildProcess } from "node:child_process";
import {
  startExternalRuntimeSession,
  UnknownExternalRuntimeDelivery,
  type ExternalRuntimeSession,
  type ExternalRuntimeSessionOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  assertRoomProcessAvailable,
  bindLiveRoomProcessClaim,
  roomProcessLauncher,
  RoomStateChangedError,
  RoomWriterOccupiedError,
  type RoomProcessLauncher,
} from "@cjhyy/code-shell-host/external-rooms";
import { assertExternalSessionIdle } from "../../main/cc-room/background-work-ipc.js";

const hostProcesses = {
  check: assertRoomProcessAvailable,
  launch: roomProcessLauncher,
  bind: bindLiveRoomProcessClaim,
  idle: assertExternalSessionIdle,
};

function nativeKey(id: string) {
  if (!id.trim() || id.length > 4096 || id.includes("\0"))
    throw new Error("Claude Code 返回了无效的原生会话标识。");
  return JSON.stringify(["claude-code", id]);
}

/** The room id is an additional scope. A Desktop business id is never a native id. */
export function claudeProcessOwner(
  directory: string,
  room?: { id: string; currentId(): string | undefined },
  overrides?: Partial<typeof hostProcesses>,
) {
  const ports = { ...hostProcesses, ...overrides };
  const keys = (id?: string) => {
    const stored = room?.currentId();
    if (stored && stored !== id) throw new RoomStateChangedError();
    const scopes = room ? ["room:" + room.id] : [];
    if (id !== undefined) {
      scopes.push(nativeKey(id));
      ports.idle(id, "claude-code");
    }
    return scopes;
  };
  const compete = <T>(acquire: () => T) => {
    try {
      return acquire();
    } catch (error) {
      if (!(error instanceof RoomWriterOccupiedError)) throw error;
      throw new RoomWriterOccupiedError(
        "该 Claude Code 会话已被桌面会话或房间占用。请等原进程退出后再手动发送。",
      );
    }
  };
  return {
    assertAvailable(id?: string) {
      const scopes = keys(id);
      compete(() => ports.check(directory, scopes));
    },
    spawn(...[command, args, options, id]: [...Parameters<RoomProcessLauncher>, string?]) {
      const scopes = keys(id);
      // A fresh ordinary turn needs a non-exclusive PID record (also for the Windows guard).
      return compete(() =>
        ports.launch(directory, scopes, undefined, !scopes.length)(command, args, options),
      );
    },
    confirm(child: ChildProcess, id: string) {
      keys(id);
      ports.bind(child, directory, nativeKey(id));
    },
  };
}

export type ClaudeProcessOwner = ReturnType<typeof claudeProcessOwner>;
type Start = typeof startExternalRuntimeSession;
interface Attempt {
  child?: ChildProcess;
  cancelled?: boolean;
  terminal?: boolean;
  errored?: boolean;
}

/** The built-in adapter starts one child per send. Only its own root init can
 * expose a new resume id. The process launcher owns release, even after stop. */
export async function startOwnedClaudeSession(
  options: ExternalRuntimeSessionOptions,
  start: Start,
  owner: ClaudeProcessOwner,
  onClose?: () => void,
) {
  let native = options.resumeRuntimeSessionId;
  let current: Attempt | undefined;
  let closed = false;
  let failure: UnknownExternalRuntimeDelivery | undefined;
  const session = await start({
    ...options,
    claudeSpawn(command, args, spawnOptions) {
      const turn = current;
      if (closed || !turn || turn.child || turn.cancelled || failure)
        throw new Error("Claude Code 本轮启动已失效。");
      if (session.runtimeSessionId !== native) throw new RoomStateChangedError();
      return (turn.child = owner.spawn(command, args, spawnOptions, native));
    },
  });
  if (session.runtimeSessionId !== native) {
    await session.close();
    options.onProviderDisconnect?.();
    throw new Error("Claude Code 未确认原房间会话或原生续接标识。");
  }

  // Inherit the live capability, continuation and model getters, never copy a snapshot.
  const guarded: ExternalRuntimeSession = Object.create(session, {
    runtimeSessionId: { get: () => native },
  });
  guarded.interrupt = () => {
    if (current) current.cancelled = true;
    return session.interrupt();
  };
  guarded.close = () => {
    closed = true;
    onClose?.();
    return session.close();
  };
  const assertReady = () => {
    if (failure) throw failure;
    if (closed || current) throw new Error("Claude Code 会话已关闭或仍在运行。");
    if (session.runtimeSessionId !== native) throw new RoomStateChangedError();
  };
  guarded.send = async (input, onEvent) => {
    assertReady();
    const turn: Attempt = {};
    current = turn;
    const sink = onEvent ?? options.hooks?.onEvent;
    const finish = () => {
      if (current === turn) current = undefined;
    };
    try {
      const result = await session.send(input, (event) => {
        if (current !== turn || turn.terminal || failure) return;
        const root = !("agentId" in event && event.agentId);
        if (root && event.type === "error") turn.errored = true;
        if (
          root &&
          (event.type === "session_started" ||
            (event.type === "stream_request_start" && session.runtimeSessionId !== undefined))
        ) {
          if (closed || turn.cancelled || turn.errored) return;
          try {
            // event.sessionId is the business id. Read the adapter's native confirmation.
            const id = session.runtimeSessionId;
            if (
              !turn.child ||
              !id ||
              (native && native !== id) ||
              (event.type === "session_started" && event.sessionId !== options.businessSessionId) ||
              session.continuation === "pending_provider_confirmation"
            )
              throw new RoomStateChangedError();
            // Resumed children already acquired this exact identity at launch.
            if (!native) {
              owner.confirm(turn.child, id);
              native = id;
            }
          } catch (error) {
            // The input may already have crossed stdin. Do not retry it or publish the id.
            failure = new UnknownExternalRuntimeDelivery(
              error instanceof Error ? error.message : "无法确认 Claude Code 会话占用。",
            );
            void session.interrupt().catch(() => {});
            // Both turn handlers report this failure from done, exactly once.
            return;
          }
        }
        if (root && event.type === "turn_complete") turn.terminal = true;
        return sink?.(event);
      });
      return {
        ...result,
        done: result.done.finally(() => {
          finish();
          if (failure) throw failure;
          // Preserve the original outcome, but never silently start a fresh thread
          // on a subsequent input after the first child failed to confirm its id.
          if (turn.child?.pid && !native)
            failure = new UnknownExternalRuntimeDelivery(
              "Claude Code 未确认原生会话，无法继续发送。",
            );
        }),
      };
    } catch (error) {
      finish();
      throw error;
    }
  };
  return {
    session: guarded,
    assertAvailable() {
      assertReady();
      owner.assertAvailable(native);
    },
  };
}

/** Keep a read-only preflight for warm turns, before the recorder accepts input.
 * Cold starts also check before creating the provider. Launch always competes again. */
export function desktopClaudeWriters(
  directory: string | undefined,
  start: Start = startExternalRuntimeSession,
  owner = directory ? claudeProcessOwner(directory) : undefined,
) {
  const sessions = new Map<string, Awaited<ReturnType<typeof startOwnedClaudeSession>>>();
  const startSession: Start = async (options) => {
    if (options.kind !== "claude-code" || options.admission) return start(options);
    if (!owner) throw new Error("Claude Code 会话占用目录未配置。");
    owner.assertAvailable(options.resumeRuntimeSessionId);
    const id = options.businessSessionId;
    const writer = await startOwnedClaudeSession(options, start, owner, () => {
      if (sessions.get(id) === writer) sessions.delete(id);
    });
    sessions.set(id, writer);
    return writer.session;
  };
  return {
    startSession,
    assertAvailable(id: string) {
      sessions.get(id)?.assertAvailable();
    },
  };
}
