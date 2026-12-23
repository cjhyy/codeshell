import {
  isSessionHistoryReadMethod,
  sessionAccessRevoked,
  sessionV3,
} from "@cjhyy/code-shell-core/session-v2";
import { isHostQuickChatId } from "@cjhyy/code-shell-host/session-v2";
import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";

type Read = ShellBusinessOperations["mobile/sessionV2Read"];
type Drop = ShellBusinessOperations["mobile/dropSessionView"]["input"];
type Selection = { key: string; signal: AbortSignal; assertCurrent(): void };
type Owner = Drop & {
  parentId: string;
  socket: AbortSignal;
  selection: Selection;
  signal: AbortSignal;
};

const denied = () => ({ error: { code: sessionAccessRevoked, message: "快聊的主会话已失效" } });

/** Only the selected parent can mint this private binding. Child commands
 * carry a child id, never authority to select or replace the parent. */
export function phoneQuickChatView(deps: {
  capture(viewer: string, device: string, parent: string): Selection;
  read(input: Read["input"], signal: AbortSignal): Promise<Read["result"]>;
  drop(input: Drop): Promise<void>;
}) {
  const owners = new Map<string, Owner>();
  const selecting = new Map<string, Promise<void>>();
  const open = "session-v2/sessions/openQuickChat";
  async function handle(input: Read["input"], socket: AbortSignal): Promise<Read["result"]> {
    const { deviceId, viewerId, method, params } = input;
    if (!viewerId || input.sessionVersion !== 3) return denied();
    try {
      // session.select and session.v2.read are independent socket lanes.
      // A reattach may arrive while the new selection is still being verified.
      const pending = selecting.get(viewerId);
      if (pending && method === open) await pending;
      socket.throwIfAborted();
      let owner = owners.get(viewerId);
      if (method === open) {
        const parsed = sessionV3[open].params.safeParse(params);
        if (!parsed.success || parsed.data.draftId !== undefined) return denied();
        const parentId = parsed.data.sessionId;
        const selection = deps.capture(viewerId, deviceId, parentId);
        selection.assertCurrent();
        if (!owner) {
          const { key } = selection;
          const signal = AbortSignal.any([socket, selection.signal]);
          signal.throwIfAborted();
          owner = { viewerId, deviceId, parentId, key, signal, socket, selection };
          owners.set(viewerId, owner);
          signal.addEventListener(
            "abort",
            () => {
              if (owners.get(viewerId) === owner) owners.delete(viewerId);
              void deps.drop({ deviceId, viewerId, key }).catch(() => {});
            },
            { once: true },
          );
        }
        if (owner.key !== selection.key || owner.parentId !== parentId) return denied();
      }
      if (!owner || owner.socket !== socket || owner.deviceId !== deviceId) return denied();
      const { signal, selection, parentId, key } = owner;
      signal.throwIfAborted();
      selection.assertCurrent();
      const answer = await deps.read(
        { deviceId, viewerId, method, params, sessionVersion: 3, view: { parentId, key } },
        signal,
      );
      signal.throwIfAborted();
      selection.assertCurrent();
      return answer;
    } catch {
      return denied();
    }
  }
  function route(input: Read["input"], socket: AbortSignal) {
    const { method, params } = input;
    const address = params as { sessionId?: unknown; channel?: unknown } | null;
    if (
      method === open ||
      method === "session-v2/sessions/closeQuickChat" ||
      method === "session-v2/sessions/stop" ||
      (method === "session-v2/sessions/submitInput" && address?.channel === "session") ||
      ((isSessionHistoryReadMethod(method) || method === "session-v2/sessions/getInputReceipt") &&
        isHostQuickChatId(address?.sessionId))
    )
      return handle(input, socket);
  }
  return Object.assign(route, {
    async selecting(viewerId: string, verification: Promise<void>) {
      selecting.set(viewerId, verification);
      try {
        await verification;
      } finally {
        if (selecting.get(viewerId) === verification) selecting.delete(viewerId);
      }
    },
  });
}
