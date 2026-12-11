import { randomUUID } from "node:crypto";
import {
  markAttachmentsSent,
  stageFileBytes,
  stageImageBytes,
  type InputAttachmentMeta,
} from "@cjhyy/code-shell-server/storage";
import type { PetChatControlRequest, PetChatControlResult } from "../im-gateway-control-server.js";
import { resolveNoRepoCwd } from "../agent-bridge.js";
import type { PetNoticeWiring } from "../pet/pet-notice-wiring.js";
import type { PetImDecisions } from "../pet/pet-im-decisions.js";
import type { NativeMimiDispatch } from "../desktop-host/mimi-dispatch-client.js";
import type { MimiDispatchService } from "../../shared/mimi-dispatch.js";
import type { MimiChatEntryInput } from "../../shared/mimi-chat.js";
import { mimiGatewayChannel, mimiGatewayMessageId } from "../pet/mimi-gateway-ids.js";

interface MimiGatewayShellOptions {
  host: Pick<NativeMimiDispatch, "gatewayTurn">;
  dispatcher(): MimiDispatchService | null;
  decisions(): PetImDecisions | null;
  notices(): PetNoticeWiring | null;
  /** Adds rows to Mimi's chat (through the Desktop Host, its only writer). */
  chat(entries: MimiChatEntryInput[]): Promise<unknown>;
}

const PHONE_MESSAGE_ID = /^mobile-[A-Za-z0-9_-]{8,100}$/;

/** An answer to an open item never reaches Mimi; the chat still shows both sides. */
async function recordDecisionReply(
  options: MimiGatewayShellOptions,
  request: PetChatControlRequest,
  mobileApp: MobileAppPetChatEntrance | undefined,
  reply: string,
): Promise<void> {
  const id = mobileApp
    ? mobileApp.clientMessageId && PHONE_MESSAGE_ID.test(mobileApp.clientMessageId)
      ? mobileApp.clientMessageId
      : `mobile-${randomUUID()}`
    : mimiGatewayMessageId(request.origin);
  await options
    .chat([
      {
        id,
        who: "you",
        kind: "text",
        text: request.message.trim(),
        from: mobileApp ? "phone" : mimiGatewayChannel(request.origin),
      },
      { id: `reply:${id}`, who: "mimi", kind: "text", text: reply, answers: id },
    ])
    .catch(() => undefined);
}
/** Main-only entrance for the paired phone app; IM control requests never carry it. */
export interface MobileAppPetChatEntrance {
  clientMessageId?: string;
  /** The message reached Mimi's queue (published to the desktop Mimi window). */
  accepted?(): void;
}

export async function dispatchGatewayPetChat(
  options: MimiGatewayShellOptions,
  request: PetChatControlRequest,
  mobileApp?: MobileAppPetChatEntrance,
): Promise<PetChatControlResult> {
  if (mobileApp && (request.origin || request.attachments?.length))
    throw new Error("Invalid phone Mimi message");
  const dispatcher = options.dispatcher();
  if (!dispatcher) throw new Error("Mimi Pet 尚未就绪，请稍后重试");
  const sessionId = await dispatcher.getSessionId();
  // A reply to an open item (a decision prompt, a goal pause, a result) is read
  // against those items first, before Mimi, a Session binding or the chat
  // scheduler can take it as a new task or as inferred authorization.
  const decisionReply = await options.decisions()?.reply(request);
  if (typeof decisionReply === "string") {
    await recordDecisionReply(options, request, mobileApp, decisionReply);
    return { text: decisionReply, petSessionId: sessionId };
  }
  // "交给 Mimi": Mimi's turn gets the notice's data with the owner's request;
  // the item is used once that turn is dispatched, and freed if it never is.
  try {
    const attachments = await stageGatewayAttachments(request, sessionId);
    const replay = options.notices()?.inboundReplay(request.origin);
    try {
      return await options.host.gatewayTurn(
        {
          sessionId,
          message: request.message,
          origin: request.origin,
          ...(request.typingRequestId && { typingRequestId: request.typingRequestId }),
          ...(mobileApp && {
            entrance: "mobile-app" as const,
            ...(mobileApp.clientMessageId && { clientMessageId: mobileApp.clientMessageId }),
          }),
          handoff: decisionReply?.handoff,
          ...(decisionReply?.referencedTaskId && {
            referencedTaskId: decisionReply.referencedTaskId,
          }),
          attachments,
        },
        {
          submitted: () => mobileApp?.accepted?.(),
          dispatched: () => {
            replay?.finish();
            void decisionReply?.dispatched();
          },
          attachmentsSent: () => markAttachmentsSent(resolveNoRepoCwd(), sessionId, attachments),
        },
        replay,
      );
    } finally {
      replay?.finish();
    }
  } finally {
    decisionReply?.abandoned();
  }
}

async function stageGatewayAttachments(request: PetChatControlRequest, sessionId: string) {
  const cwd = resolveNoRepoCwd();
  const attachments: InputAttachmentMeta[] = [];
  let totalBytes = 0;
  for (const input of request.attachments ?? []) {
    const bytes = decodeGatewayAttachment(input.dataBase64, input.size);
    totalBytes += bytes.byteLength;
    if (bytes.byteLength > 10 * 1024 * 1024 || totalBytes > 20 * 1024 * 1024) {
      throw new Error("IM 附件超过大小限制");
    }
    if (input.kind === "image") {
      attachments.push(
        await stageImageBytes({
          cwd,
          sessionId,
          name: input.name,
          mime: input.mimeType ?? "application/octet-stream",
          bytes,
          origin: "im-gateway",
        }),
      );
    } else {
      attachments.push(
        await stageFileBytes({
          cwd,
          sessionId,
          name: input.name,
          mime: input.mimeType,
          bytes,
          origin: "im-gateway",
        }),
      );
    }
  }

  return attachments;
}

function decodeGatewayAttachment(dataBase64: string, expectedSize: number): Buffer {
  if (
    dataBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64) ||
    dataBase64.length > 28 * 1024 * 1024
  ) {
    throw new Error("IM 附件不是有效的 base64 数据");
  }
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.byteLength !== expectedSize) throw new Error("IM 附件大小校验失败");
  return bytes;
}
