import { immediateWorkPrefix } from "./pet-long-task-stop.js";
import { createHash, randomUUID } from "node:crypto";
import {
  nativeWorkActions,
  sameWorkAttempt,
  type WorkControlTarget,
} from "./pet-immediate-controls.js";
import type {
  ImmediateControlResult,
  ImmediateDelegationReceipt,
  ImmediateWorkAction,
} from "@cjhyy/code-shell-pet/protocol";
import {
  normalizePetWorkDelegation,
  samePetTarget,
  type PetWorkspaceOption,
  type PetLongTask,
  type PetLongTaskCompletionTarget,
  type PetReusableSessionOption,
} from "@cjhyy/code-shell-pet";
import type { InputAttachmentMeta } from "@cjhyy/code-shell-server/storage";
import { canonicalJson } from "./bounded-json-store.js";
import { selectPetChatAttachments } from "./pet-chat-attachment-context.js";
import type {
  PetDispatchOptions,
  PetReusableSessionCandidate,
  PetStartedDelegation,
} from "./pet-dispatch-service.js";
import { parsePetWorkDelegation } from "./pet-dispatch-helpers.js";
import type { PetHostActionReceiptStore } from "./pet-host-action-receipts.js";
import {
  originalSubmission,
  petDelegationClientMessageId,
  petDelegationTaskId,
  petDelegationSessionId,
} from "./pet-work-delegation-host.js";

type Receipts = Pick<
  PetHostActionReceiptStore,
  "claim" | "record" | "prepareDelegation" | "delegationReceipts"
