import { createSessionIndex, type SessionIndex } from "../session-index.js";
import { listHubSessionEntries } from "../hub/indexed-session-list.js";
import { createHubPanelAutomationHost } from "../panels/hub-automations.js";
import { createHubAutomationWorker } from "./automation-worker.js";
import { remoteLinkHostConfiguration } from "../links/remote-configuration.js";
import type { RemoteLinkConfiguration } from "@cjhyy/code-shell-core";
import { describeEnvironment, environmentIdentity } from "../environment-identity.js";
// packages/server/src/serve/headless-server.ts
//
// Single-workspace Node host. The CLI uses Hub administrator sessions; the
// legacy passcode mode remains available to existing embedders.
// One WorkerBridgeCore owns execution and the persistent workspace sessions.
//
// The browser uses a deliberately small CORE-protocol projection: the host
// answers session list/detail itself and forwards only run/approve/cancel after
// workspace/session authorization. Per-tab request IDs are translated so
// responses return only to their origin; notifications fan out to all tabs.
//
// Restart recovery: sessions persist under the serve-owned worker data root; a
// server restart spawns a fresh worker on the first inbound frame and the
// browser re-lists sessions over the same protocol.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { CONTRACTS, SessionManager, SettingsManager } from "@cjhyy/code-shell-core";
import {
  SessionOutputCoverageStore,
  readOutputJournal,
  readOutputJournalLegacyBase,
  withoutContextEvents,
  withoutLocalContextState,
} from "@cjhyy/code-shell-core/internal";
import { AccessPasscode } from "../mobile-remote/access-passcode.js";
import { resolveSafe } from "../mobile-remote/mobile-static.js";
import { streamStaticFile } from "../static-files.js";
import { createHubAuth } from "../hub/auth-http.js";
import { ApprovalLeases, type HubApproval } from "../hub/approval-lease.js";
import { HubUploads, hubJson, type PreparedHubUploads } from "../hub/uploads.js";
import { createHubConfiguration, HubConfigurationError } from "../hub/configuration.js";
import { HubRunReplay } from "../hub/run-replay.js";
import { HubOutboundTransport } from "../hub/outbound-transport.js";
import { createHubSkills } from "../hub/skills-management.js";
import { createHubMcpConfiguration } from "../hub/mcp-configuration.js";
import { createLinkHttp } from "../links/http.js";
import { createPanelHttp } from "../panels/http.js";
import { createHubPanelBinding } from "../panels/hub-binding.js";
import { capturePanelProjectScope } from "../panels/project-scope.js";
import {
  createHubSessions,
  hubSessionPreview,
  readHubSessionState,
  readHubTranscript,
} from "../hub/session-management.js";
import { createHubSessionDeletion } from "./session-deletion.js";
import { createHubFiles } from "../hub/files.js";
import { createSessionHttpResponses } from "../session-http-responses.js";
import { WorkerBridgeCore, previewLine, type WorkerBridgeLog } from "../worker-bridge-core.js";
import { headlessWorkerEnv } from "../headless-worker-env.js";
import { HostRuntime, interceptHostRequest } from "@cjhyy/code-shell-host";
import { createModelTraceHttp } from "../model-trace-http.js";

export interface HeadlessServeOptions {
  /** Bind host. Default 127.0.0.1 — expose beyond loopback deliberately. */
  host?: string;
  /** Bind port. 0 picks an ephemeral port (tests). Default 8790. */
  port?: number;
  /** Workspace root the agent worker runs in. */
  cwd: string;
  /** Directory for serve state (access.json). */
  dataDir: string;
  /** Absolute path of the agent-server-stdio worker entry. */
  workerEntryPath: string;
  /** CODE_SHELL_CAPABILITY_MODULES spec injected into the worker env. */
  workerCapabilityModules?: string;
  /** Session root override for tests/relocated workers. Defaults to core's canonical root. */
  sessionRootDir?: string;
  /**
   * Isolated data root passed to the stdio worker. Defaults to `<dataDir>/worker`.
   * When `sessionRootDir` is supplied without this option, its parent is used.
   */
  workerDataRoot?: string;
  /** Runtime binary for the worker; defaults to process.execPath. */
  execPath?: string;
  /** Built web app root; when absent the server is WS/API-only. */
  staticRootDir?: string;
  /**
   * Set (rotate) the access passcode at boot. When omitted and none is
   * configured yet, a random one is generated and returned in
   * `generatedPasscode` — the CLI prints it once.
   */
  passcode?: string;
  /** CLI defaults to hub; omitted by existing API hosts keeps passcode compatibility. */
  authMode?: "hub" | "passcode";
  /** Explicit diagnostics opt-in; may include task content and worker stderr. */
  debugLogs?: boolean;
  /** Exact external origin; required for HTTPS reverse proxies. Never trust forwarded headers. */
  publicOrigin?: string;
  /** Trusted deployment configuration; not a browser-supplied provider URL. */
  remoteLink?: RemoteLinkConfiguration;
  /** Trusted project gateway prefix; generated by the controller, never a request parameter. */
  publicPathPrefix?: string;
  /** Session revocation/expiry sweep interval; defaults to 5 seconds. */
  authRecheckMs?: number;
  log?: WorkerBridgeLog;
  /** Test/host tuning; production defaults to 60 seconds. */
  pendingWorkerResponseTtlMs?: number;
  /** Test/host tuning; production defaults to a 5-second sweep. */
  pendingWorkerResponseReaperMs?: number;
}

export interface HeadlessServer {
  url: string;
  host: string;
  port: number;
  /** Present only when this boot had to generate a fresh passcode. */
  generatedPasscode?: string;
  bootstrapToken?: string;
  passcode: AccessPasscode;
  bridge: WorkerBridgeCore;
  /** Live authenticated tab count (for tests/status). */
  tabCount(): number;
  /** Outstanding browser→worker RPC count (for status/tests). */
  pendingResponseCount(): number;
  close(): Promise<void>;
}

