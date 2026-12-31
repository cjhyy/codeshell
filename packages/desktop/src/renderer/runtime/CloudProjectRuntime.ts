import type { SessionClient, SessionState } from "@cjhyy/code-shell-session-client";
import type { CloudProjectBinding } from "../../shared/project-runtime";
import type {
  CloudConfiguration,
  CloudConnection,
  CloudEnvironmentApi,
  CloudEnvironmentEvent,
} from "../../shared/cloud-environment";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import type { SessionSummary } from "../../shared/workbench-session";
import type { AskUserMessage, AskUserOption } from "../types";
import { CloudSessions, isCloudSessionNotice } from "./cloudSessions";

export interface CloudUpload {
  id: string;
  name: string;
  mimeType: string;
  size: number;
}
export interface CloudFailedSubmission {
  clientMessageId: string;
  text: string;
  uploads: CloudUpload[];
}
/** This window's own input, shown until the Hub's user item with its id arrives. */
export interface CloudPendingSubmission {
  sessionId: string;
  clientMessageId: string;
  text: string;
  uploads: CloudUpload[];
}
export type CloudRuntimeStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "auth-required"
  | "project-stopped"
  | "error";
export interface CloudRuntimeSnapshot {
  binding: CloudProjectBinding;
  status: CloudRuntimeStatus;
  connectionId: string | null;
  configuration: CloudConfiguration | null;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  remoteSessionId: string | null;
  /**
   * The Hub's v3 session reads for this binding. `client.current` is the
   * selected remote Session; all history and live output come from it.
   */
  client: SessionClient;
  /** `client.current` is the selected remote Session (render it with SessionMessages). */
  viewing: boolean;
  /** Open model questions of the selected Session (approval channel, not history). */
  questions: AskUserMessage[];
  pendingSubmission: CloudPendingSubmission | null;
  busy: boolean;
  loading: boolean;
  error: string;
  draft: string;
  uploads: CloudUpload[];
  failedSubmissions: CloudFailedSubmission[];
  uploading: boolean;
  pendingApproval: ApprovalRequestEnvelope | null;
  approvalVersion: number;
  uncertain: boolean;
  /** The selected Session's v3 read failed; sending waits for a successful reload. */
  historyFailed: boolean;
  /**
   * The selected Session accepts input only through the Hub's Session input
   * protocol (created or continued in the Hub Web workbench). This client
   * sends with agent/run, so the Session is read-only here; the draft is kept.
   */
  webOnly: boolean;
  model: string | null;
}
interface Submission {
  text: string;
  uploads: CloudUpload[];
  clientMessageId: string;
  accepted: boolean;
  uncertain?: boolean;
  before?: { incarnation: string; watermark: number };
}
interface PendingApproval extends ApprovalRequestEnvelope {
  sessionId: string;
}
interface SessionMemory {
  draft: string;
  uploads: CloudUpload[];
}

export function cloudSessionUiId(bindingId: string, remoteSessionId: string): string {
  return `cloud:${encodeURIComponent(bindingId)}:${encodeURIComponent(remoteSessionId)}`;
}
function record(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}
function queryData(value: unknown): any {
  const result = record(value);
  return "data" in result ? result.data : value;
}
function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
function delivered(state: SessionState | undefined, clientMessageId: string): boolean {
  return !!state?.items.some(
    (item) => item.type === "userMessage" && item.clientMessageId === clientMessageId,
  );
}
function running(state: SessionState | undefined): boolean {
  const runState = state?.status?.runState ?? state?.session?.runState;
  return runState === "running" || runState === "waiting";
}

/** A refreshed history window may still omit the turn we are looking for. */
function coversSubmission(state: SessionState, { before }: Submission): boolean {
  const status = state.status?.runState ?? state.session?.runState;
  if (
    (before && before.incarnation !== state.incarnation) ||
    state.hasNewer ||
    state.turns.some((turn) => turn.itemsView === "notLoaded") ||
    (status !== "idle" && status !== "failed")
  )
    return false;
  if (!state.hasOlder) return true;
  // Older pages are irrelevant if this contiguous window still reaches
  // back to the journal position we saw before sending.
  return !!before && state.turns.some((turn) => turn.ordinal <= before.watermark);
}

