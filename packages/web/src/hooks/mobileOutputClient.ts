import type { BrowserActivityPage } from "../lib/browser-activity.js";
import type {
  MobileClientEvent,
  MobileServerEvent,
  MobileHistoryDetail,
  MobileHistoryView,
  MobileHistoryItem,
} from "@cjhyy/code-shell-core";
import {
  recoverMobileOutput,
  recoverMobileOutputSuffix,
  MobileHistoryViewChanged,
  MobilePendingInput,
  MobileOutputCatchupPending,
  MobileAwaitingJournal,
  type MobileLegacyBaseOptions,
  type MobileRecoveryProgress,
} from "../lib/mobileOutputRecovery.js";
import type { OutputJournalOptions } from "@cjhyy/code-shell-core/internal";
import { compareOutputCursors } from "../lib/outputJournalRecovery.js";
import {
  validateMobileHistoryView,
  mobileHistoryRefs,
  readMobileHistoryDetail,
} from "../lib/mobileHistoryView.js";
import { MobileHistoryReadQueue, HistoryReadBusyError } from "./mobileHistoryReadQueue.js";

type Page = Extract<MobileServerEvent, { type: "session.outputJournal" }>;
type BasePage = Extract<MobileServerEvent, { type: "session.legacyBase" }>;
type ViewPage = Extract<MobileServerEvent, { type: "session.historyView" }>;
type DetailPage = Extract<MobileServerEvent, { type: "session.historyDetail" }>;
type RecoveryReply =
  | Page
  | BasePage
  | ViewPage
  | DetailPage
  | Extract<MobileServerEvent, { type: "session.browserActivity" }>;
type Result = NonNullable<Awaited<ReturnType<typeof recoverMobileOutput>>> & {
  view?: MobileHistoryView;
  verifiedInputIds?: string[];
};
type RequestOptions = {
  "session.outputJournal": OutputJournalOptions & { frozenSnapshot?: true };
  "session.legacyBase": MobileLegacyBaseOptions;
  "session.historyView": { before?: string };
  "session.historyDetail": { ref: string; cursor?: string };
  "session.browserActivity": { ids: string[] };
};
interface Selection {
  id: string;
  sessionId: string;
  revision: number;
  auth: number;
  recovering: boolean;
  failed: boolean;
  started?: boolean;
  journalRequired?: boolean;
  awaitingJournal?: boolean;
  latest?: string;
  applied?: string;
  pendingInputIds?: Set<string>;
  pendingInputBytes?: number;
  legacyEvents?: Record<string, unknown>[];
  readyTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  capacityTimer?: ReturnType<typeof setTimeout>;
  capacityPending?: boolean;
  /** A live delta was withheld while recovering; its text is only in the journal. */
  withheldLive?: boolean;
  capacityCursor?: string;
  chat?: Result["chat"];
  snapshot?: Result["snapshot"];
  historyReads?: number;
  suffixRequested?: boolean;
  view?: {
    page: MobileHistoryView;
    refs: Set<string>;
    itemIds: Set<string>;
    deferredTools: Set<string>;
  };
  retry?: { timer: ReturnType<typeof setTimeout>; reject: (error: Error) => void };
  waiter?: {
    id: string;
    type: RecoveryReply["type"];
    resolve: (page: RecoveryReply) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
}

/** One bounded recovery request per selected conversation, tied to this authenticated socket. */
export class MobileOutputClient {
  private enabled = false;
  private basePages = false;
  private densePages = false;
  private browserActivity = false;
  private historyViews = false;
  private readonly historyReads = new MobileHistoryReadQueue();
  private auth = 0;
  private sequence = 0;
  private selection?: Selection;
  private legacyHostSelection?: Selection;
  private lastResync?: { sessionId: string; revision: number; auth: number; at: number };
  constructor(
    private readonly deps: {
      send: (event: MobileClientEvent) => boolean;
      current: () => { sessionId?: string; roomId?: string; revision: number };
      commit: (sessionId: string, result: Result) => void;
      legacy: (sessionId: string, events?: Record<string, unknown>[]) => void;
      failed: (sessionId: string) => void;
      awaitingJournal?: (sessionId: string) => void;
      progress?: (sessionId: string, progress: MobileRecoveryProgress | undefined) => void;
      historyWindow?: (
        sessionId: string,
        window: { id: string; hasEarlier: boolean } | undefined,
      ) => void;
      prependHistory?: (sessionId: string, items: MobileHistoryItem[]) => void;
    },
  ) {}