export async function startHeadlessServer(opts: HeadlessServeOptions): Promise<HeadlessServer> {
  const remoteLink = remoteLinkHostConfiguration(opts.remoteLink, opts.publicOrigin);
  if (remoteLink && opts.authMode !== "hub")
    throw new Error("Remote Link requires Hub authentication.");
  const host = opts.host ?? "127.0.0.1";
  const log: WorkerBridgeLog = (event, data) => {
    if (!opts.log) return;
    // Transport diagnostics must not write prompts, approval answers or worker
    // stderr previews to default service logs. Keep only structural metadata.
    const { raw: _raw, text: _text, ...metadata } = data ?? {};
    opts.log(event, opts.debugLogs ? data : metadata);
  };
  const environment =
    opts.authMode === "hub"
      ? describeEnvironment(await environmentIdentity(opts.dataDir), "hub")
      : undefined;
  const workspaceCwd = resolve(opts.cwd);
  const panelBinding = opts.authMode === "hub" ? createHubPanelBinding(workspaceCwd) : undefined;
  const workerDataRoot = resolve(
    opts.workerDataRoot ??
      (opts.sessionRootDir ? dirname(resolve(opts.sessionRootDir)) : join(opts.dataDir, "worker")),
  );
  const sessionRootDir = resolve(opts.sessionRootDir ?? join(workerDataRoot, "sessions"));
  let sessionIndex: SessionIndex | undefined;
  const getSessionIndex = () => (sessionIndex ??= createSessionIndex(sessionRootDir));
  const expectedSessionRootDir = resolve(join(workerDataRoot, "sessions"));
  if (sessionRootDir !== expectedSessionRootDir) {
    throw new Error(
      `sessionRootDir must equal <workerDataRoot>/sessions (${expectedSessionRootDir}) so the host and worker authorize the same session store`,
    );
  }
  const sessionManager = new SessionManager(sessionRootDir);
  const pendingResponseTtlMs = opts.pendingWorkerResponseTtlMs ?? 60_000;
  const pendingResponseReaperMs = opts.pendingWorkerResponseReaperMs ?? 5_000;
  if (
    !Number.isSafeInteger(pendingResponseTtlMs) ||
    pendingResponseTtlMs <= 0 ||
    !Number.isSafeInteger(pendingResponseReaperMs) ||
    pendingResponseReaperMs <= 0
  ) {
    throw new Error("pending worker response timeouts must be positive safe integers");
  }

  const passcode = new AccessPasscode({ filePath: join(opts.dataDir, "access.json") });
  let generatedPasscode: string | undefined;
  if (opts.authMode !== "hub" && opts.passcode) {
    passcode.set(opts.passcode);
  } else if (opts.authMode !== "hub" && !passcode.isSet()) {
    generatedPasscode = randomBytes(6).toString("base64url");
    passcode.set(generatedPasscode);
  }

  let closing = false;
  const responses = createSessionHttpResponses();
  let panelAutomations: ReturnType<typeof createHubPanelAutomationHost> | undefined;
  let automationWorker: ReturnType<typeof createHubAutomationWorker> | undefined;
  const tabs = new Set<WebSocket>();
  // Auth revocation callbacks are registered before configuration modules are ready.
  // eslint-disable-next-line prefer-const
  let mcp: ReturnType<typeof createHubMcpConfiguration> | undefined;
  // eslint-disable-next-line prefer-const
  let configuration: ReturnType<typeof createHubConfiguration> | undefined;
  // eslint-disable-next-line prefer-const
  let links: ReturnType<typeof createLinkHttp> | undefined;
  // eslint-disable-next-line prefer-const
  let panels: ReturnType<typeof createPanelHttp> | undefined;
  const tabAuth = new Map<WebSocket, { sessionId: string; request: IncomingMessage }>();
  const hubAuth =
    opts.authMode === "hub"
      ? await createHubAuth({
          dataDir: opts.dataDir,
          publicOrigin: opts.publicOrigin,
          onRevoke: (sessionId) => {
            responses.cancelOwner(sessionId);
            mcp?.cancelOwner(sessionId);
            configuration?.cancelOwner(sessionId);
            links?.cancelOwner(sessionId);
            panels?.cancelOwner(sessionId);
            for (const [ws, auth] of tabAuth) {
              if (auth.sessionId === sessionId) ws.close(4401, "session revoked");
            }
          },
        })
      : undefined;
  const uploads = hubAuth ? new HubUploads(join(opts.dataDir, "uploads"), workspaceCwd) : undefined;
  await uploads?.ready();
  const pendingWorkerResponses = new Map<
    string,
    {
      tab: WebSocket;
      originalId: string | number;
      tabId: number;
      insertedAt: number;
      method?: string;
      approvalId?: string;
    }
  >();
  const pendingResponsesByTab = new Map<number, number>();
  // Independent of response routing: leaving a tab does not stop its worker run.
  const runningSessions = new Map<string, string>();
  // Keep manual compaction reserved until the worker replies, even if its tab disconnects.
  const compactingSessions = new Map<string, string>();
  const isCompacting = (sessionId: string) => [...compactingSessions.values()].includes(sessionId);
  const runOwners = new Map<string, string>();
  const runReplay = new HubRunReplay(
    undefined,
    new SessionOutputCoverageStore(() => sessionRootDir),
  );
  const runInputs = new Map<
    string,
    {
      sessionId: string;
      event: Record<string, unknown>;
      echoed: boolean;
      firstOutput?: "pending" | "accepted" | "received";
    }
  >();
  let preparingRuns = 0;
  let configurationChanging = false;
  let configurationReloadFailed = false;
  const runUploads = new Map<string, PreparedHubUploads>();
  // Core also starts top-level runs that never pass through a host agent/run,
  // e.g. the follow-up turn of an asynchronously answered question. Count them
  // from their own top-level stream boundaries so archive/export/automation
  // gates see the session as busy until the run's terminal turn_complete.
  const streamRuns = new Map<string, number>();
  const isRunning = (sessionId: string): boolean =>
    [...runningSessions.values()].includes(sessionId) ||
    (streamRuns.get(sessionId) ?? 0) > 0 ||
    !!automationWorker?.ownsSession(sessionId);
  const observeRunBoundary = (sessionId: string, event: Record<string, unknown> | null): void => {
    if (!event || event.agentId !== undefined) return;
    const before = isRunning(sessionId);
    const count = streamRuns.get(sessionId) ?? 0;
    if (event.type === "session_started") streamRuns.set(sessionId, count + 1);
    else if (event.type === "turn_complete" && count > 0) {
      if (count === 1) streamRuns.delete(sessionId);
      else streamRuns.set(sessionId, count - 1);
    } else return;
    const running = isRunning(sessionId);
    if (running !== before) notify("serve/sessionStatus", { sessionId, running });
  };
  let nextTabId = 1;
  let nextWorkerRequestId = 1;
  const outbound = new HubOutboundTransport({
    tabs: () => tabs,
    onDrop: (metadata) => log("tab.backpressure_drop", { ...metadata }),
  });
  const sendToTab = (tab: WebSocket, line: string, _context: string): boolean =>
    outbound.send(tab, line);
  const broadcast = (line: string): void => {
    for (const tab of tabs) {
      sendToTab(tab, line, "broadcast");
    }
  };

  const notify = (method: string, params: unknown): void => {
    broadcast(JSON.stringify({ jsonrpc: "2.0", method, params }));
  };
  const publishStream = (sessionId: string, event: unknown): boolean => {
    let cursor: ReturnType<typeof runReplay.append>;
    try {
      cursor = runReplay.append(sessionId, event);
    } catch {
      log("stream.coverage_unavailable", { sessionId });
      return false;
    }
    notify("agent/streamEvent", {
      sessionId,
      event,
      hubSequence: cursor.sequence,
      hubEpoch: cursor.epoch,
    });
    return true;
  };
  const leases = new ApprovalLeases((lease) => notify("serve/approvalLease", lease));
  const authReaper = hubAuth
    ? setInterval(() => {
        leases.sweep();
        void uploads?.sweep().catch(() => {});
        for (const [ws, auth] of tabAuth) {
          void hubAuth
            .authenticate(auth.request)
            .then((session) => {
              if (!session) ws.close(4401, "session expired");
            })
            .catch(() => ws.close(4401, "session unavailable"));
        }
      }, opts.authRecheckMs ?? 5_000)
    : undefined;
  authReaper?.unref?.();

  const deletePendingWorkerResponse = (requestId: string): void => {
    const route = pendingWorkerResponses.get(requestId);
    if (!route) return;
    pendingWorkerResponses.delete(requestId);
    const remaining = (pendingResponsesByTab.get(route.tabId) ?? 1) - 1;
    if (remaining > 0) pendingResponsesByTab.set(route.tabId, remaining);
    else pendingResponsesByTab.delete(route.tabId);
  };

  const clearPendingWorkerResponsesForTab = (tabId: number): void => {
    for (const [requestId, route] of pendingWorkerResponses) {
      // A submitted approval still needs its worker ACK after this tab leaves.
      // In particular, an error must reopen the card on the remaining devices.
      if (route.tabId === tabId && !route.approvalId) deletePendingWorkerResponse(requestId);
    }
  };

  const failPendingWorkerResponses = (message: string): void => {
    for (const { tab, originalId } of pendingWorkerResponses.values()) {
      sendToTab(tab, hostQueryError(originalId, -32000, message), "worker-exit");
    }
    pendingWorkerResponses.clear();
    pendingResponsesByTab.clear();
    runningSessions.clear();
    compactingSessions.clear();
    streamRuns.clear();
    runOwners.clear();
    runReplay.clear();
    runInputs.clear();
    for (const receipt of runUploads.values()) receipt.release();
    runUploads.clear();
  };

  const pendingResponseReaper = setInterval(() => {
    const now = Date.now();
    for (const [requestId, route] of pendingWorkerResponses) {
      // Runs answer only at turn end, potentially hours later.
      if (
        hubAuth &&
        (route.method === "agent/run" || route.approvalId || compactingSessions.has(requestId))
      )
        continue;
      if (now - route.insertedAt < pendingResponseTtlMs) continue;
      deletePendingWorkerResponse(requestId);
      sendToTab(
        route.tab,
        hostQueryError(route.originalId, -32000, "agent worker response timed out"),
        "worker-timeout",
      );
    }
  }, pendingResponseReaperMs);
  pendingResponseReaper.unref?.();

  const hostRuntime = new HostRuntime({ kind: "headless", label: "headless serve" }, [
    { id: "panels", capabilities: hubAuth ? ["panel"] : [] },
  ]);
  hostRuntime.start();
  const interceptWorkerRequest = (message: unknown, line: string): boolean =>
    interceptHostRequest(message, line, {
      runtime: hostRuntime,
      sendLine: (reply) => bridge.sendLine(reply),
      approve: (params) => {
        void bridge
          .request("agent/approve", params, {
            id: `unsupported-reply-${randomUUID()}`,
            consume: true,
            settleOnExit: true,
            failFast: true,
            timeoutMs: 5000,
            meta: { origin: "host", producer: "serve-unsupported-loopback" },
          })
          .catch((error) => log("worker.loopback_unsupported_failed", { reason: String(error) }));
      },
    });

  // Notifications describe shared agent state and are broadcast. Correlated
  // JSON-RPC responses must return only to the tab that issued the request;
  // browser tabs all start their local counters at `web-1`, so broadcasting a
  // response lets one tab resolve another tab's promise.
  const routeWorkerLine = (line: string): void => {
    let message:
      | {
          id?: string | number | null;
          method?: string;
          [key: string]: unknown;
        }
      | undefined;
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      log("worker.frame_dropped", { reason: "not json", raw: previewLine(line) });
      return;
    }
    if (message?.method === "host/sessionIndexChanged") {
      const ids = (message.params as { ids?: unknown } | undefined)?.ids;
      if (
        message.jsonrpc === "2.0" &&
        message.id === undefined &&
        Array.isArray(ids) &&
        ids.length <= 512
      )
        for (const id of ids) {
          if (
            typeof id === "string" &&
            /^[A-Za-z0-9_.-]{1,128}$/.test(id) &&
            id !== "." &&
            !id.includes("..")
          )
            void sessionIndex?.changed(id).catch(() => {});
        }
      return;
    }
    if (interceptWorkerRequest(message, line)) return;
    if (!message || message.id === undefined || message.method !== undefined) {
      if (hubAuth && message?.method === "agent/streamEvent") {
        const params = message.params as { sessionId?: unknown; event?: unknown } | undefined;
        if (typeof params?.sessionId === "string" && params.event !== undefined) {
          let event = params.event;
          let deliveredInput: { echoed: boolean } | undefined;
          const value = event as Record<string, unknown> | null;
          observeRunBoundary(params.sessionId, value);
          if (value?.type === "session_user_message" && typeof value.clientMessageId === "string") {
            const input = [...runInputs.values()].find(
              (candidate) =>
                candidate.sessionId === params.sessionId &&
                candidate.event.clientMessageId === value.clientMessageId,
            );
            if (input) {
              if (input.echoed || (input.firstOutput && typeof value.outputCursor !== "string"))
                return;
              deliveredInput = input;
              event = {
                ...input.event,
                ...(typeof value.outputCursor === "string"
                  ? { outputCursor: value.outputCursor }
                  : {}),
              };
            }
          }
          if (
            value &&
            value.agentId === undefined &&
            value.type !== "session_user_message" &&
            (value.type === "session_started" ||
              (typeof value.outputCursor !== "string" &&
                (value.type === "text_delta" ||
                  value.type === "error" ||
                  value.type === "turn_complete")))
          ) {
            const input = [...runInputs.values()].find(
              (candidate) =>
                (candidate.firstOutput === "pending" || candidate.firstOutput === "accepted") &&
                !candidate.echoed &&
                candidate.sessionId === params.sessionId &&
                (value.clientMessageId === undefined ||
                  value.clientMessageId === candidate.event.clientMessageId),
            );
            if (input) {
              input.firstOutput = "received";
              const first =
                typeof value.outputCursor === "string"
                  ? firstJournaledInput(
                      sessionRootDir,
                      params.sessionId,
                      value.outputCursor,
                      value.runId,
                      input.event,
                    )
                  : input.event; // A worker without a journal still publishes input before its first output.
              if (first) input.echoed = publishStream(params.sessionId, first);
            }
          }
          if (publishStream(params.sessionId, event) && deliveredInput)
            deliveredInput.echoed = true;
          return;
        }
      }
      if (hubAuth && message?.method === "agent/runAccepted") {
        const params = message.params as { requestId?: unknown; sessionId?: unknown } | undefined;
        const requestId = String(params?.requestId);
        const input = runInputs.get(requestId);
        if (input?.firstOutput === "pending") input.firstOutput = "accepted";
        else if (input && !input.echoed && !input.firstOutput) {
          input.echoed = publishStream(input.sessionId, input.event);
        }
        const route = pendingWorkerResponses.get(requestId);
        if (route)
          sendToTab(
            route.tab,
            JSON.stringify({
              ...message,
              params: { ...params, requestId: route.originalId },
            }),
            "run-accepted",
          );
        return;
      }
      if (hubAuth && message?.method === "agent/approvalRequest") {
        const approval = message.params as HubApproval | undefined;
        if (
          approval &&
          typeof approval.requestId === "string" &&
          typeof approval.sessionId === "string"
        ) {
          if (automationWorker?.handleApproval(approval)) return;
          const request = approval.request as
            | { toolName?: string; args?: Record<string, unknown> }
            | undefined;
          if (request?.toolName === "__panel_action__") {
            const ownerId = runOwners.get(approval.sessionId);
            const result =
              ownerId && panels
                ? panels.panelAction(ownerId, approval.sessionId, request.args ?? {})
                : Promise.resolve({ ok: false, detail: "当前对话没有可用的面板连接。" });
            void result
              .catch(() => ({ ok: false, detail: "面板操作未完成。" }))
              .then((answer) => {
                if (!isRunning(approval.sessionId) || runOwners.get(approval.sessionId) !== ownerId)
                  return;
                return bridge.request(
                  "agent/approve",
                  {
                    sessionId: approval.sessionId,
                    requestId: approval.requestId,
                    connectionId: approval.connectionId,
                    generation: approval.generation,
                    decision: { approved: true, answer: JSON.stringify(answer) },
                  },
                  {
                    id: `panel-reply-${randomUUID()}`,
                    consume: true,
                    settleOnExit: true,
                    failFast: true,
                    timeoutMs: 5000,
                    meta: { origin: "host", producer: "hub-panel-action" },
                  },
                );
              })
              .catch(() => {});
            return;
          }
          try {
            leases.add(approval);
          } catch {
            workerUnavailable("pending approval limit exceeded");
            bridge.kill();
            return;
          }
        }
      } else if (hubAuth && message?.method === "agent/approvalResolved") {
        const requestId = (message.params as { requestId?: string })?.requestId;
        if (requestId) leases.resolved(requestId);
      }
      broadcast(line);
      return;
    }
    const completedInput = runInputs.get(String(message.id));
    if (completedInput?.firstOutput === "accepted" && !completedInput.echoed && message.result) {
      // Legacy workers may finish an accepted request without any stream frame.
      publishStream(completedInput.sessionId, completedInput.event);
    }
    const receipt = runUploads.get(String(message.id));
    if (receipt) {
      runUploads.delete(String(message.id));
      if (message.error) receipt.release();
      else {
        const release = sessionDeletion.prepareRun(runningSessions.get(String(message.id)));
        void receipt
          .commit()
          .catch(() => log("upload.finalize_failed"))
          .finally(release);
      }
    }
    compactingSessions.delete(String(message.id));
    const runSessionId = runningSessions.get(String(message.id));
    runInputs.delete(String(message.id));
    if (runSessionId) {
      const finishedSession = runningSessions.get(String(message.id));
      runningSessions.delete(String(message.id));
      if (finishedSession && !isRunning(finishedSession)) runOwners.delete(finishedSession);
      runReplay.finish(runSessionId, String(message.id));
      if (hubAuth)
        notify("serve/sessionStatus", {
          sessionId: runSessionId,
          running: isRunning(runSessionId),
        });
    }
    const route = pendingWorkerResponses.get(String(message.id));
    if (!route) {
      log("worker.response_dropped", { reason: "unknown request id", id: message.id });
      return;
    }
    if (route.approvalId) {
      if (message.error) {
        leases.retry(route.approvalId);
        notify("serve/approvalSnapshot", { approvals: leases.snapshot() });
      } else {
        // The worker's successful ACK is authoritative even if an implementation
        // omits the separate approvalResolved notification.
        leases.resolved(route.approvalId);
        notify("agent/approvalResolved", { requestId: route.approvalId });
      }
    }
    deletePendingWorkerResponse(String(message.id));
    sendToTab(route.tab, JSON.stringify({ ...message, id: route.originalId }), "worker-response");
  };

  const workerUnavailable = (message: string): void => {
    failPendingWorkerResponses(message);
    leases.clear();
    if (hubAuth) notify("serve/approvalSnapshot", { approvals: [] });
    notify("serve/workerExit", { clean: false, gaveUp: true });
  };
  const bridge = new WorkerBridgeCore({
    entryPath: opts.workerEntryPath,
    execPath: opts.execPath,
    fallbackCwd: () => opts.cwd,
    buildEnv: () =>
      headlessWorkerEnv(process.env, {
        CODE_SHELL_NOTIFY_SESSION_INDEX: "1",
        CODE_SHELL_DATA_ROOT: workerDataRoot,
        CODE_SHELL_CAPABILITY_MODULES:
          opts.workerCapabilityModules ??
          `${import.meta.resolve("@cjhyy/code-shell-server/links")}#createLinkProviderModule`,
      }),
    log,
    onStderr: (text) => log("worker.stderr", { text: previewLine(text) }),
    onSpawnFailed: () => workerUnavailable("agent worker could not start"),
    onSpawnError: () => workerUnavailable("agent worker could not start"),
    onExit: (info) => {
      failPendingWorkerResponses("agent worker stopped");
      leases.clear();
      if (hubAuth) notify("serve/approvalSnapshot", { approvals: [] });
      configurationReloadFailed = false;
      // Synthetic serve-level notification so the UI can show "agent worker
      // stopped" without conflating it with in-protocol agent/status.
      broadcast(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "serve/workerExit",
          params: { clean: info.clean, gaveUp: info.gaveUp },
        }),
      );
    },
  });
  const sessionDeletion = createHubSessionDeletion(
    bridge,
    sessionRootDir,
    workspaceCwd,
    (id) => isRunning(id) || isCompacting(id) || leases.hasSession(id),
  );
  bridge.subscribeLines(routeWorkerLine);

  const withConfigurationMutation = async <T>(write: () => Promise<T>): Promise<T> => {
    if (
      configurationChanging ||
      preparingRuns > 0 ||
      runningSessions.size > 0 ||
      compactingSessions.size > 0 ||
      (panels?.activeTaskCount() ?? 0) > 0 ||
      (panelAutomations?.activeCount() ?? 0) > 0 ||
      pendingWorkerResponses.size > 0
    ) {
      throw new HubConfigurationError(409, "请等待当前任务完成后再保存配置。");
    }
    configurationChanging = true;
    try {
      const result = await write();
      // Use Desktop's fixed hot-reload operation, preserving sessions and
      // background commands. This host-only RPC is never browser-controlled.
      if (bridge.hasChild()) {
        const outcome = await bridge.request(
          "agent/configure",
          {
            reloadModels: true,
            reloadSettings: true,
          },
          {
            id: `hub-configuration-${nextWorkerRequestId++}`,
            timeoutMs: 5_000,
            consume: true,
            settleOnExit: true,
            failFast: true,
            meta: { origin: "serve", producer: "serve-configuration" },
          },
        );
        if (outcome.status !== "result") {
          configurationReloadFailed = bridge.hasChild();
          throw new HubConfigurationError(503, "配置已保存但未能生效，请重新保存或重启服务。");
        }
      }
      configurationReloadFailed = false;
      notify("serve/configurationChanged", {});
      return result;
    } finally {
      configurationChanging = false;
    }
  };
  const configurationOptions = {
    cwd: workspaceCwd,
    traceStorageDir: join(sessionRootDir, ".model-traces"),
    traceSource: "server",
    isAuthorized: async (req: IncomingMessage) => !!(await hubAuth?.authenticate(req)),
    ownerId: async (req: IncomingMessage) => (await hubAuth?.authenticate(req))?.id,
    withMutation: withConfigurationMutation,
  };
  configuration = hubAuth ? createHubConfiguration(configurationOptions) : undefined;
  links = hubAuth
    ? createLinkHttp({
        ...configurationOptions,
        browserHandoff: !opts.publicPathPrefix,
        remoteLink: () => remoteLink,
        onChanged: () => notify("serve/configurationChanged", {}),
      })
    : undefined;
  panels = hubAuth
    ? createPanelHttp({
        ...configurationOptions,
        ...panelBinding,
        dataDir: opts.dataDir,
        host: "hub",
        projectScope: () => {
          if (!environment || !panelBinding) throw new Error("Hub project identity is unavailable");
          return capturePanelProjectScope({
            environmentDir: opts.dataDir,
            environmentId: environment.id,
            projectPath: panelBinding.bindingCwd,
            cwd: workspaceCwd,
            assertAuthority: panelBinding.assertBinding,
          });
        },
        automations: {
          conditionalMutations: true,
          call: (scope, method, params) => {
            if (!panelAutomations || closing) throw Error("Cloud automations are unavailable");
            return panelAutomations.host.call(scope, method, params);
          },
        },
        publicPathPrefix: opts.publicPathPrefix,
        agentTaskOptions: {
          workerEntryPath: opts.workerEntryPath,
          buildEnv: () =>
            headlessWorkerEnv(process.env, {
              CODE_SHELL_DATA_ROOT: workerDataRoot,
              CODE_SHELL_CAPABILITY_MODULES:
                opts.workerCapabilityModules ??
                `${import.meta.resolve("@cjhyy/code-shell-server/links")}#createLinkProviderModule`,
            }),
        },
        onChanged: () => notify("serve/configurationChanged", {}),
      })
    : undefined;
  const skills = hubAuth
    ? createHubSkills({
        ...configurationOptions,
        dataDir: opts.dataDir,
        owner: async (req) => (await hubAuth.authenticate(req))?.id ?? null,
      })
    : undefined;
  mcp = hubAuth
    ? createHubMcpConfiguration({
        ...configurationOptions,
        ownerId: async (req) => (await hubAuth.authenticate(req))?.id,
      })
    : undefined;
  const sessionManagement = hubAuth
    ? createHubSessions({
        cwd: workspaceCwd,
        sessionRootDir,
        dataDir: opts.dataDir,
        isAuthorized: configurationOptions.isAuthorized,
        isRunning: (id) => isRunning(id) || isCompacting(id),
        remove: sessionDeletion.remove,
        sessionIndex: getSessionIndex,
        onChanged: (sessionId) => {
          void sessionIndex?.changed(sessionId).catch(() => {});
          if (!existsSync(join(sessionRootDir, sessionId, "state.json")))
            runReplay.forget(sessionId);
          notify("serve/sessionsChanged", { sessionId });
        },
      })
    : undefined;
  const files = hubAuth
    ? createHubFiles({ cwd: workspaceCwd, isAuthorized: configurationOptions.isAuthorized })
    : undefined;
  const modelTraces = hubAuth
    ? createModelTraceHttp({
        storageDir: join(sessionRootDir, ".model-traces"),
        workspacePath: workspaceCwd,
        isAuthorized: configurationOptions.isAuthorized,
      })
    : undefined;

  const serveStatic = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const root = opts.staticRootDir;
    if (!root) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("no web app bundled; WS endpoint at /ws");
      return;
    }
    const pathname = decodeSafely(new URL(req.url ?? "/", "http://localhost").pathname);
    if (pathname === null) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("bad path");
      return;
    }
    let filePath = pathname === "/" ? null : resolveSafe(root, pathname.replace(/^\//, ""));
    if (filePath === null || !existsSync(filePath)) {
      // SPA fallback: any unknown (or traversal-rejected) HTML navigation gets
      // index.html; non-navigation asset misses stay 404.
      const accept = req.headers.accept ?? "";
      const wantsHtml = typeof accept === "string" && accept.includes("text/html");
      if (!wantsHtml && pathname !== "/") {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      filePath = resolveSafe(root, "index.html");
      if (!filePath) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("web app not built");
        return;
      }
    }
    await streamStaticFile(req, res, {
      rootDir: root,
      filePath,
      cacheControl: "no-cache",
    });
  };

  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (closing) {
      hubJson(res, 503, { error: "server is closing" });
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    if (pathname === "/health" && req.method === "GET") {
      hubJson(res, 200, { status: "ok", mode: hubAuth ? "hub" : "passcode", contracts: CONTRACTS });
      return;
    }
    // The public shell probes this before login. A standalone workspace has no
    // Cloud browser authority; an explicit miss selects its existing Hub gate.
    if (pathname === "/api/v1/cloud-browser/capabilities") {
      if (req.url !== pathname) {
        hubJson(res, 400, { error: "request parameters are not supported" });
      } else if (req.method !== "GET") {
        hubJson(res, 405, { error: "method not allowed" });
      } else {
        hubJson(res, 404, { error: "API endpoint not found" });
      }
      return;
    }
    if (hubAuth) {
      if ((await links?.handlePublic(req, res)) || closing || res.destroyed) return;
      if ((await panels?.handleAssets(req, res)) || closing || res.destroyed) return;
      // Rendered .html previews: opaque-origin frames carry only their capability.
      if (files?.ownsPreview(req) && ((await files.servePreview(req, res)) || closing)) return;
      if ((await hubAuth.handle(req, res)) || closing || res.destroyed) return;
      if (pathname.startsWith("/api/")) {
        const session = await hubAuth.authenticate(req);
        if (closing || res.destroyed) return;
        if (!session) {
          hubJson(res, 401, { error: "login required" });
          return;
        }
        if (!hubAuth.isOriginAllowed(req)) {
          hubJson(res, 403, { error: "origin rejected" });
          return;
        }
        responses.track(session.id, res);
        if (pathname === "/api/v1/environment" && req.method === "GET") {
          hubJson(res, 200, environment);
          return;
        }
        if (await configuration!.handle(req, res)) return;
        if (await links!.handle(req, res)) return;
        if (await panels!.handle(req, res)) return;
        if (await skills!.handle(req, res)) return;
        if (await mcp!.handle(req, res)) return;
        if (await sessionManagement!.handle(req, res)) return;
        if (await files!.handle(req, res)) return;
        if (await modelTraces!.handle(req, res)) return;
        const upload = /^\/api\/v1\/uploads\/([^/]+)$/.exec(pathname);
        if (upload && req.method === "PUT") {
          await uploads!.accept(
            upload[1]!,
            session.id,
            req,
            res,
            async () => !!(await hubAuth.authenticate(req)),
          );
          return;
        }
        if (upload && req.method === "DELETE") {
          // Removing a draft attachment releases its quota; idempotent for retries.
          await uploads!.discard(upload[1]!, session.id);
          res.writeHead(204, { "cache-control": "no-store" }).end();
          return;
        }
        hubJson(res, 404, { error: "API endpoint not found" });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        hubJson(res, 405, { error: "method not allowed" });
        return;
      }
      // Public static shell contains no user data and supplies the setup/login page.
      await serveStatic(req, res);
      return;
    }
    if (!passcode.gate(req, res)) return;
    await serveStatic(req, res);
  };
  const server: Server = createServer((req, res) => {
    void handleHttp(req, res).catch(() => hubJson(res, 500, { error: "server request failed" }));
  });
  // HTTP closeAllConnections excludes an upgrade awaiting authentication.
  // Own accepted sockets until close or a completed transfer to WebSocket.
  const connections = new Set<Duplex>();
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    if (closing) socket.destroy();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    if (closing || socket.destroyed) {
      socket.destroy();
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const session = hubAuth ? await hubAuth.authenticate(req) : undefined;
    if (closing || socket.destroyed) {
      socket.destroy();
      return;
    }
    const allowed = hubAuth
      ? !!session && hubAuth.isOriginAllowed(req)
      : passcode.allows(req as never);
    if (pathname !== "/ws" || !allowed) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (tabs.size >= 64) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const tabId = nextTabId++;
    wss.handleUpgrade(req, socket, head, (ws) => {
      connections.delete(socket);
      tabs.add(ws);
      if (session) tabAuth.set(ws, { sessionId: session.id, request: req });
      const holderId = String(tabId);
      if (hubAuth) {
        sendToTab(
          ws,
          JSON.stringify({ jsonrpc: "2.0", method: "serve/hello", params: { tabId: holderId } }),
          "hello",
        );
        sendToTab(
          ws,
          JSON.stringify({
            jsonrpc: "2.0",
            method: "serve/approvalSnapshot",
            params: { approvals: leases.snapshot() },
          }),
          "approval-snapshot",
        );
      }
      log("tab.connected", { tabs: tabs.size });
      const handleMessage = async (data: unknown): Promise<void> => {
        if (ws.readyState !== ws.OPEN) return;
        if (hubAuth && !(await hubAuth.authenticate(req))) {
          ws.close(4401, "session expired");
          return;
        }
        if (webSocketPayloadBytes(data) > 1024 * 1024) {
          log("tab.frame_dropped", { reason: "payload too large" });
          ws.close(1009, "payload too large");
          return;
        }
        if (closing || ws.readyState !== ws.OPEN) {
          ws.close(1012, "server stopping");
          return;
        }
        const line = String(data);
        // Validate framing before touching the worker: a malformed frame from
        // one tab must never kill the shared pipe.
        let parsed:
          | {
              jsonrpc?: string;
              id?: string | number | null;
              method?: string;
              params?: Record<string, unknown>;
            }
          | undefined;
        try {
          parsed = JSON.parse(line) as { jsonrpc?: string };
        } catch {
          log("tab.frame_dropped", { reason: "not json", raw: previewLine(line) });
          return;
        }
        if (!parsed || parsed.jsonrpc !== "2.0") {
          log("tab.frame_dropped", { reason: "not jsonrpc", raw: previewLine(line) });
          return;
        }
        if (hubAuth && parsed.method === "serve/approval.snapshot") {
          const id = parsed.id;
          if (
            !(
              (typeof id === "string" && id.length > 0 && id.length <= 512) ||
              (typeof id === "number" && Number.isSafeInteger(id))
            )
          ) {
            sendToTab(ws, hostQueryError(null, -32600, "request id required"), "approval-snapshot");
          } else if (
            parsed.params !== undefined &&
            (!parsed.params ||
              typeof parsed.params !== "object" ||
              Array.isArray(parsed.params) ||
              Object.keys(parsed.params).length !== 0)
          ) {
            sendToTab(
              ws,
              hostQueryError(id, -32602, "snapshot takes no parameters"),
              "approval-snapshot",
            );
          } else {
            // Same authenticated workspace scope as the upgrade snapshot. No
            // lease mutation, worker start, approval submission or new authority.
            sendToTab(
              ws,
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: { approvals: leases.snapshot(), leases: leases.snapshotLeases() },
              }),
              "approval-snapshot",
            );
          }
          return;
        }
        if (
          hubAuth &&
          (parsed.method === "serve/approval.claim" || parsed.method === "serve/approval.release")
        ) {
          const requestId = parsed.params?.requestId;
          try {
            if (typeof requestId !== "string") throw new Error("requestId required");
            const result =
              parsed.method === "serve/approval.claim"
                ? leases.claim(requestId, holderId)
                : (leases.release(requestId, holderId), { released: true });
            sendToTab(
              ws,
              JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result }),
              "approval-lease",
            );
          } catch (error) {
            sendToTab(
              ws,
              hostQueryError(parsed.id ?? null, -32009, (error as Error).message),
              "approval-lease",
            );
          }
          return;
        }
        const hostReply = replyToHostSessionQuery(
          parsed,
          sessionManager,
          workspaceCwd,
          isRunning,
          runReplay,
          () =>
            listHubSessionEntries(
              sessionRootDir,
              100,
              { cwd: workspaceCwd, archived: false, rootsOnly: true },
              getSessionIndex(),
            ),
        );
        if (hostReply) {
          const reply = typeof hostReply === "string" ? hostReply : await hostReply;
          if (typeof hostReply !== "string" && hubAuth && !(await hubAuth.authenticate(req))) {
            ws.close(4401, "session expired");
            return;
          }
          if (!closing && ws.readyState === ws.OPEN) sendToTab(ws, reply, "host-session-query");
          return;
        }
        const compact =
          !!hubAuth && parsed.method === "agent/query" && parsed.params?.type === "compact";
        const policyReply = authorizeServeRequest(
          parsed,
          sessionManager,
          workspaceCwd,
          isRunning,
          compact,
        );
        if (policyReply) {
          sendToTab(ws, policyReply, "request-policy");
          return;
        }
        const requestedSession = parsed.params?.sessionId;
        if (typeof requestedSession === "string" && sessionDeletion.isDeleting(requestedSession)) {
          sendToTab(
            ws,
            hostQueryError(parsed.id ?? null, -32009, "会话正在删除。"),
            "session-busy",
          );
          return;
        }
        if (
          hubAuth &&
          (parsed.id === undefined ||
            parsed.id === null ||
            (typeof parsed.id !== "string" && typeof parsed.id !== "number"))
        ) {
          sendToTab(ws, hostQueryError(null, -32600, "request id required"), "request-id");
          return;
        }
        if ((pendingResponsesByTab.get(tabId) ?? 0) >= 64) {
          sendToTab(
            ws,
            hostQueryError(
              parsed.id ?? null,
              -32000,
              "too many pending agent worker requests for this tab",
            ),
            "pending-limit",
          );
          return;
        }
        // Retryable admission gates run before an approval lease is submitted:
        // a submitted lease is excluded from snapshots until the worker ACKs.
        if (hubAuth && (configurationChanging || configurationReloadFailed)) {
          sendToTab(
            ws,
            hostQueryError(
              parsed.id ?? null,
              -32009,
              configurationReloadFailed
                ? "请先重新保存配置或重启服务，再发送任务。"
                : "配置正在保存，请稍后重新发送任务。",
            ),
            "configuration-changing",
          );
          return;
        }
        let approvalId: string | undefined;
        let approvalRouted = false;
        if (hubAuth && parsed.method === "agent/approvalKeepWaiting") {
          const requestId = parsed.params?.requestId;
          const approval = typeof requestId === "string" ? leases.get(requestId) : undefined;
          if (!approval || approval.sessionId !== parsed.params?.sessionId) {
            sendToTab(
              ws,
              hostQueryError(parsed.id ?? null, -32009, "approval is no longer pending"),
              "approval",
            );
            return;
          }
          // Route fields belong to the worker's request, never to browser input.
          parsed.params = {
            sessionId: approval.sessionId,
            requestId: approval.requestId,
            ...(approval.connectionId !== undefined ? { connectionId: approval.connectionId } : {}),
            ...(approval.generation !== undefined ? { generation: approval.generation } : {}),
          };
        }
        if (hubAuth && parsed.method === "agent/approve") {
          const requestId = parsed.params?.requestId;
          const approval = typeof requestId === "string" ? leases.get(requestId) : undefined;
          if (!approval || approval.sessionId !== parsed.params?.sessionId) {
            sendToTab(
              ws,
              hostQueryError(parsed.id ?? null, -32009, "approval is no longer pending"),
              "approval",
            );
            return;
          }
          const decision = parsed.params?.decision;
          if (
            !decision ||
            typeof decision !== "object" ||
            typeof (decision as { approved?: unknown }).approved !== "boolean"
          ) {
            sendToTab(
              ws,
              hostQueryError(parsed.id ?? null, -32602, "approval decision required"),
              "approval",
            );
            return;
          }
          try {
            leases.submit(approval.requestId, holderId);
            approvalId = approval.requestId;
            // Connection/generation belong to the worker's request, never to browser input.
            parsed.params = {
              sessionId: approval.sessionId,
              requestId: approval.requestId,
              decision,
              ...(approval.connectionId !== undefined
                ? { connectionId: approval.connectionId }
                : {}),
              ...(approval.generation !== undefined ? { generation: approval.generation } : {}),
            };
          } catch (error) {
            sendToTab(
              ws,
              hostQueryError(parsed.id ?? null, -32009, (error as Error).message),
              "approval",
            );
            return;
          }
        }
        let preparedUploads: PreparedHubUploads | undefined;
        let uploadsTransferred = false;
        const preparingRun = !!hubAuth && parsed.method === "agent/run";
        const releasePreparation = preparingRun
          ? sessionDeletion.prepareRun(requestedSession)
          : undefined;
        if (preparingRun) preparingRuns++;
        try {
          if (hubAuth && parsed.method === "agent/run") {
            // Server-assigned ids ensure even clients that omit them have
            // tracked runs, upload ownership and refreshable stream snapshots.
            parsed.params = {
              ...parsed.params,
              sessionId: parsed.params?.sessionId ?? randomUUID(),
              clientMessageId: parsed.params?.clientMessageId ?? randomUUID(),
            };
            if (runningSessions.size >= 64) {
              sendToTab(
                ws,
                hostQueryError(parsed.id ?? null, -32000, "too many active runs"),
                "run-limit",
              );
              return;
            }
            try {
              preparedUploads = await uploads!.prepare(
                parsed.params?.uploadIds,
                session!.id,
                parsed.params?.sessionId,
              );
              const {
                uploadIds: _uploadIds,
                attachments: _attachments,
                ...params
              } = parsed.params ?? {};
              const attachments = preparedUploads.attachments;
              parsed.params = { ...params, ...(attachments.length ? { attachments } : {}) };
            } catch (error) {
              sendToTab(
                ws,
                hostQueryError(parsed.id ?? null, -32602, (error as Error).message),
                "attachments",
              );
              return;
            }
            if (closing || ws.readyState !== ws.OPEN) return;
            if (!(await hubAuth.authenticate(req))) return;
          }
          if (closing || ws.readyState !== ws.OPEN) return;
          // Recheck after asynchronous staging/authentication; other tabs may
          // have filled the runtime's capacity while this request was suspended.
          if (hubAuth && parsed.method === "agent/run" && runningSessions.size >= 64) {
            sendToTab(
              ws,
              hostQueryError(parsed.id ?? null, -32000, "too many active runs"),
              "run-limit",
            );
            return;
          }
          // This host intentionally exposes one workspace. A browser must not be
          // able to escape it by supplying another cwd, and a missing cwd must
          // not silently become the worker's global no-repo conversation.
          let defaultModel: string | undefined;
          if (hubAuth && parsed.method === "agent/run" && parsed.params?.model === undefined) {
            try {
              // The preparation guard remains held while reading and dispatching.
              // Reloading the shared model pool alone does not change an existing
              // session's selected model; this normal run parameter switches it at
              // the turn boundary and also refreshes edited connection credentials.
              defaultModel = new SettingsManager(workspaceCwd, "full").get().defaults.text;
            } catch {
              sendToTab(
                ws,
                hostQueryError(parsed.id ?? null, -32602, "模型设置读取失败，请检查服务器配置。"),
                "configuration-invalid",
              );
              return;
            }
          }
          const workerMessage =
            parsed.method === "agent/run"
              ? {
                  ...parsed,
                  params: {
                    ...(parsed.params ?? {}),
                    ...(defaultModel ? { model: defaultModel } : {}),
                    cwd: workspaceCwd,
                  },
                }
              : parsed;
          if (workerMessage.id === null) {
            sendToTab(
              ws,
              hostQueryError(null, -32600, "JSON-RPC request id must not be null"),
              "request-id",
            );
            return;
          }
          let baselineEvents = 0;
          let creatingSession = false;
          const baselineSessionId = workerMessage.params?.sessionId;
          if (hubAuth && parsed.method === "agent/run" && typeof baselineSessionId === "string") {
            try {
              if (readOptionalHubSessionState(sessionManager, baselineSessionId)) {
                baselineEvents = readHubTranscript(sessionRootDir, baselineSessionId).length;
              } else creatingSession = true;
            } catch (cause) {
              sendToTab(
                ws,
                hostQueryError(
                  workerMessage.id ?? null,
                  -32001,
                  cause instanceof Error ? cause.message : "会话记录无法读取，请检查服务器备份。",
                ),
                "transcript-unavailable",
              );
              return;
            }
          }
          if (workerMessage.id !== undefined) {
            if ((pendingResponsesByTab.get(tabId) ?? 0) >= 64) {
              sendToTab(
                ws,
                hostQueryError(
                  workerMessage.id,
                  -32000,
                  "too many pending agent worker requests for this tab",
                ),
                "pending-limit",
              );
              return;
            }
            if (hubAuth && parsed.method === "agent/run") {
              const runSession = workerMessage.params?.sessionId;
              const ownerId = tabAuth.get(ws)?.sessionId;
              const activeOwner =
                typeof runSession === "string" ? runOwners.get(runSession) : undefined;
              if (
                (activeOwner && activeOwner !== ownerId) ||
                (typeof runSession === "string" && automationWorker?.ownsSession(runSession))
              ) {
                sendToTab(
                  ws,
                  hostQueryError(
                    workerMessage.id,
                    -32009,
                    "此对话正在另一台设备运行，请等待完成后再发送。",
                  ),
                  "run-owner",
                );
                return;
              }
            }
            const target = workerMessage.params?.sessionId;
            if (typeof target === "string" && (compact || parsed.method === "agent/run")) {
              if (
                sessionDeletion.isDeleting(target) ||
                isCompacting(target) ||
                (compact && (isRunning(target) || leases.hasSession(target)))
              ) {
                sendToTab(
                  ws,
                  hostQueryError(workerMessage.id, -32009, "请等待当前会话操作完成。"),
                  "session-busy",
                );
                return;
              }
              if (compact && compactingSessions.size >= 64) {
                sendToTab(
                  ws,
                  hostQueryError(workerMessage.id, -32000, "too many pending compactions"),
                  "compact-limit",
                );
                return;
              }
            }
            const workerRequestId = `serve-${tabId}-${nextWorkerRequestId++}`;
            if (compact && typeof target === "string")
              compactingSessions.set(workerRequestId, target);
            pendingWorkerResponses.set(workerRequestId, {
              tab: ws,
              originalId: workerMessage.id,
              tabId,
              insertedAt: Date.now(),
              method: parsed.method,
              ...(approvalId ? { approvalId } : {}),
            });
            // The worker response route now owns the submitted lease.
            approvalRouted = true;
            pendingResponsesByTab.set(tabId, (pendingResponsesByTab.get(tabId) ?? 0) + 1);
            workerMessage.id = workerRequestId;
            if (preparedUploads?.attachments.length) {
              runUploads.set(workerRequestId, preparedUploads);
              uploadsTransferred = true;
            }
            const runSessionId = workerMessage.params?.sessionId;
            if (parsed.method === "agent/run" && typeof runSessionId === "string") {
              if (hubAuth) {
                runReplay.begin(runSessionId, workerRequestId, baselineEvents);
                const params = workerMessage.params ?? {};
                runInputs.set(workerRequestId, {
                  sessionId: runSessionId,
                  echoed: false,
                  // Queue acceptance can arrive during the worker's first state.json
                  // transaction. Its provisional input has no coverage to publish yet.
                  firstOutput: creatingSession ? "pending" : undefined,
                  event: {
                    type: "session_user_message",
                    text: typeof params.displayText === "string" ? params.displayText : params.task,
                    clientMessageId: params.clientMessageId,
                    attachments: (preparedUploads?.attachments ?? []).map((attachment) => ({
                      name: attachment.originalName ?? basename(attachment.path),
                      size: attachment.size,
                      mime: attachment.mime,
                      path: attachment.relPath ?? attachment.absPath,
                    })),
                  },
                });
              }
              runningSessions.set(workerRequestId, runSessionId);
              const ownerId = tabAuth.get(ws)?.sessionId;
              if (ownerId) runOwners.set(runSessionId, ownerId);
              if (hubAuth)
                notify("serve/sessionStatus", { sessionId: runSessionId, running: true });
            }
          }
          const workerLine = JSON.stringify(workerMessage);
          // Spawn-on-first-frame (idempotent): the browser's first request wakes
          // the worker, mirroring the renderer's spawn-on-agent/run semantics.
          if (closing || ws.readyState !== ws.OPEN) return;
          bridge.ensureWorker(opts.cwd);
          if (!bridge.canSend()) {
            workerUnavailable("agent worker is unavailable");
            return;
          }
          bridge.injectWorkerMessage(workerLine, { origin: "serve", producer: "serve-ws" });
        } finally {
          releasePreparation?.();
          if (preparingRun) preparingRuns--;
          if (!uploadsTransferred) preparedUploads?.release();
          if (approvalId && !approvalRouted) {
            // Rejected before dispatch: the worker never saw this decision.
            leases.retry(approvalId);
            notify("serve/approvalSnapshot", { approvals: leases.snapshot() });
          }
        }
      };
      let queued = 0;
      let chain = Promise.resolve();
      ws.on("message", (data) => {
        if (++queued > 64) {
          ws.close(1008, "too many queued requests");
          queued--;
          return;
        }
        chain = chain
          .then(() => handleMessage(data))
          .catch(() => {
            sendToTab(ws, hostQueryError(null, -32000, "request failed"), "request-error");
          })
          .finally(() => {
            queued--;
          });
      });
      ws.on("close", () => {
        tabs.delete(ws);
        tabAuth.delete(ws);
        leases.releaseHolder(holderId);
        clearPendingWorkerResponsesForTab(tabId);
        log("tab.closed", { tabs: tabs.size });
      });
      ws.on("error", () => {
        tabs.delete(ws);
        tabAuth.delete(ws);
        leases.releaseHolder(holderId);
        clearPendingWorkerResponsesForTab(tabId);
      });
    });
  };
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    void upgrade(req, socket, head).catch(() => socket.destroy());
  });

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = Promise.resolve().then(async () => {
      // Stop admission before any asynchronous resource/worker cleanup. A
      // reconnect during a slow worker exit must not prolong server shutdown.
      const webSocketsClosed = new Promise<void>((resolve) => wss.close(() => resolve()));
      // Finish WebSocket teardown before the HTTP close callback, including on
      // Bun where closing HTTP before its upgraded sockets can strand it.
      const httpClosed = webSocketsClosed.then(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
          }),
      );
      for (const tab of tabs) tab.terminate();
      for (const socket of connections) socket.destroy();
      tabs.clear();
      responses.clear();
      clearInterval(pendingResponseReaper);
      if (authReaper) clearInterval(authReaper);

      // A failed cleanup must not leave the remaining services or worker alive.
      const errors: unknown[] = [];
      const clean = async (action: () => void | Promise<void>): Promise<void> => {
        try {
          await action();
        } catch (error) {
          errors.push(error);
        }
      };
      await clean(() => panelAutomations?.close());
      await clean(() => {
        hostRuntime.stop();
      });
      await clean(() => uploads?.close());
      await clean(() => skills?.close());
      await clean(() => mcp?.close());
      await clean(() => configuration?.close());
      await clean(() => links?.close());
      await clean(() => panels?.close());
      await clean(() => files?.close());
      await clean(() => sessionIndex?.close());
      await clean(() => bridge.stopAndWait());
      await Promise.all([httpClosed, webSocketsClosed]);
      if (errors.length) throw new AggregateError(errors, "Headless server shutdown failed");
    });
    return closePromise;
  };

  try {
    if (hubAuth) {
      automationWorker = createHubAutomationWorker({
        bridge,
        cwd: workspaceCwd,
        model: () => new SettingsManager(workspaceCwd, "full").get().defaults.text,
        reserve: (job, requestId) => {
          if (closing || configurationChanging || configurationReloadFailed || preparingRuns > 0)
            throw Error("Project configuration or run preparation is busy");
          const sessionId = job.resumeSessionId!;
          if (
            isRunning(sessionId) ||
            isCompacting(sessionId) ||
            sessionDeletion.isDeleting(sessionId) ||
            runningSessions.size >= 64
          )
            throw Error("The automation Session is busy; this occurrence was not dispatched");
          if (resolve(readHubSessionState(sessionRootDir, sessionId).cwd) !== workspaceCwd)
            throw Error("Automation Session changed workspace");
          const baseline = readHubTranscript(sessionRootDir, sessionId).length;
          runningSessions.set(requestId, sessionId);
          runOwners.set(sessionId, requestId);
          runReplay.begin(sessionId, requestId, baseline);
          runInputs.set(requestId, {
            sessionId,
            echoed: false,
            event: {
              type: "session_user_message",
              text: job.prompt,
              clientMessageId: requestId,
              attachments: [],
            },
          });
          notify("serve/sessionStatus", { sessionId, running: true });
          return () => {
            runningSessions.delete(requestId);
            runInputs.delete(requestId);
            if (runOwners.get(sessionId) === requestId) runOwners.delete(sessionId);
            runReplay.finish(sessionId, requestId);
            notify("serve/sessionStatus", { sessionId, running: isRunning(sessionId) });
          };
        },
      });
      panelAutomations = createHubPanelAutomationHost({
        cwd: workspaceCwd,
        bindingCwd: panelBinding?.bindingCwd,
        dataDir: opts.dataDir,
        sessionRootDir,
        assertExecutable: async (job) => {
          panelBinding?.assertBinding();
          const panel = (await panels!.service.snapshot()).panels.find(
            (app) => app.id === job.panelSource?.appId,
          );
          panelBinding?.assertBinding();
          if (
            !panel?.enabled ||
            panel.revision !== job.panelSource?.revision ||
            !["automations.manage", "context.workspace", "context.session"].every((permission) =>
              panel.permissions.includes(permission as never),
            )
          )
            throw Error("The Panel package or automation permission is no longer authorized");
        },
        execute: (request) => automationWorker!.execute(request),
        onJobEvent: (event) =>
          notify("serve/automationStatus", {
            type: event.type,
            jobId: event.job.id,
            sessionId: event.job.resumeSessionId,
            appId: event.job.panelSource?.appId,
            ...("reason" in event ? { reason: event.reason } : {}),
            ...("error" in event ? { error: event.error } : {}),
          }),
      });
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(opts.port ?? 8790, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    const failures = [error];
    try {
      await close();
    } catch (cleanupError) {
      failures.push(cleanupError);
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Headless server startup and shutdown failed", {
        cause: error,
      });
    }
    throw error;
  }
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? 8790);
  const url = `http://${host}:${port}`;
  log("serve.listening", { url });

  return {
    url,
    host,
    port,
    ...(generatedPasscode ? { generatedPasscode } : {}),
    ...(hubAuth?.bootstrapToken ? { bootstrapToken: hubAuth.bootstrapToken } : {}),
    passcode,
    bridge,
    tabCount: () => tabs.size,
    pendingResponseCount: () => pendingWorkerResponses.size,
    close,
  };
}