/** One bound environment/project owns its state; no local worker API is reachable here. */
export class CloudProjectRuntime {
  private value: CloudRuntimeSnapshot;
  private listeners = new Set<() => void>();
  private connection: CloudConnection | null = null;
  private generation = 0;
  private selectionGeneration = 0;
  private offEvent?: () => void;
  private offStatus?: () => void;
  private earlyEvents: CloudEnvironmentEvent[] = [];
  private earlyBytes = 0;
  private memories = new Map<string, SessionMemory>();
  private submissions = new Map<string, Submission>();
  private failedSubmissions = new Map<string, CloudFailedSubmission[]>();
  private approvals = new Map<string, PendingApproval>();
  /** Sessions this window created that the Hub has not listed yet. */
  private created = new Set<string>();
  private remoteIds = new Map<string, string>();
  /** Remote Sessions the Hub reports as Session-input-protocol only. */
  private webOnly = new Set<string>();
  private reconnecting = false;
  /** Sessions the Hub refused to open on this client (for example -32010). */
  private refused = new Set<string>();
  /** The current socket's session-protocol hello failed. */
  private helloFailed = false;
  private readonly sessions: CloudSessions;

  constructor(
    readonly binding: CloudProjectBinding,
    private api: CloudEnvironmentApi,
  ) {
    this.sessions = new CloudSessions(
      api,
      JSON.stringify([binding.id, binding.environmentId, binding.remoteProjectId]),
    );
    this.sessions.client.observe(() => this.observeView());
    this.value = {
      binding,
      status: "idle",
      connectionId: null,
      configuration: null,
      sessions: [],
      activeSessionId: null,
      remoteSessionId: null,
      client: this.sessions.client,
      viewing: false,
      questions: [],
      pendingSubmission: null,
      busy: false,
      loading: false,
      error: "",
      draft: "",
      uploads: [],
      failedSubmissions: [],
      uploading: false,
      pendingApproval: null,
      approvalVersion: 0,
      uncertain: false,
      historyFailed: false,
      webOnly: false,
      model: null,
    };
  }
  getSnapshot = (): CloudRuntimeSnapshot => this.value;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private publish(patch: Partial<CloudRuntimeSnapshot>): void {
    this.value = { ...this.value, ...patch };
    for (const listener of this.listeners) listener();
  }
  /** Client notifications include every text delta; republish only real changes. */
  private publishChanged(patch: Partial<CloudRuntimeSnapshot>): void {
    const keys = Object.keys(patch) as (keyof CloudRuntimeSnapshot)[];
    if (keys.some((key) => patch[key] !== this.value[key])) this.publish(patch);
  }
  private current(connection: CloudConnection, generation = this.generation): boolean {
    return this.connection === connection && this.generation === generation;
  }
  private selected(connection: CloudConnection, id: string, generation: number): boolean {
    return (
      this.current(connection) &&
      this.value.remoteSessionId === id &&
      this.selectionGeneration === generation
    );
  }
  /** The selected Session's v3 view, only while the client still shows that Session. */
  private view(): SessionState | undefined {
    const id = this.value.remoteSessionId;
    const client = this.sessions.client;
    if (!id || client.selectedSessionId !== id) return undefined;
    const state = client.current?.state;
    return state?.session && state.session.sessionId !== id ? undefined : state;
  }
  /** Whether the Hub can be asked for this Session yet (not a local new draft). */
  private remote(id: string): boolean {
    return !this.created.has(id) && this.remoteIds.has(cloudSessionUiId(this.binding.id, id));
  }

