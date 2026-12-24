import {
  mimiRunEnding,
  mimiTurnRows,
  type MimiRenderedReply,
} from "../../main/pet/mimi-chat-turn-rows.js";
import type { PetDispatchResult } from "../../main/pet/pet-dispatch-service.js";
import type {
  MimiChatChange,
  MimiChatDelivery,
  MimiChatDeliveryUpdate,
  MimiChatEntryInput,
  MimiChatLine,
  MimiChatOperations,
  MimiChatPage,
  MimiChatPatch,
  MimiChatReadInput,
  MimiChatWorkerOperations,
} from "@cjhyy/code-shell-pet/browser";
import type { MimiWorkCommand, MimiWorkSnapshot } from "../../shared/mimi-work-memory.js";
import type { MimiBusinessMethods } from "./mimi-business-methods.js";

type ChatResult = { lines: MimiChatLine[] };

/** The owner of Mimi's chat log. */
export interface MimiChatWorker {
  mimiChat<K extends keyof MimiChatWorkerOperations>(
    method: K,
    input: MimiChatWorkerOperations[K]["input"],
    permit?: Int32Array,
  ): Promise<MimiChatWorkerOperations[K]["result"]>;
}

/**
 * The divider a turn adds when it opened a new topic segment: it sits right
 * before the owner message that opened it and carries the carryover brief.
 */
export function mimiSegmentDivider(
  snapshot: MimiWorkSnapshot,
  command: MimiWorkCommand,
): MimiChatEntryInput[] {
  if (command.type !== "begin" || !snapshot.turn || !command.clientMessageId) return [];
  const segment = snapshot.segments.at(-1);
  if (segment?.boundaryBeforeMessageId !== command.clientMessageId) return [];
  return [
    {
      id: `divider:${segment.id}`,
      who: "system",
      kind: "divider",
      text: segment.brief ?? "",
      before: command.clientMessageId,
    },
  ];
}

/** How an owner turn's result is turned into the reply row. */
export interface MimiTurnEnd {
  /** The owner message that started the turn. */
  answers: string;
  result: PetDispatchResult | { thrown: unknown };
  /** Renders the reply exactly as the owner gets it. */
  render(result: Extract<PetDispatchResult, { type: "chat" }>): Promise<MimiRenderedReply>;
  /** Desktop and phone turns also show what Mimi said along the way. */
  progress: boolean;
  delivery?: MimiChatDelivery;
}

/**
 * The Desktop Host side of Mimi's chat: every writer goes through here, so a
 * line is pushed to the windows and phones only after it is on disk.
 */
export class HostedMimiChat {
  constructor(
    private readonly deps: {
      worker: MimiChatWorker;
      /** The current Mimi Session: the only one with a visible chat. */
      sessionId(): Promise<string>;
      changed(change: MimiChatChange): void;
      warn(message: string, error: unknown): void;
    },
  ) {}

  async append(entries: readonly MimiChatEntryInput[], permit?: Int32Array): Promise<ChatResult> {
    if (!entries.length) return { lines: [] };
    const petSessionId = await this.deps.sessionId();
    const result = await this.deps.worker.mimiChat(
      "mimi/chat.append",
      { petSessionId, entries: [...entries] },
      permit,
    );
    return this.publish(petSessionId, result);
  }

  async update(id: string, patch: MimiChatPatch, permit?: Int32Array): Promise<ChatResult> {
    const petSessionId = await this.deps.sessionId();
    const result = await this.deps.worker.mimiChat(
      "mimi/chat.update",
      { petSessionId, id, patch },
      permit,
    );
    return this.publish(petSessionId, result);
  }

  async delivery(
    key: string,
    update: MimiChatDeliveryUpdate,
    permit?: Int32Array,
  ): Promise<ChatResult> {
    const petSessionId = await this.deps.sessionId();
    const result = await this.deps.worker.mimiChat(
      "mimi/chat.delivery",
      { petSessionId, key, update },
      permit,
    );
    return this.publish(petSessionId, result);
  }