function webSocketPayloadBytes(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8");
  if (Array.isArray(data)) {
    return data.reduce(
      (total, item) => total + (typeof item?.byteLength === "number" ? item.byteLength : 0),
      0,
    );
  }
  if (data && typeof data === "object" && "byteLength" in data) {
    const byteLength = (data as { byteLength?: unknown }).byteLength;
    return typeof byteLength === "number" ? byteLength : Number.POSITIVE_INFINITY;
  }
  return Buffer.byteLength(String(data), "utf8");
}

function replyToHostSessionQuery(
  message: {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  },
  sessionManager: SessionManager,
  workspaceCwd: string,
  isRunning: (sessionId: string) => boolean = () => false,
  runReplay: HubRunReplay | undefined,
  list: () => ReturnType<typeof listHubSessionEntries>,
): string | Promise<string> | undefined {
  if (message.method !== "agent/query" || message.id === undefined) return undefined;
  const queryType = message.params?.type;
  if (queryType === "sessions") {
    return list().then((rows) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          type: "sessions",
          data: rows.map((session) => ({
            sessionId: session.sessionId,
            cwd: session.cwd,
            startedAt: session.startedAt,
            model: session.model,
            status: session.status,
            turnCount: session.turnCount,
            lastActiveAt: session.lastActiveAt,
            ...(session.title ? { title: session.title } : {}),
            ...(session.preview ? { preview: hubSessionPreview(session.preview) } : {}),
          })),
        },
      }),
    );
  }
  if (
    queryType !== "session_detail" &&
    queryType !== "output_journal" &&
    queryType !== "output_coverage"
  )
    return undefined;

  const sessionId = message.params?.sessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return hostQueryError(message.id, -32602, "sessionId required for session_detail");
  }
  let missingSession = false;
  try {
    const state = readOptionalHubSessionState(sessionManager, sessionId);
    missingSession = !state;
    if (!state) throw new Error("Session not found in this workspace");
    if (resolve(state.cwd) !== workspaceCwd) {
      return hostQueryError(message.id, -32001, "Session not found in this workspace");
    }
    if (queryType === "output_coverage") {
      // Completed RAM entries can be retired once their proof belongs to disk.
      // Freeze the real current journal head, so a lost live notification or
      // run finish during pagination cannot hide a later durable prefix.
      const head = readOutputJournal(sessionManager.getStorageDir(), sessionId, { maxFrames: 1 });
      const coverage = runReplay?.outputCoverage(sessionId);
      return JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          type: "output_coverage",
          data: {
            ...coverage,
            unpaired:
              !!coverage?.unpaired ||
              (head.status !== "ok" &&
                (head.status !== "unavailable" || !!coverage?.journalIdentity)),
            ...(head.through ? { outputCursor: head.through } : {}),
          },
        },
      });
    }
    if (queryType === "output_journal") {
      const data = readOutputJournal(sessionManager.getStorageDir(), sessionId, {
        after: message.params?.after as string | undefined,
        through: message.params?.through as string | undefined,
        maxBytes: message.params?.maxBytes as number | undefined,
        maxFrames: message.params?.maxFrames as number | undefined,
      });
      return JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: { type: "output_journal", data },
      });
    }
    const journal =
      message.params?.outputRecovery === true
        ? readOutputJournal(sessionManager.getStorageDir(), sessionId)
        : undefined;
    const legacy =
      journal && journal.status !== "unavailable"
        ? readOutputJournalLegacyBase(
            sessionManager.getStorageDir(),
            sessionId,
            journal.legacyBaseThroughEventId,
          )
        : undefined;
    const transcript = legacy
      ? legacy.events
      : readHubTranscript(sessionManager.getStorageDir(), sessionId);
    // The replay baseline counts raw events, so engine context is left out
    // only after the snapshot is cut: it never leaves the machine.
    const snapshot = runReplay
      ? runReplay.snapshot(sessionId, transcript, !!legacy)
      : { transcript };
    return JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        type: "session_detail",
        data: {
          state: withoutLocalContextState(state),
          ...(legacy ? { outputJournal: journal, legacyBaseComplete: legacy.complete } : {}),
          ...snapshot,
          transcript: withoutContextEvents<unknown>(snapshot.transcript),
          running: isRunning(sessionId),
        },
      },
    });
  } catch (error) {
    if (
      runReplay?.hasEmptyBaseline(sessionId) &&
      isRunning(sessionId) &&
      (missingSession || (error as { status?: number }).status === 404)
    ) {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          type: "session_detail",
          data: {
            state: { sessionId, cwd: workspaceCwd, status: "active", turnCount: 0 },
            ...runReplay.snapshot(sessionId, []),
            running: true,
          },
        },
      });
    }
    return hostQueryError(
      message.id,
      -32001,
      error instanceof Error ? error.message : "Session not found",
    );
  }
}

