import type {
  SessionDirectoryEntry,
  SessionInput,
  SessionInputKey,
  SessionInputReceipt,
} from "@cjhyy/code-shell-core/session-v2";
import {
  SessionClient,
  sessionStopTarget,
  watchQuickChat,
  type QuickChatView,
  type DirectoryView,
  type SessionView,
} from "../../src/session/client.js";
import type { ProtocolClient } from "../protocol.js";
import { HubSessionTransport, hubAccessRefused } from "./transport.js";
import type { HubOptimisticInput, HubSessionFeed } from "./types.js";

/**
 * `upgrade`: this Hub cannot serve Session v3 (no handshake, or another
 * version). There is no older read to fall back to.
 */
export type HubLinkPhase = "offline" | "connecting" | "ready" | "upgrade" | "failed";

/** Why a selected Session shows no history; `denied` is the Hub's explicit refusal. */
export type HubSelectionPhase = "loading" | "open" | "denied" | "failed";

type Selected = { sessionId: string; phase: HubSelectionPhase; error?: string };
const clock = {
  schedule(ms: number, callback: () => void) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const upgradeCodes = new Set([-32601, -32020]);

/**
 * The Hub workbench's single Session reader: the shared v3 client on the
 * current WebSocket. Each new connection negotiates again and the client
 * reconciles open Sessions from their watermark; the directory and the
 * selection follow the newest `projects/list` of that connection.
 */
export class HubSessionLink {
  readonly client = new SessionClient({ profile: "hub", clock });
  phase: HubLinkPhase = "offline";
  error?: string;
  projects: string[] = [];
  private transport?: HubSessionTransport;
  private directory?: DirectoryView;
  private catalog?: Promise<void>;
  private selected?: Selected;
  private opening?: { sessionId: string; run: Promise<boolean>; token: object };
  private older?: { sessionId: string; loading: boolean; error?: string };
  private listeners = new Set<() => void>();
  private stop: () => void;

  constructor() {
    this.stop = this.client.observe(() => this.changed());
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  private changed() {
    for (const listener of [...this.listeners]) listener();
  }

  get hostId() {
    return this.phase === "ready" ? this.client.hello?.hostId : undefined;
  }
  /** The connection generation this link is ready on, if any. */
  get readyOn() {
    return this.phase === "ready" && this.transport?.current
      ? this.transport.generation
      : undefined;
  }

  /** Bind an opened connection. Resolves once the client restored its views. */
  async connect(protocol: ProtocolClient, access: string): Promise<void> {
    const transport = new HubSessionTransport(protocol, protocol.connectionGeneration);
    if (this.transport?.generation === transport.generation && this.phase !== "offline") return;
    this.transport = transport;
    this.catalog = undefined;
    this.phase = "connecting";
    this.error = undefined;
    this.changed();
    try {
      await this.client.connect(transport, access);
      if (this.transport !== transport) return;
      this.phase = "ready";
    } catch (cause) {
      if (this.transport !== transport) return;
      const code = (cause as { code?: unknown })?.code;
      if (this.client.hello) {
        // The handshake held; a restored view failed and reports in its own state.
        this.phase = "ready";
        this.error = message(cause);
      } else {
        this.phase =
          (typeof code === "number" && upgradeCodes.has(code)) ||
          message(cause) === "Session v3 required"
            ? "upgrade"
            : "failed";
        this.error = message(cause);
      }
    }
    this.changed();
  }

  /** The connection ended: views keep their cached state until the next one. */
  disconnect() {
    // Idempotent: a page that tears its socket down twice notifies once.
    if (!this.transport && this.phase === "offline") return;
    this.transport = undefined;
    this.catalog = undefined;
    this.opening = undefined;
    this.client.disconnect();
    this.phase = "offline";
    this.changed();
  }

  /** Sign-out or another identity: nothing cached belongs to the next one. */
  revoke() {
    this.disconnect();
    this.client.unbind();
    this.directory = undefined;
    this.projects = [];
    this.selected = undefined;
    this.older = undefined;
    this.changed();
  }

  dispose() {
    this.stop();
    this.client.dispose();
    this.listeners.clear();
  }

  /** Rows of the authorized projects, newest activity first. */
  rows(): SessionDirectoryEntry[] {
    const directory = this.directory;
    if (!directory) return [];
    return this.projects
      .flatMap((id) => directory.rows(id))
      .filter((row) => !this.client.isRevoked(row.sessionId))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  /** Read the authorized projects of this connection, then their directory. */
  refreshCatalog(): Promise<void> {
    if (this.phase !== "ready") return Promise.resolve();
    const transport = this.transport;
    const run = (this.catalog ??= (async () => {
      const projects = (await this.client.projects()).map((p) => p.projectId);
      if (this.transport !== transport) return;
      this.client.retainProjects(projects);
      const same =
        projects.length === this.projects.length &&
        projects.every((id) => this.projects.includes(id));
      this.projects = projects;
      if (!projects.length) {
        this.directory?.close();
        this.directory = undefined;
      } else if (same && this.directory && !this.directory.error) await this.directory.refresh();
      else {
        const directory = await this.client.directory(projects);
        if (this.transport !== transport) return directory.close();
        if (this.directory !== directory) this.directory?.close();
        this.directory = directory;
      }
      this.changed();
    })().finally(() => {
      if (this.catalog === run) this.catalog = undefined;
    }));
    return run;
  }

  /** The project a new input to this Session belongs to, on this connection. */
  projectOf(sessionId: string): string | undefined {
    const listed = this.rows().find((row) => row.sessionId === sessionId)?.projectId;
    if (listed) return listed;
    const opened = this.client.current?.state.session;
    if (opened?.sessionId === sessionId) return opened.projectId;
    return this.projects.length === 1 ? this.projects[0] : undefined;
  }

  /** Show a Session that is not a draft of this page. `true` once its history is read. */
  open(sessionId: string): Promise<boolean> {
    if (this.opening?.sessionId === sessionId) return this.opening.run;
    const transport = this.transport;
    if (this.phase !== "ready" || !transport?.current) {
      this.selected = { sessionId, phase: "failed", error: this.unavailable() };
      this.changed();
      return Promise.resolve(false);
    }
    // Re-reading the shown Session keeps its items on screen until the reply.
    const shown = this.selected?.sessionId === sessionId && this.selected.phase === "open";
    const selected: Selected = shown ? this.selected! : { sessionId, phase: "loading" };
    if (!shown) {
      this.selected = selected;
      this.older = undefined;
      this.changed();
    }
    const token = {};
    const run: Promise<boolean> = (async () => {
      try {
        const view = await this.client.open(sessionId);
        if (this.selected !== selected || this.transport !== transport) return false;
        const state = view.state;
        selected.phase = state.phase === "failed" ? "failed" : "open";
        if (state.phase === "failed") selected.error = message(state.error);
        return state.phase !== "failed";
      } catch (cause) {
        if (this.selected !== selected || this.transport !== transport) return false;
        selected.phase =
          hubAccessRefused(cause) || this.client.isRevoked(sessionId) ? "denied" : "failed";
        selected.error = message(cause);
        return false;
      } finally {
        if (this.opening?.token === token) this.opening = undefined;
        this.changed();
      }
    })();
    this.opening = { sessionId, run, token };
    return run;
  }

  /** The Hub refused this Session on this binding (-32010); it is never a draft. */
  refused(sessionId: string): boolean {
    return this.client.isRevoked(sessionId);
  }

  /** How the Hub answered the last read of this Session, if it is the selected one. */
  selection(sessionId: string): HubSelectionPhase | undefined {
    return this.selected?.sessionId === sessionId ? this.selected.phase : undefined;
  }

  /** Show a draft of this page, which the Hub has not taken yet: nothing is read. */
  draft(sessionId: string) {
    const current = this.client.current;
    if (current && this.selected?.sessionId !== sessionId) {
      const id = current.state.session?.sessionId;
      if (id) this.client.close(id);
    }
    this.selected = undefined;
    this.opening = undefined;
    this.older = undefined;
    this.changed();
  }

  private unavailable() {
    return this.phase === "upgrade"
      ? "当前 Hub 不支持会话记录读取，请升级 Hub。"
      : this.phase === "failed"
        ? `无法连接会话服务：${this.error ?? ""}`
        : "连接已断开，重新连接后会自动加载。";
  }

  /** Submit one native input. The receipt decides; a lost reply stays `unknown`. */
  async submit(key: SessionInputKey, input: SessionInput["input"]) {
    return this.client.submitInput({ ...key, channel: "work", input });
  }
  async cancel(sessionId: string) {
    const view = this.client.current;
    const target = sessionStopTarget(sessionId, this.client.selectedSessionId, view?.state.turns.at(-1));
    if (!target) {
      if (view && this.client.selectedSessionId === sessionId) void view.refresh().catch(() => {});
      throw Error("当前轮次已变化，请刷新会话后重试。");
    }
    const answer = await this.client.control(sessionId, {
      kind: "stop", expectedRunId: target.expectedRunId,
    });
    const result = answer.kind === "completed" && answer.value as { ok?: boolean; stopped?: boolean } | null;
    if (!result || result.ok !== true || result.stopped !== true)
      throw Error("未能确认停止，请刷新会话后重试。");
  }
  async receipt(key: SessionInputKey): Promise<SessionInputReceipt> {
    return this.client.getInputReceipt(key);
  }

  async openQuickChat(sessionId: string, current: () => boolean) {
    const selected = () =>
      current() &&
      this.selection(sessionId) === "open" &&
      this.client.current?.state.session?.sessionId === sessionId;
    const projectId = this.client.current?.state.session?.projectId;
    if (!projectId || this.readyOn === undefined || !selected()) return;
    return watchQuickChat(this.client, { projectId, sessionId }, selected);
  }

  quickFeed(chat: QuickChatView) {
    if (
      this.phase !== "ready" ||
      !chat.handle.connected() ||
      chat.client !== this.client ||
      chat.view.state.session?.sessionId !== chat.sessionId
    )
      return;
    return this.viewFeed(chat.sessionId, chat.view, []);
  }

  /** The v3 feed of the shown Session, or local inputs of a draft not taken yet. */
  feed(sessionId: string, local: readonly HubOptimisticInput[]): HubSessionFeed | undefined {
    const hostId = this.client.hello?.hostId ?? "";
    const selected = this.selected?.sessionId === sessionId ? this.selected : undefined;
    const view = selected?.phase === "open" ? this.client.current : undefined;
    const state = view?.state.session?.sessionId === sessionId ? view.state : undefined;
    if (!selected || !view || !state) {
      const phase = !selected ? "empty" : selected.phase === "loading" ? "loading" : "failed";
      return {
        hostId,
        sessionId,
        generation: selected ? `${selected.phase}` : "draft",
        phase,
        ...(phase === "failed" && {
          error: selected?.error ?? this.unavailable(),
          ...(selected?.phase !== "denied" && { retry: () => void this.open(sessionId) }),
        }),
        turns: [],
        items: [],
        optimistic: local,
      };
    }
    return this.viewFeed(sessionId, view, local);
  }

  private viewFeed(
    sessionId: string,
    view: SessionView,
    local: readonly HubOptimisticInput[],
  ): HubSessionFeed {
    const { state } = view;
    const hostId = this.client.hello?.hostId ?? "";
    const seen = new Set(
      state.visibleItems.flatMap((i) => (i.type === "userMessage" ? [i.clientMessageId] : [])),
    );
    // The shared entry decides the status; this page still knows the file names.
    const names = new Map(local.map((i) => [i.clientMessageId, i.attachmentNames]));
    const shared = state.optimistic.map((input): HubOptimisticInput => {
      const attachmentNames = names.get(input.clientMessageId);
      return {
        clientMessageId: input.clientMessageId,
        text: String(input.input.displayText ?? input.input.task ?? input.input.text ?? ""),
        ...(attachmentNames && { attachmentNames }),
        status: input.status,
      };
    });
    const ids = new Set(shared.map((input) => input.clientMessageId));
    const older = this.older?.sessionId === sessionId ? this.older : undefined;
    return {
      hostId,
      sessionId,
      generation: state.incarnation ?? "open",
      phase: state.phase,
      ...(state.phase === "failed" && {
        error: message(state.error),
        retry: () => void view.refresh().catch(() => {}),
      }),
      turns: state.turns,
      items: state.visibleItems.filter((item) => !item.parentItemId),
      listChildren: (parentItemId, cursor) =>
        view.listItems({ parentItemId, cursor, deferOutput: true }),
      optimistic: [
        ...shared,
        ...local.filter((i) => !ids.has(i.clientMessageId) && !seen.has(i.clientMessageId)),
      ],
      hasOlder: state.hasOlder,
      loadLatest: state.hasNewer ? () => view.latest() : undefined,
      loadingOlder: older?.loading,
      olderError: older?.error,
      loadOlder: () => this.loadOlder(sessionId, view),
      expandTurn: async (turnId) => void (await view.expand(turnId)),
      readItems: async (request) => {
        const { data, missing } = await view.readItems(request);
        return { data, missing };
      },
      readRange: (turnId, itemId, range) => view.readRange(turnId, itemId, range),
    };
  }

  private async loadOlder(sessionId: string, view: SessionView) {
    const older: { sessionId: string; loading: boolean; error?: string } = {
      sessionId,
      loading: true,
    };
    this.older = older;
    this.changed();
    try {
      return await view.older();
    } catch (cause) {
      if (this.older === older) older.error = "无法加载较早的运行记录。";
      throw cause;
    } finally {
      if (this.older === older) older.loading = false;
      this.changed();
    }
  }
}
