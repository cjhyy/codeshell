import { validateToolInputSchemaStrict } from "../tool-system/validation.js";
import {
  MAX_CLIENT_TOOL_ARG_BYTES,
  plainToolRecord as record,
  publicToolJson,
} from "../tool-system/portable-tool-data.js";

/** A client declares these tools when it submits an explicit turn. */
export interface ClientToolDeclaration {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The server pins this grant to the transport; a wire client cannot mint it. */
export interface ClientToolGrant {
  label: string;
  allowsSession(sessionId: string): boolean;
}

export interface ClientToolCall {
  clientId: string;
  sessionId: string;
  turnId: string;
  itemId: string;
  runRequestId: string | number;
  deadline: number;
  name: string;
  args: Record<string, unknown>;
}

export interface ClientToolResult {
  content: readonly { type: "text"; text: string }[];
  isError?: boolean;
}

export type ClientToolHandler = (
  call: ClientToolCall,
  signal: AbortSignal,
) => ClientToolResult | Promise<ClientToolResult>;

export const CLIENT_TOOL_CALL = "client/tool/call";
export const CLIENT_TOOL_CANCEL = "client/tool/cancel";
export const CLIENT_TOOLS_CLOSED = "client/tool/closed";
export const CLIENT_TOOL_TIMEOUT_MS = 30_000;

const namePattern = /^Client_[A-Za-z][A-Za-z0-9_]{0,39}$/;
const ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const MAX_RESULT_BYTES = 32_768;

export function parseClientToolDeclarations(value: unknown): readonly ClientToolDeclaration[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 12 ||
    !publicToolJson(value, 32_768)
  )
    throw new Error("Invalid client tool declarations");
  const names = new Set<string>();
  return value.map((row) => {
    if (
      !record(row) ||
      Object.keys(row).length !== 3 ||
      typeof row.name !== "string" ||
      !namePattern.test(row.name) ||
      names.has(row.name) ||
      typeof row.description !== "string" ||
      !row.description.trim() ||
      row.description.length > 1_024 ||
      !record(row.inputSchema) ||
      row.inputSchema.type !== "object" ||
      row.inputSchema.additionalProperties !== false ||
      validateToolInputSchemaStrict(row.inputSchema)
    )
      throw new Error("Invalid client tool declaration");
    names.add(row.name);
    return {
      name: row.name,
      description: row.description,
      inputSchema: structuredClone(row.inputSchema),
    };
  });
}

export function validClientToolArgs(value: unknown): value is Record<string, unknown> {
  return record(value) && publicToolJson(value, MAX_CLIENT_TOOL_ARG_BYTES);
}

export function clientToolResult(value: unknown): ClientToolResult | undefined {
  if (
    !record(value) ||
    Object.keys(value).some((key) => key !== "content" && key !== "isError") ||
    (value.isError !== undefined && typeof value.isError !== "boolean") ||
    !Array.isArray(value.content) ||
    value.content.length < 1 ||
    value.content.length > 16 ||
    !value.content.every(
      (item) =>
        record(item) &&
        Object.keys(item).length === 2 &&
        item.type === "text" &&
        typeof item.text === "string" &&
        !item.text.includes("\0"),
    ) ||
    !publicToolJson(value, MAX_RESULT_BYTES)
  )
    return;
  return { content: structuredClone(value.content), ...(value.isError ? { isError: true } : {}) };
}

type CallScope = Omit<ClientToolCall, "args">;

export function clientToolScope(call: ClientToolCall): CallScope {
  const { args: _args, ...scope } = call;
  return scope;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

export function parseClientToolCall(value: unknown): ClientToolCall | undefined {
  if (
    !record(value) ||
    Object.keys(value).length !== 8 ||
    !validId(value.clientId) ||
    !validId(value.sessionId) ||
    !validId(value.turnId) ||
    !validId(value.itemId) ||
    !(validId(value.runRequestId) || Number.isSafeInteger(value.runRequestId)) ||
    !Number.isSafeInteger(value.deadline) ||
    typeof value.name !== "string" ||
    !namePattern.test(value.name) ||
    !validClientToolArgs(value.args)
  )
    return;
  return value as unknown as ClientToolCall;
}

export function matchesClientToolScope(value: unknown, call: ClientToolCall): boolean {
  if (!record(value) || Object.keys(value).length !== 7) return false;
  return Object.entries(clientToolScope(call)).every(([key, expected]) => value[key] === expected);
}