  cancel(notify = true): void {
    const old = this.selection;
    const legacyHostSelection = this.legacyHostSelection;
    this.selection = undefined;
    this.historyReads.reset();
    this.legacyHostSelection = undefined;
    this.lastResync = undefined;
    if (old?.readyTimer) clearTimeout(old.readyTimer);
    if (old?.deadlineTimer) clearTimeout(old.deadlineTimer);
    if (old) this.deps.progress?.(old.sessionId, undefined);
    if (old) this.deps.historyWindow?.(old.sessionId, undefined);
    if (old?.capacityTimer) clearTimeout(old.capacityTimer);
    if (old) this.clearPending(old, "Recovery cancelled");
    if (notify && (old || legacyHostSelection)) this.deps.send({ type: "session.recovery.cancel" });
  }

  private clearPending(selection: Selection, message: string): void {
    if (selection.waiter) {
      const waiter = selection.waiter;
      selection.waiter = undefined;
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    if (selection.retry) {
      const retry = selection.retry;
      selection.retry = undefined;
      clearTimeout(retry.timer);
      retry.reject(new Error(message));
    }
  }

  begin(sessionId: string): boolean {
    if (!this.enabled) return false;
    // The select replaces the Host read. A separate cancel on the same chat
    // would also revoke its fresh command grant before the first turn is saved.
    const previous = this.selection ?? this.legacyHostSelection;
    this.cancel(previous?.sessionId !== sessionId);
    const selection: Selection = {
      id: `recovery-${this.auth}-${++this.sequence}`,
      sessionId,
      revision: this.deps.current().revision,
      auth: this.auth,
      recovering: true,
      failed: false,
    };
    this.selection = selection;
    this.lastResync = { sessionId, revision: selection.revision, auth: this.auth, at: Date.now() };
    selection.readyTimer = setTimeout(() => this.fail(selection), 10_000);
    if (!this.deps.send({ type: "session.select", sessionId, recoveryId: selection.id }))
      this.fail(selection);
    return true;
  }

  /** Foreground events often arrive together; join an in-flight read instead of retiring it. */
  resync(sessionId: string): "started" | "unchanged" | false {
    if (!this.enabled) return false;
    const selection = this.selection;
    if (
      selection?.sessionId === sessionId &&
      this.current(selection) &&
      !selection.failed &&
      (selection.recovering || selection.capacityPending)
    )
      return "unchanged";
    const recent = this.lastResync;
    if (
      recent?.sessionId === sessionId &&
      recent.revision === this.deps.current().revision &&
      recent.auth === this.auth &&
      Date.now() - recent.at < 500
    )
      return "unchanged";
    if (
      selection?.view &&
      selection.sessionId === sessionId &&
      this.current(selection) &&
      !selection.failed
    ) {
      this.scheduleSuffix(selection);
      return "started";
    }
    return this.begin(sessionId) ? "started" : false;
  }

  pending(sessionId: string): boolean {
    const selection = this.selection;
    return Boolean(
      selection?.sessionId === sessionId &&
      this.current(selection) &&
      !selection.failed &&
      (selection.recovering || selection.capacityPending),
    );
  }

  private current(selection: Selection): boolean {
    const current = this.deps.current();
    return (
      (this.selection === selection || this.legacyHostSelection === selection) &&
      selection.auth === this.auth &&
      current.sessionId === selection.sessionId &&
      !current.roomId &&
      current.revision === selection.revision
    );
  }
  owns(sessionId: string): boolean {
    return this.selection?.sessionId === sessionId;
  }
  rejectUnsequenced(sessionId: string): boolean {
    const selection = this.selection;
    if (!selection || selection.sessionId !== sessionId) return false;
    this.fail(selection);
    return true;
  }
  private fail(selection: Selection): void {
    if (!this.current(selection) || selection.failed) return;
    if (selection.readyTimer) clearTimeout(selection.readyTimer);
    if (selection.deadlineTimer) clearTimeout(selection.deadlineTimer);
    selection.deadlineTimer = undefined;
    this.deps.progress?.(selection.sessionId, undefined);
    if (selection.capacityTimer) clearTimeout(selection.capacityTimer);
    selection.capacityTimer = undefined;
    selection.capacityPending = false;
    selection.readyTimer = undefined;
    selection.recovering = false;
    selection.failed = true;
    this.historyReads.reset();
    selection.view = undefined;
    this.deps.historyWindow?.(selection.sessionId, undefined);
    this.clearPending(selection, "Recovery failed");
    this.deps.failed(selection.sessionId);
  }

  observe(event: MobileServerEvent): boolean {
    if (event.type === "auth.ok" || event.type === "pair.ok") {
      this.cancel(false);
      this.auth++;
      this.enabled = event.capabilities?.outputJournal === 1;
      this.basePages = this.enabled && event.capabilities?.legacyBasePages === 1;
      this.densePages = this.enabled && event.capabilities?.outputJournalPageFrames === 2048;
      this.historyViews = this.enabled && event.capabilities?.historyView === 1;
      this.browserActivity = this.historyViews && event.capabilities?.browserActivity === 1;
      return false;
    }
    if (
      event.type !== "session.recovery.ready" &&
      event.type !== "session.outputJournal" &&
      event.type !== "session.legacyBase" &&
      event.type !== "session.historyView" &&
      event.type !== "session.historyDetail" &&
      event.type !== "session.browserActivity"
    )
      return false;
    const selection = this.selection ?? this.legacyHostSelection;
    if (
      !selection ||
      !this.current(selection) ||
      event.sessionId !== selection.sessionId ||
      event.recoveryId !== selection.id
    )
      return true;
    if (event.type === "session.recovery.ready") {
      // A later Main revocation also invalidates an already joined live stream.
      if (!event.ok) {
        this.fail(selection);
        return true;
      }
      if (selection === this.legacyHostSelection) return true;
      if (selection.started || selection.failed) return true;
      selection.started = true;
      selection.journalRequired = event.journalRequired === true;
      if (selection.readyTimer) clearTimeout(selection.readyTimer);
      selection.readyTimer = undefined;
      if (!event.ok) this.fail(selection);
      else void this.recover(selection);
    } else if (selection.waiter?.id === event.requestId && selection.waiter.type === event.type) {
      const waiter = selection.waiter;
      selection.waiter = undefined;
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    }
    return true;
  }

  private request<T extends RecoveryReply["type"]>(
    selection: Selection,
    type: T,
    options: RequestOptions[T],
  ): Promise<Extract<RecoveryReply, { type: T }>> {
    return new Promise((resolve, reject) => {
      if (!this.current(selection) || selection.failed || selection.waiter || selection.retry)
        return reject(new Error("Recovery cancelled"));
      const id = `page-${this.auth}-${++this.sequence}`;
      const timer = setTimeout(() => {
        selection.waiter = undefined;
        reject(new Error("Recovery timed out"));
      }, 10_000);
      selection.waiter = {
        id,
        type,
        timer,
        reject,
        resolve: (page) => resolve(page as Extract<RecoveryReply, { type: T }>),
      };
      try {
        if (
          !this.deps.send({
            ...options,
            // Only request the expanded bound after this authenticated Host
            // advertises it; older peers receive their original request shape.
            ...(type === "session.outputJournal" && this.densePages ? { maxFrames: 2048 } : {}),
            type,
            sessionId: selection.sessionId,
            recoveryId: selection.id,
            requestId: id,
          } as MobileClientEvent)
        )
          throw new Error("Recovery disconnected");
      } catch (error) {
        clearTimeout(timer);
        selection.waiter = undefined;
        reject(error);
      }
    });
  }

  private backoff(selection: Selection, delay: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.current(selection) || selection.failed)
        return reject(new Error("Recovery cancelled"));
      const timer = setTimeout(() => {
        selection.retry = undefined;
        resolve();
      }, delay);
      selection.retry = { timer, reject };
    });
  }

  private async readJournal(
    selection: Selection,
    options: OutputJournalOptions & { frozenSnapshot?: true },
  ): Promise<Page> {
    for (let retries = 0; ; retries++) {
      const reply = await this.request(selection, "session.outputJournal", options);
      if (reply.busy !== true) return reply;
      if (
        Object.keys(reply).some(
          (key) => !["type", "sessionId", "recoveryId", "requestId", "page", "busy"].includes(key),
        ) ||
        reply.page.version !== 1 ||
        reply.page.status !== "incomplete" ||
        reply.page.complete !== false ||
        !Array.isArray(reply.page.frames) ||
        reply.page.frames.length !== 0 ||
        Object.keys(reply.page).some(
          (key) => !["version", "status", "frames", "complete"].includes(key),
        )
      )
        throw new Error("Invalid busy recovery reply");
      if (retries >= 8) throw new Error("Recovery reader remained busy");
      await this.backoff(selection, Math.min(50 * 2 ** retries, 1000));
    }
  }

  private async readBase(
    selection: Selection,
    options: MobileLegacyBaseOptions,
  ): Promise<BasePage> {
    for (let retries = 0; ; retries++) {
      const reply = await this.request(selection, "session.legacyBase", options);
      if (
        new TextEncoder().encode(JSON.stringify(reply)).length > 1024 * 1024 + 4096 ||
        (reply.ok === false &&
          ((reply.reason !== "busy" && reply.reason !== "incomplete") ||
            Object.keys(reply).some(
              (key) =>
                !["type", "sessionId", "recoveryId", "requestId", "ok", "reason"].includes(key),
            )))
      )
        throw new Error("Invalid recovery base reply");
      if (reply.ok !== false || reply.reason !== "busy" || retries >= 8) return reply;
      await this.backoff(selection, 25);
    }
  }

  private async readView(selection: Selection, before?: string): Promise<ViewPage["result"]> {
    for (let retry = 0; ; retry++) {
      const reply = await this.request(selection, "session.historyView", before ? { before } : {});
      if (!this.current(selection) || selection.failed) throw new Error("Recovery cancelled");
      const result = reply.result;
      // An "ok" view is bounded (1 MiB) by validateMobileHistoryView, which every
      // caller runs; serializing the whole reply again here only doubled the
      // phone's work. The envelope and non-view statuses keep their own bound.
      if (
        !result ||
        typeof result !== "object" ||
        new TextEncoder().encode(
          JSON.stringify({ ...reply, result: result.status === "ok" ? null : result }),
        ).length >
          16 * 1024
      )
        throw new Error("Invalid history view reply");
      if (
        result.status !== "ok" &&
        (Object.keys(result).length !== 1 ||
          !["busy", "incomplete", "unsupported"].includes(result.status))
      )
        throw new Error("Invalid history view status");
      if (result.status !== "busy" || retry >= 8) return result;
      await this.backoff(selection, Math.min(1000, 50 * 2 ** retry));
    }
  }

  private async initialResult(selection: Selection): Promise<Result | null> {
    if (this.historyViews) {
      const reply = await this.readView(selection);
      if (reply.status !== "unsupported") {
        if (reply.status !== "ok") throw new Error("History view unavailable");
        const view = validateMobileHistoryView(reply, selection.sessionId);
        const latest = selection.latest ? compareOutputCursors(selection.latest, view.through) : 0;
        if (
          selection.latest &&
          (latest === undefined || (latest === 0 && selection.latest !== view.through))
        )
          throw new Error("History identity changed");
        return {
          chat: { ...view.state, items: view.items },
          outputCursor: view.through,
          snapshot: view.snapshot,
          view,
          verifiedInputIds: view.verifiedInputIds,
        };
      }
    }
    return recoverMobileOutput({
      legacyTranscript: (events) => {
        selection.legacyEvents = events;
      },
      requireJournal: selection.journalRequired,
      canContinue: () => this.current(selection) && !selection.failed,
      latestCursor: () => selection.latest,
      read: (options) => this.readJournal(selection, options),
      progress: (progress) => {
        if (this.current(selection) && !selection.failed)
          this.deps.progress?.(selection.sessionId, progress);
      },
      ...(this.basePages
        ? { readBase: (options: MobileLegacyBaseOptions) => this.readBase(selection, options) }
        : {}),
    });
  }

  private scheduleSuffix(selection: Selection): void {
    selection.suffixRequested = true;
    if (
      !this.current(selection) ||
      selection.failed ||
      !selection.view ||
      !selection.chat ||
      selection.recovering ||
      selection.capacityPending ||
      selection.historyReads
    )
      return;
    selection.capacityPending = true;
    selection.capacityTimer = setTimeout(() => {
      selection.capacityTimer = undefined;
      selection.capacityPending = false;
      if (!this.current(selection) || selection.failed || !selection.view || !selection.chat)
        return;
      if (selection.historyReads || selection.waiter || selection.retry) return;
      void this.advanceSuffix(selection);
    }, 25);
  }

  private async advanceSuffix(selection: Selection): Promise<void> {
    selection.suffixRequested = false;
    selection.recovering = true;
    await this.recover(selection, async () => ({
      ...(await recoverMobileOutputSuffix({
        chat: selection.chat!,
        after: selection.applied!,
        verifiedInputIds: selection.view!.page.verifiedInputIds,
        previousSnapshot: selection.snapshot!,
        canContinue: () => this.current(selection) && !selection.failed,
        read: (options) => this.readJournal(selection, { ...options, frozenSnapshot: true }),
      })),
      verifiedInputIds: selection.view!.page.verifiedInputIds,
    }));
  }

  /** A large detail must not monopolize the socket for all of its chunks.
   * Join at most one frozen live batch between chunks, never chase the future
   * head in a loop. The read queue still owns the whole detail operation. */
  private async interleaveSuffix(selection: Selection): Promise<void> {
    if (
      selection.view &&
      selection.chat &&
      !selection.recovering &&
      (selection.suffixRequested ||
        (selection.latest &&
          selection.applied &&
          compareOutputCursors(selection.latest, selection.applied) === 1))
    )
      await this.advanceSuffix(selection);
    if (!this.current(selection) || selection.failed) throw new Error("History selection changed");
    if (selection.recovering) throw new HistoryReadBusyError();
  }

  /** A Main sequence gap can advance a retained view without rereading its old prefix. */
  catchUp(sessionId: string): boolean {
    const selection = this.selection;
    if (
      !selection?.view ||
      selection.sessionId !== sessionId ||
      !this.current(selection) ||
      selection.failed
    )
      return false;
    this.scheduleSuffix(selection);
    return true;
  }

  private async historyRead<T>(selection: Selection, work: () => Promise<T>): Promise<T> {
    if (!this.current(selection) || selection.failed || !selection.view)
      throw new Error("History selection changed");
    selection.historyReads = (selection.historyReads ?? 0) + 1;
    if (selection.capacityTimer) clearTimeout(selection.capacityTimer);
    selection.capacityTimer = undefined;
    selection.capacityPending = false;
    const started = Date.now();
    try {
      while (selection.recovering || selection.waiter || selection.retry) {
        if (!this.current(selection) || selection.failed)
          throw new Error("History selection changed");
        if (Date.now() - started > 30_000) throw new HistoryReadBusyError();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!this.current(selection) || selection.failed)
        throw new Error("History selection changed");
      await this.interleaveSuffix(selection);
      return await work();
    } finally {
      selection.historyReads!--;
      if (
        selection.suffixRequested ||
        (selection.latest &&
          selection.applied &&
          compareOutputCursors(selection.latest, selection.applied) === 1)
      )
        this.scheduleSuffix(selection);
    }
  }

  async loadEarlier(): Promise<void> {
    const selection = this.selection,
      view = selection?.view;
    if (!selection || !view || !view.page.before || !this.current(selection) || selection.failed)
      throw new Error("History view unavailable");
    return this.historyReads.run(`${selection.id}:${view.page.viewId}`, () =>
      this.historyRead(selection, async () => {
        if (selection.view !== view) throw new Error("History selection changed");
        if (!view.page.before) return;
        const reply = await this.readView(selection, view.page.before);
        if (!this.current(selection) || selection.view !== view || selection.failed)
          throw new Error("History selection changed");
        const page = validateMobileHistoryView(reply, selection.sessionId, view.page);
        if (page.items.some((item) => view.itemIds.has(item.id)))
          throw new Error("History page overlaps its visible window");
        for (const item of page.items) {
          view.itemIds.add(item.id);
          if (item.kind === "tool" && item.detailRef) view.deferredTools.add(item.id);
        }
        for (const ref of mobileHistoryRefs(page.items)) view.refs.add(ref);
        view.page = page;
        if (selection.chat)
          selection.chat = { ...selection.chat, items: [...page.items, ...selection.chat.items] };
        this.deps.prependHistory?.(selection.sessionId, page.items);
        this.deps.historyWindow?.(selection.sessionId, {
          id: page.viewId,
          hasEarlier: !!page.before,
        });
      }),
    );
  }

  async loadBrowserActivity(ids: string[]): Promise<BrowserActivityPage | null> {
    const selection = this.selection;
    if (
      !this.browserActivity ||
      !selection ||
      selection.recovering ||
      selection.waiter ||
      selection.failed
    )
      return null;
    const reply = await this.request(selection, "session.browserActivity", { ids });
    const page = reply.page;
    if (
      !this.current(selection) ||
      !page ||
      typeof page.title !== "string" ||
      page.title.length > 512 ||
      typeof page.url !== "string" ||
      page.url.length > 2048
    )
      return null;
    return {
      title: page.title,
      url: page.url,
      thumbnail:
        typeof page.thumbnail === "string" &&
        page.thumbnail.length <= 32_000 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(page.thumbnail)
          ? page.thumbnail
          : undefined,
    };
  }

  async loadDetail(ref: string): Promise<MobileHistoryDetail> {
    const selection = this.selection,
      view = selection?.view;
    const started = Date.now();
    const current = () =>
      Date.now() - started <= 120_000 &&
      !!selection &&
      this.current(selection) &&
      !selection.failed &&
      selection.view === view &&
      !!view?.refs.has(ref);
    if (!selection || !current()) throw new Error("History detail unavailable");
    return this.historyReads.run(`${selection.id}:${view!.page.viewId}`, () =>
      this.historyRead(selection, () =>
        readMobileHistoryDetail(
          ref,
          async (cursor) => {
            for (let retry = 0; ; retry++) {
              if (!current() || Date.now() - started > 120_000)
                throw new Error("History detail cancelled or timed out");
              await this.interleaveSuffix(selection);
              if (!current()) throw new Error("History selection changed");
              const reply = await this.request(selection, "session.historyDetail", {
                ref,
                ...(cursor ? { cursor } : {}),
              });
              if (!current()) throw new Error("History selection changed");
              if (reply.result?.status !== "busy") return reply.result;
              if (Object.keys(reply.result).length !== 1 || retry >= 8)
                throw new Error("History detail is busy");
              await this.backoff(selection, Math.min(1000, 50 * 2 ** retry));
            }
          },
          current,
        ),
      ),
    );
  }

  private async recover(selection: Selection, resume?: () => Promise<Result>): Promise<void> {
    if (!this.current(selection) || selection.failed) return;
    // A peer making small progress must not keep a selection loading forever.
    // Keep one deadline across busy retries, catch-up rounds and pending input.
    selection.deadlineTimer ??= setTimeout(() => this.fail(selection), 120_000);
    try {
      const result = await (resume ? resume() : this.initialResult(selection));
      if (!this.current(selection) || selection.failed) return;
      if (!result) {
        clearTimeout(selection.deadlineTimer);
        selection.deadlineTimer = undefined;
        this.deps.progress?.(selection.sessionId, undefined);
        this.selection = undefined;
        this.legacyHostSelection = selection;
        // Native pre-journal history still uses the verified Host selection.
        // Cancelling it here would revoke the command/history authority before
        // the legacy request arrives. Only release local output ownership.
        const events = selection.legacyEvents;
        selection.legacyEvents = undefined;
        this.deps.legacy(selection.sessionId, events);
        return;
      }
      if (
        selection.pendingInputIds &&
        [...selection.pendingInputIds].some(
          (id) =>
            !(result.verifiedInputIds ?? result.view?.verifiedInputIds)?.includes(id) &&
            !result.chat.items.some((item) => item.kind === "user" && item.clientMessageId === id),
        )
      ) {
        // An input can arrive after Main captured this reply. Keep the older
        // display until its matching recorded boundary starts a fresh join.
        if (!selection.readyTimer)
          selection.readyTimer = setTimeout(() => this.fail(selection), 10_000);
        return;
      }
      selection.recovering = false;
      selection.capacityPending = false;
      if (selection.readyTimer) clearTimeout(selection.readyTimer);
      selection.readyTimer = undefined;
      selection.pendingInputIds = undefined;
      selection.pendingInputBytes = undefined;
      selection.applied = result.outputCursor;
      if (!selection.latest || compareOutputCursors(selection.latest, result.outputCursor)! <= 0)
        selection.latest = result.outputCursor;
      selection.chat = result.chat;
      selection.snapshot = result.snapshot;
      clearTimeout(selection.deadlineTimer);
      selection.deadlineTimer = undefined;
      this.deps.progress?.(selection.sessionId, undefined);
      if (result.view) {
        selection.view = {
          page: result.view,
          refs: new Set(mobileHistoryRefs(result.view.items)),
          itemIds: new Set(result.view.items.map((item) => item.id)),
          deferredTools: new Set(
            result.view.items.flatMap((item) =>
              item.kind === "tool" && item.detailRef ? [item.id] : [],
            ),
          ),
        };
        this.deps.historyWindow?.(selection.sessionId, {
          id: result.view.viewId,
          hasEarlier: !!result.view.before,
        });
      }
      if (selection.view) {
        for (const item of result.chat.items) selection.view.itemIds.add(item.id);
        // A tombstone can remove an item after the frozen view was created.
        // Its old ref is no longer a valid handle in this visible selection.
        selection.view.refs = new Set(mobileHistoryRefs(result.chat.items));
      }
      this.deps.commit(selection.sessionId, result);
      if (
        selection.view &&
        (selection.suffixRequested ||
          (selection.latest && compareOutputCursors(selection.latest, result.outputCursor) === 1))
      )
        this.scheduleSuffix(selection);
    } catch (error) {
      if (error instanceof MobileHistoryViewChanged) {
        if (this.current(selection) && !selection.failed) this.begin(selection.sessionId);
        return;
      }
      if (error instanceof MobileAwaitingJournal) {
        if (!this.current(selection) || selection.failed) return;
        selection.recovering = false;
        selection.awaitingJournal = true;
        clearTimeout(selection.deadlineTimer);
        selection.deadlineTimer = undefined;
        this.deps.progress?.(selection.sessionId, undefined);
        // No prefix exists yet. Retain the selected producer without polling,
        // publishing an empty success, or retiring its independent command selection.
        this.deps.awaitingJournal?.(selection.sessionId);
        return;
      }
      if (error instanceof MobileOutputCatchupPending) {
        if (!this.current(selection) || selection.failed) return;
        if (
          selection.capacityCursor &&
          compareOutputCursors(error.cursor, selection.capacityCursor) !== 1
        ) {
          this.fail(selection);
          return;
        }
        selection.capacityCursor = error.cursor;
        // Keep the old display behind its barrier. One delayed follow-up also
        // consumes a terminal/head already observed during the last round; it
        // never waits forever for an event that has already arrived.
        selection.recovering = false;
        selection.capacityPending = true;
        this.deps.failed(selection.sessionId);
        selection.capacityTimer = setTimeout(() => {
          selection.capacityTimer = undefined;
          if (!this.current(selection) || selection.failed) return;
          selection.capacityPending = false;
          selection.recovering = true;
          void this.recover(selection, error.resume);
        }, 25);
        return;
      }
      if (
        error instanceof MobilePendingInput &&
        error.ids.every((id) => selection.pendingInputIds?.has(id))
      ) {
        if (!this.current(selection) || selection.failed) return;
        if (!selection.readyTimer)
          selection.readyTimer = setTimeout(() => this.fail(selection), 10_000);
        return;
      }
      this.fail(selection);
    }
  }

  /** Live output is withheld until it is covered by the frozen candidate. */
  hold(sessionId: string, raw: unknown): false | "pending" | "covered" {
    const selection = this.selection;
    if (!selection || selection.sessionId !== sessionId) return false;
    const event = raw as {
      type?: string;
      outputCursor?: string;
      clientMessageId?: unknown;
      agentId?: unknown;
      injected?: unknown;
      authority?: unknown;
      toolCallId?: string;
      toolCall?: { id?: string };
      result?: { id?: string };
    } | null;
    const priorCursor = selection.latest ?? selection.applied;
    if (typeof event?.outputCursor === "string") {
      const order = selection.latest
        ? compareOutputCursors(event.outputCursor, selection.latest)
        : 1;
      if (order === undefined) this.fail(selection);
      else if (order > 0) selection.latest = event.outputCursor;
    }
    if (selection.failed) return "pending";
    if (selection.awaitingJournal && typeof event?.outputCursor === "string") {
      selection.awaitingJournal = false;
      if (selection.readyTimer) clearTimeout(selection.readyTimer);
      selection.readyTimer = undefined;
      selection.recovering = true;
      void this.recover(selection);
      return "pending";
    }
    if (
      event?.type === "session_user_message" &&
      !event.outputCursor &&
      !event.agentId &&
      event.injected !== true &&
      !["agent", "system", "policy"].includes(String(event.authority))
    ) {
      const ids = (selection.pendingInputIds ??= new Set());
      if (
        typeof event.clientMessageId !== "string" ||
        !event.clientMessageId.trim() ||
        event.clientMessageId.length > 512
      )
        this.fail(selection);
      else {
        if (!ids.has(event.clientMessageId)) {
          ids.add(event.clientMessageId);
          selection.pendingInputBytes =
            (selection.pendingInputBytes ?? 0) +
            new TextEncoder().encode(event.clientMessageId).length;
        }
        if (ids.size > 128 || (selection.pendingInputBytes ?? 0) > 32 * 1024) this.fail(selection);
        if (!selection.failed && !selection.recovering && !selection.capacityPending) {
          const latest = selection.latest;
          this.begin(sessionId);
          if (this.selection) {
            this.selection.pendingInputIds = ids;
            this.selection.pendingInputBytes = selection.pendingInputBytes;
            this.selection.latest = latest;
          }
          return "pending";
        }
        if (!selection.readyTimer)
          selection.readyTimer = setTimeout(() => this.fail(selection), 10_000);
      }
      return "pending";
    }
    if (
      selection.pendingInputIds?.size &&
      event?.type === "session_started" &&
      !event.agentId &&
      event.outputCursor &&
      typeof event.clientMessageId === "string" &&
      selection.pendingInputIds.has(event.clientMessageId) &&
      (!priorCursor || compareOutputCursors(event.outputCursor, priorCursor) === 1)
    ) {
      // The real protocol emits preliminary input before the Engine owns a
      // durable Run. Retry only at its recorded boundary, never on arbitrary
      // suffix text; Main proves every pending submit ID in the candidate.
      const latest = selection.latest;
      this.begin(sessionId);
      if (this.selection) {
        this.selection.pendingInputIds = selection.pendingInputIds;
        this.selection.pendingInputBytes = selection.pendingInputBytes;
        this.selection.latest = latest;
      }
      return "pending";
    }
    if (selection.pendingInputIds?.size) return "pending";
    const liveDelta =
      !event?.outputCursor &&
      (event?.type === "text_delta" ||
        event?.type === "thinking_delta" ||
        event?.type === "tool_use_args_delta");
    if (selection.failed || selection.recovering || selection.capacityPending) {
      if (liveDelta) selection.withheldLive = true;
      return "pending";
    }
    // Streamed deltas are live-only. A journal view receives the same text as
    // one merged run at the next commit notice (a durable event or
    // output_checkpoint), so the delta is covered; live display applies it.
    if (liveDelta) return selection.view ? "covered" : false;
    if (
      selection.withheldLive &&
      !selection.view &&
      event?.outputCursor &&
      (!selection.applied || compareOutputCursors(event.outputCursor, selection.applied) === 1)
    ) {
      // Text withheld during recovery exists only as a merged journal run.
      selection.withheldLive = false;
      const latest = selection.latest;
      this.begin(sessionId);
      if (this.selection) this.selection.latest = latest;
      return "pending";
    }
    const changedTool =
      event?.type === "tool_result"
        ? event.result?.id
        : event?.type === "tool_use_start"
          ? event.toolCall?.id
          : event?.type === "tool_use_args_delta"
            ? event.toolCallId
            : undefined;
    if (
      changedTool &&
      selection.view?.deferredTools.has(changedTool) &&
      event?.outputCursor &&
      (!selection.applied || compareOutputCursors(event.outputCursor, selection.applied) === 1)
    ) {
      const latest = selection.latest;
      this.begin(sessionId);
      if (this.selection) this.selection.latest = latest;
      return "pending";
    }
    if (event?.type === "session_title") {
      if (selection.chat && typeof (raw as { title?: unknown }).title === "string")
        selection.chat = { ...selection.chat, title: (raw as { title: string }).title };
      return false;
    }
    const order =
      event?.outputCursor && selection.applied
        ? compareOutputCursors(event.outputCursor, selection.applied)
        : undefined;
    if (order === undefined) {
      this.fail(selection);
      return "pending";
    }
    if (order > 0 && selection.view) {
      this.scheduleSuffix(selection);
      return "pending";
    }
    return order <= 0 ? "covered" : false;
  }
  applied(sessionId: string, raw: unknown): void {
    const event = raw as { outputCursor?: string } | null;
    if (this.selection?.sessionId === sessionId && typeof event?.outputCursor === "string")
      this.selection.applied = event.outputCursor;
  }

  /** A coalesced committed head requests pages; it never invents visible output. */
  advanceSnapshot(sessionId: string, outputCursor: string | undefined): void {
    const selection = this.selection;
    if (!selection || selection.sessionId !== sessionId || !outputCursor || selection.failed)
      return;
    const previous = selection.latest ?? selection.applied;
    const order = previous ? compareOutputCursors(outputCursor, previous) : 1;
    if (order === undefined) {
      this.fail(selection);
      return;
    }
    if (order <= 0) return;
    selection.latest = outputCursor;
    if (selection.awaitingJournal) {
      selection.awaitingJournal = false;
      if (selection.readyTimer) clearTimeout(selection.readyTimer);
      selection.readyTimer = undefined;
      selection.recovering = true;
      void this.recover(selection);
    } else if (!selection.recovering && !selection.capacityPending) {
      if (selection.view) {
        this.scheduleSuffix(selection);
        return;
      }
      this.begin(sessionId);
      if (this.selection) this.selection.latest = outputCursor;
    }
  }
}
