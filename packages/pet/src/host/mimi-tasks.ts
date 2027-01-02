import { petDelegationSessionId } from "./pet-work-delegation-host.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { renameSync } from "node:fs";
import { join } from "node:path";
import {
  PetLongTaskCoordinator,
  type PetLongTaskCoordinatorOptions,
  type PetLongTaskWorker,
} from "./pet-long-task-coordinator.js";
import { PetLongTaskStore } from "./pet-long-task-store.js";
import { PetWorkOrders, type PetWorkOrderPort } from "./pet-work-orders.js";
import type { MimiTaskCommand } from "./mimi-tasks-contract.js";
import { dlog } from "./log.js";
import { type BusinessGrant, type MimiPrivatePeer, type MimiPrivatePeers, type PrivatePort } from "./host-contracts.js";

/** Owns the durable task transitions, per-session ordering, reconciliation and closure receipts. */
export class HostedMimiTasks {
  private readonly pendingGrant = new AsyncLocalStorage<{
    grant: BusinessGrant;
    committed: boolean;
  }>();
  private readonly store: PetLongTaskStore;
  private readonly coordinator: PetLongTaskCoordinator;
  private readonly orders?: PetWorkOrders;
  private peer?: MimiPrivatePeer;
  private notified = false;
  private startup?: Promise<void>;
  private stopped = false;
  constructor(
    directory: string,
    projection: PetLongTaskCoordinatorOptions["projection"],
    private readonly peers: MimiPrivatePeers,
    externalWork?: PetLongTaskCoordinatorOptions["externalWork"],
    onChanged?: () => void,
    onResultUpdated?: PetLongTaskCoordinatorOptions["onResultUpdated"],
    /** The Host's work-order record. Without one, delegations run unrecorded. */
    workOrders?: PetWorkOrderPort,
  ) {
    const onBackgroundError = (operation: string, error: unknown) =>
      dlog("main", `pet.longTask.${operation}.failed`, { error: String(error) });
    this.orders =
      workOrders && new PetWorkOrders(workOrders, (error) => onBackgroundError("workOrder", error));
    this.store = new PetLongTaskStore(
      join(directory, "long-tasks.json"),
      Date.now,
      async (from, to) => {
        if (this.stopped) throw Error("Mimi tasks closed");
        const admission = this.admission();
        renameSync(from, to);
        if (admission) admission.committed = true;
      },
      (...change) => this.orders?.follow(...change),
    );
    this.store.subscribe(() => {
      onChanged?.();
      if (this.notified || !this.peer) return;
      this.notified = true;
      void this.native("changed", null).catch(() => {});
    });
    const callback =
      (
        name: "interrupted" | "closed" | "delegationStarted" | "workMemory",
      ): NonNullable<PetLongTaskCoordinatorOptions["onTaskClosed"]> =>
      (task) =>
        this.native<void>(name, task, true);
    const launcher: PetLongTaskCoordinatorOptions["launcher"] = {
      resolveTarget: (input) => this.native("resolveTarget", input),
      start: async (input) => {
        try {
          return await this.native<
            import("./pet-work-delegation-host.js").PetWorkDelegationLaunch
          >("launch", input, true);
        } catch (error) {
          if (!peers.replyLost(error)) throw error;
          // Main may have handed the input to the worker before losing the port.
          return {
            sessionId: input.targetSessionId ?? petDelegationSessionId(input.clientMessageId),
            cwd: input.workspacePath ?? "",
            uncertain: true,
          };
        }
      },
    };
    this.coordinator = new PetLongTaskCoordinator({
      store: this.store,
      projection,
      externalWork,
      launcher: this.orders?.recording(launcher) ?? launcher,
      worker: {
        hasLiveWorker: (id) => this.native<boolean>("liveWorker", id),
        requestWorker: (...args) =>
          this.native<Awaited<ReturnType<PetLongTaskWorker["requestWorker"]>>>(
            "worker",
            args,
            args[0] !== "agent/goalGet",
          ),
      },
      onDelegationStarted: callback("delegationStarted"),
      onTaskClosed: callback("closed"),
      onTaskInterrupted: callback("interrupted"),
      onTaskWorkMemory: callback("workMemory"),
      ...(onResultUpdated && { onResultUpdated }),
      onBackgroundError,
    });
  }
  private admission() {
    const admission = this.pendingGrant.getStore();
    if (admission && !admission.committed) admission.grant.assertCurrent();
    return admission;
  }
  private native<T>(method: string, input: unknown, effect = false): Promise<T> {
    const admission = this.admission();
    if (this.stopped || !this.peer) throw Error("Native Mimi task adapter disconnected");
    // Once a write or worker command is admitted, its acknowledgement and remaining
    // task bookkeeping must finish even if the originating window goes away.
    if (effect && admission) admission.committed = true;
    return this.peer.call<T>(
      method,
      input,
      admission?.committed ? undefined : admission?.grant.signal,
    );
  }
  bind(port: PrivatePort) {
    this.peer?.close();
    this.notified = false;
    const next: MimiPrivatePeer = this.peers.connect(
      port,
      () => {
        throw Error("Mimi task native port only accepts adapter replies");
      },
      () => {
        if (this.peer === next) this.peer = undefined;
      },
    );
    this.peer = next;
  }
  async snapshot() {
    await this.store.load();
    await this.store.flush();
    if (this.stopped) throw Error("Mimi tasks disconnected");
    return this.store.getSnapshot();
  }
  async run(command: MimiTaskCommand, grant: BusinessGrant) {
    if (this.stopped) throw Error("Mimi tasks disconnected");
    return this.pendingGrant.run({ grant, committed: false }, async () => {
      await this.store.load();
      await this.store.flush();
      grant.assertCurrent();
      switch (command.method) {
        case "getSnapshot":
          this.notified = false;
          return this.store.getSnapshot();
        case "hasClosureReply":
          return this.store.hasClosureReply(...command.args);
        case "get":
          return this.store.get(...command.args);
        case "query":
          return this.store.query(...command.args);
        case "activeForSession":
          return this.store.activeForSession(...command.args);
      }
      if (!this.peer) throw Error("Mimi tasks not connected");
      if (command.method === "start") {
        if (this.startup) {
          // A replacement native adapter needs a fresh projection. A new Host
          // already reconciles as part of its initial restore.
          await this.startup;
          await this.coordinator.reconcileNow();
          return;
        }
        this.startup = this.coordinator.start({ alreadyLoaded: true, backgroundReports: true }).catch((error) => {
          this.coordinator.stop();
          this.startup = undefined;
          throw error;
        });
        await this.startup;
        this.orders?.recover(() => this.store.getSnapshot().tasks);
        return;
      }
      if (!this.startup) throw Error("Mimi tasks not initialized");
      // Reverse callbacks during startup replay may inspect the loaded ledger.
      switch (command.method) {
        case "observeSessionEvent":
          return this.coordinator.observeTaskEvent(...command.args);
        case "changeClosureClaim":
          return this.coordinator.changeClosureClaim(...command.args);
        case "recordQueuedInput":
          return this.coordinator.recordQueuedInput(...command.args);
        case "recordClosureDecision":
          return this.coordinator.recordClosureDecision(...command.args);
        case "recordContinuationStarted":
          return this.coordinator.recordContinuationStarted(...command.args);
        case "reconcileNow":
          return this.coordinator.reconcileNow();
        case "watchSession":
          return this.coordinator.watchSession(...command.args);
        case "control":
          return this.coordinator.control(...command.args);
        case "startDelegation":
          return this.coordinator.startDelegation(...command.args);
        case "clearTerminal":
          return this.coordinator.clearTerminal();
        case "clearTerminalTask":
          return this.coordinator.clearTerminalTask(...command.args);
        default:
          throw Error("Unknown Mimi task operation");
      }
    });
  }
  async close() {
    this.stopped = true;
    this.coordinator.stop();
    this.peer?.close();
    this.peer = undefined;
    await this.store.flush();
    await this.orders?.flush();
  }
}
