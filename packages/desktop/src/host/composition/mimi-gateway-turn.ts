import { createHash, randomUUID } from "node:crypto";
import { stablePromptHash } from "@cjhyy/code-shell-server/storage";
import type {
  MimiGatewayInput,
  MimiGatewayNative,
  MimiGatewayResult,
  MimiReplyOperations,
} from "../../shared/mimi-gateway-turn.js";
import type {
  PetDispatchService,
  PetPendingNoticeSource,
} from "../../main/pet/pet-dispatch-service.js";
import {
  completePetHostActionReceipt,
  type PetHostActionReceiptRecorder,
} from "../../main/pet/pet-host-action-completion.js";

export async function runMimiGatewayTurn(
  input: MimiGatewayInput,
  deps: {
    manager: Pick<PetDispatchService, "getSessionId" | "dispatch"> &
      Partial<Pick<PetDispatchService, "takeAbsorbingTurn">>;
    pending?: PetPendingNoticeSource;
    admitTyping?(id: string, origin: NonNullable<MimiGatewayInput["origin"]>): void;
    native: {
      [K in keyof MimiGatewayNative]: (...args: Parameters<MimiGatewayNative[K]>) => Promise<void>;
    };
    render(
      input: MimiReplyOperations["mimi/renderReply"]["input"],
    ): Promise<MimiReplyOperations["mimi/renderReply"]["result"]>;
    receipt: PetHostActionReceiptRecorder;
    onReceiptError(error: unknown): void;
  },
): Promise<MimiGatewayResult> {
  if (
    (await deps.manager.getSessionId()) !== input.sessionId ||
    input.attachments.some((file) => file.sessionId !== input.sessionId)
  )
    throw Error("Mimi gateway Session changed");
  if (input.entrance === "mobile-app") return runMobileAppTurn(input, deps);
  const { origin, attachments } = input;
  const channel =
    origin?.channel
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .slice(0, 32) || "unknown";
  const scopedMessageKey = origin?.messageId && (origin.accountId || origin.threadId)
    ? createHash("sha256").update(JSON.stringify([
        origin.channel, origin.target, origin.senderId, origin.messageId, origin.accountId, origin.threadId,
      ])).digest("hex")
    : undefined;
  const clientMessageId = origin?.messageId
    ? `im:${channel}:${scopedMessageKey ?? stablePromptHash([origin.channel, origin.target, origin.senderId, origin.messageId].join("\0"))}`
    : `im:${channel}:${randomUUID()}`;
  await deps.native.submitted({
    kind: "user-submitted",
    clientMessageId,
    message: input.message.trim(),
    createdAt: Date.now(),
    ...(origin && { origin }),
    ...(attachments.length > 0 && {
      attachments: attachments.map(({ kind, path, absPath, sessionId, mime, originalName }) => ({
        kind,
        path,
        absPath,
        sessionId,
        ...(mime && { mime }),
        ...(originalName && { originalName }),
      })),
    }),
  });
  const result = await deps.manager.dispatch({
    type: "chat",
    message: input.handoff ?? input.message,
    clientMessageId,
    ...(attachments.length > 0 && { attachments }),
    ...(deps.pending && { pendingNotices: deps.pending }),
    ...(origin &&
      input.typingRequestId &&
      deps.admitTyping && {
        onAdmitted: () => deps.admitTyping!(input.typingRequestId!, origin),
      }),
    source: {
      kind: "im-gateway",
      ...(input.handoff && {
        originalMessage: input.message,
        referencedTaskId: input.referencedTaskId,
      }),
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
  if (!result.ok) throw Error(result.message ?? result.code);
  await deps.native.dispatched();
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
  const worker = result.result as { text?: unknown; reason?: unknown } | undefined;
  const enriched = await deps.render({
    baseText: result.authoritativeReply ?? (typeof worker?.text === "string" ? worker.text : ""),
    executions: result.hostActions,
    options: {
      authoritativeBaseText: !!result.authoritativeReply,
      attachmentKinds: origin?.capabilities.outbound.attachments.filter((kind) =>
        ["image", "file", "audio", "video"].includes(kind),
      ),
    },
  });
  const replaces =
    !!result.authoritativeReply ||
    !!result.hostActions?.some(
      (action) => action.kind === "gatewayReply" || action.kind === "sessionBind",
    );
  if (replaces || result.hostActions?.some((action) => action.kind === "outboundMessage")) {
    try {
      await completePetHostActionReceipt({
        recorder: deps.receipt,
        input: {
          petSessionId: result.petSessionId,
          clientMessageId,
          executions: result.hostActions ?? [],
          authoritativeMessage: enriched.text,
          ...(result.contextCleared && { userMessage: input.message.trim() }),
          ...(replaces && { replaceAssistant: true, deliveryChannel: channel }),
        },
        publish: (event) => deps.native.completed(event),
      });
    } catch (e) {
      deps.onReceiptError(e);
    }
  }
  return {
    text: enriched.text,
    petSessionId: result.petSessionId,
    ...(typeof worker?.reason === "string" && { reason: worker.reason }),
    ...(enriched.button && { button: enriched.button }),
    ...(enriched.attachments.length > 0 && { attachments: enriched.attachments }),
  };
}

/** Phone-chosen ids are namespaced so they never collide with IM or desktop turns. */
const MOBILE_CLIENT_MESSAGE_ID = /^mobile-[A-Za-z0-9_-]{8,100}$/;

/**
 * The owner's paired phone app. Like the desktop Mimi window, the reply is the
 * turn's own assistant text in Mimi's Session (which the phone displays), not a
 * route-bound GatewayReply; the returned text only serves older phone apps.
 */
async function runMobileAppTurn(
  input: MimiGatewayInput,
  deps: Parameters<typeof runMimiGatewayTurn>[1],
): Promise<MimiGatewayResult> {
  if (input.origin || input.attachments.length > 0 || input.handoff)
    throw Error("Invalid phone Mimi turn");
  const message = input.message.trim();
  const clientMessageId =
    input.clientMessageId && MOBILE_CLIENT_MESSAGE_ID.test(input.clientMessageId)
      ? input.clientMessageId
      : `mobile-${randomUUID()}`;
  await deps.native.submitted({
    kind: "user-submitted",
    clientMessageId,
    message,
    createdAt: Date.now(),
  });
  const result = await deps.manager.dispatch({
    type: "chat",
    message: input.message,
    clientMessageId,
    entrance: "mobile-app",
  });
  if (!result.ok) throw Error(result.message ?? result.code);
  await deps.native.dispatched();
  if (result.type !== "chat") throw Error("Mimi Pet 返回了非聊天结果");
  if (result.suppressReply) {
    // Merged into a running turn: that turn's final reply answers this
    // message too. Its own caller records receipts; the phone only needs the
    // text for its reply lookup.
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
  // Same durable receipt as a desktop Mimi turn (see pet-ipc).
  if (result.authoritativeReply || result.hostActions?.length) {
    try {
      await completePetHostActionReceipt({
        recorder: deps.receipt,
        input: {
          petSessionId: result.petSessionId,
          clientMessageId,
          executions: result.hostActions ?? [],
          ...(result.contextCleared && { userMessage: message }),
          ...(result.authoritativeReply && {
            baseMessage: result.authoritativeReply,
            replaceAssistant: true,
          }),
        },
        publish: (event) => deps.native.completed(event),
      });
    } catch (e) {
      deps.onReceiptError(e);
    }
  }
  const worker = result.result as { text?: unknown; reason?: unknown } | undefined;
  const enriched = await deps.render({
    baseText: result.authoritativeReply ?? (typeof worker?.text === "string" ? worker.text : ""),
    executions: result.hostActions,
    options: { authoritativeBaseText: !!result.authoritativeReply, attachmentKinds: [] },
  });
  return {
    text: enriched.text,
    petSessionId: result.petSessionId,
    ...(typeof worker?.reason === "string" && { reason: worker.reason }),
  };
}

async function absorbingReply(
  deps: Parameters<typeof runMimiGatewayTurn>[1],
  clientMessageId: string,
): Promise<string | undefined> {
  const turn = deps.manager.takeAbsorbingTurn?.(clientMessageId);
  const leader = turn && (await turn.catch(() => undefined));
  if (!leader?.ok || leader.type !== "chat" || leader.suppressReply) return undefined;
  const worker = leader.result as { text?: unknown } | undefined;
  const { text } = await deps.render({
    baseText: leader.authoritativeReply ?? (typeof worker?.text === "string" ? worker.text : ""),
    executions: leader.hostActions,
    options: { authoritativeBaseText: !!leader.authoritativeReply, attachmentKinds: [] },
  });
  return text.trim() ? text : undefined;
}
