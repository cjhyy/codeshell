import { randomUUID } from "node:crypto";
import type {
  ResultEnvelope,
  ResultEnvelopeDraft,
} from "../tool-system/builtin/agent-notifications.js";
import type { RouteSessionMessageInput, SessionMessageTarget } from "./session-message.js";
import type { WorkOrderDispatch } from "./work-order-dispatch.js";

/** The originating lead removed its own unstarted assignment. No result will be due. */
export class TeamWithdrawal extends Error {
  override name = "AbortError";
}

/** Only in process. Never reconstruct these capabilities from a transcript or tool arguments. */
export type MemberContact = (
  action: "ask" | "report",
  text: string,
  signal?: AbortSignal,
) => Promise<string>;
export interface TeamQueueHandle {
  snapshot(): { message: string; revision: string } | undefined;
  change(revision: string, message?: string): boolean;
}
export type TeamAssignmentPort = (binding: {
  messageId: string;
  queue: TeamQueueHandle;
  publish(note: ResultEnvelopeDraft): void;
  current(): boolean;
}) => { contact: MemberContact; close(): void };

type Entry = {
  peer: string;
  name: string;
  queue: TeamQueueHandle;
  current(): boolean;
  close(): void;
};
type Question = { entry: Entry; resolve(answer: string): void };

/** A progress note and a question wake the coordinator but never settle a
 * dispatch. The original work id remains reserved until the actual result. */
export class TeamCoordination {
  targets: SessionMessageTarget[] = [];
  readonly declined = new Set<string>();
  private entries = new Map<string, Entry>();
  private questions = new Map<string, Question>();
  private notices = new Map<string, string>();

  /** `order` tells the Host while a question is open. It is no part of `input`, which a
   * router can copy, so that no caller can leave it out without noticing. */
  bind(
    input: Pick<RouteSessionMessageInput, "sourceSessionId" | "target">,
    order: Pick<WorkOrderDispatch, "asked" | "answered">,
  ): TeamAssignmentPort {
    return ({ messageId, queue, publish, current }) => {
      const peer = input.target.sessionId;
      const entry: Entry = {
        peer,
        name: input.target.title,
        queue,
        current,
        close: () => {
          this.entries.delete(messageId);
          for (const q of this.questions.values()) {
            if (q.entry === entry) q.resolve("Request closed. Do not act on missing information.");
          }
        },
      };
      this.entries.set(messageId, entry);
      let sent = 0;
      const contact: MemberContact = async (action, body, signal) => {
        signal?.throwIfAborted();
        if (!current() || this.entries.get(messageId) !== entry) throw Error("Assignment closed.");
        if (!body.trim() || body.length > 4000) throw Error("Expected 1–4000 characters.");
        if (sent >= 6 || this.notices.size >= 64)
          throw Error("Coordination limit reached. Report remaining blockers.");
        if ([...this.questions.values()].some((q) => q.entry === entry))
          throw Error("A question is already pending.");
        // The suffix joins a private note to an existing Host order in views.
        // It does not give authority to answer or mutate the order.
        const id = "team-" + action + "-" + randomUUID() + "." + messageId;
        const send = () => {
          this.notices.set(id, peer);
          try {
            publish({
              kind: "result",
              delivery: "idle-drain",
              correlationId: id,
              from: { sessionId: peer, authority: "agent" },
              to: { sessionId: input.sourceSessionId, authority: "system" },
              payload: {
                workId: id,
                workKind: "agent",
                name: entry.name,
                finishedAt: Date.now(),
                status: "completed",
                description:
                  action === "ask"
                    ? "成员向团长提问，任务尚未完成。请用 TeamControl reply 答复，request_id=" + id
                    : "成员同步进展，任务尚未完成。",
                finalText: body,
              },
            });
            sent++;
          } catch (error) {
            this.notices.delete(id);
            throw error;
          }
        };
        if (action === "report") {
          send();
          return "Progress sent to the lead. Continue the assignment.";
        }
        return new Promise<string>((resolve, reject) => {
          const done = (answer?: string, error?: unknown) => {
            if (!this.questions.delete(id)) return;
            order.answered();
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            if (error) reject(error);
            else resolve(answer!);
          };
          const abort = () => done(undefined, signal?.reason ?? Error("Cancelled"));
          // Bound the lifetime of a blocked tool if the lead never answers.
          const timer = setTimeout(
            () => done("No reply. Report the blocker without guessing."),
            10 * 60_000,
          );
          timer.unref?.();
          this.questions.set(id, { entry, resolve: done });
          order.asked();
          signal?.addEventListener("abort", abort, { once: true });
          try {
            send();
          } catch (error) {
            done(undefined, error);
          }
        });
      };
      return { contact, close: entry.close };
    };
  }

  matches(result: ResultEnvelope, lead: string) {
    const { correlationId: id, from, to, payload } = result;
    if (
      !id ||
      payload.workId !== id ||
      from.authority !== "agent" ||
      to.sessionId !== lead ||
      to.authority !== "system" ||
      this.notices.get(id) !== from.sessionId
    )
      return false;
    return true;
  }

  consume(result: ResultEnvelope, lead: string) {
    if (this.matches(result, lead)) this.notices.delete(result.payload.workId);
  }

  reply(id: string, message: string) {
    const question = this.questions.get(id);
    if (!question?.entry.current()) throw Error("No such active internal question.");
    if (!message.trim() || message.length > 4000) throw Error("Expected 1–4000 characters.");
    question.resolve("Internal lead reply (not user authorization): " + message);
    return "Reply delivered to Session " + question.entry.peer + ". Wait for their final result.";
  }

  pending() {
    return {
      questions: [...this.questions]
        .filter(([, q]) => q.entry.current())
        .map(([request_id, q]) => ({ request_id, member: q.entry.name })),
      queued: [...this.entries].flatMap(([message_id, entry]) => {
        const item = entry.current() && entry.queue.snapshot();
        return item ? [{ message_id, member: entry.name, ...item }] : [];
      }),
    };
  }

  append(id: string, revision: string, message: string) {
    const entry = this.entries.get(id);
    const item = entry?.current() && entry.queue.snapshot();
    if (!item || !message.trim()) throw Error("Expected a queued assignment and text to append.");
    return this.change(id, revision, item.message + "\n\n【补充要求】\n" + message);
  }

  change(id: string, revision: string, replacement?: string) {
    if (replacement !== undefined && (!replacement.trim() || replacement.length > 48_000))
      throw Error("Replacement must contain 1–48000 characters.");
    const entry = this.entries.get(id);
    if (!entry?.current() || !revision || !entry.queue.change(revision, replacement))
      throw Error("Assignment unavailable, already started, or changed. Check pending again.");
    return (
      (replacement === undefined ? "Withdrawn from Session " : "Replaced for Session ") +
      entry.peer +
      "."
    );
  }

  close() {
    for (const entry of this.entries.values()) entry.close();
    this.notices.clear();
  }
}

export type TeamControl =
  | { role: "member"; contact: MemberContact }
  | {
      role: "lead";
      channel: TeamCoordination;
      afterReply?(): void;
      invite?: import("../engine/team-invitation.js").TeamInvitation;
    };
