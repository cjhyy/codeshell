import { verifiedFeishuSheetWrite } from "./verified-feishu-sheet.js";
import { linkConnectionMetadata } from "@cjhyy/code-shell-link";
import { verifiedGithubUpdateIssue } from "./verified-issue-state.js";
import { githubIssueStateParameters } from "./github-issue-state.js";
import { githubSetStarredParameters } from "./github-star.js";
import { verifiedGithubSetStarred } from "./verified-star.js";
import type { ToolDefinition } from "../types.js";
import type { ToolContext } from "../tool-system/context.js";
import {
  credentialAccessScope,
  credentialProject,
  getCredentialAccess,
  type CredentialMetadata,
} from "../credentials/access.js";
import { getLocalLinkProvider } from "./providers.js";
import {
  assertCliLinkAccount,
  executeCliLinkAction,
  getCliLinkStatus,
  isCliLinkProvider,
} from "./cli.js";
import { isRemoteLinkCredential, RemoteLinkError } from "./remote.js";
import { getLinkStatus } from "./status.js";
import { allowsLinkAction, linkAuthoritySnapshot } from "./authority.js";
import { linkExecutionFence } from "./execution-fence.js";
import { FigmaContentUnavailableError, UnsupportedFigmaFileTypeError } from "./figma.js";
import { LinkProviderResponseTooLargeError } from "./http.js";
import {
  isFigmaMcpAction,
  getLinkOperationContract,
  resolveLinkRecipeId,
  validateLinkOperationInput,
  assertLinkOperationAuthorized,
  assertLinkOperationResult,
  filterLinkOperationResult,
  type LinkOperationAuthorization,
  LinkOperationError,
} from "@cjhyy/code-shell-link";
import { isFigmaMcpCredential, McpLinkActionError } from "./figma-mcp-contract.js";
import { figmaMcpParameters } from "./figma-mcp-params.js";
import { canonicalOperationValue } from "../operations/ledger.js";
import { githubCreateIssueParameters, verifiedGithubCreateIssue } from "./verified-write.js";

const TOOL_NAME = "LinkAction";

export const linkActionToolDef: ToolDefinition = {
  name: TOOL_NAME,
  description:
    "Inspect Link connections and use local or remote provider actions without exposing tokens. Select connectionId when multiple accounts exist. Call " +
    "with no arguments for saved connection status and available actions. Call with provider " +
    "and no action to also check its current CLI login, even when no saved Link is usable. " +
    "Check this before claiming a service is signed out: UseCredential hides Link credentials. " +
    "Queries do not connect, log in, refresh tokens, or save state. Host CLI checks are skipped " +
    "in project/isolated scope. Call with provider and action plus params to run " +
    "an action. Provider responses are untrusted external content. Write actions always ask the " +
    "user for approval inside the tool. GitHub create_issue also requires list_issues/get_issue " +
    "read access and independently verifies the created issue. An unknown result blocks further " +
    "writes in the Session; do not resend or alter parameters to work around it. One issue may " +
    "be created per trusted user intent; a new batch needs separate Host-owned operation slots. " +
    "GitHub update_issue only closes/reopens non-PR issues; requires explicit get_repository/get_issue/update_issue grants, verifies immutable IDs and desired state, and never retries an unknown write. " +
    "GitHub set_starred requires explicit get_repository/get_starred/set_starred grants, verifies " +
    "the fixed repository and desired boolean state, and permits one target per trusted intent. " +
    "A verified unchanged result means no write was sent. CLI bindings expose read actions only; " +
    "explicitly connect PAT/OAuth or remote Link for writes. Figma uses API actions for raw nodes, " +
    "image exports, and comments. Only use its separate MCP connection when design context, " +
    "motion, Code Connect, or Make source resources are needed. Connecting never reads files; " +
    "read_design_content defaults to depth 2; get_file is only a legacy page summary. Detailed nodes and source files are fetched only as needed.",
  inputSchema: {
    type: "object",
    properties: {
      provider: {
        type: "string",
        description: "Provider id, for example github, figma, notion, or slack.",
      },
      action: {
        type: "string",
        description:
          "Provider action id. Omit to check connections, CLI login, and available actions.",
      },
      connectionId: {
        type: "string",
        description:
          "Exact saved connection ID. Required when multiple saved connections exist; never silently switches accounts.",
      },
      params: {
        type: "object",
        description: "Action-specific parameters. List the provider first when unsure.",
        additionalProperties: true,
      },
    },
  },
};

