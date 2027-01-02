import {
  inputNotSent,
  sessionApproval,
  decisionUnconfirmed,
  type Hello,
  type SessionClient,
  type SessionState,
} from "@cjhyy/code-shell-session-client";
import type { SessionInputKey, SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";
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
  /** The opened Session already shows that input among the shared client's own. */
  pendingInView: boolean;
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
  /** This Hub is too old for the session input protocol; the draft is kept. */
  inputUnavailable: boolean;
  model: string | null;
}
/** One message of this window until the Hub's receipt or history settles it. */
interface Submission {
  shown: CloudPendingSubmission;
  /** Set once the message can have left this window. */
  key?: SessionInputKey;
  sentOn?: Hello;
  /** The Hub answered the submit itself, so a missing receipt is final. */
  answered?: boolean;
  uncertain?: boolean;
  checking?: boolean;
  /** The Hub accepted it as this turn. */
  turnId?: string;
}
interface PendingApproval extends ApprovalRequestEnvelope {
  sessionId: string;
  /** Where the Hub records it, when it said so. */
  item?: { turnId: string; itemId: string };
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
  /** Answers without a reply. Each ends when the Hub offers the card again or drops it. */
  private unconfirmed = new Map<string, (offered: boolean) => void>();
  /** Sessions this window created that the Hub has not listed yet. */
  private created = new Set<string>();
  private remoteIds = new Map<string, string>();
  private reconnecting = false;
  /** Sessions the Hub refused to open on this client (for example -32010). */
  private refused = new Set<string>();
  /** The current socket's session-protocol hello failed. */
  private helloFailed = false;
  /** The Hub's own id of the bound project, read once per socket. */
  private project?: { hello: Hello; id: Promise<string> };
  private wasRunning?: string;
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
      pendingInView: false,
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
      inputUnavailable: false,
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

  private get inputUnavailable(): boolean {
    const capabilities = this.sessions.client.hello?.capabilities;
    return (
      this.value.status === "connected" &&
      !!capabilities &&
      !(capabilities.inputReceipts && capabilities.ordinaryInput)
    );
  }

  /** Derive busy, loading and delivery from the Hub's v3 items and status. */
  private observeView(): void {
    const id = this.value.remoteSessionId;
    const state = this.view();
    const connected = this.value.status === "connected";
    const { hello } = this.sessions.client;
    const sent = id ? this.submissions.get(id) : undefined;
    const isRunning = running(state);
    const ended = !!id && !!state && !isRunning && this.wasRunning === id;
    if (isRunning && id) this.wasRunning = id;
    else if (state || !id) this.wasRunning = undefined;
    if (id && sent && state) {
      // History naming the input, or the turn its receipt named, takes over from
      // here. So does the end of the accepted run, even if its history is late.
      if (
        (ended && sent.turnId) ||
        delivered(state, sent.shown.clientMessageId) ||
        (sent.turnId && state.turns.some((turn) => turn.turnId === sent.turnId))
      )
        this.submissions.delete(id);
    }
    const submission = id ? this.submissions.get(id) : undefined;
    const failed =
      connected &&
      (this.helloFailed ||
        (!!id && this.remote(id) && (this.refused.has(id) || state?.phase === "failed")));
    const loading =
      connected &&
      !failed &&
      (!hello ||
        (!!id && this.remote(id) && (!state || state.syncing || state.phase === "loading")));
    const settings = state?.session;
    this.publishChanged({
      viewing: !!state,
      pendingSubmission: submission?.shown ?? null,
      pendingInView:
        !!submission &&
        !!state?.optimistic.some(
          (input) => input.clientMessageId === submission.shown.clientMessageId,
        ),
      loading,
      historyFailed: failed,
      inputUnavailable: this.inputUnavailable,
      busy: !!submission || isRunning,
      uncertain: !!submission && !submission.turnId && (!!submission.uncertain || !connected),
      model:
        settings?.settings.model ??
        settings?.effective.model ??
        this.value.configuration?.defaults.text ??
        null,
    });
    // A run that ended can have settled a receipt that was still open.
    if (ended) void this.recover();
  }

  /** The Hub's answer about one message. Nothing here ever sends it again. */
  private settle(
    id: string,
    submission: Submission,
    receipt: SessionInputReceipt,
    recovered = false,
  ): void {
    if (this.submissions.get(id) !== submission || submission.turnId) return;
    if (receipt.status === "accepted") {
      submission.turnId = receipt.turnId;
      submission.uncertain = false;
      this.created.delete(id);
      // After a reconnect its turn may be long over and outside the loaded page:
      // the Session's own status says whether something still runs.
      if (recovered || this.value.remoteSessionId !== id) this.submissions.delete(id);
      if (this.value.remoteSessionId === id && !this.view()) this.openSelected();
      void this.refreshSessions();
    } else if (receipt.status === "rejected") {
      this.submissions.delete(id);
      this.retainUnsent(id, submission);
      if (this.value.remoteSessionId === id) this.publish({ error: receipt.message });
    } else if (
      receipt.status === "missing" &&
      (submission.answered || this.sessions.client.hello !== submission.sentOn)
    ) {
      // The socket it was written to is gone and the Hub has no record of it:
      // hand the text back. Only the person decides whether to send it again.
      this.sessions.client.withdrawInput(receipt);
      this.submissions.delete(id);
      this.retainUnsent(id, submission);
    } else submission.uncertain = true;
    this.observeView();
  }