  /** Derive busy, loading and delivery from the Hub's v3 items and status. */
  private observeView(checked?: Submission): void {
    const id = this.value.remoteSessionId;
    const state = this.view();
    const submission = id ? this.submissions.get(id) : undefined;
    const connected = this.value.status === "connected";
    const hello = this.sessions.client.hello;
    if (
      connected &&
      hello &&
      id &&
      submission &&
      state &&
      !state.syncing &&
      state.phase !== "loading"
    ) {
      if (delivered(state, submission.clientMessageId)) {
        if (submission.uncertain) this.submissions.delete(id);
      } else if (
        submission.uncertain &&
        !submission.accepted &&
        submission === checked &&
        state.phase !== "failed" &&
        coversSubmission(state, submission)
      ) {
        // Absent from an idle, complete Hub record: it never ran. Restore, never replay.
        this.submissions.delete(id);
        this.retainUnsent(id, submission);
      }
    }
    const pending = this.value.pendingSubmission;
    const shown =
      pending && pending.sessionId === id && !delivered(state, pending.clientMessageId)
        ? pending
        : null;
    const failed =
      !!id &&
      connected &&
      this.remote(id) &&
      (this.helloFailed || this.refused.has(id) || state?.phase === "failed");
    const loading =
      !!id &&
      connected &&
      this.remote(id) &&
      !failed &&
      (!this.sessions.client.hello || !state || state.syncing || state.phase === "loading");
    this.publishChanged({
      viewing: !!state,
      pendingSubmission: shown,
      loading,
      historyFailed: failed,
      busy: !!id && (this.submissions.has(id) || running(state)),
      uncertain:
        !!id &&
        !!this.submissions.get(id) &&
        (this.submissions.get(id)?.uncertain === true || !connected),
    });
  }
  private remember(): void {
    this.memories.set(this.value.remoteSessionId ?? "_draft", {
      draft: this.value.draft,
      uploads: this.value.uploads,
    });
  }
  setDraft = (update: string | ((previous: string) => string)): void => {
    this.publish({ draft: typeof update === "function" ? update(this.value.draft) : update });
    this.remember();
  };
  setModel = (model: string): void => {
    this.publish({ model });
  };
  removeUpload = (id: string): void => {
    this.publish({ uploads: this.value.uploads.filter((upload) => upload.id !== id) });
    this.remember();
  };

  /** Preserve a rejected request under its own Session, even when it is offscreen. */
  private retainUnsent(id: string, submission: Submission): void {
    const memory = this.memories.get(id) ?? { draft: "", uploads: [] };
    if (!memory.draft && !memory.uploads.length) {
      this.memories.set(id, { draft: submission.text, uploads: submission.uploads });
    } else {
      const failed = this.failedSubmissions.get(id) ?? [];
      if (!failed.some((entry) => entry.clientMessageId === submission.clientMessageId))
        this.failedSubmissions.set(id, [
          ...failed,
          {
            clientMessageId: submission.clientMessageId,
            text: submission.text,
            uploads: submission.uploads,
          },
        ]);
    }
    if (this.value.pendingSubmission?.clientMessageId === submission.clientMessageId)
      this.publish({ pendingSubmission: null });
    if (this.value.remoteSessionId === id)
      this.publish({
        ...this.memories.get(id),
        failedSubmissions: this.failedSubmissions.get(id) ?? [],
      });
  }

  restoreFailedSubmission = (clientMessageId: string): void => {
    const id = this.value.remoteSessionId;
    if (!id || this.value.busy || this.value.uploading) return;
    const failed = this.failedSubmissions.get(id) ?? [];
    const submission = failed.find((entry) => entry.clientMessageId === clientMessageId);
    if (!submission) return;
    const uploads = [...submission.uploads, ...this.value.uploads].filter(
      (upload, index, entries) => entries.findIndex((entry) => entry.id === upload.id) === index,
    );
    if (uploads.length > 16) {
      this.publish({
        error: "Remove some composer files before restoring this unsent message (16 files maximum)",
      });
      return;
    }
    const remaining = failed.filter((entry) => entry !== submission);
    if (remaining.length) this.failedSubmissions.set(id, remaining);
    else this.failedSubmissions.delete(id);
    this.publish({
      draft: [submission.text, this.value.draft].filter(Boolean).join("\n\n"),
      uploads,
      failedSubmissions: remaining,
      error: "",
    });
    this.remember();
  };

