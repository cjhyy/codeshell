import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { mimiGatewayChannel, mimiGatewayMessageId } from "./mimi-gateway-ids.js";
import type {
  MimiGatewayInput,
  MimiGatewayNative,
  MimiGatewayResult,
  MimiReplyOperations,
} from "./mimi-gateway-turn-contract.js";
import type { MimiChatAttachment } from "../browser/mimi-chat.js";
import type { PetDispatchResult, PetDispatchService } from "./pet-dispatch-service.js";
import type { HostedMimiChat } from "./mimi-chat.js";

type ChatTurn = Extract<PetDispatchResult, { type: "chat" }>;

/** The model's own last words in a worker run result. */
export function mimiWorkerText(result: unknown): string {
  const text = (result as { text?: unknown } | undefined)?.text;
  return typeof text === "string" ? text : "";
}

export interface MimiGatewayTurnDeps {
  manager: Pick<PetDispatchService, "getSessionId" | "dispatch"> &
    Partial<Pick<PetDispatchService, "takeAbsorbingTurn">>;
  /** The Host's stable text hash behind an IM message's id. */
  promptHash(text: string): string;
  admitTyping?(id: string, origin: NonNullable<MimiGatewayInput["origin"]>): void;
  native: {
    [K in keyof MimiGatewayNative]: (...args: Parameters<MimiGatewayNative[K]>) => Promise<void>;
  };
  render(
    input: MimiReplyOperations["mimi/renderReply"]["input"],
  ): Promise<MimiReplyOperations["mimi/renderReply"]["result"]>;
  chat: Pick<HostedMimiChat, "owner" | "finishTurn" | "updateQuietly">;
}

function chatAttachments(attachments: MimiGatewayInput["attachments"]): MimiChatAttachment[] {
  return attachments.map(({ kind, path, absPath, mime, originalName }) => ({
    kind: kind === "image" ? "image" : "file",
    name: originalName || basename(path),
    path: absPath,
    ...(mime && { mime }),
  }));
}

export async function runMimiGatewayTurn(
  input: MimiGatewayInput,
  deps: MimiGatewayTurnDeps,
): Promise<MimiGatewayResult> {
  if (
    (await deps.manager.getSessionId()) !== input.sessionId ||
    input.attachments.some((file) => file.sessionId !== input.sessionId)
  )
    throw Error("Mimi gateway Session changed");
  if (input.entrance === "mobile-app") return runMobileAppTurn(input, deps);
  const { origin, attachments } = input;
  const channel = mimiGatewayChannel(origin);
  const clientMessageId = mimiGatewayMessageId(origin, deps.promptHash);
  const owned = chatAttachments(attachments);
  await deps.chat.owner({
    id: clientMessageId,
    text: input.message.trim(),
    from: channel,
    ...(owned.length > 0 && { attachments: owned }),
  });
  await deps.native.submitted();
  let result: PetDispatchResult;
  try {
    result = await deps.manager.dispatch({
      type: "chat",
      message: input.handoff ?? input.message,
      clientMessageId,
      ...(attachments.length > 0 && { attachments }),
      ...(origin &&
        input.typingRequestId &&
        deps.admitTyping && {
          onAdmitted: () => deps.admitTyping!(input.typingRequestId!, origin),
        }),
      source: {
        kind: "im-gateway",
        ...(input.handoff && { originalMessage: input.message }),
        ...(!origin?.messageId && { unstableMessageId: true }),
        channel,
        ...(origin?.senderId && { senderId: origin.senderId }),
        ...(origin?.accountId && { accountId: origin.accountId }),
        ...(origin?.threadId && { threadId: origin.threadId }),
        isDirectMessage: origin?.isDirectMessage === true,
        capabilities: origin?.capabilities ?? {
          inbound: { text: true, attachments: [] },
          outbound: { text: true, button: "link", attachments: [] },
        },
        ...(origin?.channels && { channels: origin.channels }),
        ...(origin && { target: origin.target }),
      },
    });
  } catch (thrown) {
    await deps.chat.finishTurn(failedTurn(clientMessageId, thrown));
    throw thrown;
  }
  if (!result.ok) {
    await deps.chat.finishTurn(failedTurn(clientMessageId, Error(result.message ?? result.code)));
    throw Error(result.message ?? result.code);
  }
  if (result.type !== "chat") throw Error("Mimi Pet 返回了非聊天结果");
  await deps.native.attachmentsSent().catch(() => {});
  if (result.suppressReply)
    return {
      text: "",
      petSessionId: result.petSessionId,
      reason:
        (result.result as { reason?: unknown } | undefined)?.reason === "task_receipt"
          ? "task_receipt"
          : "steered",
      suppressReply: true,
    };
  const enriched = await deps.render({
    baseText: result.authoritativeReply ?? mimiWorkerText(result.result),
    executions: result.hostActions,
    options: {
      authoritativeBaseText: !!result.authoritativeReply,
      attachmentKinds: origin?.capabilities.outbound.attachments.filter((kind) =>
        ["image", "file", "audio", "video"].includes(kind),
      ),
    },
  });
  // What the chat shows is what the owner gets on this channel.
  await deps.chat.finishTurn({
    answers: clientMessageId,
    result,
    progress: false,
    render: async () => enriched,
  });
  const worker = result.result as { reason?: unknown } | undefined;
  return {
    text: enriched.text,
    petSessionId: result.petSessionId,
    ...(typeof worker?.reason === "string" && { reason: worker.reason }),
    ...(enriched.button && { button: enriched.button }),
    ...(enriched.attachments.length > 0 && { attachments: enriched.attachments }),
  };
}