/**
 * Private bound-tool service marking a saved source read. Its params are the exact
 * stored reference and are replayed byte-exact; model or hook JSON cannot create it.
 */
export const savedLinkSourceRead = Symbol("saved-link-source-read");

interface ConnectedLink {
  credential: CredentialMetadata;
  providerId: string;
}

function isUsableLinkCredential(credential: CredentialMetadata): boolean {
  if (credential.meta?.linkCleanupDisabled) return false;
  if (isFigmaMcpCredential(credential))
    return (
      credential.meta?.linkOAuthState !== "reconnect" &&
      (credential.oauthStatus?.state === "valid" || credential.oauthStatus?.canRefresh === true)
    );
  if (isRemoteLinkCredential(credential))
    return (
      credential.meta?.linkRemoteState === "connected" &&
      (credential.oauthStatus?.state === "valid" || !!credential.oauthStatus?.hasRefreshToken)
    );
  if (linkConnectionMetadata(credential.meta).linkAuthSource === "browser-oauth")
    return (
      Boolean(credential.meta?.linkCapabilityIds?.length) &&
      credential.meta?.linkOAuthState !== "reconnect" &&
      (credential.oauthStatus?.state === "valid" || credential.oauthStatus?.canRefresh === true)
    );
  return !credential.oauthStatus || credential.oauthStatus.state === "valid";
}

function connectedLinks(ctx?: ToolContext): ConnectedLink[] {
  const cwd = credentialProject(ctx?.cwd ?? process.cwd(), ctx?.projectTrusted);
  const scope = credentialAccessScope(ctx?.settingsScope);
  return getCredentialAccess()
    .listMasked(cwd, scope)
    .flatMap((credential) => {
      const providerId = credential.meta?.linkProvider;
      return (credential.type === "link" ||
        isRemoteLinkCredential(credential) ||
        isFigmaMcpCredential(credential)) &&
        credential.hasSecret &&
        isUsableLinkCredential(credential) &&
        (linkConnectionMetadata(credential.meta).linkExecutionRuntime === "local" ||
          isRemoteLinkCredential(credential)) &&
        typeof providerId === "string" &&
        getLocalLinkProvider(providerId)
        ? [{ credential, providerId }]
        : [];
    });
}

function parseParams(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Link Action params must be an object");
  }
  return value as Record<string, unknown>;
}