/** The new Session's user bubble may precede the state lock and the journal itself.
 * Join only the first two durable frames, pinned to the start already received on stdio. */
function firstJournaledInput(
  root: string,
  sessionId: string,
  startCursor: string,
  runId: unknown,
  input: Record<string, unknown>,
) {
  if (typeof runId !== "string") return;
  const page = readOutputJournal(root, sessionId, { through: startCursor, maxFrames: 2 });
  const [anchor, start] = page.frames;
  if (
    page.status !== "ok" ||
    !page.complete ||
    start?.cursor !== startCursor ||
    start.event?.type !== "session_started" ||
    start.event.sessionId !== sessionId ||
    start.runId !== runId ||
    anchor?.runId !== runId ||
    anchor.event?.type !== "session_user_message" ||
    anchor.event.clientMessageId !== input.clientMessageId
  )
    return;
  return { ...input, ...anchor.event, outputCursor: anchor.cursor };
}

/** A missing session can be created; malformed or unsafe existing storage must fail closed. */
function readOptionalHubSessionState(sessionManager: SessionManager, sessionId: string) {
  try {
    return readHubSessionState(sessionManager.getStorageDir(), sessionId);
  } catch (error) {
    if ((error as { status?: number }).status === 404 && !sessionManager.exists(sessionId)) {
      return undefined;
    }
    throw error;
  }
}

