import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolContext } from "../tool-system/context.js";
import type { PluginHostCall } from "./host-authority.js";
import type { PluginBoundTool } from "./core-services.js";

export type PluginInvocationHostContext = {
  session: Pick<
    ToolContext,
    "sessionId" | "rootSessionId" | "cwd" | "workspace" | "requestDelegatedToolApproval" | "panels"
  >;
  assertCurrent(): void;
  boundTool?: PluginBoundTool;
};

type ExternalCall = Extract<PluginHostCall, { capability: "external" }>;

async function pinPath(
  source: string,
  session: PluginInvocationHostContext["session"],
): Promise<Extract<ExternalCall, { method: "revealPath" }>["input"]> {
  if (!session.cwd || !isAbsolute(session.cwd)) throw new Error("SESSION_REQUIRED");
  source = resolve(session.cwd, source);
  let path: string;
  try {
    path = await realpath(source);
  } catch {
    throw new Error("INVALID_ARGUMENT");
  }
  const roots = session.workspace?.roots.map((root) => root.path) ?? [session.cwd];
  for (const configured of roots) {
    const root = await realpath(configured).catch(() => undefined);
    if (!root) continue;
    const remainder = relative(root, path);
    if (remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder))
      return { source, path, root };
  }
  throw new Error("PERMISSION_DENIED");
}

/** Approve exactly the action that will be sent to the Desktop authority. */
export async function approvePluginExternalAction(
  installKey: string,
  digest: string,
  method: string,
  input: unknown,
  context: PluginInvocationHostContext,
  signal: AbortSignal,
): Promise<ExternalCall> {
  const { session } = context;
  if (!session.sessionId || !session.requestDelegatedToolApproval)
    throw new Error("SESSION_REQUIRED");
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1
  )
    throw new Error("INVALID_ARGUMENT");
  const base = {
    installKey,
    digest,
    capability: "external" as const,
    sessionId: session.sessionId,
  };
  let action: ExternalCall;
  if (method === "openUrl") {
    const raw = (input as { url?: unknown }).url;
    if (typeof raw !== "string" || raw.length > 2048 || /[\r\n\t]/.test(raw))
      throw new Error("INVALID_ARGUMENT");
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("INVALID_ARGUMENT");
    }
    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.href.length > 2048
    )
      throw new Error("INVALID_ARGUMENT");
    action = { ...base, method, input: { url: url.href } };
  } else if (method === "revealPath") {
    const path = (input as { path?: unknown }).path;
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.length > 4096 ||
      /[\0\r\n]/.test(path)
    )
      throw new Error("INVALID_ARGUMENT");
    action = { ...base, method, input: await pinPath(path, session) };
  } else {
    throw new Error("NOT_SUPPORTED");
  }
  const check = () => {
    if (signal.aborted) throw new Error("CANCELLED");
    context.assertCurrent();
  };
  check();
  const decision = await session.requestDelegatedToolApproval({
    toolName: action.method === "openUrl" ? "PluginOpenExternalUrl" : "PluginRevealPath",
    args: action.method === "openUrl" ? { url: action.input.url } : { path: action.input.path },
    reason: `Native plugin ${installKey} requested a Desktop action for this Session.`,
    signal,
  });
  check();
  if (!decision.approved) throw new Error("APPROVAL_DENIED");
  return action;
}
