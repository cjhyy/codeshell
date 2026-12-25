import type { PetDispatchCommand } from "./pet-dispatch-service.js";
import { petContextOriginForSource } from "./pet-context-links.js";
import { ownerTurnRefusal } from "./pet-mimi-notice-changes.js";

/**
 * Mimi's notice tools exist only in the owner's turns (design §4.7): the
 * dispatcher withholds their host-action kinds otherwise (which hides all
 * four tools), and tells the gate whose turn is running so the read
 * loopbacks refuse a turn that is not the owner's even if a tool is called.
 */
export const NOTICE_TOOL_KINDS: ReadonlySet<string> = new Set([
  "noticeTriggerMutation",
  "notificationSettingsMutation",
]);

export interface PetNoticeTurnGate {
  /** Whether an IM conversation is one of the owner's allowlisted targets. */
  isOwnerConversation(channel: string, target: string): boolean | Promise<boolean>;
  /** A Mimi turn starts in `sessionId`; `owner`: it is the owner's, `chat`: written in an IM chat. */
  begin(
    sessionId: string,
    owner: boolean,
    current?: () => Promise<boolean>,
    chat?: boolean,
  ): void | Promise<void>;
  /** That turn ended (however it ended). */
  end(sessionId: string): void | Promise<void>;
}

type ChatCommand = Extract<PetDispatchCommand, { type: "chat" }>;

/** The same check the change executors run, on this turn's own routing facts. */
export async function isNoticeOwnerTurn(
  command: ChatCommand,
  gate?: PetNoticeTurnGate,
): Promise<boolean> {
  if (command.hostWake) return false;
  const source = command.source;
  const refusal = await ownerTurnRefusal(
    {
      originClientMessageId: command.clientMessageId ?? "",
      requestedAt: 0,
      originRef: petContextOriginForSource(source, command.clientMessageId),
      ...(source?.target
        ? {
            completionTarget: {
              kind: "im-gateway",
              channel: source.channel,
              target: source.target,
            },
          }
        : {}),
      isDirectMessage: source?.isDirectMessage === true,
    },
    (channel, target) => gate?.isOwnerConversation(channel, target) ?? false,
  );
  return refusal === undefined;
}

/**
 * Run one Mimi turn with the gate told whether it is the owner's (it is when
 * its run offers the notice tools' kinds), and always told when it ends.
 */
export async function withNoticeTurn<T>(
  gate: PetNoticeTurnGate | undefined,
  command: ChatCommand,
  params: Record<string, unknown>,
  run: () => Promise<T>,
): Promise<T> {
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
  if (!gate || !sessionId) return run();
  const profile = params.profileParams as { hostActions?: unknown } | undefined;
  const kinds = Array.isArray(profile?.hostActions) ? profile.hostActions : [];
  try {
    await gate.begin(
      sessionId,
      kinds.some((kind) => NOTICE_TOOL_KINDS.has(kind as string)),
      () => isNoticeOwnerTurn(command, gate),
      command.source?.kind === "im-gateway",
    );
    return await run();
  } finally {
    await gate.end(sessionId);
  }
}
