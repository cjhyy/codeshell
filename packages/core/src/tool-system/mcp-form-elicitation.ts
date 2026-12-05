import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema, ElicitResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { AskUserFn } from "./context.js";

interface ActiveRequest {
  askUser?: AskUserFn;
  signal?: AbortSignal;
  prompting?: boolean;
}

const formConnections = new WeakMap<Client, { active?: ActiveRequest }>();

export function installMcpFormElicitation(client: Client, serverName: string): void {
  const connection: { active?: ActiveRequest } = {};
  formConnections.set(client, connection);
  client.setRequestHandler(ElicitRequestSchema, async ({ params }, context) => {
    const active = connection.active;
    if (
      params.mode === "url" ||
      !active?.askUser ||
      active.prompting ||
      active.signal?.aborted ||
      context.signal.aborted
    )
      return { action: "cancel" };
    const schema = JSON.stringify(params.requestedSchema);
    if (params.task || params.message.length > 2_000 || schema.length > 8_000)
      return { action: "decline" };
    const signal = active.signal
      ? AbortSignal.any([active.signal, context.signal])
      : context.signal;
    active.prompting = true;
    try {
      const answer = await active.askUser(
        `MCP server ${JSON.stringify(serverName)} requests form input. Submit a JSON object matching the schema or type cancel.\n\nMessage: ${JSON.stringify(params.message)}\nSchema: ${schema}`,
        { header: "MCP input", signal, throwOnFailure: true },
      );
      if (signal.aborted || connection.active !== active) return { action: "cancel" };
      if (answer.trim().toLowerCase() === "cancel") return { action: "decline" };
      if (answer.length > 16_000) return { action: "decline" };
      const content: unknown = JSON.parse(answer);
      const parsed = ElicitResultSchema.safeParse({ action: "accept", content });
      if (!parsed.success || !parsed.data.content) return { action: "decline" };
      const validate = new AjvJsonSchemaValidator().getValidator({
        ...params.requestedSchema,
        additionalProperties: false,
      });
      if (!validate(parsed.data.content).valid) return { action: "decline" };
      return parsed.data;
    } catch {
      return { action: signal.aborted ? "cancel" : "decline" };
    } finally {
      active.prompting = false;
    }
  });
}

/** A request slot belongs to one Run transport and one active protocol operation. */
export async function withMcpFormRequest<T>(
  client: Client,
  askUser: AskUserFn | undefined,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const connection = formConnections.get(client);
  if (!connection) return work();
  if (connection.active) {
    throw new Error("This interactive MCP connection is already handling another request.");
  }
  const settled = new AbortController();
  connection.active = {
    askUser,
    signal: signal ? AbortSignal.any([signal, settled.signal]) : settled.signal,
  };
  try {
    return await work();
  } finally {
    connection.active = undefined;
    settled.abort();
  }
}