async function inspectConnections(
  providerId: string,
  ctx: ToolContext | undefined,
  getCliStatus: typeof getCliLinkStatus,
): Promise<string> {
  try {
    const status = await getLinkStatus(
      {
        provider: providerId || undefined,
        probeCli: Boolean(providerId),
        cwd: ctx?.cwd,
        projectTrusted: ctx?.projectTrusted,
        settingsScope: ctx?.settingsScope,
        signal: ctx?.signal,
      },
      { getCliStatus },
    );
    let links: ConnectedLink[] = [];
    if (status.credentialStore.state === "checked") {
      try {
        links = connectedLinks(ctx);
      } catch {
        // A credential store change must not discard an independently checked CLI login.
      }
    }
    const providers = status.providers.map((provider) => {
      const available = links.filter(
        (candidate) =>
          candidate.providerId === provider.id &&
          provider.connections.some(
            (saved) => saved.id === candidate.credential.id && saved.state === "ready",
          ),
      );
      const connection = available.length === 1 ? available[0] : undefined;
      return {
        ...provider,
        connections: provider.connections.map((saved) => {
          const candidate = links.find((item) => item.credential.id === saved.id);
          return {
            ...saved,
            actions: candidate
              ? getLocalLinkProvider(provider.id)!
                  .actions.filter((action) => {
                    return allowsLinkAction(candidate.credential, provider.id, action.id);
                  })
                  .map(({ id, title, description, risk }) => ({ id, title, description, risk }))
              : [],
          };
        }),
        cliSupported: isCliLinkProvider(provider.id),
        account: connection?.credential.meta?.linkAccountLabel,
        verifiedAt: connection?.credential.meta?.linkLastVerifiedAt,
        actions: connection
          ? getLocalLinkProvider(provider.id)!
              .actions.filter((action) =>
                allowsLinkAction(connection.credential, provider.id, action.id),
              )
              .map(({ id, title, description, risk }) => ({ id, title, description, risk }))
          : [],
      };
    });
    const metadata = {
      checkedAt: status.checkedAt,
      credentialStore: status.credentialStore,
      notice: status.guidance,
    };
    return JSON.stringify(
      providerId
        ? { kind: "provider_actions", provider: providerId, ...providers[0], ...metadata }
        : {
            kind: "providers",
            connectionSelection: "explicit-if-multiple",
            providers,
            ...metadata,
          },
    );
  } catch (error) {
    if (ctx?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      return JSON.stringify({ kind: "cancelled", message: "Link status check cancelled." });
    }
    return JSON.stringify({
      kind: "error",
      error:
        error instanceof Error && error.message.startsWith("Unknown local Link provider:")
          ? error.message
          : "Link status check failed.",
    });
  }
}

export async function linkActionTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
  getCliStatus: typeof getCliLinkStatus = getCliLinkStatus,
): Promise<string> {
  if (!ctx?.operations?.onToolFailure) return executeLinkAction(args, ctx, getCliStatus);
  const result = await executeLinkAction(args, ctx, getCliStatus);
  if (
    ctx?.operations?.onToolFailure &&
    ["error", "cancelled", "unverified_write"].includes(JSON.parse(result).kind)
  )
    await ctx.operations.onToolFailure();
  return result;
}