  /** Ask the Hub what became of every message without a known outcome. */
  private async recover(): Promise<void> {
    const { client } = this.sessions;
    const { hello } = client;
    if (!hello || this.value.status !== "connected") return;
    await Promise.all(
      [...this.submissions].map(async ([id, submission]) => {
        if (!submission.key || !submission.uncertain || submission.turnId || submission.checking)
          return;
        submission.checking = true;
        try {
          const receipt = await client.getInputReceipt(submission.key);
          if (client.hello === hello) this.settle(id, submission, receipt, true);
        } catch {
          // Still unknown: the next connection, reload or finished run asks again.
        } finally {
          submission.checking = false;
        }
      }),
    );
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
  /** The Session's own setting; a new conversation starts with the Hub's default. */
  setModel = async (model: string): Promise<void> => {
    const { client } = this.sessions;
    const { hello } = client;
    const session = this.view()?.session;
    if (!hello || !session || this.value.status !== "connected") return;
    try {
      await client.updateSettings({
        hostId: hello.hostId,
        sessionId: session.sessionId,
        operationId: crypto.randomUUID(),
        model,
        effort: null,
        ...(hello.sessionVersion >= 4 && { expectedModel: session.settings.model ?? null }),
      });
    } catch (cause) {
      if (this.value.remoteSessionId === session.sessionId)
        this.publish({ error: errorText(cause) });
    }
    this.observeView();
  };
  removeUpload = (id: string): void => {
    this.publish({ uploads: this.value.uploads.filter((upload) => upload.id !== id) });
    this.remember();
  };

  /** Preserve a rejected request under its own Session, even when it is offscreen. */
  private retainUnsent(id: string, { shown }: Submission): void {
    const { clientMessageId, text, uploads } = shown;
    const memory = this.memories.get(id) ?? { draft: "", uploads: [] };
    if (!memory.draft && !memory.uploads.length) {
      this.memories.set(id, { draft: text, uploads });
    } else {
      const failed = this.failedSubmissions.get(id) ?? [];
      if (!failed.some((entry) => entry.clientMessageId === clientMessageId))
        this.failedSubmissions.set(id, [...failed, { clientMessageId, text, uploads }]);
    }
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
        this.lost();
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
      this.lost();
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
  /** The socket closed: what it was still carrying has an unknown outcome. */
  private lost(): void {
    for (const submission of this.submissions.values())
      if (submission.key && !submission.turnId) submission.uncertain = true;
    this.sessions.lost();
  }
  /** Negotiate the session protocol on this socket, then show the selected Session. */
  private bindSessions(connection: CloudConnection, link: number): void {
    const hello = this.sessions.bind(connection.connectionId, link);
    if (!hello) return;
    this.helloFailed = false;
    void hello.then(
      () => {
        if (!this.current(connection)) return;
        this.openSelected();
        void this.recover();
      },
      (cause) => {
        if (!this.current(connection) || this.sessions.client.hello !== undefined) return;
        this.helloFailed = true;
        this.publish({ error: errorText(cause) });
        this.observeView();
      },
    );
  }
  private openSelected(): void {
    const id = this.value.remoteSessionId;
    const client = this.sessions.client;
    if (!id || !client.hello || !this.remote(id) || this.refused.has(id)) return this.observeView();
    void client.open(id).catch((cause) => {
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
    this.lost();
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
    // The handshake belongs to the socket; only a new one can repeat it.
    if (this.helloFailed && this.value.status === "connected") return this.reconnect();
    await this.refreshSessions();
    const view = this.view() && this.sessions.client.current;
    if (view) await view.refresh().catch(() => undefined);
    else this.openSelected();
    await this.recover();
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
  selectSession = (uiId: string): void => {
    const id = this.remoteIds.get(uiId);
    if (!id || id === this.value.remoteSessionId) return;
    this.remember();
    const memory = this.memories.get(id);
    this.selectionGeneration++;
    this.publish({
      activeSessionId: uiId,
      remoteSessionId: id,
      draft: memory?.draft ?? "",
      uploads: memory?.uploads ?? [],
      failedSubmissions: this.failedSubmissions.get(id) ?? [],
      uploading: false,
      pendingApproval: null,
      historyFailed: false,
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
      questions: [],
      draft: draft?.draft ?? "",
      uploads: draft?.uploads ?? [],
      failedSubmissions: [],
      uploading: false,
      pendingApproval: null,
      error: "",
    });
    this.remember();
    this.observeView();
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
          if (!this.current(connection)) return;
          this.publish({ configuration });
          this.observeView();
        })
        .catch((cause) => {
          if (this.current(connection)) this.publish({ error: errorText(cause) });
        });
      return;
    }
    if (payload.method === "serve/approvalSnapshot") {
      this.approvals.clear();
      for (const value of Array.isArray(params.approvals) ? params.approvals : [])
        this.addApproval(record(value));
      for (const [requestId, settle] of this.unconfirmed)
        if (this.approvals.has(requestId)) settle(true);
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
      ...(typeof payload.item?.turnId === "string" && typeof payload.item.itemId === "string"
        ? { item: { turnId: payload.item.turnId, itemId: payload.item.itemId } }
        : {}),
    });
  }
  /** Whether the Hub offers this request again. Its answer is never sent twice. */
  private async offeredAgain(approval: PendingApproval): Promise<boolean> {
    const { requestId, item } = approval;
    const settled = new Promise<boolean>((resolve) => this.unconfirmed.set(requestId, resolve));
    try {
      // A failed read leaves it to the Hub's next notice or list.
      const { state } = await this.sessions.client
        .decision(approval.sessionId, { requestId, item })
        .catch(() => ({ state: "unknown" as const }));
      if (state === "waiting") return true;
      if (state === "resolved") return false;
      return await settled;
    } finally {
      this.unconfirmed.delete(requestId);
    }
  }
  /** Approval-channel cards for the selected Session; history shows answered ones. */
  private projectApprovals(): void {
    for (const [requestId, settle] of this.unconfirmed)
      if (!this.approvals.has(requestId)) settle(false);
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
  /** The Hub's id of the bound project. A binding names exactly one. */
  private projectId(hello: Hello): Promise<string> {
    if (this.project?.hello !== hello) {
      const id = this.sessions.client.projects().then((projects) => {
        if (projects.length !== 1) throw new Error("无法确定云端项目，请重新连接后重试。");
        return projects[0]!.projectId;
      });
      this.project = { hello, id };
      // A failed read is not remembered; the next send asks again.
      id.catch(() => {
        if (this.project?.id === id) this.project = undefined;
      });
    }
    return this.project!.id;
  }
  send = async (text: string): Promise<void> => {
    const { client } = this.sessions;
    const { hello } = client;
    if (
      !this.connection ||
      !hello ||
      this.value.status !== "connected" ||
      this.value.busy ||
      this.value.loading ||
      this.value.uploading ||
      this.value.historyFailed ||
      this.value.inputUnavailable ||
      (!text.trim() && !this.value.uploads.length)
    )
      return;
    const id = this.ensureSession();
    const inputId = crypto.randomUUID();
    const { uploads } = this.value;
    const submission: Submission = {
      shown: { sessionId: id, clientMessageId: inputId, text, uploads },
    };
    this.submissions.set(id, submission);
    this.publish({ draft: "", uploads: [], error: "" });
    this.remember();
    this.observeView();
    try {
      const projectId = await this.projectId(hello);
      if (client.hello !== hello) throw new Error("云端连接已改变，消息没有发送。");
      submission.key = {
        hostId: hello.hostId,
        projectId,
        sessionId: id,
        inputId,
        operationId: crypto.randomUUID(),
      };
      submission.sentOn = hello;
      const { receipt } = await client.submitInput({
        ...submission.key,
        channel: "work",
        input: {
          task: text,
          displayText: text,
          ...(uploads.length && { uploadIds: uploads.map((upload) => upload.id) }),
        },
      });
      this.settle(id, submission, receipt);
    } catch (cause) {
      if (this.submissions.get(id) !== submission || submission.turnId) return;
      // Once it may have left, only the Hub's proof or its receipt says otherwise.
      if (!submission.key || inputNotSent(cause)) {
        this.submissions.delete(id);
        this.retainUnsent(id, submission);
      } else {
        submission.uncertain = true;
        submission.answered = record(cause).kind === "response";
        void this.recover();
      }
      if (this.value.remoteSessionId === id) this.publish({ error: errorText(cause) });
      this.observeView();
    }
  };
  /** Stop the turn on screen. The Hub's status and turn items report the outcome. */
  stop = async (): Promise<void> => {
    const connection = this.connection;
    const id = this.value.remoteSessionId;
    if (!connection || !id || this.value.status !== "connected") return;
    let error = "";
    try {
      const outcome = await this.sessions.client.stopTurn(id, this.submissions.get(id)?.turnId);
      if (outcome === "stale") error = "当前轮次已变化，请核对后再停止。";
      else if (outcome !== "stopped") error = "未能确认停止，请重新加载会话后查看。";
    } catch (cause) {
      error = errorText(cause);
    }
    if (error && this.current(connection) && this.value.remoteSessionId === id)
      this.publish({ error });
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
      params: sessionApproval(approval, "keepWaiting").worker(),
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
      try {
        await this.api.request({
          connectionId: connection.connectionId,
          method: "agent/approve",
          params: sessionApproval(approval, { approved, answer, reason }).worker(),
        });
      } catch (cause) {
        if (
          !decisionUnconfirmed(cause) ||
          !this.current(connection) ||
          selection !== this.selectionGeneration
        )
          throw cause;
        this.publish({ error: errorText(cause) });
        if (await this.offeredAgain(approval)) throw cause;
        if (this.current(connection) && selection === this.selectionGeneration)
          this.publish({ error: "" });
      }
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
      this.value.inputUnavailable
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
