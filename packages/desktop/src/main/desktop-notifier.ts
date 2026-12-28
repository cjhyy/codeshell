import { dlog } from "./desktop-logger.js";
import {
  knownRows,
  readStateOrStartOver,
  writeOwnerJsonAtomic,
  type DesktopNotificationInput,
} from "@cjhyy/code-shell-pet/host";

export type { DesktopNotificationInput } from "@cjhyy/code-shell-pet/host";

export type DesktopNotificationOutcome =
  | "shown"
  | "duplicate"
  | "focused"
  | "unsupported"
  | "failed";

interface DesktopNotificationReceipt {
  key: string;
  shownAt: number;
}

export interface DesktopNotifierDependencies {
  hasFocusedWindow(): boolean;
  isSupported(): boolean;
  show(input: { title: string; body: string; sessionId?: string }): void;
  now?(): number;
  sleep?(delayMs: number): Promise<void>;
  rateWindowMs?: number;
  maxNotificationsPerWindow?: number;
}

const MAX_RECEIPTS = 500;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_KEY_LENGTH = 4_096;
const MAX_TITLE_LENGTH = 512;
const MAX_BODY_LENGTH = 180;
const RATE_WINDOW_MS = 10_000;
const MAX_NOTIFICATIONS_PER_WINDOW = 5;

export class DesktopNotifier {
  private receipts = new Map<string, DesktopNotificationReceipt>();
  /** Rows this build does not understand, written back as they were. */
  private carried: unknown[] = [];
  private loaded = false;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private ordinaryQueue: Promise<unknown> = Promise.resolve();
  private notifyTimes: number[] = [];

  constructor(
    private readonly filePath: string,
    private readonly dependencies: DesktopNotifierDependencies,
  ) {}

  notify(input: DesktopNotificationInput): Promise<DesktopNotificationOutcome> {
    // Urgent notices bypass the rate limit, so their single attempt never waits.
    if (input.urgent) return this.deliver(input);
    // Ordinary notifications keep their FIFO order among themselves but wait
    // for a rate slot OUTSIDE the mutation queue, so an urgent notice is never
    // held behind a throttled completion. Every attempt re-checks
    // dedupe/focus/support inside the queue before showing.
    const run = this.ordinaryQueue.catch(() => undefined).then(() => this.deliver(input));
    this.ordinaryQueue = run.catch(() => undefined);
    return run;
  }

  private async deliver(input: DesktopNotificationInput): Promise<DesktopNotificationOutcome> {
    for (;;) {
      const attempt = await this.serialized(() => this.notifyLoaded(input));
      if (typeof attempt === "string") return attempt;
      await (this.dependencies.sleep?.(attempt.retryAfterMs) ??
        new Promise<void>((resolve) => setTimeout(resolve, attempt.retryAfterMs)));
    }
  }

  /**
   * Receipt reads, dedupe, show and the durable commit run one at a time. A
   * history that cannot be read right now must not silence the notification: it
   * is shown, remembered here, and the file is left alone until it can be read.
   */
  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue
      .catch(() => undefined)
      .then(() => this.load())
      .catch((error: unknown) =>
        dlog("main", "desktop_notification.receipts_unreadable", { error: String(error) }),
      )
      .then(task);
    this.mutationQueue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const rows = await readStateOrStartOver(this.filePath, {
      maxBytes: MAX_FILE_BYTES,
      holds: "a list of shown notifications",
      parse: (value) => (Array.isArray(value) ? value : undefined),
    });
    const { known, carried } = knownRows(rows ?? [], (row) => (isReceipt(row) ? row : undefined));
    const receipts = new Map<string, DesktopNotificationReceipt>();
    for (const receipt of [...known.slice(-MAX_RECEIPTS), ...this.receipts.values()]) {
      receipts.delete(receipt.key);
      receipts.set(receipt.key, receipt);
    }
    this.receipts = receipts;
    this.carried = carried;
    this.loaded = true;
  }

  private async notifyLoaded(
    input: DesktopNotificationInput,
  ): Promise<DesktopNotificationOutcome | { retryAfterMs: number }> {
    if (!validKey(input.key)) throw new Error("desktop notification key is invalid");
    if (!validTitle(input.title)) throw new Error("desktop notification title is invalid");
    if (typeof input.body !== "string") throw new Error("desktop notification body is invalid");
    if (input.sessionId !== undefined && !isValidDesktopNotificationSessionId(input.sessionId)) {
      throw new Error("desktop notification sessionId is invalid");
    }
    if (this.receipts.has(input.key)) return "duplicate";
    if (!input.urgent && this.dependencies.hasFocusedWindow()) return "focused";
    if (!this.dependencies.isSupported()) return "unsupported";

    // Urgent lifecycle failures bypass burst throttling. Ordinary completions
    // wait for a slot instead of silently dropping the sixth notification.
    const now = this.now();
    if (!input.urgent) {
      const retryAfterMs = this.rateDelay(now);
      if (retryAfterMs > 0) return { retryAfterMs };
    }

    try {
      this.dependencies.show({
        title: input.title,
        body: Array.from(input.body.replace(/\s+/gu, " ").trim())
          .slice(0, MAX_BODY_LENGTH)
          .join(""),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      });
    } catch {
      return "failed";
    }

    // Only a successful show() call earns a durable receipt. Marking before
    // show made a synchronous Electron failure look like a delivered duplicate
    // on every replay.
    const staged = new Map(this.receipts);
    staged.set(input.key, { key: input.key, shownAt: now });
    while (staged.size > MAX_RECEIPTS) staged.delete(staged.keys().next().value!);
    // show() already succeeded, so keep the in-process receipt even if the
    // following disk commit fails. A retry in this process must not display a
    // second native notification; restart remains the unavoidable boundary of
    // a non-transactional OS side effect.
    this.receipts = staged;
    if (!input.urgent) this.notifyTimes.push(now);
    if (this.loaded)
      await writeOwnerJsonAtomic(
        this.filePath,
        [...this.carried, ...staged.values()],
        MAX_FILE_BYTES,
      );
    return "shown";
  }

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  /** 0 when an ordinary notification may show at `now`, else the wait in ms. */
  private rateDelay(now: number): number {
    const rateWindowMs = this.dependencies.rateWindowMs ?? RATE_WINDOW_MS;
    const maxNotifications =
      this.dependencies.maxNotificationsPerWindow ?? MAX_NOTIFICATIONS_PER_WINDOW;
    if (!Number.isFinite(rateWindowMs) || rateWindowMs <= 0) {
      throw new Error("desktop notification rate window must be positive");
    }
    if (!Number.isSafeInteger(maxNotifications) || maxNotifications <= 0) {
      throw new Error("desktop notification rate limit must be a positive integer");
    }

    this.notifyTimes = this.notifyTimes.filter((shownAt) => now - shownAt < rateWindowMs);
    if (this.notifyTimes.length < maxNotifications) return 0;
    return Math.max(1, this.notifyTimes[0]! + rateWindowMs - now);
  }
}

export function isValidDesktopNotificationSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    /^[A-Za-z0-9._-]+$/u.test(value) &&
    !value.includes("..")
  );
}

function validKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_KEY_LENGTH &&
    !/[\u0000\r\n]/u.test(value)
  );
}

function validTitle(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_TITLE_LENGTH &&
    !value.includes("\0")
  );
}

function isReceipt(value: unknown): value is DesktopNotificationReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Partial<DesktopNotificationReceipt>;
  return (
    validKey(receipt.key) && Number.isSafeInteger(receipt.shownAt) && (receipt.shownAt ?? -1) >= 0
  );
}