const SERVE_ALLOWED_WORKER_METHODS = new Set([
  "agent/run",
  "agent/approve",
  "agent/approvalKeepWaiting",
  "agent/cancel",
]);

/**
 * The no-account Web host deliberately exposes only the methods used by its
 * bundled SPA. Passcode possession grants control of this workspace, not raw
 * access to the worker's full local protocol surface.
 */
function authorizeServeRequest(
  message: {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  },
  sessionManager: SessionManager,
  workspaceCwd: string,
  isRunning: (sessionId: string) => boolean = () => false,
  compact = false,
): string | undefined {
  if (
    compact &&
    Object.keys(message.params ?? {}).some((key) => key !== "type" && key !== "sessionId")
  ) {
    return hostQueryError(message.id ?? null, -32602, "compact takes only a sessionId");
  }
  if (!compact && (!message.method || !SERVE_ALLOWED_WORKER_METHODS.has(message.method))) {
    return hostQueryError(message.id ?? null, -32601, "Method is not available in Web serve mode");
  }

  if (
    message.method === "agent/run" &&
    (Object.hasOwn(message.params ?? {}, "sandboxMode") ||
      Object.hasOwn(message.params ?? {}, "allowBackgroundShells"))
  ) {
    return hostQueryError(message.id ?? null, -32602, "Execution policy is selected by the host");
  }

  const rawSessionId = message.params?.sessionId;
  const sessionId =
    typeof rawSessionId === "string" && rawSessionId.length > 0 ? rawSessionId : null;
  if (message.method === "agent/run" && sessionId === null) return undefined;
  if (!sessionId) {
    return hostQueryError(message.id ?? null, -32602, "sessionId is required");
  }

  // A tracked run was already authorized for this host's forced workspace.
  // Stop must work even before Core publishes its first persistent state file.
  if (message.method === "agent/cancel" && isRunning(sessionId)) return undefined;

  try {
    const session = readOptionalHubSessionState(sessionManager, sessionId);
    if (session && resolve(session.cwd) === workspaceCwd) {
      if (compact && session.archivedAt)
        return hostQueryError(message.id ?? null, -32009, "Session is archived");
      return undefined;
    }
    if (!session && !sessionManager.exists(sessionId) && message.method === "agent/run")
      return undefined;
  } catch {
    // Invalid ids and unreadable existing records must not become new sessions.
  }
  return hostQueryError(message.id ?? null, -32001, "Session not found in this workspace");
}

function hostQueryError(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

/** decodeURIComponent that returns null instead of throwing on bad input. */
function decodeSafely(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
