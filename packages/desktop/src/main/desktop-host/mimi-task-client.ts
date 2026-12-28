import {
  buildPetLongTaskContext,
  type PetLongTask,
  type PetLongTaskSnapshot,
} from "@cjhyy/code-shell-pet";
import {
  type PetLongTaskCoordinatorOptions,
  type PetLongTaskWorker,
  projectMimiTaskEvent,
  type PetLongTaskCoordinator,
  type DirectMimiTask,
  type MimiTaskArgs,
  type MimiTaskCommand,
  type MimiTaskResult,
} from "@cjhyy/code-shell-pet/host";
import { PrivateHostPeer, type PrivatePort } from "../../host/native-peer.js";

type NativeServices = Omit<PetLongTaskCoordinatorOptions, "store" | "projection">;
const workerMethods = new Set([
  "agent/cancel",
  "agent/queuedInput",
  "agent/goalGet",
  "agent/goalUpdate",
  "agent/goalClear",
]);

export class NativeMimiTasks {
  private services?: NativeServices;
  private peer?: PrivateHostPeer;
  private enabled = false;
  private firstStart?: ReturnType<typeof Promise.withResolvers<void>>;
  private startRetry?: ReturnType<typeof setTimeout>;
  private subscribers = new Set<(snapshot: PetLongTaskSnapshot) => void>();
  constructor(
    private readonly business: (cmd: MimiTaskCommand, signal?: AbortSignal) => Promise<unknown>,
    private readonly connect: () => Promise<void> | void,
  ) {}
  get needsPort() {
    return this.enabled && !this.peer;
  }
  configure(services: NativeServices) {
    this.services = services;
    return this;
  }
  /** Rejects when the first try fails; the tasks then start by themselves as soon as they can. */
  async start() {
    if (!this.services) throw Error("Native Mimi services are not configured");
    if (this.firstStart) return this.firstStart.promise;
    this.enabled = true;
    const ready = (this.firstStart = Promise.withResolvers<void>());
    Promise.resolve(this.connect()).catch(ready.reject);
    return ready.promise;
  }
  bind(port: PrivatePort) {
    this.disconnect();
    const services = this.services;
    if (!this.enabled || !services) {
      port.close();
      return;
    }
    let publishedRevision = -1;
    const peer = (this.peer = new PrivateHostPeer(port, async (method, input, signal) => {
      signal.throwIfAborted();
      switch (method) {
        case "liveWorker":
          return services.worker.hasLiveWorker(input as string | undefined);
        case "worker": {
          const args = input as Parameters<PetLongTaskWorker["requestWorker"]>;
          if (!Array.isArray(args) || !workerMethods.has(args[0]))
            throw Error("Unknown Mimi worker control");
          return services.worker.requestWorker(...args);
        }
        case "resolveTarget":
          if (!services.launcher.resolveTarget) throw Error("派活目标目录不可用。");
          return services.launcher.resolveTarget(
            input as Parameters<NativeServices["launcher"]["start"]>[0],
          );
        case "launch":
          return services.launcher.start(
            input as Parameters<NativeServices["launcher"]["start"]>[0],
          );
        case "interrupted":
          return services.onTaskInterrupted?.(input as PetLongTask);
        case "closed":
          return services.onTaskClosed?.(input as PetLongTask);
        case "delegationStarted":
          return services.onDelegationStarted?.(input as PetLongTask);
        case "workMemory":
          return services.onTaskWorkMemory?.(input as PetLongTask);
        case "changed": {
          const snapshot = await this.getSnapshot();
          if (this.peer === peer && snapshot.revision > publishedRevision) {
            publishedRevision = snapshot.revision;
            for (const listener of this.subscribers) listener(snapshot);
          }
          return;
        }
        default:
          throw Error("Unexpected native Mimi adapter");
      }
    }));
    let delay = 1_000;
    let failure: string | undefined;
    const begin = async () => {
      try {
        await this.run("start", []);
        if (this.peer !== peer) return;
        this.firstStart?.resolve();
        if (failure === undefined) return;
        // Whoever was told the list cannot be read gets it now.
        const snapshot = await this.getSnapshot();
        if (this.peer === peer) for (const listener of this.subscribers) listener(snapshot);
      } catch (e) {
        if (this.peer !== peer) return;
        this.firstStart?.reject(e);
        if (failure !== String(e)) services.onBackgroundError?.("start", e);
        failure = String(e);
        this.startRetry = setTimeout(() => void begin(), delay);
        this.startRetry.unref();
        delay = Math.min(delay * 2, 30_000);
      }
    };
    void begin();
  }
  disconnect() {
    clearTimeout(this.startRetry);
    this.peer?.close();
    this.peer = undefined;
  }
  stop() {
    this.enabled = false;
    this.disconnect();
    this.firstStart?.reject(Error("Mimi tasks closed"));
  }
  subscribe(listener: (snapshot: PetLongTaskSnapshot) => void) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }
  private run<K extends keyof DirectMimiTask>(
    method: K,
    args: MimiTaskArgs<K>,
    signal?: AbortSignal,
  ) {
    return this.business({ method, args } as MimiTaskCommand, signal) as Promise<MimiTaskResult<K>>;
  }
  getSnapshot() {
    return this.run("getSnapshot", []);
  }
  query(input: MimiTaskArgs<"query">[0]) {
    return this.run("query", [input]);
  }
  get(id: string) {
    return this.run("get", [id]);
  }
  activeForSession(id: string) {
    return this.run("activeForSession", [id]);
  }
  async context() {
    return buildPetLongTaskContext((await this.getSnapshot()).tasks);
  }
  startDelegation(...args: MimiTaskArgs<"startDelegation">) {
    return this.run("startDelegation", args);
  }
  watchSession(...args: MimiTaskArgs<"watchSession">) {
    return this.run("watchSession", args);
  }
  control(input: MimiTaskArgs<"control">[0], signal?: AbortSignal) {
    return this.run("control", [input], signal);
  }
  clearTerminal(signal?: AbortSignal) {
    return this.run("clearTerminal", [], signal);
  }
  clearTerminalTask(id: string, signal?: AbortSignal) {
    return this.run("clearTerminalTask", [id], signal);
  }
  reconcileNow() {
    return this.run("reconcileNow", []);
  }
  recordQueuedInput(...args: MimiTaskArgs<"recordQueuedInput">) {
    return this.run("recordQueuedInput", args);
  }
  recordClosureDecision(...args: MimiTaskArgs<"recordClosureDecision">) {
    return this.run("recordClosureDecision", args);
  }
  recordContinuationStarted(...args: MimiTaskArgs<"recordContinuationStarted">) {
    return this.run("recordContinuationStarted", args);
  }
  observeSessionEvent(
    ...[id, value, outcomes]: Parameters<PetLongTaskCoordinator["observeSessionEvent"]>
  ) {
    if (!this.enabled) return Promise.resolve();
    const event = projectMimiTaskEvent(value);
    return event ? this.run("observeSessionEvent", [id, event, outcomes]) : Promise.resolve();
  }
}
