import { EventEmitter, once } from "node:events";
import type { RpcResponse } from "../../../shared/desktop-host-protocol.js";
import { DesktopHostServer } from "../server.js";
import { workspaceReads } from "../workspace-reads.js";

export class FileRpcPort extends EventEmitter {
  start() {}

  close() {
    this.emit("close");
  }

  postMessage(message: RpcResponse) {
    this.emit("response", message);
  }
}

export function desktopFileRpc(port: FileRpcPort, signal?: AbortSignal) {
  let id = 0;
  async function rpc(method: string, params: Record<string, unknown>): Promise<RpcResponse> {
    const response = once(port, "response", { signal });
    port.emit("message", { data: { jsonrpc: "2.0", id: ++id, method, params }, ports: [] });
    const [reply] = await response;
    return reply;
  }
  const host = new DesktopHostServer(
    "test",
    new Map(
      workspaceReads(
        async () => ({ sessions: [], nextCursor: null }),
        () => {},
      ),
    ),
  );
  host.bind(
    { webContentsId: 1, frameGeneration: 1, frameToken: "test", windowKind: "workbench" },
    port,
  );
  return { rpc };
}