  connect = async (): Promise<void> => {
    if (this.connection || this.value.status === "connecting") return;
    const generation = ++this.generation;
    this.approvals.clear();
    this.publish({ status: "connecting", error: "" });
    this.offEvent = this.api.onEvent((event) => {
      if (
        generation !== this.generation ||
        event.bindingId !== this.binding.id ||
        event.environmentId !== this.binding.environmentId ||
        event.projectId !== this.binding.remoteProjectId
      )
        return;
      if (isCloudSessionNotice(event.method)) {
        // Bound to one socket; nothing can precede that socket's own hello.
        this.sessions.notice(event);
      } else if (!this.connection) {
        this.earlyEvents.push(event);
        this.earlyBytes += new TextEncoder().encode(JSON.stringify(event)).length;
        while (this.earlyEvents.length > 2048 || this.earlyBytes > 8 * 1024 * 1024) {
          const removed = this.earlyEvents.shift();
          if (removed) this.earlyBytes -= new TextEncoder().encode(JSON.stringify(removed)).length;
        }
      } else if (event.connectionId === this.connection.connectionId) this.handleEvent(event);
    });
    this.offStatus = this.api.onStatus((status) => {
      const connection = this.connection;
      if (
        generation !== this.generation ||
        status.bindingId !== this.binding.id ||
        !connection ||
        status.connectionId !== connection.connectionId
      )
        return;
      if (status.status === "connected") {
        this.publish({ status: "connected", error: "" });
        // A new socket is a new session transport: negotiate, then reopen.
        if (status.link !== undefined) this.bindSessions(connection, status.link);
        if (!this.reconnecting) {
          this.reconnecting = true;
          void this.refresh().finally(() => {
            this.reconnecting = false;
          });
        }
      } else if (
        status.status === "disconnected" ||
        status.status === "auth-required" ||
        status.status === "closed"
      ) {
        this.selectionGeneration++;
        this.sessions.lost();
        this.publish({
          status: status.status === "auth-required" ? "auth-required" : "disconnected",
          uploading: false,
          pendingApproval: null,
          questions: [],
          error: status.error ?? "",
        });
        this.observeView();
      }
    });
    try {
      const connection = await this.api.connect({ bindingId: this.binding.id });
      if (generation !== this.generation) {
        await this.api.disconnect({ connectionId: connection.connectionId });
        return;
      }
      if (
        connection.binding.id !== this.binding.id ||
        connection.binding.environmentId !== this.binding.environmentId ||
        connection.binding.remoteProjectId !== this.binding.remoteProjectId
      )
        throw new Error("Cloud connection identity mismatch");
      this.connection = connection;
      this.publish({
        connectionId: connection.connectionId,
        configuration: connection.configuration,
        status: "connected",
        model: this.value.model ?? connection.configuration.defaults.text ?? null,
      });
      this.bindSessions(connection, connection.link);
      this.earlyBytes = 0;
      for (const event of this.earlyEvents.splice(0))
        if (event.connectionId === connection.connectionId) this.handleEvent(event);
      await this.refresh();
    } catch (cause) {
      if (generation !== this.generation) return;
      this.offEvent?.();
      this.offStatus?.();
      this.offEvent = this.offStatus = undefined;
      this.earlyEvents = [];
      this.earlyBytes = 0;
      this.sessions.lost();
      if (this.connection) {
        void this.api.disconnect({ connectionId: this.connection.connectionId });
        this.connection = null;
      }
      const reason = record(cause).reason;
      this.publish({
        status:
          reason === "project-stopped"
            ? "project-stopped"
            : reason === "auth-required"
              ? "auth-required"
              : "error",
        connectionId: null,
        loading: false,
        error: errorText(cause),
      });
    }
  };
  /** Negotiate the session protocol on this socket, then show the selected Session. */
  private bindSessions(connection: CloudConnection, link: number): void {
    const hello = this.sessions.bind(connection.connectionId, link);
    if (!hello) return;
    this.helloFailed = false;
    void hello.then(
      () => {
        if (this.current(connection)) this.openSelected();
      },
      (cause) => {
        if (!this.current(connection) || this.sessions.client.hello !== undefined) return;
        this.helloFailed = true;
        this.publish({ error: errorText(cause) });
        this.observeView();
      },
    );
  }
  /** Only a read started after an ambiguous send can establish absence. */
  private afterRead(id: string) {
    const { hello } = this.sessions.client;
    const pending = this.submissions.get(id);
    const check = pending?.uncertain ? pending : undefined;
    return async () => {
      const current = () =>
        this.sessions.client.hello === hello &&
        this.value.remoteSessionId === id &&
        this.submissions.get(id) === check;
      if (!check || !hello || !current() || check.accepted) return;
      const view = this.sessions.client.current;
      if (!view || this.sessions.client.selectedSessionId !== id) return;
      // A successful changes read can still carry the pre-disconnect idle
      // row. Only a new open reads both the current status and the history.
      await view.refresh({ reopen: true });
      if (!current() || this.sessions.client.current !== view) return;
      // A later idle notification can arrive ahead of the corresponding items.
      // Only this read can establish absence.
      this.observeView(check);
    };
  }
  private openSelected(): void {
    const id = this.value.remoteSessionId;
    const client = this.sessions.client;
    if (!id || !client.hello || !this.remote(id) || this.refused.has(id)) return;
    void client
      .open(id)
      .then(this.afterRead(id))
      .catch((cause) => {
        if (this.value.remoteSessionId !== id || client.selectedSessionId === id) return;
        // The Hub refused this Session (for example -32010): no other source is read.
        this.refused.add(id);
        this.publish({ error: errorText(cause) });
        this.observeView();
      });
    this.observeView();
  }
  disconnect = (): void => {
    this.remember();
    this.generation++;
    this.selectionGeneration++;
    const connection = this.connection;
    this.connection = null;
    this.offEvent?.();
    this.offStatus?.();
    this.offEvent = this.offStatus = undefined;
    this.earlyEvents = [];
    this.earlyBytes = 0;
    this.sessions.lost();
    this.publish({
      status: "idle",
      connectionId: null,
      loading: false,
      uploading: false,
      pendingApproval: null,
      questions: [],
    });
    if (connection)
      void this.api.disconnect({ connectionId: connection.connectionId }).catch(() => undefined);
  };
  reconnect = async (): Promise<void> => {
    this.disconnect();
    await this.connect();
  };
  start = async (): Promise<void> => {
    const generation = this.generation;
    this.publish({ status: "connecting", error: "" });
    try {
      await this.api.start({ bindingId: this.binding.id });
      if (generation !== this.generation) return;
      this.publish({ status: "idle" });
      await this.reconnect();
    } catch (cause) {
      if (generation !== this.generation) return;
      this.publish({ status: "project-stopped", error: errorText(cause) });
    }
  };
  /** Reload the session list and the selected Session's v3 view. */
  refresh = async (): Promise<void> => {
    await this.refreshSessions();
    const view = this.view() && this.sessions.client.current;
    if (view)
      await view
        .refresh()
        .then(this.afterRead(this.value.remoteSessionId!))
        .catch(() => undefined);
    else this.openSelected();
  };
  private async refreshSessions(): Promise<void> {
    const connection = this.connection;
    if (!connection || this.value.status !== "connected") return;
    try {
      const result = queryData(
        await this.api.listSessions({ connectionId: connection.connectionId }),
      );
      if (!this.current(connection)) return;
      const rows = Array.isArray(result)
        ? result
        : Array.isArray(result?.sessions)
          ? result.sessions
          : [];
      const sessions: SessionSummary[] = [];
      for (const raw of rows) {
        const row = record(raw);
        if (typeof row.sessionId !== "string") continue;
        const id = cloudSessionUiId(this.binding.id, row.sessionId);
        this.remoteIds.set(id, row.sessionId);
        this.created.delete(row.sessionId);
        this.markProtocol(row.sessionId, row.inputProtocol);
        sessions.push({
          id,
          engineSessionId: row.sessionId,
          title: row.customTitle || row.title || row.preview || row.sessionId.slice(0, 8),
          createdAt: Number(row.startedAt) || 0,
          updatedAt: Number(row.lastActiveAt ?? row.startedAt) || 0,
        });
      }
      sessions.sort((a, b) => b.updatedAt - a.updatedAt);
      for (const previous of this.value.sessions) {
        const id = previous.engineSessionId;
        if (!id || sessions.some((session) => session.engineSessionId === id)) continue;
        const memory = this.memories.get(id);
        if (
          this.submissions.has(id) ||
          this.failedSubmissions.has(id) ||
          memory?.uploads.length ||
          memory?.draft
        )
          sessions.unshift(previous);
      }
      this.publish({ sessions });
      this.observeView();
    } catch (cause) {
      if (this.current(connection)) this.publish({ error: errorText(cause) });
    }
  }
  private markProtocol(id: string, protocol: unknown): void {
    if (protocol === "session-v2") this.webOnly.add(id);
    else this.webOnly.delete(id);
    if (id === this.value.remoteSessionId && this.value.webOnly !== this.webOnly.has(id))
      this.publish({ webOnly: this.webOnly.has(id) });
  }
  selectSession = (uiId: string): void => {
    const id = this.remoteIds.get(uiId);
    if (!id || id === this.value.remoteSessionId) return;
    this.remember();
    const memory = this.memories.get(id);
    this.selectionGeneration++;
    this.publish({
      activeSessionId: uiId,
      remoteSessionId: id,
      pendingSubmission: null,
      draft: memory?.draft ?? "",
      uploads: memory?.uploads ?? [],
      failedSubmissions: this.failedSubmissions.get(id) ?? [],
      uploading: false,
      pendingApproval: null,
      historyFailed: false,
      webOnly: this.webOnly.has(id),
      error: "",
    });
    this.projectApprovals();
    const selected = this.sessions.client.selectedSessionId;
    if (selected && !this.remote(id)) this.sessions.client.close(selected);
    this.openSelected();
    this.observeView();
  };
  newSession = (): void => {
    this.remember();
    this.selectionGeneration++;
    const selected = this.sessions.client.selectedSessionId;
    if (selected) this.sessions.client.close(selected);
    const draft = this.value.remoteSessionId ? this.memories.get("_draft") : undefined;
    this.publish({
      activeSessionId: null,
      remoteSessionId: null,
      pendingSubmission: null,
      questions: [],
      draft: draft?.draft ?? "",
      uploads: draft?.uploads ?? [],
      failedSubmissions: [],
      uploading: false,
      busy: false,
      loading: false,
      pendingApproval: null,
      uncertain: false,
      historyFailed: false,
      webOnly: false,
      error: "",
    });
    this.remember();
  };
  private ensureSession(): string {
    if (this.value.remoteSessionId) return this.value.remoteSessionId;
    const id = crypto.randomUUID();
    const uiId = cloudSessionUiId(this.binding.id, id);
    this.remoteIds.set(uiId, id);
    this.created.add(id);
    this.memories.delete("_draft");
    this.publish({
      remoteSessionId: id,
      activeSessionId: uiId,
      sessions: [
        {
          id: uiId,
          engineSessionId: id,
          title: this.value.draft.trim().split("\n")[0]?.slice(0, 64) || "新对话",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        ...this.value.sessions,
      ],
    });
    this.remember();
    return id;
  }
  private handleEvent(payload: CloudEnvironmentEvent): void {
    const params = payload.params as Record<string, any>;
    if (payload.method === "serve/sessionsChanged") {
      void this.refreshSessions().then(() => this.openSelected());
      return;
    }
    if (payload.method === "serve/configurationChanged") {
      const connection = this.connection!;
      void this.api
        .readConfiguration({ connectionId: connection.connectionId })
        .then((configuration) => {
          if (this.current(connection)) this.publish({ configuration });
        })
        .catch((cause) => {
          if (this.current(connection)) this.publish({ error: errorText(cause) });
        });
      return;
    }
    if (payload.method === "agent/runAccepted" && typeof params.sessionId === "string") {
      const submission = this.submissions.get(params.sessionId);
      if (
        submission &&
        params.clientMessageId === submission.clientMessageId
      )
        submission.accepted = true;
      this.observeView();
      return;
    }
    if (payload.method === "serve/approvalSnapshot") {
      this.approvals.clear();
      for (const value of Array.isArray(params.approvals) ? params.approvals : [])
        this.addApproval(record(value));
      this.projectApprovals();
      return;
    }
    if (payload.method === "agent/approvalRequest") {
      this.addApproval(params);
      this.projectApprovals();
      return;
    }
    if (payload.method === "agent/approvalResolved" && typeof params.requestId === "string") {
      this.approvals.delete(params.requestId);
      this.projectApprovals();
      return;
    }
    // A stream can belong to another device. Only a matching receipt or
    // journal item establishes delivery of this particular submission.
  }
  private addApproval(payload: Record<string, any>): void {
    if (
      typeof payload.requestId !== "string" ||
      typeof payload.sessionId !== "string" ||
      typeof payload.request?.toolName !== "string"
    )
      return;
    // A republished request (the user kept a question open) replaces its deadline.
    this.approvals.set(payload.requestId, {
      requestId: payload.requestId,
      sessionId: payload.sessionId,
      request: payload.request,
      ...(typeof payload.expiresAt === "number" ? { expiresAt: payload.expiresAt } : {}),
    });
  }
  /** Approval-channel cards for the selected Session; history shows answered ones. */
  private projectApprovals(): void {
    const questions: AskUserMessage[] = [];
    let pendingApproval: PendingApproval | null = null;
    for (const approval of this.approvals.values()) {
      if (approval.sessionId !== this.value.remoteSessionId) continue;
      if (approval.request.toolName !== "__ask_user__") {
        pendingApproval ??= approval;
        continue;
      }
      const args = record(approval.request.args);
      const options: AskUserOption[] = Array.isArray(args.options)
        ? args.options
            .filter((o) => typeof o?.label === "string")
            .map((o) => ({
              label: o.label,
              description: typeof o.description === "string" ? o.description : "",
              ...(o.tone === "ok" || o.tone === "danger" || o.tone === "neutral"
                ? { tone: o.tone }
                : {}),
              ...(o.recommended === true ? { recommended: true } : {}),
            }))
        : [];
      questions.push({
        kind: "ask_user",
        id: `cloud-ask:${approval.requestId}`,
        requestId: approval.requestId,
        expiresAt: approval.expiresAt,
        keepWaitable: args.keepWaitable === true,
        skippable: args.skippable === true,
        engineSessionId: approval.sessionId,
        question:
          typeof args.question === "string" ? args.question : (approval.request.description ?? ""),
        header: typeof args.header === "string" ? args.header : undefined,
        options,
        multiSelect: args.multiSelect === true,
        optionsOnly: args.optionsOnly === true,
        asynchronous: args.asynchronous === true,
      });
    }
    this.publish({ questions, pendingApproval });
  }
  send = async (text: string): Promise<void> => {
    const connection = this.connection;
    if (
      !connection ||
      this.value.status !== "connected" ||
      this.value.busy ||
      this.value.loading ||
      this.value.uploading ||
      this.value.historyFailed ||
      (!text.trim() && !this.value.uploads.length)
    )
      return;
    if (this.value.remoteSessionId && this.webOnly.has(this.value.remoteSessionId)) {
      // Never take the draft for a Session this protocol cannot write.
      this.publish({ webOnly: true });
      return;
    }
    const id = this.ensureSession();
    const view = this.view();
    const clientMessageId = crypto.randomUUID();
    const submission: Submission = {
      text,
      uploads: this.value.uploads,
      clientMessageId,
      accepted: false,
      before:
        view?.incarnation && view.watermark !== undefined
          ? { incarnation: view.incarnation, watermark: view.watermark }
          : undefined,
    };
    this.submissions.set(id, submission);
    this.publish({
      pendingSubmission: { sessionId: id, clientMessageId, text, uploads: submission.uploads },
      draft: "",
      uploads: [],
      busy: true,
      uncertain: false,
      error: "",
    });
    this.remember();
    const params: Record<string, unknown> = {
      sessionId: id,
      task: text,
      clientMessageId,
      ...(this.value.model ? { model: this.value.model } : {}),
      ...(submission.uploads.length
        ? { uploadIds: submission.uploads.map((upload) => upload.id) }
        : {}),
    };
    try {
      await this.api.request({
        connectionId: connection.connectionId,
        method: "agent/run",
        params,
      });
      if (!this.current(connection) || this.submissions.get(id) !== submission) return;
      this.submissions.delete(id);
      if (this.value.pendingSubmission?.clientMessageId === clientMessageId)
        this.publish({ pendingSubmission: null });
      this.observeView();
      if (this.value.remoteSessionId === id) await this.refresh();
    } catch (cause) {
      if (this.submissions.get(id) !== submission) return;
      const failure = record(cause);
      // The Hub assigned this Session to its Session input protocol meanwhile
      // (for example a first Web input). The run was refused before dispatch.
      if (failure.kind === "response" && failure.code === -32601)
        this.markProtocol(id, "session-v2");
      // A lost acknowledgment can have executed remotely. Reconcile by clientMessageId, never replay.
      const certain =
        !submission.accepted && (failure.kind === "response" || failure.kind === "not-sent");
      submission.uncertain = !certain;
      if (certain) {
        this.submissions.delete(id);
        this.retainUnsent(id, submission);
      }
      if (!this.current(connection) || this.value.remoteSessionId !== id) {
        this.observeView();
        return;
      }
      this.publish({ error: errorText(cause), uncertain: !certain });
      if (certain) this.remember();
      else if (this.value.status === "connected") void this.refresh();
      this.observeView();
    }
  };
  stop = async (): Promise<void> => {
    const connection = this.connection;
    const id = this.value.remoteSessionId;
    if (!connection || !id || this.value.status !== "connected") return;
    try {
      // The Hub's status and turn items report the outcome; nothing is claimed locally.
      await this.api.request({
        connectionId: connection.connectionId,
        method: "agent/cancel",
        params: { sessionId: id },
      });
    } catch (cause) {
      if (this.current(connection) && this.value.remoteSessionId === id)
        this.publish({ error: errorText(cause) });
    }
  };
  /** Drop a model question's auto-resolve deadline; the host republishes it. */
  keepWaiting = async (requestId: string): Promise<void> => {
    const connection = this.connection;
    const approval = this.approvals.get(requestId);
    if (!connection || !approval || this.value.status !== "connected")
      throw new Error("Cloud question is no longer available on this connection");
    await this.api.request({
      connectionId: connection.connectionId,
      method: "agent/approvalKeepWaiting",
      params: { sessionId: approval.sessionId, requestId },
    });
  };
  approve = async (
    requestId: string,
    approved: boolean,
    answer?: string,
    reason?: string,
    /** Declined question: the history item records it; kept for the caller's signature. */
    _record?: string,
  ): Promise<void> => {
    const connection = this.connection;
    const approval = this.approvals.get(requestId);
    const selection = this.selectionGeneration;
    if (
      !connection ||
      !approval ||
      approval.sessionId !== this.value.remoteSessionId ||
      this.value.status !== "connected"
    )
      throw new Error("Cloud approval is no longer available on this connection");
    try {
      await this.api.request({
        connectionId: connection.connectionId,
        method: "agent/approve",
        params: {
          sessionId: approval.sessionId,
          requestId,
          decision: {
            approved,
            ...(answer !== undefined ? { answer } : {}),
            ...(reason ? { reason } : {}),
          },
        },
      });
      if (
        !this.current(connection) ||
        selection !== this.selectionGeneration ||
        approval.sessionId !== this.value.remoteSessionId
      )
        return;
      this.approvals.delete(requestId);
      this.projectApprovals();
    } catch (cause) {
      if (
        !this.current(connection) ||
        selection !== this.selectionGeneration ||
        approval.sessionId !== this.value.remoteSessionId
      )
        return;
      this.publish({ error: errorText(cause), approvalVersion: this.value.approvalVersion + 1 });
      throw cause;
    }
  };
  addFiles = async (files: File[]): Promise<void> => {
    const connection = this.connection;
    if (
      !connection ||
      this.value.status !== "connected" ||
      this.value.busy ||
      this.value.uploading ||
      this.value.loading ||
      this.value.webOnly
    )
      return;
    if (files.length + this.value.uploads.length > 16) {
      this.publish({ error: "A cloud message can contain at most 16 files" });
      return;
    }
    const id = this.ensureSession();
    const selection = this.selectionGeneration;
    this.publish({ uploading: true, error: "" });
    try {
      for (const file of files) {
        if (file.size > 20 * 1024 * 1024)
          throw new Error(`${file.name}: maximum upload size is 20 MiB`);
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!this.selected(connection, id, selection)) return;
        const upload = await this.api.upload({
          connectionId: connection.connectionId,
          sessionId: id,
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          bytes,
        });
        if (!this.selected(connection, id, selection)) return;
        this.publish({ uploads: [...this.value.uploads, upload] });
        this.remember();
      }
    } catch (cause) {
      if (this.selected(connection, id, selection)) this.publish({ error: errorText(cause) });
    } finally {
      if (this.selected(connection, id, selection)) this.publish({ uploading: false });
    }
  };
}
