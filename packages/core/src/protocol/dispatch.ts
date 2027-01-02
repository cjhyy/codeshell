/** Protocol request routing and domain-neutral ingress validation. */
import { isConfiguredTextModelIntent } from "../engine/configured-text-model.js";
import { parseProfileChoice } from "../session/profile-choice.js";
import { validSessionMessagePlan } from "../session/validate-message-plan.js";
import { isPermissionMode } from "../permission-mode.js";
import type { ExtensionQueryHandler } from "../tool-system/capability-module.js";
import type { Transport } from "./transport.js";
import { handleSubagentControl } from "./subagent-control.js";
import { initializeResult } from "./initialize.js";
import { handleBackgroundWork, handleBackgroundWorkCancel } from "./background-work-rpc.js";
import { runDiagnosticInputError, isValidRunAttachment } from "./run-input.js";
import {
  ErrorCodes,
  Methods,
  createErrorResponse,
  createResponse,
  type RpcRequest,
  type RunParams,
} from "./types.js";

export type ProtocolRequestHandler = (request: RpcRequest) => void | Promise<void>;

/** Session/lifecycle owners supply handlers; the dispatcher never owns an Engine. */
export interface ProtocolRequestHandlers {
  [Methods.Run]: ProtocolRequestHandler;
  [Methods.ForkSession]: ProtocolRequestHandler;
  [Methods.Approve]: ProtocolRequestHandler;
  [Methods.ApprovalKeepWaiting]: ProtocolRequestHandler;
  [Methods.Cancel]: ProtocolRequestHandler;
  [Methods.Configure]: ProtocolRequestHandler;
  [Methods.Query]: ProtocolRequestHandler;
  [Methods.Inject]: ProtocolRequestHandler;
  [Methods.Steer]: ProtocolRequestHandler;
  [Methods.QueueFollowUp]: ProtocolRequestHandler;
  [Methods.QueuedInput]: ProtocolRequestHandler;
  [Methods.Unsteer]: ProtocolRequestHandler;
  [Methods.CloseSession]: ProtocolRequestHandler;
  [Methods.ReleaseWorkspace]: ProtocolRequestHandler;
  [Methods.SetWorkspace]: ProtocolRequestHandler;
  [Methods.MigrateSessionMainRoot]: ProtocolRequestHandler;
  [Methods.CompleteSessionMainRootMigration]: ProtocolRequestHandler;
  [Methods.GoalExtend]: ProtocolRequestHandler;
  [Methods.GoalUpdate]: ProtocolRequestHandler;
  [Methods.GoalDelete]: ProtocolRequestHandler;
  [Methods.GoalClear]: ProtocolRequestHandler;
  [Methods.GoalGet]: ProtocolRequestHandler;
  [Methods.BackgroundShells]: ProtocolRequestHandler;
  [Methods.PluginCommandsList]: ProtocolRequestHandler;
  [Methods.PluginCommandExpand]: ProtocolRequestHandler;
}

/** Build once per connection. Map lookup also keeps Object prototype names off the wire. */
export function createProtocolDispatcher(options: {
  transport: Pick<Transport, "send">;
  handlers: ProtocolRequestHandlers;
  extensionHandlers: ReadonlyMap<string, ExtensionQueryHandler>;
}): ProtocolRequestHandler {
  const { transport, extensionHandlers } = options;
  const routes = new Map<string, ProtocolRequestHandler>(Object.entries(options.handlers));
  routes.set(Methods.Initialize, (req) => {
    transport.send(createResponse(req.id, initializeResult()));
  });
  routes.set(Methods.BackgroundWork, (req) => handleBackgroundWork(req, transport));
  routes.set(Methods.SubagentControl, (req) => handleSubagentControl(req, transport));
  routes.set(Methods.BackgroundWorkCancel, (req) => handleBackgroundWorkCancel(req, transport));

  return (req) => {
    const handler = routes.get(req.method);
    if (handler) return handler(req);
    return dispatchExtensionRequest(req, transport, extensionHandlers);
  };
}

