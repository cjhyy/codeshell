import { AsyncLocalStorage } from "node:async_hooks";
import type { ExternalRuntimeStartRequest } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type {
  HostedExternalRuntimePort,
  HostedExternalRuntimePorts,
} from "./external-runtime-port.js";

interface StartScope {
  sessionId: string;
  cwd: string;
  mainRoot: string;
  owner?: number;
  localRuntimeOwner?: { runtimeId: string; owner: number };
  port: HostedExternalRuntimePort;
  capabilities: { notify: boolean; report: boolean; readNotice?: boolean; browser: boolean };
  preparing: boolean;
}

/** Preflight a replacement without moving the incumbent's window, tools or approvals.
 * Each concurrent start retains its own Main-issued authority until registration commits. */
export class HostedExternalRuntimeScopes {
  private readonly starting = new AsyncLocalStorage<StartScope>();
  private readonly live = new Map<string, StartScope>();

  constructor(
    private readonly ports: HostedExternalRuntimePorts,
    private readonly drain: () => Promise<void>,
    private readonly ready: Promise<void> = Promise.resolve(),
  ) {}

  async withStart<T>(
    id: string,
    request: ExternalRuntimeStartRequest,
    run: () => Promise<T>,
  ): Promise<T> {
    await this.ready;
    const mainRoot = request.mainRoot ?? request.cwd;
    const port = this.ports.takeForStart(id, request.sessionId, mainRoot);
    let scope: StartScope | undefined;
    try {
      await port.readAuthority();
      const capabilities = await port.capabilities();
      const localRuntimeOwner =
        request.runtimeId && request.runtimeId !== request.kind
          ? await port.localRuntimeOwner()
          : undefined;
      port.authority(); // Read and capability replies belong to the same trust epoch.
      scope = {
        sessionId: request.sessionId,
        cwd: request.cwd,
        mainRoot,
        owner: request.ownerWebContentsId,
        localRuntimeOwner,
        port,
        capabilities,
        preparing: true,
      };
      return await this.starting.run(scope, run);
    } finally {
      if (scope) scope.preparing = false;
      if (!scope || this.live.get(request.sessionId) !== scope) port.close();
    }
  }

  startingScope() {
    const scope = this.starting.getStore();
    if (!scope?.preparing) throw Error("No admitted external runtime start");
    return scope;
  }
  forSession(id: string) {
    const preparing = this.starting.getStore();
    if (preparing?.preparing && preparing.sessionId === id) return preparing;
    const scope = this.live.get(id);
    if (!scope) throw Error("External runtime authority is gone");
    return scope;
  }
  async register(id: string, cwd: string, owner?: number) {
    const scope = this.startingScope();
    if (this.live.has(id) || scope.sessionId !== id || scope.cwd !== cwd || scope.owner !== owner)
      throw Error("External runtime registration differs from its admission");
    await scope.port.register();
    this.live.set(id, scope);
  }
  async release(id: string) {
    const scope = this.live.get(id);
    if (!scope) return;
    this.live.delete(id);
    try {
      // Deliver all committed frames while Main still owns its exact window routing.
      await this.drain();
      await scope.port.release();
    } finally {
      scope.port.close();
    }
  }
}
