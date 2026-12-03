import { createHash, randomUUID } from "node:crypto";
import type { ImmediateDelegationReceipt } from "@cjhyy/code-shell-pet/protocol";
import {
  normalizePetWorkDelegation,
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
import { petDelegationTaskId, petDelegationSessionId } from "./pet-work-delegation-host.js";

type Receipts = Pick<PetHostActionReceiptStore, "claim" | "record" | "delegationReceipts">;
type Candidate = PetReusableSessionCandidate & { workspaceId: string };
interface Turn {
  sessionId: string;
  messageId: string;
  route: string;
  cwd: string;
  target?: PetLongTaskCompletionTarget;
  workspaces: ReadonlyMap<string, string | null>;
  reusable: ReadonlyMap<string, Candidate>;
  disclosed: readonly PetReusableSessionOption[];
  current(): boolean;
  attachments(): Promise<InputAttachmentMeta[]>;
  refreshWorkspace(path: string): Promise<boolean>;
  refreshSession(id: string, candidate: Candidate): Promise<boolean>;
  receipts: Receipts;
  readTask(id: string): Promise<PetLongTask | undefined>;
  start: NonNullable<PetDispatchOptions["startWorkSession"]>;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function started(task: PetLongTask): PetStartedDelegation {
  return {
    taskId: task.id,
    task: task.objective,
    sessionId: task.sessionId,
    clientMessageId: task.originClientMessageId,
    requestClientMessageId: task.requestClientMessageId,
    workspacePath: task.workspacePath,
    ...(task.executionBackend && { executionBackend: task.executionBackend }),
    reusedSession: task.sessionId !== petDelegationSessionId(task.originClientMessageId),
  };
}

/** A capability held only while its authenticated manager input is executing. */
export class PetImmediateTurn {
  readonly token = randomUUID();
  readonly prefix: string;
  private readonly seen = new Set<string>();
  private readonly invocations = new Map<
    string,
    { kind: string; result: Promise<ImmediateDelegationReceipt> }
  >();
  private readonly selectors = new Map<string, ImmediateDelegationReceipt>();
  private constructor(
    private readonly turn: Turn,
    private readonly restored: Set<string>,
  ) {
    this.prefix = PetImmediateTurn.prefix(turn);
  }
  private static prefix(turn: Turn) {
    return (
      "mimi-launch-v1:" + hash(JSON.stringify([turn.sessionId, turn.route, turn.messageId])) + ":"
    );
  }
  static async open(turn: Turn): Promise<PetImmediateTurn> {
    const previous = await turn.receipts.delegationReceipts(turn.sessionId, this.prefix(turn));
    return new PetImmediateTurn(turn, new Set(previous.map((row) => row.id)));
  }
  private assertCurrent() {
    if (!this.turn.current()) throw Error("This Mimi turn no longer owns the dispatch");
  }
  async request(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<ImmediateDelegationReceipt> {
    if (sessionId !== this.turn.sessionId || args.token !== this.token)
      throw Error("Mimi dispatch belongs to a different turn");
    this.assertCurrent();
    if (typeof args.callId !== "string" || !args.callId.trim() || args.callId.length > 256)
      throw Error("Missing stable tool invocation identity");
    const id = this.prefix + hash(args.callId);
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
    const claim = await turn.receipts.claim(turn.sessionId, id, 0, kind);
    if (!claim.claimed && claim.receipt.kind !== kind)
      throw Error("Mimi invocation already has different arguments");
    if (!claim.claimed && claim.receipt.phase === "completed" && !claim.receipt.ok)
      throw Error(claim.receipt.error);
    let submitted = false;
    try {
      const entry = parsePetWorkDelegation(raw);
      if (
        !entry ||
        entry.objective.length > 8000 ||
        entry.executionBackend === "codex" ||
        !turn.workspaces.has(entry.workspaceId)
      )
        throw Error("Invalid or unavailable Mimi delegation target");
      const decision = normalizePetWorkDelegation(entry, turn.disclosed);
      if (!decision.ok) throw Error(decision.error);
      const workspacePath = turn.workspaces.get(entry.workspaceId) ?? null;
      if (workspacePath !== null && !(await turn.refreshWorkspace(workspacePath)))
        throw Error("Workspace authorization changed");
      const reusable = entry.reusableSessionId
        ? turn.reusable.get(entry.reusableSessionId)
        : undefined;
      if (entry.reusableSessionId && (!reusable || reusable.workspaceId !== entry.workspaceId))
        throw Error("Reusable Session is unavailable");
      const selected = selectPetChatAttachments(await turn.attachments(), entry.objective);
      if (claim.claimed) {
        if (reusable && !(await turn.refreshSession(entry.reusableSessionId!, reusable)))
          throw Error("Reusable Session is no longer available for delegation");
        this.assertCurrent();
        submitted = true;
        await turn.start({
          clientMessageId: id,
          requestClientMessageId: turn.messageId,
          workspacePath,
          task: entry.objective,
          ...(reusable && { targetSessionId: reusable.sessionId }),
          ...(selected.length && {
            inputAttachments: { cwd: turn.cwd, sessionId: turn.sessionId, attachments: selected },
          }),
          ...(turn.target && { completionTarget: turn.target }),
        });
      }
    } catch (error) {
      if (claim.claimed) {
        // Once submitted, only the task ledger can distinguish refusal from a lost response.
        const task = submitted ? await turn.readTask(petDelegationTaskId(id)) : undefined;
        if (!submitted || (task?.status === "failed" && !task.startedAt && !task.runId)) {
          await turn.receipts.record(turn.sessionId, id, 0, {
            kind,
            ok: false,
            error: String(error instanceof Error ? error.message : error).slice(0, 2000),
            completedAt: Date.now(),
          });
          throw error;
        }
        if (!task?.startedAt && !task?.runId)
          throw Error(
            "The original launch is awaiting confirmation. Check its task ledger before taking further action.",
            { cause: error },
          );
      } else throw error;
    }
    const task = await turn.readTask(petDelegationTaskId(id));
    if (
      !task?.clientMessageId ||
      task.originClientMessageId !== id ||
      (!task.startedAt && !task.runId)
    )
      throw Error("The original launch is awaiting confirmation");
    const receipt: ImmediateDelegationReceipt = {
      taskId: task.id,
      sessionId: task.sessionId,
      status: task.status,
      attempt: task.attempt,
      clientMessageId: task.clientMessageId,
      ...(task.runId && { runId: task.runId }),
      selector: randomUUID(),
    };
    if (claim.claimed || claim.receipt.phase === "claimed")
      await turn.receipts.record(turn.sessionId, id, 0, {
        kind,
        ok: true,
        result: { taskId: task.id },
        completedAt: Date.now(),
      });
    this.assertCurrent();
    this.selectors.set(receipt.selector, receipt);
    return receipt;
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
      (task.startedAt || task.runId)
        ? [started(task)]
        : [],
    );
  }
}
