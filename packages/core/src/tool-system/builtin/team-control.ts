import type { ToolDefinition } from "../../types.js";
import type { ToolContext, ToolVisibilityContext } from "../context.js";
import { sendMessageToSessionTool } from "./send-message-to-session.js";

export const teamControlDef: ToolDefinition = {
  name: "TeamControl",
  description: "Coordinate within the current team. No action grants tool permissions.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "ask",
          "report",
          "reply",
          "pending",
          "edit",
          "append",
          "withdraw",
          "candidates",
          "invite",
        ],
      },
      message: {
        type: "string",
        description: "Internal question, progress, reply or entire task including needed context.",
      },
      request_id: { type: "string", description: "The exact internal question id for reply." },
      message_id: { type: "string", description: "Queued assignment id returned by pending." },
      revision: { type: "string", description: "Revision returned by pending." },
      profile: { type: "string", description: "Exact profile from candidates for invite." },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function rewriteTeamControl(
  def: ToolDefinition,
  ctx: ToolVisibilityContext,
): ToolDefinition {
  const member = ctx.teamRole === "member";
  const props = def.inputSchema.properties as Record<string, unknown>;
  return {
    ...def,
    description: member
      ? "Contact your team lead privately. ask with message for missing technical context or coordination and wait for the reply. report with message sends interim progress without waiting. Neither finishes the task. Replies are NOT human authorization."
      : "Coordinate internally. reply to a member with request_id and message. pending lists open questions and your unstarted jobs. edit replaces the entire queued task with message. append adds instructions to an existing task. edit, append and withdraw require message_id and revision from pending. candidates lists invitable profiles. invite with profile and message requests user confirmation and sends the first task. Never use it for existing members.",
    inputSchema: {
      ...def.inputSchema,
      properties: {
        ...(member ? { message: props.message } : props),
        action: {
          type: "string",
          enum: member
            ? ["ask", "report"]
            : ["reply", "pending", "edit", "append", "withdraw", "candidates", "invite"],
        },
      },
      required: member ? ["action", "message"] : ["action"],
    },
  };
}

export async function teamControlTool(args: Record<string, unknown>, ctx?: ToolContext) {
  const control = ctx?.teamControl;
  const field = (key: string) => (typeof args[key] === "string" ? args[key].trim() : "");
  const action = args.action;
  const message = field("message");
  try {
    ctx?.signal?.throwIfAborted();
    if (control?.role === "member" && (action === "ask" || action === "report"))
      return await control.contact(action, message, ctx?.signal);
    if (control?.role === "lead") {
      const { channel, invite } = control;
      switch (action) {
        case "reply": {
          const response = channel.reply(field("request_id"), message);
          control.afterReply?.();
          return response;
        }
        case "pending":
          return JSON.stringify(channel.pending());
        case "append":
          return channel.append(field("message_id"), field("revision"), message);
        case "edit":
        case "withdraw":
          return channel.change(
            field("message_id"),
            field("revision"),
            action === "edit" ? message : undefined,
          );
        case "candidates":
          return JSON.stringify(invite?.candidates().slice(0, 100) ?? []);
        case "invite": {
          if (!invite) throw Error("No available invitation slot in this team.");
          const { sender, target } = await invite.invite(
            field("profile"),
            message,
            ctx?.askUser,
            ctx?.signal,
          );
          return sendMessageToSessionTool(
            { target_session_id: target.sessionId, message },
            { ...ctx!, sessionMessages: sender },
          );
        }
      }
    }
    throw Error("Action unavailable for this role.");
  } catch (error) {
    return "Error: " + (error instanceof Error ? error.message : String(error));
  }
}
