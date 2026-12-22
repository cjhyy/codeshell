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
import { SessionOutputCoverageStore, readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sessionVersion3, validateSessionV3HostResult } from "@cjhyy/code-shell-core/session-v2";
import { AccessPasscode } from "../mobile-remote/access-passcode.js";
import { resolveSafe } from "../mobile-remote/mobile-static.js";
import { streamStaticFile } from "../static-files.js";
import { sessionAttachmentPath } from "../desktop-web/session-attachment.js";
import { historyLogin, isHubHistoryMethod } from "./hub-session-history.js";
import { createHubAuth } from "../hub/auth-http.js";
import { answerHubBackground } from "./hub-run-settings.js";
import { routeHubDecision } from "./hub-session-decisions.js";
import { ApprovalLeases, type HubApproval, type HubSubmission } from "../hub/approval-lease.js";
import { HubUploads, hubJson, type PreparedHubUploads } from "../hub/uploads.js";
import { createHubConfiguration, HubConfigurationError } from "../hub/configuration.js";
import { HubStreamCoverage } from "../hub/stream-coverage.js";
import { HubOutboundTransport } from "../hub/outbound-transport.js";
import { createHubSkills } from "../hub/skills-management.js";
import { createHubMcpConfiguration } from "../hub/mcp-configuration.js";
import { createLinkHttp } from "../links/http.js";
import { createPanelHttp } from "../panels/http.js";
import { createHubPanelBinding } from "../panels/hub-binding.js";
import { capturePanelProjectScope } from "../panels/project-scope.js";
import {
  createHubSessions,
  readHubSessionState,
  readHubTranscript,
} from "../hub/session-management.js";
import { createHubSessionDeletion } from "./session-deletion.js";
import { createHubFiles } from "../hub/files.js";
import { createSessionHttpResponses } from "../session-http-responses.js";
import { WorkerBridgeCore, previewLine, type WorkerBridgeLog } from "../worker-bridge-core.js";
import { headlessWorkerEnv } from "../headless-worker-env.js";
import { HostRuntime, interceptHostRequest } from "@cjhyy/code-shell-host";
import {
  awaitInputAcceptance,
  SessionCommandQueue,
  type SessionCommandSlot,
  type SessionInputOutcome,
  submitSessionInput,
  SessionLiveSource,
  SessionLiveDecisions,
  decisionEventPublisher,
  fileDecisionLedger,
} from "@cjhyy/code-shell-host/session-v2";
import { createModelTraceHttp } from "../model-trace-http.js";

import {
  createHubSessionInput,
  hubSqliteUnavailable,
  isHubSessionMethod,
  type HubSessionConnection,
} from "./hub-session-input.js";
import { authorizeServeRequest, hostQueryError, readOptionalHubSessionState } from "./worker-request-policy.js";
import { hostSessionStorage, replyToHostSessionQuery } from "./host-session-query.js";

type BrowserRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

type InputDispatch = {
  checkDispatch(): string | undefined;
  workerParams: Record<string, unknown>;
  /** Called right before the worker receives the run. */
  dispatched(requestId: string): void;
  rejection?: string;
};
/** What the worker says about one Session input it was handed. */
type InputAnswer = {
  accepted(): void;
  ended(result: unknown): void;
  failed(error: Error): void;
};
/** The worker replied to the run with an error: it has finished with the input. */
class InputRefused extends Error {}
/** A worker that says nothing leaves the input unknown; the tab asks for the receipt. */
const INPUT_ANSWER_MS = 30_000;

