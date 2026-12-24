import type { PluginInstallJobDTO } from "../marketplace-service.js";
import type { WechatLoginEvent } from "../../shared/wechat-login.js";
import type { AutomationRunNotice } from "../../host/composition/automation-run.js";
import type { LocalProject } from "../../preload/project-authority-types.js";
import { isSettingsChange, type SettingsChange } from "../../shared/settings-change.js";
import type { PreparedOperationKey } from "../../host/composition/operation-key.js";
import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";
import {
  credentialCommands,
  type CredentialFileCommand,
} from "@cjhyy/code-shell-core/internal/storage";
import type { DesktopAgentMethod } from "../../shared/desktop-agent-methods.js";
import { isPrivateTaskCommand } from "../task-inbox/private-task-command.js";
import type { MessagePortMain, UtilityProcess } from "electron";
import type { ListDiskSessionsResult } from "@cjhyy/code-shell-server/storage";
import type { ListSessionOptions } from "../../shared/disk-session-query.js";
import {
  isRpcRequest,
  isRpcResponse,
  type DesktopHostControl,
  type DesktopHostIdentity,
} from "../../shared/desktop-host-protocol.js";
import type { HostStatus } from "./main-workbenches.js";

type HostChild = Pick<UtilityProcess, "postMessage" | "on" | "once" | "kill">;
const restartWindowMs = 60_000;
const maxRestarts = 3;
const healthIntervalMs = 30_000;
const missedHealthChecks = 4;
type HealthProbe = {
  id: number;
  stage: "ipc" | "timer" | "storage" | "unavailable" | "business";
  missed: number;
  pending?: number;
  blocked?: string;
  expired?: number;
};
type Schedule = (callback: () => void, ms: number) => () => void;
const scheduleTimer: Schedule = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export class DesktopHostSupervisor {
  private child?: HostChild;
  private generation = new AbortController();
  private ready = false;
  private retiring = false;
  private stopped = false;
  private disposePromise?: Promise<void>;
  private cancelTimer?: () => void;
  private probe?: HealthProbe;
  private missedLimit = missedHealthChecks;
  private readonly restartTimes: number[] = [];
  private readonly recoveryHolds = new Map<string, string>();
  private readonly readyWaiters = new Set<() => void>();
  taskRefreshDue?: () => void;
  mimiRulesChanged?: () => void;
  mimiAttentionEvent?: (event: import('../../shared/mimi-attention.js').PetAttentionEvent) => void;
  mimiProjectionUpdate?: (
    update: import("../../shared/mimi-projection.js").MimiProjectionUpdate,
  ) => void;
  readonly mimiRecordListeners = new Set<
    (domain: import("../../shared/mimi-records.js").MimiRecordDomain) => void
  >();
  /** Lines the Host has written to Mimi's chat, in write order. */
  readonly mimiChatListeners = new Set<
    (change: import("../../shared/mimi-chat.js").MimiChatChange) => void
  >();
  readonly knownGitRoots = new Set<string>();
  readonly automationListeners = new Set<(notice: AutomationRunNotice) => void>();
  readonly externalRuntimeCatalogListeners = new Set<() => void>();
  private readonly owners = new Map<string, number>();
  private sequence = 0;
  readonly projectRegistryListeners = new Set<(projects: LocalProject[]) => Promise<void>>();
  pluginJobsChanged?: (jobs: PluginInstallJobDTO[]) => void;
  wechatEvent?: (event: WechatLoginEvent) => void;
  settingsCommitted?: (effects: SettingsChange) => Promise<void>;
  private readonly reads = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timeout?: NodeJS.Timeout;
      effects?: Promise<void>;
    }
  >();
  private readonly fileHistoryGuards = new Map<AbortController, string>();
  private readonly goalGuards = new Map<AbortController, { id: string; ownerId: number }>();
  private readonly reviewGuards = new Map<AbortController, string>();
  private readonly deleting = new Set<string>();
  private readonly streamViews = new Set<string>();

  constructor(
    private readonly fork: () => HostChild,
    private readonly getVersion: () => string,
    private readonly setStatus: (status: HostStatus | "ready") => void,
    private readonly log: (message: string, details: Record<string, unknown>) => void,
    private readonly schedule: Schedule = scheduleTimer,
    private readonly now = Date.now,
  ) {}

  prepareRunKey?: (wrapped: string | null, create: boolean) => Promise<PreparedOperationKey | null>;
  private async runKey(child: HostChild, id: string, create: boolean) {
    const current = () => child === this.child && this.ready && !this.retiring && !this.stopped;
    try {
      const wrapped = await this.request("host/readOperationWrappedKey", {});
      if (!current() || !this.prepareRunKey || !(wrapped === null || typeof wrapped === "string"))
        throw new Error("Operation key unavailable");
      const key = await this.prepareRunKey(wrapped, create);
      if (current()) this.send({ jsonrpc: "2.0", id, result: key });
    } catch {
      if (current())
        this.send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Operation keyring unavailable" },
        });
    }
  }

  start(): void {
    if (this.child || this.cancelTimer || this.stopped) return;
    try {
      this.child = this.fork();
    } catch (error) {
      this.log("fork_failed", { error: String(error) });
      this.restart();
      return;
    }
    const child = this.child;
    this.generation = new AbortController();
    this.retiring = false;
    child.on("error", (type, location) => this.log("fatal_error", { type, location }));
    child.once("exit", (code) => {
      if (child !== this.child) return;
      this.clearTimer();
      this.child = undefined;
      this.rejectReads();
      this.ready = false;
      if (!this.stopped) {
        this.log("exited", { code });
        this.restart();
      }
    });
    child.on("message", (message) => {
      if (child !== this.child || this.stopped || this.retiring) return;
      if (message?.type === "health") {
        const probe = this.probe;
        if (!probe || message.id !== probe.id) return;
        const { stage, pending, blocked, expired } = message;
        if (stage === "done" && !blocked) {
          if (probe.missed) this.log("health_recovered", { missed: probe.missed });
          this.missedLimit = missedHealthChecks;
          this.probe = undefined;
          return;
        }
        if (stage === "done" && typeof blocked === "string") probe.stage = "business";
        else if (stage === "timer" || stage === "storage" || stage === "unavailable")
          probe.stage = stage;
        else return;
        probe.pending = pending;
        probe.blocked = blocked;
        probe.expired = expired;
      } else if (isRpcResponse(message) && typeof message.id === "string") {
        const read = this.reads.get(message.id);
        if (!read) return;
        clearTimeout(read.timeout);
        this.reads.delete(message.id);
        if (message.error)
          read.reject(Object.assign(new Error(message.error.message), message.error));
        else read.resolve(read.effects ? read.effects.then(() => message.result) : message.result);
      } else if (
        message?.type === "git-root-observed" &&
        this.ready &&
        typeof message.root === "string"
      ) {
        this.knownGitRoots.add(message.root);
      } else if (message?.type === "plugin-jobs" && this.ready && Array.isArray(message.jobs)) {
        this.pluginJobsChanged?.(message.jobs);
      } else if (message?.type === "wechat-login-event" && this.ready) {
        this.wechatEvent?.(message.event);
      } else if (
        message?.type === "settings-committed" &&
        this.ready &&
        typeof message.requestId === "string" &&
        isSettingsChange(message.effects)
      ) {
        const refresh = this.refreshNative(message.requestId, () =>
          this.settingsCommitted?.(message.effects),
        );
        if (message.requestId.startsWith("workbench-settings:")) {
          const reply = (ok: boolean) => {
            if (this.child === child && this.ready)
              this.send({ type: "settings-refreshed", requestId: message.requestId, ok });
          };
          void refresh.then(
            () => reply(true),
            () => reply(false),
          );
        }
      } else if (
        message?.type === "project-registry-committed" &&
        this.ready &&
        typeof message.requestId === "string" &&
        Array.isArray(message.projects)
      ) {
        this.refreshNative(message.requestId, async () => {
          await Promise.all(
            [...this.projectRegistryListeners].map((notify) => notify(message.projects)),
          );
        });
      } else if (
        message?.type === "mimi-chat-changed" &&
        this.ready &&
        typeof message.change?.petSessionId === "string" &&
        Array.isArray(message.change.lines)
      ) {
        for (const listener of this.mimiChatListeners) listener(message.change);
      } else if (message?.type === "mimi-rules-changed" && this.ready) {
        this.mimiRulesChanged?.();
      } else if (message?.type === "task-refresh-due" && this.ready) {
        this.taskRefreshDue?.();
      } else if (message?.type === "mimi-attention" && this.ready) {
        this.mimiAttentionEvent?.(message.event);
      } else if (message?.type === "mimi-projection" && this.ready) {
        this.mimiProjectionUpdate?.(message.update);
      } else if (
        message?.type === "mimi-records-changed" &&
        this.ready &&
        (message.domain === "memories" ||
          message.domain === "journal" ||
          message.domain === "work-inbox")
      ) {
        for (const listener of this.mimiRecordListeners) listener(message.domain);
      } else if (message?.type === "automation-notice" && this.ready) {
        for (const listener of this.automationListeners) listener(message.notice);
      } else if (message?.type === "external-runtime-catalog-changed" && this.ready) {
        for (const listener of this.externalRuntimeCatalogListeners) listener();
      } else if (isRpcRequest(message)) {
        if (
          this.ready &&
          this.prepareRunKey &&
          message.method === "app/operationLedgerKey" &&
          typeof message.id === "string" &&
          message.id.startsWith("host:run-key:") &&
          typeof message.params?.create === "boolean" &&
          Object.keys(message.params).length === 1 &&
          this.reads.size < 512
        ) {
          void this.runKey(child, message.id, message.params.create);
          return;
        }
        const response =
          message.method !== "app/getVersion"
            ? { error: { code: -32601, message: "Method not found" } }
            : message.params !== undefined
              ? { error: { code: -32602, message: "Invalid params" } }
              : { result: this.getVersion() };
        this.send({ jsonrpc: "2.0", id: message.id, ...response });
      } else if (message?.type === "ready" && !this.ready) {
        this.clearTimer();
        this.ready = true;
        this.monitor(child);
        // The ordered control pipe delivers authority state to a fresh host before any ports.
        for (const [sessionId, token] of this.recoveryHolds) {
          if (!this.post({ type: "output-recovery-fence", sessionId, token, held: true })) return;
        }
        for (const [sessionId, webContentsId] of this.owners) {
          if (!this.post({ type: "owner", sessionId, webContentsId })) return;
        }
        for (const sessionId of this.streamViews)
          if (!this.post({ type: "stream-view", sessionId, enabled: true })) return;
        for (const sessionId of this.deleting) {
          if (!this.post({ type: "deleting", sessionId, deleting: true })) return;
        }
        this.setStatus("ready");
        for (const listener of this.mimiRecordListeners) {
          listener("memories");
          listener("journal");
          listener("work-inbox");
        }
        for (const wake of this.readyWaiters) wake();
        this.readyWaiters.clear();
      }
    });
    this.cancelTimer = this.schedule(() => {
      this.log("startup_timeout", {});
      this.retire();
    }, 15_000);
  }

  // One in-flight probe per generation. Count consecutive awake checks, not wall
  // time since a request was sent: laptop sleep must not retire a healthy Host.
  private monitor(child: HostChild): void {
    const scheduledAt = this.now();
    this.cancelTimer = this.schedule(() => {
      if (this.child !== child || !this.ready || this.retiring || this.stopped) return;
      const probe = this.probe;
      if (probe) {
        const elapsed = this.now() - scheduledAt;
        if (elapsed < 0 || elapsed > healthIntervalMs * 1.5) probe.missed = 0;
        else probe.missed++;
        if (probe.missed === 1) this.log("health_delayed", { ...probe });
        if (probe.missed >= this.missedLimit) {
          this.log("health_stalled", { ...probe });
          // A replacement that never completes even its first check may have
          // a persistent storage failure. Back off until a probe succeeds.
          this.missedLimit = Math.min(this.missedLimit * 2, 32);
          this.retire();
          return;
        }
      }
      // A completed negative check can be retried. Do not queue more work
      // behind an outstanding timer or a blocked storage command.
      if (!probe || probe.stage === "unavailable" || probe.stage === "business") {
        const id = ++this.sequence;
        this.probe = { id, stage: "ipc", missed: probe?.missed ?? 0 };
        if (!this.post({ type: "health-check", id })) return;
      }
      this.monitor(child);
    }, healthIntervalMs);
  }

  workbenchCommand(
    caller: DesktopHostIdentity,
    method: DesktopAgentMethod,
    params: Record<string, unknown>,
  ) {
    return this.request(
      "host/workbenchCommand",
      { caller, method, params },
      method === "agent/run" ? 0 : 30_000,
    );
  }
  readWorkbenchOutput(caller: DesktopHostIdentity, sessionId: string, sinceSeq: number) {
    return this.request("host/readWorkbenchOutput", { caller, sessionId, sinceSeq });
  }
  async listDiskSessions(options: ListSessionOptions): Promise<ListDiskSessionsResult> {
    const page = (await this.request("host/listDiskSessions", { ...options })) as
      | ListDiskSessionsResult
      | undefined;
    if (
      page &&
      Array.isArray(page.sessions) &&
      (page.nextCursor === null || typeof page.nextCursor === "string")
    )
      return page;
    throw new Error("Desktop Host returned an invalid session page");
  }

  async taskCommand<T>(
    command: string,
    payload?: unknown,
    caller?: DesktopHostIdentity,
  ): Promise<T | null> {
    if (!isPrivateTaskCommand(command)) throw new Error("Unknown task command");
    return (await this.request(command, { payload, ...(caller && { caller }) })) as T | null;
  }

  async credentialCommand<T>(
    command: CredentialFileCommand,
    payload: unknown,
    caller?: DesktopHostIdentity,
  ): Promise<T> {
    if (!credentialCommands.includes(command)) throw new Error("Unknown credential command");
    const result = await this.request(command, { payload, ...(caller && { caller }) });
    if (result === null || result === undefined)
      throw new Error("Credential storage is unavailable");
    return result as T;
  }

  async confirmRecoveryHold(sessionId: string, token: string): Promise<() => void> {
    if (this.recoveryHolds.has(sessionId)) throw Error("Output recovery already in progress");
    this.recoveryHolds.set(sessionId, token);
    const release = () => {
      if (this.recoveryHolds.get(sessionId) !== token) return;
      this.recoveryHolds.delete(sessionId);
      // send() retires a live utility that missed an authority change. Reconnect
      // replays only outstanding holds before exposing any ports.
      this.post({ type: "output-recovery-fence", sessionId, token, held: false });
    };
    try {
      await this.waitUntilReady();
      if (!this.post({ type: "output-recovery-fence", sessionId, token, held: true }) ||
          await this.request("host/checkOutputRecoveryFence", { sessionId, token }) !== true)
        throw Error("Host could not confirm the output recovery fence");
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * The directory side of one fenced output-history recovery. Prepare and
   * settle are bound to the hold this supervisor confirmed for that token.
   */
  async outputRecoveryRegistration(
    request:
      | { action: "pending" | "repair"; sessionId: string }
      | {
          action: "prepare" | "settle";
          sessionId: string;
          token: string;
          projectId: string | null;
          planId?: string;
        },
  ): Promise<unknown> {
    const locked = request.action === "prepare" || request.action === "settle";
    if (locked && this.recoveryHolds.get(request.sessionId) !== request.token)
      throw Error("Output recovery fence is not held");
    await this.waitUntilReady();
    return this.request("host/outputRecoveryRegistration", { ...request });
  }

  async waitUntilReady(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.stopped) throw new Error("Desktop Host is unavailable");
    if (!this.ready) {
      if (this.readyWaiters.size >= 512) throw new Error("Desktop Host startup queue is full");
      const timeout = AbortSignal.timeout(15_000);
      const pending = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const gate = Promise.withResolvers<void>();
      const cancel = () => gate.reject(pending.reason);
      this.readyWaiters.add(gate.resolve);
      pending.addEventListener("abort", cancel, { once: true });
      try {
        await gate.promise;
      } finally {
        this.readyWaiters.delete(gate.resolve);
        pending.removeEventListener("abort", cancel);
      }
    }
    signal?.throwIfAborted();
    if (!this.ready || this.stopped) throw new Error("Desktop Host is unavailable");
  }

  /** Aborts with the Host process that is running now, and everything it hosts. */
  currentGeneration(): AbortSignal {
    return this.generation.signal;
  }

  async generationSignal(document: AbortSignal): Promise<AbortSignal> {
    await this.waitUntilReady(document);
    return this.generation.signal;
  }

  async callBusiness<K extends keyof ShellBusinessOperations>(
    method: K,
    input: ShellBusinessOperations[K]["input"],
    signal?: AbortSignal,
  ): Promise<ShellBusinessOperations[K]["result"]> {
    signal?.throwIfAborted();
    if (!this.ready || this.stopped) await this.waitUntilReady(signal);
    // Model-backed work owns its cancellation and can outlast a normal data read.
    const waitsForRun =
      method === "external-runtime/session" ||
      method === "external-runtime/goal" ||
      (method === "mimi/tasks" &&
        [
          "start",
          "control",
          "clearTerminal",
          "clearTerminalTask",
          "reconcileNow",
          "startDelegation",
          "watchSession",
          "observeSessionEvent",
        ].includes((input as { method: string }).method)) ||
      method === "mimi/followUps" ||
      method === "mimi/openFollowUps" ||
      method === "mimi/handleFollowUp" ||
      method === "mimi/backfillSegments" ||
      method === "mimi/closeSegment" ||
      (method === "automation/command" && (input as { method?: string }).method === "cancel");
    // GitHub downloads have per-request deadlines and may stage a whole bundle.
    // Local copies can wait for a Skill worker and the cross-process directory lock.
    const longRunning =
      waitsForRun ||
      method === "marketplace/bootstrap" ||
      method === "im/wechatLogin" ||
      method === "memory/dream" ||
      method === "marketplace/add" ||
      method === "marketplace/addRecommended" ||
      method === "marketplace/refresh" ||
      method === "marketplace/updatePlugin" ||
      method === "marketplace/uninstall" ||
      method === "marketplace/recommended" ||
      method === "plugins/previewLocal" ||
      method === "plugins/installLocal" ||
      method === "plugins/uninstallLocal" ||
      method === "plugins/checkUpdate" ||
      method === "profiles/addRepo" ||
      method === "profiles/previewRequirements" ||
      method === "profiles/installRequirements" ||
      method === "sources/uploadPicked" ||
      method === "skills/inspectGithub" ||
      method === "skills/installGithub" ||
      method === "skills/installLocal" ||
      method === "skills/update" ||
      method === "skills/uninstall";
    const timeout = longRunning
      ? 0
      : method === "ccRoom/sessions" ||
          // Reads the end of every session touched in the last two weeks.
          method === "focus/digests"
        ? 120_000
        : 15_000;
    const value = await this.request("host/business", { method, input }, timeout, signal);
    signal?.throwIfAborted();
    return value as ShellBusinessOperations[K]["result"];
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.ready || this.stopped)
      return Promise.reject(new Error("Desktop Host is unavailable"));
    const id = `main:request:${++this.sequence}`;
    const withdraw = (timedOut: boolean) => {
      const pending = this.reads.get(id);
      if (!pending) return;
      clearTimeout(pending.timeout);
      if (method === "host/business") {
        this.send({ type: "withdraw-business", id, ...(timedOut ? { timedOut } : {}) });
        // Deletion waits for the isolated Engine's final state write and browser
        // teardown, even when the caller cancelled the run. Host exit rejects it.
        if (
          params.method === "automation/command" &&
          (params.input as { method?: string })?.method === "cancel"
        )
          return;
      }
      this.reads.delete(id);
      pending.reject(new Error("Desktop Host request expired or document changed"));
    };
    const abort = () => withdraw(false);
    return new Promise<unknown>((resolve, reject) => {
      const timeout = timeoutMs > 0 ? setTimeout(() => withdraw(true), timeoutMs).unref() : undefined;
      signal?.addEventListener("abort", abort, { once: true });
      this.reads.set(id, { resolve, reject, timeout });
      this.send({ jsonrpc: "2.0", id, method, params });
    }).finally(() => signal?.removeEventListener("abort", abort));
  }

  private refreshNative(requestId: string, refresh: () => Promise<void> | void) {
    const read = this.reads.get(requestId);
    const job = Promise.resolve().then(refresh);
    // A document may leave after its write committed. Refresh the native view even then.
    void job.catch((error) => this.log("native_refresh_failed", { error: String(error) }));
    if (read) read.effects = job;
    return job;
  }

  watchOperationOwner(sessionId: string, webContentsId: number, scope: "review" | "fileHistory" = "review") {
    const guards = scope === "review" ? this.reviewGuards : this.fileHistoryGuards;
    const owner = this.owners.get(sessionId);
    if (
      !this.ready ||
      this.stopped ||
      this.deleting.has(sessionId) ||
      (owner !== undefined && owner !== webContentsId) ||
      guards.size >= (scope === "review" ? 8 : 128)
    )
      throw new Error("Operation review owner changed");
    const guard = new AbortController();
    guards.set(guard, sessionId);
    return { signal: guard.signal, release: () => guards.delete(guard) };
  }
  watchGoalOwner(id: string, ownerId: number) {
    const owner = this.owners.get(id);
    if (
      !this.ready ||
      this.stopped ||
      this.deleting.has(id) ||
      (owner !== undefined && owner !== ownerId) ||
      this.goalGuards.size >= 128
    )
      throw Error("Goal owner unavailable");
    const guard = new AbortController();
    this.goalGuards.set(guard, { id, ownerId });
    return { signal: guard.signal, release: () => this.goalGuards.delete(guard) };
  }

  private invalidateGoalOwners(id?: string, nextOwner?: number | null) {
    for (const [guard, lease] of this.goalGuards) {
      if (id !== undefined && lease.id !== id) continue;
      // Starting a cold Goal legitimately claims the unowned Session for this caller.
      if (id !== undefined && !this.owners.has(id) && nextOwner === lease.ownerId) continue;
      this.goalGuards.delete(guard);
      guard.abort();
    }
  }
  private invalidateReviews(sessionId?: string) {
    for (const guards of [this.reviewGuards, this.fileHistoryGuards]) {
      for (const [guard, id] of guards) {
        if (sessionId !== undefined && id !== sessionId) continue;
        guards.delete(guard);
        guard.abort();
      }
    }
  }

  private rejectReads(): void {
    this.invalidateGoalOwners();
    this.invalidateReviews();
    for (const read of this.reads.values()) {
      clearTimeout(read.timeout);
      read.reject(new Error("Desktop Host is unavailable"));
    }
    this.reads.clear();
    this.generation.abort();
  }

  setOwner(sessionId: string, webContentsId: number | null, externalRelease = false): void {
    if ((this.owners.get(sessionId) ?? null) === webContentsId) return;
    this.invalidateGoalOwners(sessionId, webContentsId);
    this.invalidateReviews(sessionId);
    if (webContentsId === null) this.owners.delete(sessionId);
    else this.owners.set(sessionId, webContentsId);
    this.post({
      type: "owner",
      sessionId,
      webContentsId,
      ...(externalRelease && webContentsId === null ? { externalRelease: true as const } : {}),
    });
  }

  setStreamView(sessionId: string, enabled: boolean): void {
    if (this.streamViews.has(sessionId) === enabled) return;
    if (enabled) this.streamViews.add(sessionId);
    else this.streamViews.delete(sessionId);
    this.post({ type: "stream-view", sessionId, enabled });
  }

  setDeleting(sessionId: string, deleting: boolean): void {
    if (this.deleting.has(sessionId) === deleting) return;
    this.invalidateGoalOwners(sessionId);
    this.invalidateReviews(sessionId);
    if (deleting) this.deleting.add(sessionId);
    else this.deleting.delete(sessionId);
    this.post({ type: "deleting", sessionId, deleting });
  }

  post(message: DesktopHostControl, ports?: MessagePortMain[]): boolean {
    return this.ready && this.send(message, ports);
  }

  private send(message: unknown, ports?: MessagePortMain[]): boolean {
    if (!this.child || this.stopped) return false;
    try {
      this.child.postMessage(message, ports);
      return true;
    } catch (error) {
      // A host that missed an authority change may no longer serve any window.
      this.log("send_failed", { error: String(error) });
      this.retire();
      return false;
    }
  }

  private retire(): void {
    this.clearTimer();
    this.ready = false;
    this.retiring = true;
    this.rejectReads();
    this.setStatus("reconnecting");
    const child = this.child;
    if (child && !child.kill()) child.once("spawn", () => child.kill());
  }

  private restart(): void {
    const now = this.now();
    while (this.restartTimes.length && this.restartTimes[0]! <= now - restartWindowMs) {
      this.restartTimes.shift();
    }
    const atLimit = this.restartTimes.length >= maxRestarts;
    const delay = atLimit
      ? this.restartTimes[0]! + restartWindowMs - now
      : 250 * 2 ** this.restartTimes.length;
    this.setStatus(atLimit ? "unavailable" : "reconnecting");
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = undefined;
      this.restartTimes.push(this.now());
      if (atLimit) this.setStatus("reconnecting");
      this.start();
    }, delay);
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.probe = undefined;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    const canClose = this.ready && this.child && this.send({ type: "shutdown" });
    this.rejectReads();
    this.stopped = true;
    for (const wake of this.readyWaiters) wake();
    this.readyWaiters.clear();
    this.ready = false;
    this.clearTimer();
    const child = this.child;
    this.disposePromise = new Promise<void>((resolve, reject) => {
      if (!child) return resolve();
      const kill = () => {
        if (!child.kill()) child.once("spawn", () => child.kill());
      };
      let cancelGrace: (() => void) | undefined;
      const cancel = this.schedule(() => reject(new Error("Desktop Host did not exit")), 5_000);
      child.once("exit", () => {
        cancelGrace?.();
        cancel();
        resolve();
      });
      if (canClose) cancelGrace = this.schedule(kill, 2_000);
      else kill();
    });
    return this.disposePromise;
  }
}