async function executeLinkAction(
  args: Record<string, unknown>,
  ctx: ToolContext | undefined,
  getCliStatus: typeof getCliLinkStatus,
): Promise<string> {
  if (args.provider !== undefined && typeof args.provider !== "string") {
    return JSON.stringify({ kind: "error", error: "LinkAction provider must be a string." });
  }
  if (args.action !== undefined && typeof args.action !== "string") {
    return JSON.stringify({ kind: "error", error: "LinkAction action must be a string." });
  }
  const providerId = typeof args.provider === "string" ? args.provider.trim().toLowerCase() : "";
  const actionId = typeof args.action === "string" ? args.action.trim() : "";
  if (!actionId) return inspectConnections(providerId, ctx, getCliStatus);
  if (!providerId) {
    return JSON.stringify({ kind: "error", error: "Provider is required to run an action." });
  }
  const provider = getLocalLinkProvider(providerId);
  if (!provider) {
    return JSON.stringify({ kind: "error", error: `Unknown local Link provider: ${providerId}` });
  }
  const action = provider.actions.find((candidate) => candidate.id === actionId);
  if (ctx?.toolVisibility?.behaviorProfile === "quickChatRestricted" && action?.risk === "write") {
    return JSON.stringify({
      kind: "error",
      error: "快聊仅支持读取外部服务。请到主会话执行外部写入，以便核查结果。",
    });
  }
  const links = connectedLinks(ctx);
  const wantsFigmaMcp = providerId === "figma" && isFigmaMcpAction(actionId);
  let figmaResourceUrl: string | undefined;
  if (wantsFigmaMcp) {
    try {
      figmaResourceUrl = figmaMcpParameters(actionId, parseParams(args.params)).target.resourceUrl;
    } catch (error) {
      return JSON.stringify({
        kind: "error",
        provider: providerId,
        action: actionId,
        backend: "mcp",
        error: error instanceof Error ? error.message : "Invalid Figma MCP parameters.",
      });
    }
  }
  if (
    args.connectionId !== undefined &&
    (typeof args.connectionId !== "string" || !args.connectionId)
  )
    return JSON.stringify({
      kind: "error",
      error: "connectionId must identify a saved connection.",
    });
  const cwd = credentialProject(ctx?.cwd ?? process.cwd(), ctx?.projectTrusted);
  const scope = credentialAccessScope(ctx?.settingsScope);
  const access = getCredentialAccess();
  const { credentials, readable } = access.listMaskedWithStatus?.(cwd, scope) ?? {
    credentials: access.listMasked(cwd, scope),
    readable: true,
  };
  const saved = credentials.filter(
    (credential) =>
      credential.meta?.linkProvider === providerId &&
      (linkConnectionMetadata(credential.meta).linkExecutionRuntime === "local" ||
        isRemoteLinkCredential(credential)) &&
      (providerId !== "figma" || isFigmaMcpCredential(credential) === wantsFigmaMcp),
  );
  // With part of the store unreadable, the only connection left may not be the one meant here.
  if (args.connectionId === undefined && saved.length > (readable ? 1 : 0))
    return JSON.stringify({
      kind: "connection_required",
      provider: providerId,
      connections: saved.map((credential) => ({
        id: credential.id,
        label: credential.label,
        account: credential.meta?.linkAccountLabel,
        runtime: linkConnectionMetadata(credential.meta).linkExecutionRuntime,
        available: links.some((item) => item.credential.id === credential.id),
      })),
      error:
        (readable
          ? ""
          : "Some saved credentials for this folder could not be read, so a connection may be missing here. ") +
        "Select a connectionId explicitly before running this action.",
    });
  const candidates = links.filter(
    (candidate) =>
      candidate.providerId === providerId &&
      (providerId !== "figma" || isFigmaMcpCredential(candidate.credential) === wantsFigmaMcp) &&
      (args.connectionId === undefined || candidate.credential.id === args.connectionId),
  );
  if (candidates.length > 1)
    return JSON.stringify({
      kind: "connection_required",
      provider: providerId,
      connections: candidates.map(({ credential }) => ({
        id: credential.id,
        label: credential.label,
        account: credential.meta?.linkAccountLabel,
        runtime: linkConnectionMetadata(credential.meta).linkExecutionRuntime,
      })),
      error: "Select a connectionId explicitly before running this action.",
    });
  const connection = candidates[0] ? structuredClone(candidates[0]) : undefined;
  if (!connection) {
    if (wantsFigmaMcp)
      return JSON.stringify({
        kind: "authorization_required",
        provider: "figma",
        backend: "mcp",
        action: actionId,
        ...(figmaResourceUrl ? { resourceUrl: figmaResourceUrl } : {}),
        connections: saved.map((credential) => ({
          id: credential.id,
          label: credential.label,
          account: credential.meta?.linkAccountLabel,
        })),
        message:
          "Connect the official MCP capability inside Figma Link, then retry this original action. API authorization cannot be used for MCP.",
      });
    return JSON.stringify({
      kind: "error",
      error: `No usable saved ${provider.displayName} Link is available. Query LinkAction with this provider and no action to inspect saved credentials and existing CLI login.`,
    });
  }

  if (!action) {
    return JSON.stringify({
      kind: "error",
      code: "unsupported_contract",
      error: `Unknown ${provider.displayName} Link Action: ${actionId}`,
    });
  }
  const contract = getLinkOperationContract(providerId, actionId);
  if (!contract || (contract.effect === "write") !== (action.risk === "write"))
    return JSON.stringify({
      kind: "error",
      code: "unsupported_contract",
      error: "This Host does not support the requested operation contract.",
    });
  if (
    providerId === "feishu" &&
    (isRemoteLinkCredential(connection.credential) ||
      linkConnectionMetadata(connection.credential.meta).linkExecutionBackend !== "http-token")
  )
    return JSON.stringify({
      kind: "error",
      code: "unsupported_contract",
      error: "Connect a Feishu user access token on this host.",
    });
  const feishuWrite =
    providerId === "feishu" && (actionId === "append_row" || actionId === "update_cell")
      ? actionId
      : undefined;
  const reviewedWrite =
    !!feishuWrite ||
    (providerId === "github" && ["create_issue", "set_starred", "update_issue"].includes(actionId));
  if ((action.risk === "write" && !reviewedWrite) || (reviewedWrite && action.risk !== "write"))
    return JSON.stringify({
      kind: "error",
      provider: providerId,
      action: actionId,
      error: "Unsupported verified write adapter. A reviewed persistent controller is required.",
    });
  if (
    action.risk === "write" &&
    linkConnectionMetadata(connection.credential.meta).linkExecutionBackend === "cli"
  )
    return JSON.stringify({
      kind: "error",
      provider: providerId,
      action: actionId,
      error:
        "CLI write actions cannot enforce one physical request without redirects. Explicitly connect PAT, browser OAuth, or remote Link; no backend fallback occurs.",
    });
  if (!allowsLinkAction(connection.credential, providerId, actionId)) {
    return JSON.stringify({
      kind: "error",
      code: "permission_denied",
      error: `${provider.displayName} connection does not allow Link Action ${actionId}.`,
    });
  }
  let params: Record<string, unknown>;
  let operationAuthorization: LinkOperationAuthorization;
  try {
    // Closed-set approval must describe the exact detached values later sent.
    params = JSON.parse(
      canonicalOperationValue(
        parseParams(args.params),
        providerId === "github" && actionId === "create_issue" ? 256 * 1024 : 64 * 1024,
      ),
    );
    if (providerId === "github" && actionId === "create_issue")
      params = githubCreateIssueParameters(params);
    if (providerId === "github" && actionId === "set_starred")
      params = githubSetStarredParameters(params);
    if (providerId === "github" && actionId === "update_issue")
      params = githubIssueStateParameters(params);
    // Agent free text keeps its trimmed file path; a saved reference replays its exact path.
    if (
      providerId === "github" &&
      actionId === "get_file" &&
      typeof params.path === "string" &&
      !ctx?.boundToolServices?.has(savedLinkSourceRead)
    )
      params = { ...params, path: params.path.trim() };
    validateLinkOperationInput(contract, params);
    const recipeId = resolveLinkRecipeId(connection.credential.meta ?? {});
    if (!recipeId)
      throw new LinkOperationError("unsupported_contract", "The connection recipe is unsupported.");
    const groups = connection.credential.meta?.linkResourceGroups;
    operationAuthorization = {
      connectionId: connection.credential.id,
      providerId,
      accountId: connection.credential.meta?.linkAccountId ?? "legacy-upstream-account",
      recipeId,
      authorityRevision: linkAuthoritySnapshot(connection.credential),
      // Legacy local grants keep their existing allowlist semantics; new actions still
      // require an explicit grant in allowsLinkAction above.
      capabilityIds: connection.credential.meta?.linkCapabilityIds?.length
        ? connection.credential.meta.linkCapabilityIds
        : [contract.operationId],
      resources: groups ? { kind: "selected-resources", groups } : { kind: "upstream-scoped" },
    };
    assertLinkOperationAuthorized(contract, params, operationAuthorization);
  } catch (error) {
    return JSON.stringify({
      kind: "error",
      error: String(error),
      ...(error instanceof LinkOperationError ? { code: error.code } : {}),
    });
  }

  if (action.risk === "write") {
    if (!ctx?.operations || !ctx.executeBoundTool) {
      return JSON.stringify({
        kind: "error",
        provider: providerId,
        action: actionId,
        error: "Verified writes require the owning Engine and tool authorization pipeline.",
      });
    }
    try {
      ctx.operations.assertAuthorized?.();
    } catch (error) {
      return JSON.stringify({
        kind: "error",
        provider: providerId,
        action: actionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!ctx?.askUser) {
      return JSON.stringify({
        kind: "error",
        error: `Cannot run write Link Action ${providerId}.${actionId} without an approval UI.`,
      });
    }
    const allowLabel = "允许执行";
    const answer = await ctx.askUser(
      `允许 CodeShell 通过 ${provider.displayName} 连接执行「${action.title}」吗？\n\n参数：${JSON.stringify(params)}`,
      {
        header: "Link 写入",
        optionsOnly: true,
        options: [
          { label: allowLabel, description: "仅执行本次操作。", tone: "ok" },
          { label: "取消", description: "不执行，并且不会发送请求。", tone: "danger" },
        ],
      },
    );
    if (answer !== allowLabel) {
      return JSON.stringify({ kind: "cancelled", provider: providerId, action: actionId });
    }
  }

  // Token rotation is a transition within the same grant, not a disconnect.
  const activeAuthority = (credential: CredentialMetadata) =>
    linkAuthoritySnapshot(
      credential.meta?.linkRemoteState === "refreshing"
        ? { ...credential, meta: { ...credential.meta, linkRemoteState: "connected" } }
        : credential,
    );
  const authority = activeAuthority(connection.credential);
  const invalidated = new AbortController();
  const stillConnected = (): boolean => {
    const live = access.resolveMeta(cwd, connection.credential.id, scope);
    return Boolean(
      live?.hasSecret &&
      activeAuthority(live) === authority &&
      (live.type === "link" || isRemoteLinkCredential(live) || isFigmaMcpCredential(live)) &&
      linkConnectionMetadata(live.meta).linkExecutionRuntime ===
        linkConnectionMetadata(connection.credential.meta).linkExecutionRuntime &&
      live.meta?.linkRemoteGrantId === connection.credential.meta?.linkRemoteGrantId &&
      live.meta?.linkProvider === providerId &&
      live.meta?.linkAccountId === connection.credential.meta?.linkAccountId &&
      live.meta?.linkOAuthState !== "reconnect" &&
      (!live.meta?.linkCapabilityIds ||
        live.meta.linkCapabilityIds.includes(`${providerId}.${actionId}`)) &&
      allowsLinkAction(live, providerId, actionId) &&
      live.meta?.linkLastVerifiedAt === connection.credential.meta?.linkLastVerifiedAt,
    );
  };
  const unsubscribe = access.subscribe?.(
    () => {
      if (!stillConnected()) invalidated.abort("Link connection disconnected");
    },
    { cwd, scope },
  );
  const signal = ctx?.signal
    ? AbortSignal.any([ctx.signal, invalidated.signal])
    : invalidated.signal;
  const assertConnected = (): void => {
    ctx?.operations?.assertAuthorized?.();
    if (!stillConnected()) throw new Error(`${provider.displayName} connection was disconnected`);
    signal.throwIfAborted();
  };
  const leave = linkExecutionFence.admit(connection.credential.id);
  try {
    if (!leave) throw new Error("Link connection is being cleaned up");
    assertConnected();
    let data: unknown;
    const execute = async (): Promise<unknown> => {
      if (isFigmaMcpCredential(connection.credential)) {
        const meta = connection.credential.meta!;
        if (!access.executeMcpLinkAction || !meta.linkAccountId || !meta.linkLastVerifiedAt)
          throw new Error("MCP Link actions are unavailable on this Host");
        data = await access.executeMcpLinkAction(
          {
            cwd,
            scope,
            id: connection.credential.id,
            accountId: meta.linkAccountId,
            verifiedAt: meta.linkLastVerifiedAt,
            action: actionId,
            params,
          },
          { signal, assertAuthorized: assertConnected },
        );
      } else if (isRemoteLinkCredential(connection.credential)) {
        if (!access.executeRemoteLinkAction || !connection.credential.meta?.linkRemoteGrantId)
          throw new Error("Remote Link actions are unavailable on this Host");
        data = await access.executeRemoteLinkAction(
          {
            cwd,
            scope,
            id: connection.credential.id,
            grantId: connection.credential.meta.linkRemoteGrantId,
            action: actionId,
            params,
          },
          { signal, assertAuthorized: assertConnected },
        );
      } else if (
        linkConnectionMetadata(connection.credential.meta).linkExecutionBackend === "cli"
      ) {
        if (!isCliLinkProvider(providerId)) {
          throw new Error(`${provider.displayName} does not support local CLI execution`);
        }
        const accountId = connection.credential.meta?.linkAccountId;
        if (!accountId) {
          throw new Error(`${provider.displayName} CLI connection must be reconnected`);
        }
        await assertCliLinkAccount(providerId, accountId, { cwd: ctx?.cwd, signal });
        assertConnected();
        data = await executeCliLinkAction(providerId, actionId, params, { cwd: ctx?.cwd, signal });
      } else if (
        linkConnectionMetadata(connection.credential.meta).linkAuthSource === "browser-oauth"
      ) {
        const meta = linkConnectionMetadata(connection.credential.meta);
        if (!access.executeLocalOAuthLinkAction || !meta.linkAccountId || !meta.linkLastVerifiedAt)
          throw new Error("Local OAuth Link actions are unavailable on this Host");
        data = await access.executeLocalOAuthLinkAction(
          {
            cwd,
            scope,
            id: connection.credential.id,
            accountId: meta.linkAccountId,
            verifiedAt: meta.linkLastVerifiedAt,
            action: actionId,
            params,
          },
          { signal, assertAuthorized: assertConnected },
        );
      } else {
        // Resolve on every invocation (and after write approval). Disconnecting the
        // credential therefore invalidates the next action instead of reusing an old token.
        if (!access.resolveValue) throw new Error("Credential resolver is unavailable");
        const token = await access.resolveValue({
          cwd,
          id: connection.credential.id,
          scope,
          purpose: "link",
          expectedApprovalIdentity: connection.credential.approvalIdentity,
        });
        assertConnected();
        data = await action.execute({
          token,
          params,
          signal,
          authKind: "token",
        });
      }
      assertConnected();
      assertLinkOperationResult(contract, data);
      data = filterLinkOperationResult(contract, data, operationAuthorization);
      return data;
    };
    let operation: Awaited<ReturnType<typeof verifiedGithubCreateIssue>>["receipt"] | undefined;
    if (providerId === "github" && actionId === "create_issue") {
      if (!ctx?.operations || !ctx.executeBoundTool)
        throw new Error(
          "Verified writes require the owning Engine and tool authorization pipeline.",
        );
      const outcome = await verifiedGithubCreateIssue({
        ctx,
        connection: connection.credential,
        params,
        assertConnected,
        execute,
      });
      operation = outcome.receipt;
      data = outcome.data;
    } else if (providerId === "github" && actionId === "set_starred") {
      if (!ctx?.operations || !ctx.executeBoundTool)
        throw new Error(
          "Verified writes require the owning Engine and tool authorization pipeline.",
        );
      const outcome = await verifiedGithubSetStarred({
        ctx,
        connection: connection.credential,
        params,
        assertConnected,
        execute,
      });
      operation = outcome.receipt;
      data = outcome.data;
    } else if (providerId === "github" && actionId === "update_issue") {
      if (!ctx?.operations || !ctx.executeBoundTool)
        throw new Error(
          "Verified writes require the owning Engine and tool authorization pipeline.",
        );
      const outcome = await verifiedGithubUpdateIssue({
        ctx,
        connection: connection.credential,
        params,
        assertConnected,
        execute,
      });
      operation = outcome.receipt;
      data = outcome.data;
    } else if (feishuWrite) {
      if (!ctx?.operations || !ctx.executeBoundTool)
        throw new Error("Verified Feishu writes require the owning Engine");
      const outcome = await verifiedFeishuSheetWrite({
        ctx,
        connection: connection.credential,
        action: feishuWrite,
        params,
        assertConnected,
        execute,
      });
      operation = outcome.receipt;
      data = outcome.data;
    } else if (action.risk === "read" || action.risk === "discovery") data = await execute();
    else throw new Error("Unsupported verified write adapter");
    // Cancellation is advisory to transports. Recheck both the live binding
    // and task signal before publishing any result from the completed action.
    assertConnected();
    if (
      wantsFigmaMcp &&
      data &&
      typeof data === "object" &&
      (data as Record<string, unknown>).isError === true
    )
      return JSON.stringify({
        kind: "error",
        provider: providerId,
        action: actionId,
        backend: "mcp",
        connectionId: connection.credential.id,
        untrustedExternalContent: true,
        code: "provider_rejected",
        error: "Figma MCP could not complete the requested read.",
        data,
      });
    return JSON.stringify({
      kind: operation && operation.state !== "verified" ? "unverified_write" : "action_result",
      provider: providerId,
      action: actionId,
      runtime: linkConnectionMetadata(connection.credential.meta).linkExecutionRuntime,
      connectionId: connection.credential.id,
      operationId: contract.operationId,
      recipeId: resolveLinkRecipeId(connection.credential.meta ?? {}),
      provenance: {
        provider: providerId,
        connectionId: connection.credential.id,
        observedAt: new Date().toISOString(),
      },
      ...(contract.content ? { content: contract.content } : {}),
      ...(wantsFigmaMcp ? { backend: "mcp" } : {}),
      untrustedExternalContent: true,
      data,
      ...(operation ? { operation } : {}),
    });
  } catch (error) {
    let reconnectCurrentMcp = false;
    if (wantsFigmaMcp && !ctx?.signal?.aborted) {
      try {
        ctx?.operations?.assertAuthorized?.();
        const live = access.resolveMeta(cwd, connection.credential.id, scope);
        reconnectCurrentMcp = Boolean(
          live &&
          isFigmaMcpCredential(live) &&
          activeAuthority(live) === authority &&
          (live.meta?.linkOAuthState === "reconnect" ||
            (error instanceof McpLinkActionError && error.code === "reconnect")),
        );
      } catch {
        /* Revoked runs cannot trigger a new authorization prompt. */
      }
    }
    // A reconnect snapshot may cancel the worker IPC before its reviewed error
    // arrives. Recover only for this same current grant, never a task cancellation.
    if (reconnectCurrentMcp)
      return JSON.stringify({
        kind: "authorization_required",
        provider: "figma",
        backend: "mcp",
        action: actionId,
        connectionId: connection.credential.id,
        ...(figmaResourceUrl ? { resourceUrl: figmaResourceUrl } : {}),
        message: new McpLinkActionError("reconnect").message,
      });
    return JSON.stringify({
      kind: "error",
      provider: providerId,
      action: actionId,
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof RemoteLinkError ||
      error instanceof FigmaContentUnavailableError ||
      error instanceof UnsupportedFigmaFileTypeError ||
      error instanceof LinkProviderResponseTooLargeError ||
      error instanceof LinkOperationError ||
      error instanceof McpLinkActionError
        ? { code: error.code }
        : {}),
    });
  } finally {
    unsubscribe?.();
    leave?.();
  }
}

export function isLinkActionAvailable(
  cwd: string,
  settingsScope?: import("../settings/manager.js").SettingsScope,
): boolean {
  try {
    return getCredentialAccess()
      .listMasked(credentialProject(cwd), credentialAccessScope(settingsScope))
      .some(
        (credential) =>
          (credential.type === "link" ||
            isRemoteLinkCredential(credential) ||
            isFigmaMcpCredential(credential)) &&
          credential.hasSecret &&
          isUsableLinkCredential(credential) &&
          (linkConnectionMetadata(credential.meta).linkExecutionRuntime === "local" ||
            isRemoteLinkCredential(credential)) &&
          Boolean(credential.meta?.linkProvider) &&
          Boolean(getLocalLinkProvider(credential.meta?.linkProvider ?? "")),
      );
  } catch {
    return false;
  }
}
