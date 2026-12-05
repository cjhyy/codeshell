import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ElicitRequestSchema,
  ElicitResultSchema,
  UrlElicitationRequiredError,
  type ElicitRequestURLParams,
  type ElicitResult,
} from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { AskUserFn } from "./context.js";
import { getMcpUrlOpener, parseMcpElicitationUrl, type McpUrlOpener } from "./mcp-url-opener.js";

export type McpElicitationMode = "form" | "url" | "form-and-url";

interface ActiveRequest {
  askUser?: AskUserFn;
  signal?: AbortSignal;
  prompting?: boolean;
}

const formConnections = new WeakMap<
  Client,
  {
    active?: ActiveRequest;
    serverName: string;
    openUrl?: McpUrlOpener;
  }
>();

async function openElicitation(
  params: ElicitRequestURLParams,
  serverName: string,
  askUser: AskUserFn,
  open: McpUrlOpener,
  signal: AbortSignal,
): Promise<ElicitResult> {
  try {
    const url = parseMcpElicitationUrl(params.url);
    if (!params.elicitationId || params.elicitationId.length > 256 || params.message.length > 2_000)
      return { action: "decline" };
    const openLabel = "Open in browser";
    const answer = await askUser(
      `MCP server ${JSON.stringify(serverName)} requests a browser interaction at ${url.origin}.`,
      {
        header: "MCP browser",
        signal,
        throwOnFailure: true,
        optionsOnly: true,
        options: [
          { label: openLabel, description: `Open ${url.host} in your system browser.` },
          { label: "Decline", description: "Decline this interaction." },
        ],
      },
    );
    signal.throwIfAborted();
    if (answer !== openLabel) return { action: answer === "Decline" ? "decline" : "cancel" };
    await open(url.href, signal);
    return { action: signal.aborted ? "cancel" : "accept" };
  } catch {
    return { action: "cancel" };
  }
}

export function installMcpElicitation(
  client: Client,
  serverName: string,
  mode: McpElicitationMode,
): void {
  const connection: NonNullable<ReturnType<typeof formConnections.get>> = {
    serverName,
    openUrl: mode === "form" ? undefined : getMcpUrlOpener(),
  };
  formConnections.set(client, connection);
  client.setRequestHandler(ElicitRequestSchema, async ({ params }, context) => {
    const active = connection.active;
    if (!active?.askUser || active.prompting || active.signal?.aborted || context.signal.aborted)
      return { action: "cancel" };
    if (params.task || params.message.length > 2_000) return { action: "decline" };
    const signal = active.signal
      ? AbortSignal.any([active.signal, context.signal])
      : context.signal;
    active.prompting = true;
    try {
      if (params.mode === "url") {
        return connection.openUrl
          ? await openElicitation(params, serverName, active.askUser, connection.openUrl, signal)
          : { action: "decline" };
      }
      const schema = JSON.stringify(params.requestedSchema);
      if (schema.length > 8_000) return { action: "decline" };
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
  if (connection?.active) {
    throw new Error("This interactive MCP connection is already handling another request.");
  }
  const settled = new AbortController();
  const active = {
    askUser,
    prompting: false,
    signal: signal ? AbortSignal.any([signal, settled.signal]) : settled.signal,
  };
  if (connection) connection.active = active;
  try {
    let forms: ElicitRequestURLParams[];
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof UrlElicitationRequiredError)) throw error;
      // SDK error data carries full authorization URLs. Keep it off the error chain.
      forms = error.elicitations;
    }
    if (
      !active.askUser ||
      active.prompting ||
      !connection?.openUrl ||
      !forms.length ||
      forms.length > 3
    )
      throw new Error("The MCP request requires browser authorization");
    active.prompting = true;
    for (const form of forms) {
      const result = await openElicitation(
        form,
        connection.serverName,
        active.askUser,
        connection.openUrl,
        active.signal,
      );
      if (result.action !== "accept")
        throw new Error("MCP browser authorization was declined or cancelled");
    }
    throw new Error(
      "MCP browser authorization opened. Retry the tool after completing it in the browser.",
    );
  } finally {
    if (connection) connection.active = undefined;
    settled.abort();
  }
}