function failedTurn(answers: string, thrown: unknown) {
  return {
    answers,
    result: { thrown },
    progress: false,
    render: async () => ({ text: "" }),
  };
}

/** Phone-chosen ids are namespaced so they never collide with IM or desktop turns. */
const MOBILE_CLIENT_MESSAGE_ID = /^mobile-[A-Za-z0-9_-]{8,100}$/;

/**
 * The owner's paired phone app. Like the desktop Mimi window, the turn keeps
 * desktop reply semantics; the phone reads the reply from Mimi's chat. The
 * returned text only serves older phone apps.
 */
async function runMobileAppTurn(
  input: MimiGatewayInput,
  deps: MimiGatewayTurnDeps,
): Promise<MimiGatewayResult> {
  if (
    input.origin ||
    input.handoff ||
    input.typingRequestId ||
    input.attachments.some(
      (file) => file.origin !== "mobile" || (file.kind !== "image" && file.kind !== "file"),
    )
  )
    throw Error("Invalid phone Mimi turn");
  const message = input.message.trim();
  const clientMessageId =
    input.clientMessageId && MOBILE_CLIENT_MESSAGE_ID.test(input.clientMessageId)
      ? input.clientMessageId
      : `mobile-${randomUUID()}`;
  const owned = chatAttachments(input.attachments);
  await deps.chat.owner({
    id: clientMessageId,
    text: message,
    from: "phone",
    ...(owned.length > 0 && { attachments: owned }),
  });
  await deps.native.submitted();
  let result: PetDispatchResult;
  try {
    result = await deps.manager.dispatch({
      type: "chat",
      message: input.message,
      clientMessageId,
      entrance: "mobile-app",
      ...(input.attachments.length > 0 && { attachments: input.attachments }),
    });
  } catch (thrown) {
    await deps.chat.finishTurn(failedTurn(clientMessageId, thrown));
    throw thrown;
  }
  if (!result.ok) {
    await deps.chat.finishTurn(failedTurn(clientMessageId, Error(result.message ?? result.code)));
    throw Error(result.message ?? result.code);
  }
  if (result.type !== "chat") throw Error("Mimi Pet 返回了非聊天结果");
  if (input.attachments.length > 0) await deps.native.attachmentsSent().catch(() => {});
  if (result.suppressReply) {
    // Merged into a running turn: that turn's final reply answers this
    // message too. Its own caller writes the chat rows.
    const absorbed = await absorbingReply(deps, clientMessageId);
    if (absorbed) return { text: absorbed, petSessionId: result.petSessionId, reason: "steered" };
    return {
      text: "",
      petSessionId: result.petSessionId,
      reason:
        (result.result as { reason?: unknown } | undefined)?.reason === "task_receipt"
          ? "task_receipt"
          : "steered",
      suppressReply: true,
    };
  }
  const enriched = await renderDesktopReply(deps, result);
  await deps.chat.finishTurn({
    answers: clientMessageId,
    result,
    progress: true,
    render: async () => enriched,
  });
  const worker = result.result as { reason?: unknown } | undefined;
  return {
    text: enriched.text,
    petSessionId: result.petSessionId,
    ...(typeof worker?.reason === "string" && { reason: worker.reason }),
  };
}

function renderDesktopReply(deps: MimiGatewayTurnDeps, turn: ChatTurn) {
  return deps.render({
    baseText: turn.authoritativeReply ?? mimiWorkerText(turn.result),
    executions: turn.hostActions,
    options: { authoritativeBaseText: !!turn.authoritativeReply },
  });
}

async function absorbingReply(
  deps: MimiGatewayTurnDeps,
  clientMessageId: string,
): Promise<string | undefined> {
  const turn = deps.manager.takeAbsorbingTurn?.(clientMessageId);
  const leader = turn && (await turn.catch(() => undefined));
  if (!leader?.ok || leader.type !== "chat" || leader.suppressReply) return undefined;
  const { text } = await renderDesktopReply(deps, leader);
  return text.trim() ? text : undefined;
}
