import type { WorkOrderChange, WorkOrderOutcome } from "@cjhyy/code-shell-core/extension/host";
import type { PetLongTask, PetLongTaskTransition } from "../index.js";
import type { PetLongTaskCoordinatorOptions } from "./pet-long-task-coordinator.js";
import { pendingSubmission } from "./pet-long-task-stop.js";
import {
  petDelegationClientMessageId,
  petDelegationSessionId,
} from "./pet-work-delegation-host.js";

/** One delivery: `messageId` is the id its input carries to the work Session. */
export interface PetWorkOrderKey {
  messageId: string;
  targetSessionId: string;
}

/** The loading Host's work-order record, limited to the orders Mimi issued. */
export interface PetWorkOrderPort {
  /** Before the delivery, and idempotent. False: the id belongs to a different dispatch. */
  open(order: PetWorkOrderKey): Promise<boolean>;
  /** Forward only. An order that was never opened stays absent. */
  advance(order: PetWorkOrderKey, change: WorkOrderChange): Promise<void>;
  /** Orders without a final status. */
  unfinished(): Promise<(PetWorkOrderKey & { status: string })[]>;
}

type Launcher = PetLongTaskCoordinatorOptions["launcher"];

/**
 * Writes Mimi's deliveries to the shared work-order record. Every launch,
 * resume and retry passes its own delegation id to the launcher, so each one
 * is a new order. The task list stays the authority for what Mimi does next:
 * a record that cannot be written never stops, repeats or changes a task.
 */
export class PetWorkOrders {
  private tail: Promise<void> = Promise.resolve();
  /** Ids that belong to another dispatch. That order is not this task's to move. */
  private readonly foreign = new Set<string>();

  constructor(
    private readonly port: PetWorkOrderPort,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** The launcher, with each delivery on record before it is sent. */
  recording(launcher: Launcher): Launcher {
    return {
      ...launcher,
      start: async (delegation) => {
        const order = {
          messageId: petDelegationClientMessageId(delegation.clientMessageId),
          targetSessionId:
            delegation.targetSessionId ?? petDelegationSessionId(delegation.clientMessageId),
        };
        let opened = true;
        await this.enqueue(async () => {
          opened = await this.port.open(order);
        });
        if (!opened) {
          this.foreign.add(order.messageId);
          throw Error("The delegation id is already bound to a different request");
        }
        try {
          // An uncertain launch says nothing: the order stays accepted.
          return await launcher.start(delegation);
        } catch (error) {
          void this.advance(order, { kind: "refused", reason: "admission_refused" });
          throw error;
        }
      },
    };
  }

  /** A committed step of the task that carries this delivery. */
  follow(task: PetLongTask, kind: PetLongTaskTransition["kind"], ended?: WorkOrderOutcome): void {
    const change = changeOf(task, kind, ended);
    if (change && task.clientMessageId)
      void this.advance(
        { messageId: task.clientMessageId, targetSessionId: task.sessionId },
        change,
      );
  }

  /** After a restart: close what an earlier Host could no longer write down. */
  recover(tasks: () => PetLongTask[]): void {
    void this.enqueue(async () => {
      const orders = await this.port.unfinished();
      const carriers = new Map(tasks().map((task) => [task.clientMessageId, task]));
      for (const { messageId, targetSessionId, status } of orders) {
        const task = carriers.get(messageId);
        // Without its task nothing more will be heard of a run. Whether an
        // accepted order was ever delivered stays unknown.
        const end = task
          ? runEnd(task)
          : status !== "accepted" && ({ status: "failed", reason: "worker_lost" } as const);
        if (end)
          await this.port.advance({ messageId, targetSessionId }, { kind: "finished", ...end });
      }
    });
  }

  flush(): Promise<void> {
    return this.tail;
  }

  private advance(order: PetWorkOrderKey, change: WorkOrderChange): Promise<void> {
    if (this.foreign.has(order.messageId)) return Promise.resolve();
    return this.enqueue(() => this.port.advance(order, change));
  }

  /** In the order things happened. */
  private enqueue(write: () => Promise<void>): Promise<void> {
    this.tail = this.tail.then(write).catch(this.onError);
    return this.tail;
  }
}

function changeOf(
  task: PetLongTask,
  kind: PetLongTaskTransition["kind"],
  ended?: WorkOrderOutcome,
): WorkOrderChange | undefined {
  switch (kind) {
    case "started":
    case "run-bound":
      // The worker's acceptance alone only proves that the input is in its queue.
      return task.runId ? { kind: "started", targetRunId: task.runId } : { kind: "queued" };
    case "completed":
    case "failed":
    case "cancelled":
    case "paused":
    case "interrupted": {
      const end = ended ?? runEnd(task);
      return end && { kind: "finished", ...end };
    }
  }
}

/** What the task's own state proves about its current delivery. */
function runEnd(task: PetLongTask): WorkOrderOutcome | undefined {
  switch (task.status) {
    case "completed":
      return { status: "completed" };
    case "failed":
      return {
        status: "failed",
        reason: task.startedAt || task.runId ? "run_failed" : "start_failed",
      };
    case "cancelled":
    case "paused":
      return { status: "cancelled", reason: "stopped" };
    case "interrupted":
      // A result that still arrives corrects a lost worker.
      return pendingSubmission(task) ? undefined : { status: "failed", reason: "worker_lost" };
  }
}