>;
type Candidate = PetReusableSessionCandidate & { workspaceId: string };
interface Turn {
  sessionId: string;
  messageId: string;
  route: string;
  cwd: string;
  target?: PetLongTaskCompletionTarget;
  externalManager?: boolean;
  workspaceOptions?: readonly PetWorkspaceOption[];
  workspaces: ReadonlyMap<string, string | null>;
  reusable: ReadonlyMap<string, Candidate>;
  disclosed: readonly PetReusableSessionOption[];
  current(): boolean;
  attachments(): Promise<InputAttachmentMeta[]>;
  refreshWorkspace(path: string): Promise<boolean>;
  refreshSession(id: string, candidate: Candidate): Promise<boolean>;
  receipts: Receipts;
  readTask(id: string): Promise<PetLongTask | undefined>;
  external?: PetDispatchOptions["externalWork"];
  queued?(task: PetLongTask): Promise<string | undefined>;
  native(task: PetLongTask, useInitialSnapshot?: boolean): Promise<boolean>;
  control(
    task: PetLongTask,
    action: Exclude<ImmediateWorkAction, "inspect">,
    id: string,
    text: string,
    queueRevision?: string,
  ): Promise<ImmediateControlResult>;
  start: NonNullable<PetDispatchOptions["startWorkSession"]>;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function started(task: PetLongTask): PetStartedDelegation {
  return {
    taskId: task.id,
    task: task.objective,
    ...originalSubmission(task),
    sessionId: task.sessionId,
    clientMessageId: task.originClientMessageId,
    requestClientMessageId: task.requestClientMessageId,
    workspacePath: task.workspacePath,
    ...(task.executionTarget && { executionTarget: task.executionTarget }),
    ...(task.executionBackend && { executionBackend: task.executionBackend }),
    reusedSession: task.sessionId !== petDelegationSessionId(task.originClientMessageId),
  };
}

/** A capability held only while its authenticated manager input is executing. */
export class PetImmediateTurn {
  readonly token = randomUUID();
  private closed = false;
  close() {
    this.closed = true;
  }
  readonly prefix: string;
  readonly tickets?: readonly string[];
  private readonly seen = new Set<string>();
  private readonly invocations = new Map<
    string,
    { kind: string; result: Promise<ImmediateDelegationReceipt> }
  >();
  private readonly selectors = new Map<string, WorkControlTarget>();
  private constructor(
    private readonly turn: Turn,
    private readonly restored: Set<string>,
  ) {
    this.prefix = PetImmediateTurn.prefix(turn);
    if (turn.externalManager)
      this.tickets = Array.from(
        { length: 24 },
        (_, i) => "op-" + hash(this.prefix + i).slice(0, 24),
      );
  }
  private static prefix(turn: Pick<Turn, "sessionId" | "messageId" | "route">) {
    return (
      immediateWorkPrefix + hash(JSON.stringify([turn.sessionId, turn.route, turn.messageId])) + ":"
    );
  }
  static async open(turn: Turn): Promise<PetImmediateTurn> {
    const previous = await turn.receipts.delegationReceipts(turn.sessionId, this.prefix(turn));
    return new PetImmediateTurn(turn, new Set(previous.map((row) => row.id)));
  }
  private assertCurrent() {
    if (this.closed || !this.turn.current())
      throw Error("This Mimi turn no longer owns the dispatch");
  }
  private invocationId(args: Record<string, unknown>) {
    if (typeof args.callId !== "string" || !args.callId.trim() || args.callId.length > 256)
      throw Error("Missing tool invocation identity");
    if (this.tickets) {
      if (typeof args.ticket !== "string" || !this.tickets.includes(args.ticket))
        throw Error(
          "Copy the original operation_ticket from delegationTickets. Use an unused ticket only for a new intent.",
        );
      return this.prefix + hash(args.ticket);
    }
    if (args.ticket !== undefined)
      throw Error("This manager uses its provider invocation identity");
    return this.prefix + hash(args.callId);
  }
  async request(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<ImmediateDelegationReceipt> {
    if (sessionId !== this.turn.sessionId || args.token !== this.token)
      throw Error("Mimi dispatch belongs to a different turn");
    this.assertCurrent();
    const id = this.invocationId(args);
    const kind = "launch:" + hash(canonicalJson(args.delegation ?? null));
    const pending = this.invocations.get(id);
    if (pending) {
      if (pending.kind !== kind) throw Error("Mimi invocation already has different arguments");
      return pending.result;
    }
    if (this.restored.size && !this.restored.has(id))
      throw Error(
        "This manager input already has a dispatch history. Check its original tasks before requesting new work.",
      );
    if (!this.seen.has(id) && this.seen.size >= 8)
      throw Error("Mimi reached this turn's delegation limit");
    this.seen.add(id);
    const result = this.launch(id, kind, args.delegation).catch((error) => {
      this.invocations.delete(id);
      throw error;
    });
    this.invocations.set(id, { kind, result });
    return result;
  }
  private async launch(
    id: string,
    kind: string,
    raw: unknown,
  ): Promise<ImmediateDelegationReceipt> {
    const { turn } = this;
    const original = await turn.receipts.prepareDelegation(turn.sessionId, id, kind);
    if (original.kind !== kind) throw Error("Mimi invocation already has different arguments");
    if (original.phase === "completed" && !original.ok) throw Error(original.error);
    const entry = parsePetWorkDelegation(raw);
    let submitted = false;
    let claimed = false;
    const claimStart = async () =>
      (claimed = (await turn.receipts.claim(turn.sessionId, id, 0, kind)).claimed);
    const refuse = (error: unknown) =>
      turn.receipts.record(turn.sessionId, id, 0, {
        kind,
        ok: false,
        error: String(error instanceof Error ? error.message : error).slice(0, 2000),
        completedAt: Date.now(),
      });
    try {
      if (
        !entry ||
        entry.objective.length > 8000 ||
        entry.executionBackend === "codex" ||
        !turn.workspaces.has(entry.workspaceId)
      )
        throw Error("Invalid or unavailable Mimi delegation target");

      const workspacePath = turn.workspaces.get(entry.workspaceId) ?? null;
      if (workspacePath !== null && !(await turn.refreshWorkspace(workspacePath)))
        throw Error("Workspace authorization changed");
      const reusable = entry.reusableSessionId
        ? turn.reusable.get(entry.reusableSessionId)
        : undefined;
      if (entry.reusableSessionId && (!reusable || reusable.workspaceId !== entry.workspaceId))
        throw Error("Reusable Session is unavailable");
      if (original.phase === "prepared") {
        const decision = normalizePetWorkDelegation(entry, turn.disclosed, turn.workspaceOptions);
        if (!decision.ok) throw Error(decision.error);
        if (reusable && !(await turn.refreshSession(entry.reusableSessionId!, reusable)))
          throw Error("Reusable Session is no longer available for delegation");
        const selected = selectPetChatAttachments(await turn.attachments(), entry.objective);
        this.assertCurrent();
        if (await claimStart()) {
          this.assertCurrent();
          submitted = true;
          await turn.start({
            clientMessageId: id,
            requestClientMessageId: turn.messageId,
            workspacePath,
            task: entry.objective,
            ...(entry.executionTarget && { executionTarget: entry.executionTarget }),
            ...(entry.estimatedMinutes !== undefined && {
              estimatedMinutes: entry.estimatedMinutes,
            }),
            ...(reusable && { targetSessionId: reusable.sessionId }),
            ...(selected.length && {
              inputAttachments: { cwd: turn.cwd, sessionId: turn.sessionId, attachments: selected },
            }),
            ...(turn.target && { completionTarget: turn.target }),
          });
        }
      }
    } catch (error) {
      if (!submitted) {
        // This turn's claim never reached start: journal the refusal even if
        // the turn has closed, or the claim would block every retry.
        if (claimed) await refuse(error);
        else {
          this.assertCurrent();
          if (original.phase === "prepared" && (await claimStart())) await refuse(error);
        }
        throw error;
      }
      // The target may already have admitted the original input before its reply was lost.
      const task = await turn.readTask(petDelegationTaskId(id));
      if (!task?.startedAt && !task?.runId && task?.status !== "failed")
        throw Error(
          "The original launch is awaiting confirmation. Check its task ledger before taking further action.",
          { cause: error },
        );
    }
    const task = await turn.readTask(petDelegationTaskId(id));
    if (
      task?.originClientMessageId === id &&
      task.status === "failed" &&
      !task.startedAt &&
      !task.runId
    ) {
      const reason = task.lastError ?? "The original delegation was not accepted";
      await refuse(reason);
      throw Error(reason);
    }
    if (
      !task?.clientMessageId ||
      task.submissionPending ||
      !entry ||
      !samePetTarget(task.executionTarget, entry.executionTarget) ||
      (task.executionTarget &&
        (!task.executionBinding ||
          task.workspacePath !== turn.workspaces.get(entry.workspaceId))) ||
      task.originClientMessageId !== id ||
      (!task.startedAt && !task.runId)
    )
      throw Error("The original launch is awaiting confirmation");
    if (original.phase !== "completed")
      await turn.receipts.record(turn.sessionId, id, 0, {
        kind,
        ok: true,
        result: { taskId: task.id },
        completedAt: Date.now(),
      });
    this.assertCurrent();
    const receipt = await this.issueSelector(task, id, entry.workspaceId);
    this.assertCurrent();
    return receipt;
  }

  private async issueSelector(
    task: PetLongTask,
    id: string,
    workspaceId: string,
    useInitialSnapshot = false,
  ) {
    const { turn } = this;
    const original =
      task.attempt === 1 && task.clientMessageId === petDelegationClientMessageId(id);
    const external = original
      ? turn.external?.workGeneration(task.sessionId, petDelegationClientMessageId(id), task.runId)
      : undefined;
    const queueRevision =
      original && !external && !task.runId ? await turn.queued?.(task) : undefined;
    const receipt: ImmediateDelegationReceipt = {
      taskId: task.id,
      ...(task.executionTarget && {
        executionTarget: task.executionTarget,
        runtimeId: task.executionBinding?.runtimeId,
      }),
      sessionId: task.sessionId,
      status: task.status,
      attempt: 1,
      clientMessageId: petDelegationClientMessageId(id),
      allowedActions: queueRevision
        ? ["inspect", "append", "correct", "cancel"]
        : external
          ? ["inspect", "append", "cancel"]
          : original
            ? nativeWorkActions(task, await turn.native(task, useInitialSnapshot))
            : ["inspect"],
      ...(original && task.runId && { runId: task.runId }),
      selector: randomUUID(),
    };
    // Queue edits and append have no target/permission admission hook.
    // They cannot be used to bypass a revoked launch authorization.
    if (task.executionTarget)
      receipt.allowedActions = receipt.allowedActions.filter(
        (a) => a === "inspect" || a === "cancel",
      );
    this.selectors.set(receipt.selector, {
      receipt,
      external,
      queueRevision,
      workspaceId,
      workspacePath: task.workspacePath,
    });
    return receipt;
  }
  /** The shared task list provides candidates only. Prove their original sender and room from
   * the Host's launch identity before issuing fresh, turn-local controls. */
  async previousWork(context: unknown) {
    if (
      !context ||
      typeof context !== "object" ||
      !("active" in context) ||
      !Array.isArray(context.active)
    )
      return [];
    const candidates = [
      ...new Set(
        context.active
          .slice(0, 20)
          .flatMap((row) => (row && typeof row.taskId === "string" ? [row.taskId as string] : [])),
      ),
    ];
    const work = await Promise.allSettled(
      candidates.map(async (taskId) => {
        const task = await this.turn.readTask(taskId);
        if (
          !task?.requestClientMessageId ||
          task.attempt !== 1 ||
          task.id !== petDelegationTaskId(task.originClientMessageId) ||
          task.clientMessageId !== petDelegationClientMessageId(task.originClientMessageId) ||
          !task.originClientMessageId.startsWith(
            PetImmediateTurn.prefix({
              sessionId: this.turn.sessionId,
              route: this.turn.route,
              messageId: task.requestClientMessageId,
            }),
          )
        )
          return;
        const workspace = [...this.turn.workspaces.entries()].find(
          ([, path]) => path === task.workspacePath,
        );
        if (!workspace) return;
        const { selector, allowedActions } = await this.issueSelector(
          task,
          task.originClientMessageId,
          workspace[0],
          true,
        );
        return { taskId, workspace_id: workspace[0], selector, allowedActions };
      }),
    );
    return work.flatMap((entry) =>
      entry.status === "fulfilled" && entry.value ? [entry.value] : [],
    );
  }

  async control(sessionId: string, args: Record<string, unknown>): Promise<ImmediateControlResult> {
    const op = args.control as
      | { selector?: unknown; workspaceId?: unknown; action?: ImmediateWorkAction; text?: unknown }
      | undefined;
    if (
      sessionId !== this.turn.sessionId ||
      args.token !== this.token ||
      !op ||
      typeof args.callId !== "string" ||
      !args.callId.trim() ||
      args.callId.length > 256 ||
      typeof op.selector !== "string" ||
      typeof op.text !== "string" ||
      !op.text.trim() ||
      op.text.length > 8000 ||
      !op.action ||
      !["inspect", "append", "correct", "cancel"].includes(op.action)
    )
      throw Error("Invalid Mimi work control");
    this.assertCurrent();
    const target = this.selectors.get(op.selector);
    if (!target || target.workspaceId !== op.workspaceId)
      throw Error("Work selector is outside this turn or workspace");
    const { turn } = this;
    if (target.workspacePath && !(await turn.refreshWorkspace(target.workspacePath)))
      throw Error("Workspace authorization changed");
    const id = this.invocationId(args);
    const { selector: _selector, ...payload } = op;
    const kind =
      "control:" +
      hash(
        canonicalJson({
          taskId: target.receipt.taskId,
          attempt: target.receipt.attempt,
          ...payload,
        }),
      );
    const read = async () => {
      const task = await turn.readTask(target.receipt.taskId);
      if (!sameWorkAttempt(target, task)) return { allowed: ["inspect"] as ImmediateWorkAction[] };
      if (target.queueRevision) {
        const current = await turn.queued?.(task);
        if (current !== target.queueRevision)
          return { allowed: ["inspect"] as ImmediateWorkAction[] };
        return {
          task,
          allowed: ["inspect", "append", "correct", "cancel"] as ImmediateWorkAction[],
        };
      }
      const external =
        task.clientMessageId &&
        turn.external?.workGeneration(task.sessionId, task.clientMessageId, task.runId);
      if (
        target.external &&
        (!external ||
          external.runtimeEpoch !== target.external.runtimeEpoch ||
          external.runId !== target.external.runId)
      )
        return { allowed: ["inspect"] as ImmediateWorkAction[] };
      if (external) {
        target.external = external;
        return {
          task,
          external,
          allowed: ["inspect", "append", "cancel"] as ImmediateWorkAction[],
        };
      }
      const allowed = nativeWorkActions(task, await turn.native(task));
      return { task, allowed };
    };
    const readAllowed = async () => {
      const current = await read();
      if (current.task?.executionTarget)
        current.allowed = current.allowed.filter((a) => a === "inspect" || a === "cancel");
      return current;
    };
    if (op.action === "inspect") {
      const { task, allowed } = await readAllowed();
      this.assertCurrent();
      return {
        status: task ? "unchanged" : "stale",
        detail: task ? task.status : "Original work attempt has ended or changed",
        allowedActions: allowed,
      };
    }
    if (this.restored.size && !this.restored.has(id))
      throw Error(
        "This manager input already has a dispatch history. Check the original operation before sending new controls.",
      );
    const claim = await turn.receipts.claim(turn.sessionId, id, 0, kind);
    if (!claim.claimed) {
      if (claim.receipt.kind !== kind)
        throw Error("Mimi invocation already has different arguments");
      if (!claim.receipt.result)
        return {
          status: "unknown",
          detail: "The previous operation is awaiting confirmation.",
          allowedActions: ["inspect"],
        };
      return claim.receipt.result as unknown as ImmediateControlResult;
    }
    const { task, allowed, external } = await readAllowed();
    this.assertCurrent();
    const inputId = "mimi-input-" + hash(id);
    let result: ImmediateControlResult;
    if (!task) {
      result = {
        status: "stale",
        detail: "The original work attempt has changed.",
        allowedActions: allowed,
      };
    } else if (!allowed.includes(op.action)) {
      result = {
        status: "unavailable",
        detail:
          "This operation is unavailable for the selected run. Ask the user before appending a new input.",
        allowedActions: allowed,
      };
    } else if (external && turn.external && (op.action === "cancel" || op.action === "append")) {
      const accepted = await turn.external.controlDelegatedWork(
        task.sessionId,
        task.clientMessageId!,
        external,
        op.action,
        inputId,
        op.text,
      );
      if (!accepted)
        result = {
          status: "stale",
          detail: "The external run changed.",
          allowedActions: ["inspect"],
        };
      else if (op.action === "cancel")
        result = {
          status: "stopped",
          detail: "The original external run accepted Stop.",
          allowedActions: ["inspect"],
        };
      else
        result = {
          status: "queued",
          detail: "Input was queued for the original external Session.",
          allowedActions: ["inspect"],
        };
    } else {
      result = await turn.control(task, op.action, inputId, op.text, target.queueRevision);
    }
    await turn.receipts.record(turn.sessionId, id, 0, {
      kind,
      ok: true,
      completedAt: Date.now(),
      result: { ...result },
    });
    return result;
  }

  async outcomes(): Promise<PetStartedDelegation[]> {
    const rows = await this.turn.receipts.delegationReceipts(this.turn.sessionId, this.prefix);
    const tasks = await Promise.all(
      rows
        .filter(({ receipt }) => receipt.ok || receipt.phase === "claimed")
        .map(({ id }) => this.turn.readTask(petDelegationTaskId(id))),
    );
    return tasks.flatMap((task) =>
      task &&
      task.originClientMessageId.startsWith(this.prefix) &&
      task.requestClientMessageId === this.turn.messageId &&
      !task.submissionPending &&
      (task.startedAt || task.runId)
        ? [started(task)]
        : [],
    );
  }
}