  async read(input: MimiChatReadInput): Promise<MimiChatPage> {
    const petSessionId = await this.deps.sessionId();
    return this.deps.worker.mimiChat("mimi/chat.read", {
      petSessionId,
      ...(typeof input?.beforeSeq === "number" && { beforeSeq: input.beforeSeq }),
      ...(typeof input?.limit === "number" && { limit: input.limit }),
    });
  }

  /** A display-only write: a failure is logged, never thrown into the turn. */
  appendQuietly(entries: readonly MimiChatEntryInput[]): Promise<void> {
    return this.append(entries).then(
      () => undefined,
      (error) => this.deps.warn("Mimi chat write failed", error),
    );
  }

  updateQuietly(id: string, patch: MimiChatPatch): Promise<void> {
    return this.update(id, patch).then(
      () => undefined,
      (error) => this.deps.warn("Mimi chat write failed", error),
    );
  }

  /** The owner's message, written before Mimi starts on it. */
  owner(entry: Omit<MimiChatEntryInput, "who" | "kind">): Promise<void> {
    return this.appendQuietly([{ ...entry, who: "you", kind: "text" }]);
  }

  /** Writes every row an owner turn produced, in one write. */
  async finishTurn(end: MimiTurnEnd): Promise<void> {
    try {
      await this.append(await this.turnRows(end));
    } catch (error) {
      this.deps.warn("Mimi chat turn write failed", error);
    }
  }

  methods(): MimiBusinessMethods<MimiChatOperations> {
    return {
      "mimi/chat.append": (input, grant) =>
        this.append(Array.isArray(input?.entries) ? input.entries : [], grant.permit),
      "mimi/chat.update": (input, grant) => {
        if (typeof input?.id !== "string") throw Error("Invalid Mimi chat row");
        return this.update(input.id, input.patch, grant.permit);
      },
      "mimi/chat.delivery": (input, grant) => {
        if (typeof input?.key !== "string") throw Error("Invalid Mimi chat delivery");
        return this.delivery(input.key, input.update, grant.permit);
      },
      "mimi/chat.read": (input) => this.read(input ?? {}),
    };
  }

  private async turnRows(end: MimiTurnEnd): Promise<MimiChatEntryInput[]> {
    const { answers, result } = end;
    if ("thrown" in result) {
      const error = result.thrown instanceof Error ? result.thrown.message : String(result.thrown);
      return mimiTurnRows({ answers, failure: { text: `这一轮出错了：${error}`, error } });
    }
    if (!result.ok)
      return mimiTurnRows({
        answers,
        failure: {
          text: result.message || "这一轮出错了。",
          error: result.code ?? result.message ?? "error",
        },
      });
    if (result.type !== "chat" || result.suppressReply) return [];
    const run = result.result as { reason?: unknown } | undefined;
    const ending = mimiRunEnding(run?.reason);
    const progress = end.progress
      ? await this.deps.worker
          .mimiChat("mimi/chat.turnProgress", {
            petSessionId: result.petSessionId,
            clientMessageId: answers,
          })
          .catch((error: unknown) => {
            this.deps.warn("Mimi turn progress unavailable", error);
            return null;
          })
      : null;
    const delegations = result.delegations ?? (result.delegation ? [result.delegation] : []);
    if (ending && "stopped" in ending)
      return mimiTurnRows({ answers, progress, delegations, stopped: true });
    const reply = await end.render(result);
    if (ending && !reply.text.trim() && !reply.attachments?.length)
      return mimiTurnRows({ answers, progress, delegations, failure: ending.failure });
    return mimiTurnRows({
      answers,
      progress,
      delegations,
      reply,
      ...(end.delivery && { delivery: end.delivery }),
    });
  }

  private publish(petSessionId: string, result: ChatResult): ChatResult {
    if (result.lines.length) this.deps.changed({ petSessionId, lines: result.lines });
    return result;
  }
}
