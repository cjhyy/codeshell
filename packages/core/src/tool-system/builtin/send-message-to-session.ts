import type { ToolDefinition } from "../../types.js";
import type { SessionMessageTarget } from "../../session/session-message.js";
import type { ToolContext, ToolVisibilityContext } from "../context.js";

export const SEND_MESSAGE_TO_SESSION_TOOL_NAME = "SendMessageToSession";

export const sendMessageToSessionToolDef: ToolDefinition = {
  name: SEND_MESSAGE_TO_SESSION_TOOL_NAME,
  description:
    "Send a message to another host-authorized Session in the current project. " +
    "Use this exactly like a person sending a message in that Session: the message becomes the target Session's next user turn and queues or starts its work. " +
    "The result reports whether this turn is queued, started, or already completed. " +
    "For queued or started turns, that turn's answer or failure is returned to this Session automatically; do not poll by sending the task again. " +
    "When you have later additions, call this tool again with another message. This does not subscribe to unrelated future target turns.",
  inputSchema: {
    type: "object",
    properties: {
      target_session_id: {
        type: "string",
        description: "One target Session id from the host-authorized closed list.",
      },
      handoff: {
        type: "string",
        maxLength: 8000,
        description:
          "Use this separate field when handing work to the next teammate. Include the source, relevant findings, deliverable references and open questions. Other Sessions cannot see your history. Do not forward secrets or raw transcripts.",
      },
      message: {
        type: "string",
        minLength: 1,
        maxLength: 48_000,
        description:
          "The task, constraints and expected deliverable. Put prior findings and context from other teammates in the separate handoff field.",
      },
    },
    required: ["target_session_id", "message"],
  },
};

export function rewriteSendMessageToSessionToolDefinition(
  def: ToolDefinition,
  ctx: ToolVisibilityContext,
): ToolDefinition {
  const targets = ctx.sessionMessageTargets ?? [];
  return {
    ...def,
    description: `${def.description}\n\n${formatSessionMessageTargets(targets)}`,
    inputSchema: {
      ...def.inputSchema,
      properties: {
        ...((def.inputSchema.properties as Record<string, unknown> | undefined) ?? {}),
        target_session_id: {
          type: "string",
          enum: targets.map((target) => target.sessionId),
          description: "Select exactly one host-authorized target Session listed below.",
        },
      },
    },
  };
}

export async function sendMessageToSessionTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const service = ctx?.sessionMessages;
  if (!service) return "Error: cross-Session messaging is not available in this run.";
  const targetSessionId =
    typeof args.target_session_id === "string" ? args.target_session_id.trim() : "";
  const task = typeof args.message === "string" ? args.message : "";
  if (!targetSessionId) return "Error: target_session_id is required.";
  if (!task.trim()) return "Error: message is required.";
  if (
    args.handoff !== undefined &&
    (typeof args.handoff !== "string" || args.handoff.length > 8000)
  )
    return "Error: handoff must be a string of at most 8000 characters.";
  const handoff = typeof args.handoff === "string" && args.handoff.trim();
  // Same authorization, cancellation and receipt as the task. No extra turn or history read.
  const message = handoff ? task + "\n\n【交接背景】\n" + handoff : task;
  if (message.length > 48_000) return "Error: message exceeds 48000 characters.";
  try {
    const target = await service.send({
      targetSessionId,
      message,
      ...(ctx?.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    });
    const receipt = target.receipt;
    const label = `"${target.title}" (${target.sessionId})`;
    if (!receipt) {
      // Compatibility with custom hosts that implement the original router.
      return `Message accepted by ${label}. This host did not provide execution status or automatic reply delivery.`;
    }
    if (receipt.status === "completed") {
      return `Message ${receipt.messageId} completed in ${label}.\n\n${receipt.result?.text ?? ""}`;
    }
    const status = receipt.status === "started" ? "started" : "queued (not yet confirmed started)";
    return `Message ${receipt.messageId} accepted by ${label}; status: ${status}. This turn's answer or failure will be returned to this Session automatically.`;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The targets of one turn, in the words the tool's own description lists them. */
export function formatSessionMessageTargets(targets: readonly SessionMessageTarget[]): string {
  return `Available target Sessions:\n${targets.map(formatTarget).join("\n")}`;
}

function formatTarget(target: SessionMessageTarget): string {
  const profile = target.workspaceProfile ? `; digital human: ${target.workspaceProfile}` : "";
  return `- ${target.sessionId}: ${target.title}${profile}`;
}