/** Extensions share the legacy agent/query aliases without overriding built-in controls. */
async function dispatchExtensionRequest(
  req: RpcRequest,
  transport: Pick<Transport, "send">,
  extensionHandlers: ReadonlyMap<string, ExtensionQueryHandler>,
): Promise<void> {
  const handler = extensionHandlers.get(req.method);
  if (!handler) {
    transport.send(
      createErrorResponse(req.id, ErrorCodes.MethodNotFound, `Unknown method: ${req.method}`),
    );
    return;
  }
  try {
    const data = await handler((req.params ?? {}) as Readonly<Record<string, unknown>>);
    transport.send(createResponse(req.id, data as Record<string, unknown>));
  } catch (err) {
    transport.send(createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message));
  }
}

export function runInputError(params: RunParams): string | null {
  if (params.sessionMessagePlan !== undefined &&
      !validSessionMessagePlan(params.sessionMessagePlan, params.sessionId))
    return "invalid Session message plan";
  if (params.profileChoice !== undefined) {
    try {
      parseProfileChoice(params.profileChoice);
    } catch {
      return "invalid workspace profile choice";
    }
  }
  if (
    params.configuredModel !== undefined &&
    (params.model !== undefined || !isConfiguredTextModelIntent(params.configuredModel))
  )
    return "configuredModel requires a valid exclusive configured text intent";
  if (
    params.turnModel !== undefined &&
    (!isConfiguredTextModelIntent(params.turnModel) ||
      typeof params.turnModel.effort !== "string" ||
      !/^[a-z][a-z0-9-]{0,31}$/.test(params.turnModel.effort) ||
      !params.sessionId || !params.clientMessageId || !params.sessionInputToken ||
      params.configuredModel !== undefined || params.model !== undefined || params.effort !== undefined)
  ) return "turnModel requires an exclusive reserved input and an explicit effort";
  if (typeof params.task !== "string") return "task must be a string";
  if (params.editableQueuedInput !== undefined) {
    const range = params.editableQueuedInput;
    if (
      !range ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.end < range.start ||
      range.end > params.task.length ||
      typeof params.clientMessageId !== "string" ||
      !params.clientMessageId.trim()
    )
      return "editableQueuedInput requires a bounded input range and a stable client message id";
  }
  if (
    params.requireUnarchived !== undefined &&
    (typeof params.requireUnarchived !== "boolean" ||
      (params.requireUnarchived && params.requireExisting !== true))
  ) {
    return "requireUnarchived must be boolean and requires requireExisting";
  }
  if (params.permissionCeiling !== undefined && !isPermissionMode(params.permissionCeiling))
    return "permissionCeiling must be a permission mode";
  if (
    params.sandboxMode !== undefined &&
    !["off", "auto", "seatbelt", "bwrap"].includes(params.sandboxMode)
  )
    return "sandboxMode must be off, auto, seatbelt or bwrap";
  if (
    params.allowBackgroundShells !== undefined &&
    typeof params.allowBackgroundShells !== "boolean"
  )
    return "allowBackgroundShells must be boolean";
  const hasAttachment =
    Array.isArray(params.attachments) && params.attachments.some(isValidRunAttachment);
  if (params.task.trim().length === 0 && !hasAttachment) {
    return "task or a valid attachment is required";
  }
  if (
    params.displayText !== undefined &&
    (typeof params.displayText !== "string" ||
      params.displayText.trim().length === 0 ||
      params.displayText.length > 20_000)
  ) {
    return "displayText must be a non-empty string up to 20000 characters";
  }
  if (params.trigger !== undefined && params.trigger !== "host_message") {
    return "trigger may only be host_message";
  }
  if (params.injected !== undefined && typeof params.injected !== "boolean") {
    return "injected must be a boolean";
  }
  if (
    params.quickChatClaimId !== undefined &&
    (typeof params.quickChatClaimId !== "string" || params.quickChatClaimId.length === 0)
  ) {
    return "quickChatClaimId must be a non-empty string";
  }
  if (params.archiveBeforeCurrentTurn !== undefined) {
    const archive = params.archiveBeforeCurrentTurn;
    if (!archive || typeof archive !== "object" || Array.isArray(archive)) {
      return "archiveBeforeCurrentTurn must be an object";
    }
    if (typeof params.clientMessageId !== "string" || params.clientMessageId.length === 0) {
      return "archiveBeforeCurrentTurn requires clientMessageId";
    }
    for (const [field, value] of [
      ["fromClientMessageId", archive.fromClientMessageId],
      ["segmentId", archive.segmentId],
    ] as const) {
      if (
        value !== undefined &&
        (typeof value !== "string" ||
          value.length === 0 ||
          value.length > 256 ||
          /[\r\n]/.test(value))
      ) {
        return `archiveBeforeCurrentTurn.${field} must be a bounded non-empty string`;
      }
    }
    for (const field of ["summary", "fallbackSummary"] as const) {
      const value = archive[field];
      if (
        value !== undefined &&
        (typeof value !== "string" ||
          value.trim().length === 0 ||
          value.length > 4_000 ||
          /[\u0000]/u.test(value))
      ) {
        return `archiveBeforeCurrentTurn.${field} must be a non-empty string up to 4000 characters`;
      }
    }
  }
  if (
    params.behaviorMode !== undefined &&
    (typeof params.behaviorMode !== "string" || params.behaviorMode.length === 0)
  ) {
    return `invalid behavior mode: ${String(params.behaviorMode)}`;
  }
  if (
    params.preset !== undefined &&
    (typeof params.preset !== "string" ||
      params.preset.length === 0 ||
      params.preset.length > 128 ||
      /[\r\n]/.test(params.preset))
  ) {
    return "preset must be a bounded non-empty string";
  }
  for (const [field, value, maxItems] of [
    ["toolAllowlist", params.toolAllowlist, 32],
    ["skillAllowlist", params.skillAllowlist, 8],
  ] as const) {
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      value.length > maxItems ||
      value.some(
        (name) =>
          typeof name !== "string" || name.length === 0 || name.length > 128 || /[\r\n]/.test(name),
      )
    ) {
      return `${field} must be an array of at most ${maxItems} bounded names`;
    }
  }
  if (params.ephemeral !== undefined && typeof params.ephemeral !== "boolean") {
    return "ephemeral must be a boolean";
  }
  if (
    params.maxTurns !== undefined &&
    (!Number.isInteger(params.maxTurns) || params.maxTurns < 1 || params.maxTurns > 30)
  ) {
    return "maxTurns must be an integer from 1 to 30";
  }
  if (
    params.maxContextTokens !== undefined &&
    (!Number.isInteger(params.maxContextTokens) ||
      params.maxContextTokens < 4_096 ||
      params.maxContextTokens > 131_072)
  ) {
    return "maxContextTokens must be an integer from 4096 to 131072";
  }
  if (params.kind !== undefined && (typeof params.kind !== "string" || params.kind.length === 0)) {
    return `invalid session kind: ${String(params.kind)}`;
  }
  if (
    params.profileParams !== undefined &&
    (!params.profileParams ||
      typeof params.profileParams !== "object" ||
      Array.isArray(params.profileParams))
  ) {
    return "profileParams must be an object";
  }
  // Domain-specific run-param validation (e.g. behavior-mode vocabularies and
  // extension-owned param shapes) lives in AgentModule protocol.validateRunParams.
  return runDiagnosticInputError(params);
}

export function goalExtensionInputError(params: Record<string, unknown>): string | null {
  const fields = ["addTurns", "addTokenBudget", "addTimeBudgetMs", "addStopBlocks"] as const;
  const { operationId } = params;
  if (operationId !== undefined && (typeof operationId !== "string" || !operationId || operationId.length > 256))
    return "operationId must be a short string";
  let supplied = false;
  for (const field of fields) {
    const value = params[field];
    if (value === undefined) continue;
    supplied = true;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      return `${field} must be a positive safe integer`;
    }
  }
  return supplied ? null : "at least one goal extension is required";
}
