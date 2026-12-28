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
import { canonicalPath } from "../workspace/canonical-key.js";
import { pathRuleMatches } from "./permission-paths.js";
import { resolve as resolvePath, dirname } from "node:path";
import { existsSync } from "node:fs";
import { SettingsManager } from "../settings/manager.js";
import { randomUUID } from "node:crypto";
import { logger as rootPermLogger } from "../logging/logger.js";
import { distinctMcpToolName, namedMcpTool, plainMcpToolName } from "./mcp-tool-name.js";
import { READ_ONLY_TOOLS } from "./plan-mode-allowlist.js";
import { classifyBashCommand, isDangerousCommand } from "./bash-safety.js";
import {
  commandHead,
  programWords,
  readShellLine,
  type ShellCommand,
  type ShellLine,
} from "./bash-syntax.js";

export { classifyBashCommand };

/**
 * Per-request controls that are not part of the request shown to the user.
 * An explicit approval cannot be satisfied by an automatic policy.
 */
export interface ApprovalRequestOptions {
  /** A human must approve this specific request. */
  requireExplicitApproval?: boolean;
  /**
   * A rule about calls like this one asks. Auto mode leaves the answer to the user;
   * one the session remembers will do.
   */
  askedByRule?: boolean;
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
    return (
      this.handlers.get(target.connectionId)?.requestApproval(request, target, options) ?? null
    );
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
    if (options?.askedByRule)
      return (
        this.delegate?.requestApproval(req, options) ?? {
          approved: false,
          failure: "unavailable",
          reason: "auto mode: a rule asks about this operation (no interactive approval available)",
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
    // through. classifyBashCommand handles all of those.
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
  approvedCommands: Set<string>;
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
      approvedCommands: new Set(),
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

    // A request that needs its own approval cannot borrow a standing grant.
    // Denials still win, including one recorded by a concurrent prompt.
    // A standing grant for the program cannot answer a rule about another command.
    const once = () => options?.requireExplicitApproval || isBrowserOperationApproval(req) ||
      (options?.askedByRule && !(req.toolName === "Bash" && typeof req.args.command === "string" &&
        state?.approvedCommands.has(req.args.command)));
    // Fast path: the operation may already be covered by a session rule.
    const cached = state ? this.checkSessionRules(req, state) : null;
    if (cached && (!once() || !cached.approved)) return cached;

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
      if (nowCached && (!once() || !nowCached.approved)) return nowCached;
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
    const rules = [...state.denyRules, ...state.allowRules];
    const decision = decideByRules(rules, req.toolName, req.args, state.cwd ?? undefined, req.mcp);
    if (decision === "deny") return { approved: false };
    return decision === "allow" ? { approved: true } : null;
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
      : { denied: true };

    if (scope === "session" && result.always) {
      if (!activeState) {
        rootPermLogger.warn("permission.session_remember_ignored", {
          cat: "permission",
          tool: req.toolName,
          reason: req.sessionId ? "session_closed" : "missing_session_id",
        });
        return result;
      }
      if (result.approved && options?.askedByRule && req.toolName === "Bash" &&
          typeof req.args.command === "string") activeState.approvedCommands.add(req.args.command);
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
    (options?.requireExplicitApproval &&
      req.toolName === "Bash" &&
      req.args.isolation === "worktree")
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

/** Marks a rule that an approval prompt recorded; one the user wrote has other words. */
const PROMPT_GRANT_REASON = "Allowed via permission prompt";

function isPromptGrant(rule: PermissionRule): boolean {
  return rule.decision === "allow" && !!rule.reason?.startsWith(PROMPT_GRANT_REASON);
}

/** The command of a line that holds exactly one. */
function onlyCommand({ statements, known }: ShellLine): ShellCommand | undefined {
  const commands = statements.flatMap((statement) => statement.commands);
  return known !== "none" && commands.length === 1 ? commands[0] : undefined;
}

/**
 * What "always allow" remembers of a shell command: how it is written up to the name
 * of its program, as in `LC_ALL=C sort`. Undefined if it runs no program.
 */
export function rememberedCommand(command: string): string | undefined {
  const [first] = readShellLine(command).statements;
  return first && commandHead(first.commands[0])?.head;
}

/**
 * Build a PermissionRule from a single approval. Bash narrows to the program
 * (see rememberedCommand) so "git status" → allow all `git ...` that is not
 * dangerous (see ruleMatches).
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
  opts?: { pathScope?: "file" | "dir" | "tool"; cwd?: string; denied?: boolean },
): PermissionRule | null {
  if (toolName === "Bash") {
    const cmd = String(args.command ?? "").trim();
    let head = opts?.denied ? undefined : rememberedCommand(cmd);
    if (opts?.denied) {
      // A denial is tried on the program however the command starts. Which of several
      // commands was refused is unknown, so refuse that line only: its head (`cd`)
      // would also stop unrelated ones.
      const single = onlyCommand(readShellLine(cmd));
      head = single && programWords(single)[0]?.text;
    }
    if (!head && !(opts?.denied && cmd)) return null;
    return {
      tool: "Bash",
      argsPattern: {
        command: head ? `^${escapeRegex(head)}(\\s|$)` : `^\\s*${escapeRegex(cmd)}\\s*$`,
      },
      decision: "allow",
      reason: `${PROMPT_GRANT_REASON}: ${head ?? cmd}`,
    };
  }

  if (PATH_SCOPED_TOOLS.has(toolName) && opts?.pathScope && opts.pathScope !== "tool") {
    const raw = String(args.file_path ?? "");
    if (raw) {
      // Resolve against cwd so a relative or `../`-laden path becomes the real
      // absolute path the prefix anchors to.
      const abs = canonicalPath(resolvePath(opts.cwd ?? process.cwd(), raw));
      const argsPattern = pathRuleArgsPattern(abs, opts.pathScope);
      if (argsPattern) {
        return {
          tool: toolName,
          argsPattern,
          decision: "allow",
          reason: `${PROMPT_GRANT_REASON}: ${toolName} ${opts.pathScope === "dir" ? dirname(abs) + "/" : abs}`,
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
    reason: PROMPT_GRANT_REASON,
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

/** The program and its arguments without quotes, and the files it reads and writes. */
function plainText(command: ShellCommand): string {
  // bash drops an empty item of a list: `{,a}`.
  const words = programWords(command).filter(({ text, listed }) => text || !listed);
  const outputs = command.outputs.map((file) => `> ${file}`);
  return [...words.map(({ text }) => text), ...command.inputs, ...outputs].join(" ");
}

/** The texts a rule's `command` pattern is tried on; any of them can match. */
function commandTexts(rule: PermissionRule, command: string, line: ShellLine): string[] {
  if (rule.decision !== "allow") {
    // A denial or a question holds wherever the command stands in the line and
    // however it is quoted.
    const parts = line.statements.flatMap(({ text, commands }) => [
      text,
      ...commands.flatMap((part) => [part.text, plainText(part)]),
    ]);
    return [command, ...parts];
  }
  // A tool-wide `*` rule is the user's own choice and untouched.
  if (rule.tool !== "Bash") return [command];
  // A Bash allow-rule is narrowed to a HEAD command (e.g. `^git(\s|$)`), but a
  // raw regex test would let a chained command smuggle a dangerous tail past a
  // grant for its head: `git status && rm -rf /` starts with `git `, so the
  // grant for `git status` would otherwise auto-allow the whole thing. It only
  // covers a SINGLE command without redirections, tried without its comments.
  const single = onlyCommand(line);
  if (!single || single.redirected) return [];
  if (!isPromptGrant(rule)) return [single.text];
  // Telling whether a remembered grant applies takes every argument. It is about a
  // program: one saved by an earlier version for `time make` says only `time`.
  const before = commandHead(single)?.before;
  const aboutProgram = before !== undefined && !patternMatches(rule.argsPattern?.command, before);
  return line.known === "all" && aboutProgram ? [single.text] : [];
}

function patternMatches(pattern: unknown, value: string): boolean {
  if (pattern instanceof RegExp) return pattern.test(value);
  if (typeof pattern !== "string") return true;
  // A RegExp comes back from settings JSON as a string.
  if (!/[\\^$.*+?()[\]|{}]/.test(pattern)) return value.includes(pattern);
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return value.includes(pattern);
  }
}

function readBashCall(toolName: string, args: Record<string, unknown>): ShellLine | undefined {
  return toolName === "Bash" ? readShellLine(String(args.command ?? "")) : undefined;
}

/** Does `rule` match this tool call? */
export function ruleMatches(
  rule: PermissionRule,
  toolName: string,
  args: Record<string, unknown>,
  mcp?: McpToolOrigin,
  line = readBashCall(toolName, args),
  cwd = process.cwd(),
): boolean {
  if (!ruleNamesTool(rule, toolName, mcp)) return false;
  const matches = Object.entries(rule.argsPattern ?? {}).every(([key, pattern]) => {
    const path = pathRuleMatches(rule, toolName, args, key, pattern, cwd, patternMatches);
    if (path !== undefined) return path;
    const value = String(args[key] ?? "");
    const values = key === "command" && line ? commandTexts(rule, value, line) : [value];
    return values.some((text) => patternMatches(pattern, text));
  });
  if (!matches || !isPromptGrant(rule) || typeof args.command !== "string") return matches;
  // "Always allow" was a choice about the command on the card. It does not
  // extend to deleting a tree or rewriting history with the same program.
  return !isDangerousCommand(args.command, line);
}

/** Every command of the line could be read, down to the name of its program. */
function isLineRead({ statements, known }: ShellLine): boolean {
  const programs = statements.flatMap(({ commands }) =>
    commands.flatMap((command) => programWords(command).slice(0, 1)),
  );
  return known === "all" && programs.every((word) => !word.variable && word.expandsAt < 0);
}

interface RuleOutcome {
  decision: PermissionDecision;
  /** Comes from a rule about calls like this one, not about the tool as a whole. */
  aboutCall: boolean;
}

/** What the first rule that matches this call decides, if any. */
function applyRules(
  rules: readonly PermissionRule[],
  toolName: string,
  args: Record<string, unknown>,
  cwd?: string,
  mcp?: McpToolOrigin,
): RuleOutcome | undefined {
  const line = readBashCall(toolName, args);
  const unread = !!line && !isLineRead(line);
  let mayApply = false;
  for (const rule of rules) {
    if (ruleMatches(rule, toolName, args, mcp, line, cwd)) {
      return {
        decision: mayApply ? strictestDecision("ask", rule.decision) : rule.decision,
        aboutCall: mayApply || !!rule.unreadable || Object.keys(rule.argsPattern ?? {}).length > 0,
      };
    }
    // Part of the command could not be read, and this rule may be about that part.
    if (unread && rule.decision !== "allow" && ["Bash", "*"].includes(rule.tool)) {
      mayApply ||= rule.argsPattern?.command !== undefined;
    }
  }
  return mayApply ? { decision: "ask", aboutCall: true } : undefined;
}

/**
 * The decision of the first rule that matches this call, if any. Shared by the
 * {@link PermissionClassifier} (project/user rules) and
 * {@link InteractiveApprovalBackend}'s session cache so the two never diverge on
 * what "the same operation" means.
 */
function decideByRules(
  rules: readonly PermissionRule[],
  toolName: string,
  args: Record<string, unknown>,
  cwd?: string,
  mcp?: McpToolOrigin,
): PermissionDecision | undefined {
  return applyRules(rules, toolName, args, cwd, mcp)?.decision;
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

// These rules describe the mode in the settings view. A stricter ceiling
// evaluates its own mode and must not inherit them as explicit user choices.
const generatedGrants = new WeakSet<PermissionRule>();

export function modeGrants(mode: PermissionMode): PermissionRule[] {
  if (mode !== "acceptEdits" && mode !== "bypassPermissions") return [];
  const tools = mode === "acceptEdits" ? ["Write", "Edit"] : ["Write", "Edit", "Bash"];
  return tools.map((tool) => {
    const rule: PermissionRule = { tool, decision: "allow" };
    generatedGrants.add(rule);
    return rule;
  });
}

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
    private readonly cwd = process.cwd(),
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
    if (
      ceiling === "plan" &&
      toolName === "Bash" &&
      classifyBashCommand(String(args.command ?? "")) !== "safe-read"
    )
      return "deny";
    const decision = this.classifyAs(ceiling, toolName, args, hostApproval, false);
    // dontAsk never prompts; under plan a shell prompt could only grant a write.
    if (
      decision === "ask" &&
      (ceiling === "dontAsk" || (ceiling === "plan" && toolName === "Bash"))
    )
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
    // Full access does not stand in for a missing guard.
    if (mode === "bypassPermissions" && !onceOnly && !this.missingLimit(toolName)) return "allow";

    const explicit = mode === this.defaultMode
      ? this.ruleDecision(toolName, args)
      : decideByRules(this.rules.filter((rule) => !generatedGrants.has(rule)), toolName, args, this.cwd, this.mcpToolOf(toolName, args));
    if (explicit) return explicit;

    if (hostApproval && ["default", "auto", "acceptEdits"].includes(mode)) return "allow";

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
    return decideByRules(this.rules, toolName, args, this.cwd, mcp);
  }

  private mcpToolOf(toolName: string, args: Record<string, unknown>): McpToolOrigin | undefined {
    return toolName === "MCPTool" ? namedMcpTool(args) : this.mcpOrigin?.(toolName);
  }

  private missingLimit(tool: string) {
    return this.rules.find((rule) => rule.unreadable && (rule.tool === "*" || rule.tool === tool));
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
      !this.missingLimit(toolName) &&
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
      const missing = this.missingLimit(toolName);
      const baseDescription = [this.describeToolCall(toolName, args, mcp), missing?.reason]
        .filter(Boolean)
        .join("\n\n");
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
      const rule = applyRules(this.rules, toolName, args, this.cwd, mcp);
      const askedByRule = rule?.decision === "ask" && rule.aboutCall;
      const details = {
        ...(opts?.origin ? { origin: opts.origin } : {}),
        ...(askedByRule ? { askedByRule } : {}),
      };
      const options = opts?.requireExplicitApproval || missing
        ? { requireExplicitApproval: true, signal: opts?.signal, ...details }
        : opts?.signal
          ? { signal: opts.signal, ...details }
          : opts?.origin || askedByRule
            ? details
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

  private assessRisk(toolName: string, args: Record<string, unknown>): "low" | "medium" | "high" {
    // Whatever the tool is called ("Claude Code Bash", "Codex command"), a
    // command is judged by what it does.
    if (typeof args.command === "string" && isDangerousCommand(args.command)) return "high";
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
