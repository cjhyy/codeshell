import type { RoomKind, RoomManager } from "@cjhyy/code-shell-host/external-rooms";

type LinkedSessionRoomManager = Pick<RoomManager, "openLinkedSession" | "takeOverLinkedSession">;

export function openLinkedSessionFromIpc(
  roomManager: LinkedSessionRoomManager,
  externalSessionId: unknown,
  cwd: unknown,
  kind: unknown,
): ReturnType<RoomManager["openLinkedSession"]> {
  const target = parseTarget(externalSessionId, cwd, kind);
  return roomManager.openLinkedSession(target.externalSessionId, target.cwd, target.kind);
}

export function takeOverLinkedSessionFromIpc(
  roomManager: LinkedSessionRoomManager,
  roomId: unknown,
  externalSessionId: unknown,
  cwd: unknown,
  kind: unknown,
  assertCurrent?: () => void,
): ReturnType<RoomManager["takeOverLinkedSession"]> {
  if (typeof roomId !== "string" || !roomId.trim()) throw new Error("room id is required");
  const target = parseTarget(externalSessionId, cwd, kind);
  return roomManager.takeOverLinkedSession(
    roomId,
    target.externalSessionId,
    target.cwd,
    target.kind,
    ...(assertCurrent ? [assertCurrent] : []),
  );
}

/**
 * The Host take-over action for every caller (a Desktop window or a remote
 * device): the same registered-project gate, the same RoomManager handoff
 * (busy/retiring/background-owned refusals, default mode, no inherited
 * bypass), then every view is told the room is no longer observe-only.
 */
export async function takeOverLinkedSessionAtHost(
  deps: {
    roomManager: LinkedSessionRoomManager;
    requirePath(cwd: unknown): Promise<string>;
    broadcastRoomState?(roomId: string): void;
    assertCurrent?: () => void;
  },
  roomId: unknown,
  externalSessionId: unknown,
  cwd: unknown,
  kind: unknown,
): ReturnType<RoomManager["takeOverLinkedSession"]> {
  const result = await takeOverLinkedSessionFromIpc(
    deps.roomManager,
    roomId,
    externalSessionId,
    await deps.requirePath(cwd),
    kind,
    deps.assertCurrent,
  );
  deps.broadcastRoomState?.(result.roomId);
  return result;
}

function parseTarget(
  externalSessionId: unknown,
  cwd: unknown,
  kind: unknown,
): { externalSessionId: string; cwd: string; kind: RoomKind } {
  if (typeof externalSessionId !== "string" || !externalSessionId.trim()) {
    throw new Error("external session id is required");
  }
  if (typeof cwd !== "string" || !cwd.trim()) throw new Error("cwd is required");
  if (kind !== "claude-code" && kind !== "codex") {
    throw new Error("unsupported linked session kind");
  }
  return { externalSessionId, cwd, kind };
}