/** Hub Session IDs, including older dotted IDs, without traversal. */
const RUN_STATUS_SESSION_ID = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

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
  // A standalone Hub without SQLite could show history but never send from
  // Web. Refuse before touching its data directory, with the fix in the error.
  const sqliteUnavailable = opts.authMode === "hub" ? hubSqliteUnavailable() : undefined;
  if (sqliteUnavailable) throw new Error(sqliteUnavailable);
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
  const getSessionIndex = () =>
    (sessionIndex ??= createSessionIndex(sessionRootDir, {
      historyDirectory: join(opts.dataDir, "session-v2"),
    }));
  const expectedSessionRootDir = resolve(join(workerDataRoot, "sessions"));
  if (sessionRootDir !== expectedSessionRootDir) {
    throw new Error(
      `sessionRootDir must equal <workerDataRoot>/sessions (${expectedSessionRootDir}) so the host and worker authorize the same session store`,
    );
  }
  const sessionManager = new SessionManager(sessionRootDir);
  const sessionStorage = hostSessionStorage(sessionManager);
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
  const protocols = new WeakMap<WebSocket, HubSessionConnection>();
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
  const liveSource = hubAuth ? new SessionLiveSource() : undefined;
  const hubInputs = environment
    ? createHubSessionInput(
        opts.dataDir,
        workspaceCwd,
        environment.id,
        sessionManager,
        undefined,
        getSessionIndex,
      )
    : undefined;
  // Sessions owned by the Session input protocol refuse agent/run; clients
  // that only speak agent/run (Desktop cloud projects) show them read-only.
  const sessionInputProtocol = (sessionId: string): "session-v2" | undefined => {
    try {
      return hubInputs?.ownsSession(sessionId) ? "session-v2" : undefined;
    } catch {
      return undefined;
    }
  };
  const observeFirstInput = (sessionId: string) => {
    try {
      hubInputs?.observeFirstInput(sessionId);
    } catch {
      log("session-input.confirmation_failed");
    }
  };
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
      submission?: HubSubmission;
    }
  >();
  const pendingResponsesByTab = new Map<number, number>();
  // Independent of response routing: leaving a tab does not stop its worker run.
  const runningSessions = new Map<string, string>();
  // Keep manual compaction reserved until the worker replies, even if its tab disconnects.
  const compactingSessions = new Map<string, string>();
  const isCompacting = (sessionId: string) => [...compactingSessions.values()].includes(sessionId);
  const runOwners = new Map<string, string>();
  // Stream cursor and display-coverage proof only; durable output is the
  // Session's transcript and output journal, never a Hub-held event copy.
  const streamCoverage = new HubStreamCoverage(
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
    if (running !== before) notifyRunStatus(sessionId, running);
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
  // Orders run-status notifications against serve/sessionRunStatus snapshots
  // within this process; a reconnecting tab can tell which one is newer.
  let runStatusRevision = 0;
  const notifyRunStatus = (sessionId: string, running: boolean): void => {
    liveSource?.invalidate(sessionId);
    notify("serve/sessionStatus", { sessionId, running, revision: ++runStatusRevision });
  };
  const legacyStream = (sessionId: string, method: string, params: unknown) => {
    const line = JSON.stringify({ jsonrpc: "2.0", method, params });
    for (const tab of tabs)
      if (!protocols.get(tab)?.directory?.sessions?.has(sessionId)) sendToTab(tab, line, "stream");
  };
  const publishStream = (sessionId: string, event: unknown): boolean => {
    const output = event as { outputCursor?: unknown; type?: unknown } | null;
    if (hubInputs && (typeof output?.outputCursor === "string" || output?.type === "session_user_message"))
      legacyStream(sessionId, "serve/sessionOutputChanged", { sessionId, outputCursor: output.outputCursor });
    let cursor: ReturnType<typeof streamCoverage.append>;
    try {
      cursor = streamCoverage.append(sessionId, event);
    } catch {
      log("stream.coverage_unavailable", { sessionId });
      return false;
    }
    if (
      hubInputs &&
      !closing &&
      typeof output?.outputCursor === "string" &&
      output.outputCursor.trim()
    ) {
      try {
        getSessionIndex().outputPublished(sessionId);
      } catch {
        log("session-history.unavailable", { sessionId });
      }
    }
    liveSource?.publish(sessionId, event);
    legacyStream(sessionId, "agent/streamEvent", {
      sessionId,
      event,
      hubSequence: cursor.sequence,
      hubEpoch: cursor.epoch,
    });
    return true;
  };
  // Requests a person can still answer, for `sessions/open`; a restart ends the leftovers.
  const liveDecisions = hubAuth
    ? new SessionLiveDecisions({
        publish: decisionEventPublisher(() => sessionRootDir),
        ledger: fileDecisionLedger(join(opts.dataDir, "session-v2", "live-decisions.json")),
      })
    : undefined;
  liveDecisions?.onChange((id) => liveSource?.invalidate(id));
  liveDecisions?.recover();
  const leases = new ApprovalLeases(
    (lease) => notify("serve/approvalLease", lease),
    undefined,
    undefined,
    liveDecisions,
  );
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
      if (route.tabId === tabId && !route.submission) deletePendingWorkerResponse(requestId);
    }
  };

  const inputAnswers = new Map<string, InputAnswer>();
  const inputCommands = new SessionCommandQueue();
  const failPendingWorkerResponses = (message: string): void => {
    for (const { tab, originalId } of pendingWorkerResponses.values()) {
      sendToTab(tab, hostQueryError(originalId, -32000, message), "worker-exit");
    }
    pendingWorkerResponses.clear();
    pendingResponsesByTab.clear();
    runningSessions.clear();
    for (const answer of [...inputAnswers.values()]) answer.failed(new Error(message));
    inputAnswers.clear();
    compactingSessions.clear();
    streamRuns.clear();
    runOwners.clear();
    streamCoverage.clear();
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
        (route.method === "agent/run" || route.submission || compactingSessions.has(requestId))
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
    if (message?.method === "host/sessionSubagents" && message.id === undefined) {
      liveSource?.updateSubagents(message.params);
      return;
    }
    if (message?.method === "host/sessionBackground" && message.id === undefined) {
      liveSource?.background(message.params);
      return;
    }
    if (message?.method === "host/sessionIndexChanged") {
      const ids = (message.params as { ids?: unknown } | undefined)?.ids;
      if (
        message.jsonrpc === "2.0" &&
        message.id === undefined &&
        Array.isArray(ids) &&
        ids.length <= 512
      ) {
        const valid: string[] = [];
        for (const id of ids) {
          if (
            typeof id === "string" &&
            /^[A-Za-z0-9_.-]{1,128}$/.test(id) &&
            id !== "." &&
            !id.includes("..")
          ) {
            liveSource?.invalidate(id);
            void sessionIndex?.changed(id).catch(() => {});
            valid.push(id);
          }
        }
        hubInputs?.directoryChanged(valid);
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
            if (!value.injected && value.agentId === undefined) observeFirstInput(params.sessionId);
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
        inputAnswers.get(requestId)?.accepted();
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
          if (
            request?.toolName === "__host_action__" &&
            request.args?.action === "session.backgroundRun"
          ) {
            answerHubBackground(bridge, approval, request.args.args, hubInputs?.hostRun);
            return;
          }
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
            if (!leases.add(approval)) return;
          } catch {
            workerUnavailable("pending approval limit exceeded");
            bridge.kill();
            return;
          }
        }
      } else if (hubAuth && message?.method === "agent/approvalResolved") {
        const requestId = (message.params as { requestId?: string })?.requestId;
        if (requestId && !leases.resolved(requestId, message.params as Record<string, unknown>))
          return;
      }
      broadcast(line);
      return;
    }
    const inputAnswer = inputAnswers.get(String(message.id));
    if (inputAnswer) {
      inputAnswers.delete(String(message.id));
      if (message.error)
        inputAnswer.failed(
          new InputRefused(String((message.error as { message?: unknown }).message ?? "")),
        );
      else inputAnswer.ended(message.result);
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
      observeFirstInput(runSessionId);
      const finishedSession = runningSessions.get(String(message.id));
      runningSessions.delete(String(message.id));
      if (finishedSession && !isRunning(finishedSession)) runOwners.delete(finishedSession);
      streamCoverage.finish(runSessionId, String(message.id));
      if (hubAuth)
        notifyRunStatus(runSessionId, isRunning(runSessionId));
    }
    const route = pendingWorkerResponses.get(String(message.id));
    if (!route) {
      log("worker.response_dropped", { reason: "unknown request id", id: message.id });
      return;
    }
    if (route.submission && leases.finishSubmission(route.submission, !message.error)) {
      if (message.error) {
        notify("serve/approvalSnapshot", { approvals: leases.snapshot() });
      } else {
        // The worker's successful ACK is authoritative even if an implementation
        // omits the separate approvalResolved notification.
        notify("agent/approvalResolved", { requestId: route.submission.requestId });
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
        CODE_SHELL_BACKGROUND_ADMISSION: hubInputs ? "1" : undefined,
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
      liveSource?.workerExited();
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
        inputProtocol: sessionInputProtocol,
        archive: hubInputs?.archive,
        remove: sessionDeletion.remove,
        sessionIndex: getSessionIndex,
        onChanged: (sessionId) => {
          void sessionIndex?.changed(sessionId).catch(() => {});
          if (!existsSync(join(sessionRootDir, sessionId, "state.json")))
            streamCoverage.forget(sessionId);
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
        if (pathname === sessionAttachmentPath && hubInputs?.history) {
          const login = historyLogin(hubAuth, req, session, () => !closing && !res.destroyed);
          return hubInputs.history.handleAttachment(req, res, session.id, login);
        }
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
    } else if (!passcode.gate(req, res)) {
      return;
    }
    // Hub's static shell is public so it can serve the setup and login pages.
    if (req.method !== "GET" && req.method !== "HEAD") {
      hubJson(res, 405, { error: "method not allowed" });
      return;
    }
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
      const sessionProtocol: HubSessionConnection = {};
      protocols.set(ws, sessionProtocol);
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
      const connected = () => !closing && ws.readyState === ws.OPEN && tabAuth.get(ws)?.sessionId === session?.id;
      if (hubAuth && session) sessionProtocol.directory = hubInputs?.connectDirectory?.(sessionProtocol, {
        login: historyLogin(hubAuth, req, session, connected),
        source: liveSource,
        send: (line, drained) => connected() && outbound.send(ws, line, drained),
        backlogged: () => ws.bufferedAmount > 1024 * 1024,
        decisions: liveDecisions,
        live: (id) => ({
          running: isRunning(id) || isCompacting(id),
          ...(liveDecisions?.counts(id) ?? { pendingApprovals: 0, pendingQuestions: 0 }),
        }),
      });
      let pendingReads = 0;
      const handleMessage = async (data: unknown): Promise<void> => {
        if (ws.readyState !== ws.OPEN) return;
        const identity = await hubAuth?.authenticate(req);
        if (hubAuth && !identity) {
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
        let parsed: BrowserRequest | undefined;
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
        if (!identity || !hubInputs || !isHubSessionMethod(parsed.method)) return routeMessage(parsed);
        const { id, method } = parsed;
        if (typeof id !== "string" && typeof id !== "number") {
          sendToTab(ws, hostQueryError(null, -32600, "request id required"), "session-input");
          return;
        }
        if (sessionProtocol.directory?.handles(method)) {
          pendingReads++;
          void sessionProtocol.directory.handle(method, id, parsed.params).finally(() => { pendingReads--; });
          return;
        }
        if (isHubHistoryMethod(method) && hubInputs.history && hubAuth && session) {
          const login = historyLogin(hubAuth, req, session, connected);
          // 存储读取不能挡住后续的重新协商。在途请求仍计入同一连接的上限。
          pendingReads++;
          void hubInputs.history
            .read({ method, id, params: parsed.params }, sessionProtocol, login, (line) => {
              if (connected()) sendToTab(ws, line, "session-history");
            })
            .catch(() => log("session-history.reply_failed"))
            .finally(() => {
              pendingReads--;
            });
          return;
        }
        try {
          const action = hubInputs.handle(
            method,
            parsed.params,
            identity.username,
            sessionProtocol,
          );
          if (!action) return;
          const reply = (answer: { result: unknown } | { error: unknown }) => {
            if (
              sessionProtocol.version === sessionVersion3 &&
              method !== "initialize" &&
              "result" in answer
            )
              validateSessionV3HostResult(method, answer.result);
            sendToTab(ws, JSON.stringify({ jsonrpc: "2.0", id, ...answer }), "session-input");
          };
          if (!("run" in action) || !action.run) {
            reply(action);
            return;
          }
          const { run } = action;
          let handedOff!: () => void;
          const handOff = new Promise<void>((resolve) => { handedOff = resolve; });
          const submission = inputCommands.run(run.params.sessionId, (slot) =>
            submitSessionInput({
              reserve: async () => ({ token: run.token }),
              dispatch: () => dispatchInput(id, run, slot, handedOff),
              reject: async (_token, message) => run.finish(message),
              receipt: async () => run.finish().receipt,
            }),
          );
          pendingReads++;
          const answered = submission
            .then(({ receipt }) => reply({ result: { receipt } }))
            .catch(() => {
              log("session-input.route_failed");
              sendToTab(ws, hostQueryError(id, -32000, "Hub session request could not be verified"), "session-input");
            })
            .finally(() => { pendingReads--; });
          // This tab's next frame follows the hand-off, not the worker's answer.
          await Promise.race([handOff, answered]);
        } catch {
          sendToTab(ws, hostQueryError(id, -32000, "Hub session request could not be verified"), "session-input");
        }
      };
      type HubRun = {
        params: Record<string, unknown>;
        workerParams: Record<string, unknown>;
        checkDispatch(): string | undefined;
      };
      const dispatchInput = (
        id: string | number,
        run: HubRun,
        slot: SessionCommandSlot,
        handedOff: () => void,
      ): Promise<SessionInputOutcome> => {
        let requestId: string | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = awaitInputAcceptance(
          (progress) =>
            new Promise((ended, failed) => {
              const input: InputDispatch = {
                workerParams: run.workerParams,
                checkDispatch() {
                  const rejection = run.checkDispatch();
                  if (rejection) return rejection;
                  try {
                    slot.assertCurrent();
                  } catch (error) {
                    return (error as Error).message;
                  }
                },
                dispatched(workerRequestId) {
                  requestId = workerRequestId;
                  inputAnswers.set(requestId, { accepted: progress.accepted, ended, failed });
                  progress.handedOff();
                  slot.release();
                  handedOff();
                },
              };
              void routeMessage({ jsonrpc: "2.0", id, method: "agent/run", params: run.params }, input)
                .then(() => {
                  if (!requestId) failed(new Error(input.rejection ?? "发送前连接或工作区已改变，请重试。"));
                }, failed);
            }),
          (error) => error instanceof InputRefused,
        );
        const limit = new Promise<SessionInputOutcome>((resolve) => {
          timer = setTimeout(() => resolve({ status: "unknown" }), INPUT_ANSWER_MS);
          timer.unref?.();
        });
        return Promise.race([outcome, limit]).finally(() => {
          clearTimeout(timer);
          if (requestId) inputAnswers.delete(requestId);
        });
      };
      const routeMessage = async (parsed: BrowserRequest, input?: InputDispatch): Promise<void> => {
        const routeReply: typeof sendToTab = (tab, line, context) => {
          if (input) {
            input.rejection = (JSON.parse(line).error as { message: string }).message;
            return false;
          }
          return sendToTab(tab, line, context);
        };
        if (hubAuth && parsed.method === "serve/sessionRunStatus") {
          // Read-only, same authenticated workspace: the authoritative run state
          // a reconnecting or reselecting tab uses instead of missed notifications.
          const id = parsed.id;
          const ids = (parsed.params as { sessionIds?: unknown } | undefined)?.sessionIds;
          if (!((typeof id === "string" && id.length > 0 && id.length <= 512) ||
                (typeof id === "number" && Number.isSafeInteger(id)))) {
            routeReply(ws, hostQueryError(null, -32600, "request id required"), "run-status");
          } else if (
            !Array.isArray(ids) || ids.length < 1 || ids.length > 64 ||
            ids.some((value) => typeof value !== "string" || !RUN_STATUS_SESSION_ID.test(value))
          ) {
            routeReply(ws, hostQueryError(id, -32602, "sessionIds must list 1-64 session ids"), "run-status");
          } else {
            routeReply(
              ws,
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  revision: runStatusRevision,
                  sessions: [...new Set(ids as string[])].map((sessionId) => ({
                    sessionId,
                    running: isRunning(sessionId),
                  })),
                },
              }),
              "run-status",
            );
          }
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
            routeReply(ws, hostQueryError(null, -32600, "request id required"), "approval-snapshot");
          } else if (
            parsed.params !== undefined &&
            (!parsed.params ||
              typeof parsed.params !== "object" ||
              Array.isArray(parsed.params) ||
              Object.keys(parsed.params).length !== 0)
          ) {
            routeReply(
              ws,
              hostQueryError(id, -32602, "snapshot takes no parameters"),
              "approval-snapshot",
            );
          } else {
            // Same authenticated workspace scope as the upgrade snapshot. No
            // lease mutation, worker start, approval submission or new authority.
            routeReply(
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
            routeReply(
              ws,
              JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result }),
              "approval-lease",
            );
          } catch (error) {
            routeReply(
              ws,
              hostQueryError(parsed.id ?? null, -32009, (error as Error).message),
              "approval-lease",
            );
          }
          return;
        }
        // Only the separate passcode service uses Core session queries.
        // Without that surface, the normal worker policy rejects them as unavailable.
        const hostReply =
          !hubAuth &&
          replyToHostSessionQuery(parsed, {
            storage: sessionStorage,
            workspaceCwd,
            isRunning,
            inputProtocol: sessionInputProtocol,
            coverage: streamCoverage,
            list: () =>
              listHubSessionEntries(
                sessionRootDir,
                100,
                { cwd: workspaceCwd, archived: false, rootsOnly: true },
                getSessionIndex(),
              ),
          });
        if (hostReply) {
          const reply = typeof hostReply === "string" ? hostReply : await hostReply;
          if (!closing && ws.readyState === ws.OPEN) routeReply(ws, reply, "host-session-query");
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
          hubInputs?.archiveState,
        );
        if (policyReply) {
          routeReply(ws, policyReply, "request-policy");
          return;
        }
        const requestedSession = parsed.params?.sessionId;
        if (parsed.method === "agent/run" && !input && typeof requestedSession === "string" &&
            hubInputs?.ownsSession(requestedSession)) {
          routeReply(ws, hostQueryError(parsed.id ?? null, -32601, "Use the session input protocol"), "run-policy");
          return;
        }
        if (typeof requestedSession === "string" && sessionDeletion.isDeleting(requestedSession)) {
          routeReply(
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
          routeReply(ws, hostQueryError(null, -32600, "request id required"), "request-id");
          return;
        }
        if ((pendingResponsesByTab.get(tabId) ?? 0) >= 64) {
          routeReply(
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
          routeReply(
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
        let submission: HubSubmission | undefined;
        let approvalRouted = false;
        let approvalRoute: string | undefined;
        if (
          hubAuth &&
          (parsed.method === "agent/approve" || parsed.method === "agent/approvalKeepWaiting")
        ) {
          const submit = routeHubDecision(leases, holderId, parsed.method, parsed.params);
          if ("error" in submit) {
            routeReply(
              ws,
              hostQueryError(parsed.id ?? null, submit.error, submit.message),
              "approval",
            );
            return;
          }
          parsed.params = submit.params;
          submission = submit.submission;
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
              routeReply(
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
              routeReply(
                ws,
                hostQueryError(parsed.id ?? null, -32602, (error as Error).message),
                "attachments",
              );
              return;
            }
            if (closing || ws.readyState !== ws.OPEN) return;
            const current = await hubAuth.authenticate(req);
            if (!current || current.id !== session?.id || current.username !== session.username)
              return;
          }
          if (closing || ws.readyState !== ws.OPEN || (input && !hubInputs?.current())) return;
          // Upload staging yielded. A different tab may have admitted this ID
          // through the durable route while the legacy frame was suspended.
          if (!input && parsed.method === "agent/run" && typeof parsed.params?.sessionId === "string" &&
              hubInputs?.ownsSession(parsed.params.sessionId)) {
            routeReply(ws, hostQueryError(parsed.id ?? null, -32601, "Use the session input protocol"), "run-policy");
            return;
          }
          // Recheck after asynchronous staging/authentication; other tabs may
          // have filled the runtime's capacity while this request was suspended.
          if (hubAuth && parsed.method === "agent/run" && runningSessions.size >= 64) {
            routeReply(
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
              routeReply(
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
                    ...input?.workerParams,
                  },
                }
              : parsed;
          if (workerMessage.id === null) {
            routeReply(
              ws,
              hostQueryError(null, -32600, "JSON-RPC request id must not be null"),
              "request-id",
            );
            return;
          }
          let emptyBaseline = true;
          let creatingSession = false;
          const baselineSessionId = workerMessage.params?.sessionId;
          if (hubAuth && parsed.method === "agent/run" && typeof baselineSessionId === "string") {
            try {
              if (readOptionalHubSessionState(sessionManager, baselineSessionId)) {
                // Also proves the durable history is readable before dispatch.
                emptyBaseline = readHubTranscript(sessionRootDir, baselineSessionId).length === 0;
              } else creatingSession = true;
            } catch (cause) {
              routeReply(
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
              routeReply(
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
                (input && typeof runSession === "string" && isRunning(runSession)) ||
                (typeof runSession === "string" && automationWorker?.ownsSession(runSession))
              ) {
                routeReply(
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
                routeReply(
                  ws,
                  hostQueryError(workerMessage.id, -32009, "请等待当前会话操作完成。"),
                  "session-busy",
                );
                return;
              }
              if (compact && compactingSessions.size >= 64) {
                routeReply(
                  ws,
                  hostQueryError(workerMessage.id, -32000, "too many pending compactions"),
                  "compact-limit",
                );
                return;
              }
            }
            if (input) {
              input.rejection = input.checkDispatch();
              if (input.rejection) return;
            }
            const workerRequestId = `serve-${tabId}-${nextWorkerRequestId++}`;
            if (compact && typeof target === "string")
              compactingSessions.set(workerRequestId, target);
            if (!input) {
              pendingWorkerResponses.set(workerRequestId, {
                tab: ws,
                originalId: workerMessage.id,
                tabId,
                insertedAt: Date.now(),
                method: parsed.method,
                ...(submission ? { submission } : {}),
              });
              if (submission) approvalRoute = workerRequestId;
              pendingResponsesByTab.set(tabId, (pendingResponsesByTab.get(tabId) ?? 0) + 1);
            }
            workerMessage.id = workerRequestId;
            if (preparedUploads?.attachments.length) {
              runUploads.set(workerRequestId, preparedUploads);
              uploadsTransferred = true;
            }
            const runSessionId = workerMessage.params?.sessionId;
            if (parsed.method === "agent/run" && typeof runSessionId === "string") {
              if (hubAuth) {
                streamCoverage.begin(runSessionId, workerRequestId, emptyBaseline);
                const params = workerMessage.params ?? {};
                if (!input) runInputs.set(workerRequestId, {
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
                notifyRunStatus(runSessionId, true);
            }
          }
          const workerLine = JSON.stringify(workerMessage);
          // Spawn-on-first-frame (idempotent): the browser's first request wakes
          // the worker, mirroring the renderer's spawn-on-agent/run semantics.
          if (closing || ws.readyState !== ws.OPEN) return;
          bridge.ensureWorker(opts.cwd);
          if (!bridge.canSend()) {
            workerUnavailable("agent worker is unavailable");
            if (input) input.rejection = "无法启动会话执行进程，请重试。";
            return;
          }
          input?.dispatched(String(workerMessage.id));
          // Stop overtakes inputs that another tab is still preparing.
          if (parsed.method === "agent/cancel" && typeof parsed.params?.sessionId === "string")
            inputCommands.stop(parsed.params.sessionId);
          bridge.injectWorkerMessage(workerLine, { origin: "serve", producer: "serve-ws" });
          approvalRouted = true;
        } finally {
          releasePreparation?.();
          if (preparingRun) preparingRuns--;
          if (!uploadsTransferred) preparedUploads?.release();
          if (submission && !approvalRouted) {
            if (approvalRoute) deletePendingWorkerResponse(approvalRoute);
            // Rejected before dispatch: the worker never saw this decision.
            leases.finishSubmission(submission, false);
            notify("serve/approvalSnapshot", { approvals: leases.snapshot() });
          }
        }
      };
      let queued = 0;
      let chain = Promise.resolve();
      ws.on("message", (data) => {
        if (++queued + pendingReads > 64) {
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
        sessionProtocol.directory?.disconnect();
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
      await clean(() => hubInputs?.close());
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
        hostRun: hubInputs?.hostRun,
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
          const emptyHistory = readHubTranscript(sessionRootDir, sessionId).length === 0;
          runningSessions.set(requestId, sessionId);
          runOwners.set(sessionId, requestId);
          streamCoverage.begin(sessionId, requestId, emptyHistory);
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
          notifyRunStatus(sessionId, true);
          return () => {
            runningSessions.delete(requestId);
            runInputs.delete(requestId);
            if (runOwners.get(sessionId) === requestId) runOwners.delete(sessionId);
            streamCoverage.finish(sessionId, requestId);
            notifyRunStatus(sessionId, isRunning(sessionId));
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

/** decodeURIComponent that returns null instead of throwing on bad input. */
function decodeSafely(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
