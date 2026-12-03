import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { acquireGatewayInstanceLock, type GatewayInstanceLease } from "@cjhyy/code-shell-chat";
import { CONTRACTS } from "@cjhyy/code-shell-core";
import { dlog } from "./desktop-logger.js";
import { GatewayChatRequests, GatewayChatRequestError } from "./im-gateway-chat-requests.js";
import {
  decideOutboxResult,
  isOutboxDeliveryOutcome,
  MAX_OUTBOX_ATTEMPTS,
  parseOutboxRelayReport,
  parseSettledDelivery,
  rememberSettled,
  type OutboxDeliveryOutcome,
  type OutboxDeliveryResult,
  type OutboxRelayReport,
  type OutboxSettledDelivery,
} from "./im-gateway-outbox-deliveries.js";

export type {
  OutboxDeliveryOutcome,
  OutboxDeliveryResult,
} from "./im-gateway-outbox-deliveries.js";

export const DESKTOP_CONTROL_PROTOCOL_VERSION = CONTRACTS.desktopControl;

const MAX_DESKTOP_CONTROL_DESCRIPTOR_BYTES = 64 * 1024;
const DESCRIPTOR_HEALTH_CHECK_INTERVAL_MS = 5_000;
const GATEWAY_EVENT_OUTBOX_VERSION = 3;
const MAX_GATEWAY_EVENTS = 200;
const MAX_GATEWAY_EVENT_TEXT_LENGTH = 100_000;
const MAX_GATEWAY_EVENT_OUTBOX_BYTES = 96 * 1024 * 1024;
const MAX_GATEWAY_EVENT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const GATEWAY_EVENT_CONTROL_CHARACTER_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const GATEWAY_EVENT_DELIVERY_KEY_RE = /^[a-f0-9]{64}$/u;
const GATEWAY_EVENT_STREAM_ID_RE = /^[a-f0-9]{32}$/u;
const GATEWAY_EVENT_TYPES = new Set<GatewayControlEventInput["type"]>([
  "tunnel.connected",
  "tunnel.disconnected",
  "tunnel.error",
  "pet.task.completed",
  "pet.task.failed",
  "pet.task.cancelled",
  "pet.task.reported",
  "session.reply",
  "automation.completed",
  "automation.failed",
  "automation.stopped",
  "automation.cancelled",
  "automation.missed",
]);

export interface MobileRemoteOpenResult {
  url: string;
  pairingUrl: string;
  expiresAt: number;
  mode: "tunnel" | "lan" | "relay";
}

export interface MobileRemoteGatewayStatus {
  running: boolean;
  url?: string;
  mode?: "tunnel" | "lan" | "relay";
  tunnelRunning: boolean;
  tunnelConnected: boolean;
  passcodeSet: boolean;
  onlineDeviceCount: number;
}

export interface GatewayControlServerOptions {
  descriptorPath: string;
  /** Migration guard for older desktops that only own the gateway lease. */
  legacyDesktopGatewayLockPath?: string;
  /** Descriptor recovery cadence; injectable for lifecycle tests. */
  descriptorHealthCheckIntervalMs?: number;
  open: () => Promise<MobileRemoteOpenResult>;
  close: () => Promise<void>;
  status: () => Promise<MobileRemoteGatewayStatus> | MobileRemoteGatewayStatus;
  pairingUrl: () =>
    | Promise<{ pairingUrl: string; expiresAt: number }>
    | { pairingUrl: string; expiresAt: number };
  petChat?: (request: PetChatControlRequest) => Promise<PetChatControlResult>;
  /** Return false until Mimi can accept a turn without losing its message. */
  isPetChatReady?: () => boolean | Promise<boolean>;
  /** Where one inbound IM message should go: a bound Session, or Mimi. */
  routeSession?: (request: SessionRouteControlRequest) => Promise<unknown>;
  /** Return false until persisted conversation bindings have been restored. */
  isSessionRouteReady?: () => boolean | Promise<boolean>;
  /** Prepare a copy for its currently authorized recipient, including retry and long-poll sends. */
  projectEvent?: (event: GatewayControlEvent) => GatewayControlEvent | undefined;
  /** Test seam: the outbox clock (expiry, retry backoff). */
  now?: () => number;
}

export interface GatewayControlEventInput {
  /** Opaque 256-bit key for resuming one durable notification across restarts. */
  deliveryKey?: string;
  type:
    | "tunnel.connected"
    | "tunnel.disconnected"
    | "tunnel.error"
    | "pet.task.completed"
    | "pet.task.failed"
    | "pet.task.cancelled"
    | "pet.task.reported"
    | "session.reply"
    | "automation.completed"
    | "automation.failed"
    | "automation.stopped"
    | "automation.cancelled"
    | "automation.missed";
  text: string;
  title?: string;
  button?: { text: string; url: string };
  attachments?: GatewayControlEventAttachment[];
  target?: { channel: string; target: string; accountId?: string; threadId?: string };
  /** Epoch ms: never delivered at or after it; settled `expired` instead. */
  expiresAt?: number;
  /**
   * Retry budget (1..20). Budgeted deliveries give up, and never resend a
   * possibly delivered send on a channel without client ids (`unknown`).
   * Absent: retried until delivered (the at-least-once events).
   */
  maxAttempts?: number;
}

export interface GatewayControlEventAttachment {
  kind: PetChatControlAttachmentKind;
  name: string;
  mimeType: string;
  size: number;
  /** Validated local path consumed only by the owner-authenticated loopback gateway. */
  path: string;
}

export interface GatewayControlEvent extends GatewayControlEventInput {
  id: number;
  createdAt: number;
  /** 1-based copy number of this delivery (absent: 1). */
  attempt?: number;
  /** Desktop-only: this copy is done (settled, or superseded by a retry copy); never served. */
  closed?: OutboxDeliveryOutcome | "retried";
}

/** A failed delivery waiting for its next copy. */
interface GatewayControlEventRetry {
  event: Omit<GatewayControlEvent, "id" | "closed"> & { deliveryKey: string; attempt: number };
  dueAt: number;
}

/** What the relay reports for one served event (`POST /v1/events/result`). */
export interface GatewayEventResultReport extends OutboxRelayReport {
  streamId: string;
  eventId: number;
  /** Must match the copy's own key when given. */
  deliveryKey?: string;
}

/**
 * A copy the relay has read (in a page, or by asking whether it is live)
 * may be mid-send when it expires; it stays open this long past its expiry
 * for the report, so a late "delivered" is not mistaken for an expiry.
 */
export const SERVED_EXPIRY_GRACE_MS = 2 * 60_000;

export interface GatewayControlEventContext {
  streamId: string;
}

interface GatewayControlEventOutbox {
  version: typeof GATEWAY_EVENT_OUTBOX_VERSION;
  streamId: string;
  acknowledgedEventId: number;
  nextEventId: number;
  events: GatewayControlEvent[];
  retries: GatewayControlEventRetry[];
  settled: Array<[string, OutboxSettledDelivery]>;
}

export type PetChatControlAttachmentKind = "image" | "file" | "audio" | "video";

export interface PetChatControlAttachment {
  id: string;
  kind: PetChatControlAttachmentKind;
  name?: string;
  mimeType?: string;
  size: number;
  dataBase64: string;
}

export interface PetChatControlRequest {
  message: string;
  attachments?: PetChatControlAttachment[];
  origin?: {
    accountId?: string;
    threadId?: string;
    channel: string;
    target: string;
    senderId: string;
    isDirectMessage?: boolean;
    messageId?: string;
    capabilities: PetChatControlChannelCapabilities;
    channels?: PetChatControlGatewayChannel[];
  };
}

export interface PetChatControlGatewayChannel {
  channel: string;
  capabilities: PetChatControlChannelCapabilities;
}

export interface PetChatControlChannelCapabilities {
  inbound: {
    text: true;
    attachments: PetChatControlAttachmentKind[];
  };
  outbound: {
    text: true;
    /** Owner-addressed send outside the current reply call. Optional for legacy Gateway clients. */
    proactive?: boolean;
    /** Fresh-adapter send support. Optional for legacy Gateway clients. */
    direct?: boolean;
    maxTextLength?: number;
    button: "native" | "link";
    attachments: PetChatControlAttachmentKind[];
    maxAttachments?: number;
    maxAttachmentBytes?: number;
  };
}

export interface PetChatControlResult {
  text: string;
  petSessionId: string;
  reason?: string;
  /** This input joined an in-flight Mimi turn; no separate channel reply is due. */
  suppressReply?: boolean;
  button?: { text: string; url: string };
  /** Host-produced reply attachments for attachment-capable channels. */
  attachments?: GatewayControlEventAttachment[];
}

export interface DesktopControlDescriptor {
  version: typeof DESKTOP_CONTROL_PROTOCOL_VERSION;
  pid: number;
  baseUrl: string;
  token: string;
  startedAt: number;
}

/**
 * Loopback-only control plane used by the headless IM gateway. Electron remains
 * the owner of the mobile host and cloudflared process; the gateway only asks
 * main to run the same open/close/status operations exposed to the renderer.
 *
 * The random bearer credential is advertised through an owner-only descriptor
 * file. Binding to 127.0.0.1 is not sufficient by itself because any local
 * process can reach a loopback port.
 */
export class GatewayControlServer {
  private server?: Server;
  private descriptor?: DesktopControlDescriptor;
  private instanceLease?: GatewayInstanceLease;
  private startPromise?: Promise<DesktopControlDescriptor>;
  private stopPromise?: Promise<void>;
  private descriptorHealthTimer?: ReturnType<typeof setInterval>;
  private descriptorHealthError?: string;
  private readonly events: GatewayControlEvent[] = [];
  private readonly eventWaiters = new Set<() => void>();
  private eventStreamId = "";
  private nextEventId = 1;
  private eventOutboxReady = false;
  private eventMutationTail: Promise<void> = Promise.resolve();
  private retries: GatewayControlEventRetry[] = [];
  private settled = new Map<string, OutboxSettledDelivery>();
  private readonly resultListeners = new Set<(result: OutboxDeliveryResult) => void>();
  private readonly appendListeners = new Set<(event: GatewayControlEvent) => void>();
  private deliveryTimer?: ReturnType<typeof setTimeout>;
  private readonly now: () => number;
  /** When the relay last read each copy (event id → ms); in memory only. */
  private readonly servedAt = new Map<number, number>();

  private readonly chatRequests: GatewayChatRequests;

  constructor(private readonly opts: GatewayControlServerOptions) {
    this.now = opts.now ?? Date.now;
    this.chatRequests = new GatewayChatRequests((request) => {
      if (!opts.petChat) throw new Error("Mimi chat is unavailable");
      return opts.petChat(request);
    });
  }

  start(): Promise<DesktopControlDescriptor> {
    if (this.stopPromise) return this.stopPromise.then(() => this.start());
    if (this.startPromise) return this.startPromise;
    if (this.descriptor) {
      try {
        this.ensureDescriptor(this.descriptor);
        return Promise.resolve(this.descriptor);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const starting = this.startServer();
    this.startPromise = starting;
    const clear = () => {
      if (this.startPromise === starting) this.startPromise = undefined;
    };
    void starting.then(clear, clear);
    return starting;
  }

  private async startServer(): Promise<DesktopControlDescriptor> {
    // Electron's single-instance lock is profile-scoped. Different profiles can
    // still share HOME, this descriptor and its durable event outbox.
    this.prepareDescriptorParent();
    this.instanceLease = acquireGatewayInstanceLock(
      `${this.opts.descriptorPath}.lock`,
      "CodeShell desktop control",
    );
    try {
      // Older desktops have no descriptor lease; keep their live control plane
      // intact before touching either the descriptor or the shared outbox.
      this.assertDescriptorAvailable();
      return await this.initializeServer();
    } catch (error) {
      this.eventOutboxReady = false;
      this.instanceLease.release();
      this.instanceLease = undefined;
      throw error;
    }
  }

  private async initializeServer(): Promise<DesktopControlDescriptor> {
    this.eventOutboxReady = false;
    let restored: GatewayControlEventOutbox | undefined;
    try {
      restored = this.readEventOutbox();
    } catch (error) {
      // A corrupt/insecure events file must only cost its own pending events,
      // never the whole control plane (pet chat RPC, tunnel control,
      // notifications). Quarantine it for inspection and start a fresh stream.
      this.quarantineEventOutbox(error);
    }
    const outbox =
      restored ??
      ({
        version: GATEWAY_EVENT_OUTBOX_VERSION,
        streamId: randomBytes(16).toString("hex"),
        acknowledgedEventId: 0,
        nextEventId: 1,
        events: [],
        retries: [],
        settled: [],
      } satisfies GatewayControlEventOutbox);
    // Also rewrites a validated v1 file into the current schema atomically.
    await this.writeEventOutbox(outbox);
    this.restoreEventOutbox(outbox);
    const token = randomBytes(32).toString("hex");
    const server = createServer((req, res) => {
      void this.handleRequest(token, req, res);
    });
    server.requestTimeout = 180_000;
    server.headersTimeout = 10_000;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("IM gateway control server did not receive a TCP address");
    }

    this.server = server;
    this.descriptor = {
      version: DESKTOP_CONTROL_PROTOCOL_VERSION,
      pid: process.pid,
      baseUrl: `http://127.0.0.1:${address.port}`,
      token,
      startedAt: Date.now(),
    };

    try {
      this.ensureDescriptor(this.descriptor);
    } catch (error) {
      await closeServer(server);
      this.server = undefined;
      this.descriptor = undefined;
      throw error;
    }
    this.eventOutboxReady = true;
    this.startDescriptorHealthCheck();
    this.scheduleDeliveries();
    return this.descriptor;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const stopping = this.stopServer();
    this.stopPromise = stopping;
    const clear = () => {
      if (this.stopPromise === stopping) this.stopPromise = undefined;
    };
    void stopping.then(clear, clear);
    return stopping;
  }

  private async stopServer(): Promise<void> {
    // A stop during the asynchronous outbox/listen work must close the eventual
    // listener too, rather than letting startup publish after shutdown.
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    if (this.descriptorHealthTimer) clearInterval(this.descriptorHealthTimer);
    this.descriptorHealthTimer = undefined;
    if (this.deliveryTimer) clearTimeout(this.deliveryTimer);
    this.deliveryTimer = undefined;
    this.descriptorHealthError = undefined;
    const server = this.server;
    const descriptor = this.descriptor;
    this.server = undefined;
    this.descriptor = undefined;
    this.chatRequests.clear();
    this.wakeEventWaiters();

    try {
      if (server) await closeServer(server);
      // Flush accepted publications while the shared outbox lease is held.
      await this.eventMutationTail.catch(() => undefined);
      this.eventOutboxReady = false;
      if (descriptor) this.removeOwnDescriptor(descriptor.token);
    } finally {
      this.eventOutboxReady = false;
      this.instanceLease?.release();
      this.instanceLease = undefined;
    }
  }

  publish(
    event: GatewayControlEventInput,
    publication?: { check(): void; prepare(event: GatewayControlEvent): GatewayControlEvent },
  ): Promise<GatewayControlEvent> {
    // Once stop() has begun, only mutations already accepted by the live owner
    // may flush under its lease. A later publication must wait for a new start.
    if (!this.descriptor || !this.server || this.stopPromise) {
      return Promise.reject(new Error("Gateway control event stream is not started"));
    }
    return this.enqueueEventMutation(async () => {
      if (!this.eventOutboxReady || !this.eventStreamId) {
        throw new Error("Gateway control event stream is not started");
      }
      publication?.check();
      const key = event.deliveryKey;
      // Publishing is idempotent by deliveryKey: a delivery still under way is
      // the same delivery (a publisher re-driving it after a restart), and a
      // copy waiting for its retry goes now.
      const live = key
        ? this.events.find((entry) => entry.deliveryKey === key && !entry.closed)
        : undefined;
      if (live) return live;
      const waiting = key
        ? this.retries.find((entry) => entry.event.deliveryKey === key)
        : undefined;
      if (this.events.length >= MAX_GATEWAY_EVENTS) {
        throw new Error(
          `Gateway control event outbox is full (${MAX_GATEWAY_EVENTS} unacknowledged events)`,
        );
      }
      const parsed = parseGatewayControlEvent({
        ...event,
        ...(waiting ? { attempt: waiting.event.attempt } : {}),
        // Every event needs an identity independent of streamId:id. This keeps
        // notification progress safe when a client resets a cursor against a
        // restored/rolled-back stream whose numeric ids may be reused.
        deliveryKey: key ?? randomBytes(32).toString("hex"),
        id: this.nextEventId,
        createdAt: this.now(),
      });
      const stored = publication ? publication.prepare(parsed) : parsed;
      // Persist before making the event observable. Once publish() resolves, a
      // process restart can recover the same stream/id and retry the notification.
      await this.commitOutbox({
        events: [...this.events, stored],
        nextEventId: stored.id + 1,
        retries: waiting ? this.retries.filter((entry) => entry !== waiting) : this.retries,
      });
      this.wakeEventWaiters();
      return stored;
    });
  }

  /** Hear each delivery's final result (delivered, failed, unknown, expired, unauthorized). */
  onEventResult(listener: (result: OutboxDeliveryResult) => void): () => void {
    this.resultListeners.add(listener);
    return () => this.resultListeners.delete(listener);
  }

  /** Hear each retry copy the outbox appends itself (for the stopped-Gateway direct path). */
  onEventAppended(listener: (event: GatewayControlEvent) => void): () => void {
    this.appendListeners.add(listener);
    return () => this.appendListeners.delete(listener);
  }

  /**
   * Record what became of one served event: settle it (and tell the
   * publisher), or close this copy and schedule the next one. A report for an
   * unknown or already closed copy is ignored, so a repeated report is harmless.
   */
  reportEventResult(report: GatewayEventResultReport): Promise<boolean> {
    if (!this.descriptor || !this.server || this.stopPromise) return Promise.resolve(false);
    return this.enqueueEventMutation(async () => {
      if (report.streamId !== this.eventStreamId) return false;
      const event = this.events.find((entry) => entry.id === report.eventId);
      if (event && report.deliveryKey !== undefined && report.deliveryKey !== event.deliveryKey)
        throw new GatewayControlRequestError("event result delivery key mismatch", 400);
      const now = this.now();
      // A copy closed as expired while the relay was sending it: its delivery stands.
      const key = event?.deliveryKey ?? report.deliveryKey;
      if (
        report.outcome === "delivered" &&
        key !== undefined &&
        (event?.closed === "expired" || (!event && this.settled.get(key)?.outcome === "expired"))
      ) {
        await this.commitOutbox({ settled: this.settle(key, "delivered", undefined, now) });
        this.notifyResult(key, "delivered");
        return true;
      }
      if (!event || event.closed) return false;
      this.servedAt.delete(event.id);
      const decision = decideOutboxResult(event, report, now);
      const closed: GatewayControlEvent["closed"] =
        decision.kind === "retry" ? "retried" : decision.outcome;
      const events = this.events.map((entry) => (entry === event ? { ...entry, closed } : entry));
      if (decision.kind === "retry") {
        const { id: _id, closed: _closed, ...copy } = event;
        await this.commitOutbox({
          events,
          retries: [
            ...this.retries,
            {
              event: { ...copy, deliveryKey: event.deliveryKey!, attempt: decision.attempt },
              dueAt: decision.dueAt,
            },
          ],
        });
        this.scheduleDeliveries();
        return true;
      }
      await this.commitOutbox({
        events,
        settled: this.settle(event.deliveryKey!, decision.outcome, decision.error, now),
      });
      this.notifyResult(event.deliveryKey!, decision.outcome, decision.error);
      return true;
    });
  }

  /**
   * Withdraw a delivery that has not been made: its copies are never served
   * again and a pending retry is dropped. The relay asks right before every
   * send (`isEventLive`), so a copy already being sent stops too. Returns
   * whether anything was still pending.
   */
  revokeDelivery(deliveryKey: string, reason = "revoked"): Promise<boolean> {
    if (!this.descriptor || !this.server || this.stopPromise) return Promise.resolve(false);
    return this.enqueueEventMutation(async () => {
      const live = this.events.some((entry) => entry.deliveryKey === deliveryKey && !entry.closed);
      const waiting = this.retries.some((entry) => entry.event.deliveryKey === deliveryKey);
      if (!live && !waiting) return false;
      await this.commitOutbox({
        events: this.events.map((entry) =>
          entry.deliveryKey === deliveryKey && !entry.closed
            ? { ...entry, closed: "revoked" as const }
            : entry,
        ),
        retries: this.retries.filter((entry) => entry.event.deliveryKey !== deliveryKey),
        settled: this.settle(deliveryKey, "revoked", reason, this.now()),
      });
      return true;
    });
  }

  /** Where a delivery stands: still under way, settled (how), or unknown to this outbox. */
  deliveryState(deliveryKey: string): "pending" | "not-ready" | OutboxSettledDelivery | undefined {
    // Before the outbox file is read nothing is known yet; never "unknown to this outbox".
    if (!this.eventOutboxReady) return "not-ready";
    if (
      this.events.some((entry) => entry.deliveryKey === deliveryKey && !entry.closed) ||
      this.retries.some((entry) => entry.event.deliveryKey === deliveryKey)
    )
      return "pending";
    const settled = this.settled.get(deliveryKey);
    return settled ? { ...settled } : undefined;
  }

  /** Whether this copy may still be sent: in this stream, not closed, not expired. */
  isEventLive(streamId: string, eventId: number): boolean {
    if (streamId !== this.eventStreamId) return false;
    const event = this.events.find((entry) => entry.id === eventId);
    const now = this.now();
    if (!event || !this.eventForDelivery(event, now)) return false;
    // About to be sent: it must not quietly expire mid-send.
    this.servedAt.set(event.id, now);
    return true;
  }

  eventForDelivery(event: GatewayControlEvent, now = this.now()): GatewayControlEvent | undefined {
    if (event.closed || (event.expiresAt !== undefined && now >= event.expiresAt)) return;
    return this.opts.projectEvent ? this.opts.projectEvent(event) : event;
  }

  private settle(
    deliveryKey: string,
    outcome: OutboxDeliveryOutcome,
    error: string | undefined,
    now: number,
  ): Map<string, OutboxSettledDelivery> {
    return rememberSettled(
      this.settled,
      deliveryKey,
      { outcome, at: now, ...(error ? { error: error.slice(0, 500) } : {}) },
      now,
    );
  }

  private notifyResult(deliveryKey: string, outcome: OutboxDeliveryOutcome, error?: string): void {
    for (const listener of [...this.resultListeners]) {
      try {
        listener({ deliveryKey, outcome, ...(error ? { error } : {}) });
      } catch (failure) {
        dlog("main", "im_gateway.event_result_listener.failed", { error: String(failure) });
      }
    }
  }

  /**
   * Persist the next outbox state and adopt it. Closed copies at the head are
   * acknowledged on the way: nothing will ever serve them, so they must not
   * hold capacity or the cursor.
   */
  private async commitOutbox(next: {
    events?: GatewayControlEvent[];
    nextEventId?: number;
    retries?: GatewayControlEventRetry[];
    settled?: Map<string, OutboxSettledDelivery>;
  }): Promise<void> {
    const events = [...(next.events ?? this.events)];
    let acknowledgedEventId = this.events.at(0)?.id ? this.events[0]!.id - 1 : this.nextEventId - 1;
    while (events[0]?.closed) acknowledgedEventId = events.shift()!.id;
    const nextEventId = next.nextEventId ?? this.nextEventId;
    if (events.length === 0) acknowledgedEventId = Math.max(acknowledgedEventId, nextEventId - 1);
    else acknowledgedEventId = events[0]!.id - 1;
    const outbox: GatewayControlEventOutbox = {
      version: GATEWAY_EVENT_OUTBOX_VERSION,
      streamId: this.eventStreamId,
      acknowledgedEventId,
      nextEventId,
      events,
      retries: next.retries ?? this.retries,
      settled: [...(next.settled ?? this.settled)],
    };
    await this.writeEventOutbox(outbox);
    this.restoreEventOutbox(outbox);
  }

  /** One timer for the next due moment: a retry copy, or a delivery's expiry. */
  private scheduleDeliveries(): void {
    if (this.deliveryTimer) clearTimeout(this.deliveryTimer);
    this.deliveryTimer = undefined;
    if (!this.eventOutboxReady || this.stopPromise) return;
    const moments = [
      ...this.retries.map((entry) => entry.dueAt),
      ...this.events
        .filter((entry) => !entry.closed && entry.expiresAt !== undefined)
        .map((entry) =>
          Math.max(
            entry.expiresAt!,
            (this.servedAt.get(entry.id) ?? Number.NEGATIVE_INFINITY) + SERVED_EXPIRY_GRACE_MS,
          ),
        ),
    ];
    if (moments.length === 0) return;
    const delay = Math.max(0, Math.min(...moments) - this.now());
    this.deliveryTimer = setTimeout(
      () => void this.runDueDeliveries(),
      Math.min(delay, 2 ** 31 - 1),
    );
    this.deliveryTimer.unref?.();
  }

  /** Test seam and timer body: append due retry copies, settle expired deliveries. */
  runDueDeliveries(): Promise<void> {
    if (!this.descriptor || !this.server || this.stopPromise) return Promise.resolve();
    return this.enqueueEventMutation(async () => {
      const now = this.now();
      const expired: string[] = [];
      let events = this.events.map((entry) => {
        if (entry.closed || entry.expiresAt === undefined || now < entry.expiresAt) return entry;
        // Read by the relay: its report may still come (a send in flight at the deadline).
        const served = this.servedAt.get(entry.id);
        if (served !== undefined && now < served + SERVED_EXPIRY_GRACE_MS) return entry;
        expired.push(entry.deliveryKey!);
        return { ...entry, closed: "expired" as const };
      });
      const retries: GatewayControlEventRetry[] = [];
      const appended: GatewayControlEvent[] = [];
      let nextEventId = this.nextEventId;
      for (const entry of this.retries) {
        if (entry.dueAt > now) retries.push(entry);
        else if (entry.event.expiresAt !== undefined && now >= entry.event.expiresAt)
          expired.push(entry.event.deliveryKey);
        else if (events.length >= MAX_GATEWAY_EVENTS) retries.push(entry);
        else {
          const copy = parseGatewayControlEvent({
            ...entry.event,
            id: nextEventId,
            createdAt: now,
          });
          nextEventId += 1;
          events = [...events, copy];
          appended.push(copy);
        }
      }
      if (expired.length === 0 && appended.length === 0) return;
      let settled = this.settled;
      for (const key of expired)
        settled = rememberSettled(settled, key, { outcome: "expired", at: now }, now);
      await this.commitOutbox({ events, nextEventId, retries, settled });
      for (const key of expired) this.notifyResult(key, "expired");
      if (appended.length > 0) this.wakeEventWaiters();
      for (const copy of appended)
        for (const listener of [...this.appendListeners]) {
          try {
            listener(copy);
          } catch (error) {
            dlog("main", "im_gateway.event_append_listener.failed", { error: String(error) });
          }
        }
    }).finally(() => this.scheduleDeliveries());
  }

  /** Stable identity required by delivery checkpoints for this durable event stream. */
  eventContext(): GatewayControlEventContext | undefined {
    return this.eventOutboxReady && this.eventStreamId
      ? { streamId: this.eventStreamId }
      : undefined;
  }

  /**
   * Confirm one fully delivered one-shot event without skipping an older event
   * that still belongs to the live watcher. Direct delivery is serialized, so
   * accepting only the current head preserves the same contiguous-ack rule as
   * the HTTP cursor.
   */
  acknowledgeDirectDelivery(eventId: number): Promise<boolean> {
    if (!this.descriptor || !this.server || this.stopPromise) return Promise.resolve(false);
    return this.enqueueEventMutation(async () => {
      if (!Number.isSafeInteger(eventId) || eventId < 1 || this.events.at(0)?.id !== eventId) {
        return false;
      }
      await this.persistAcknowledgement(eventId);
      return true;
    });
  }

  private async handleRequest(
    token: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json; charset=utf-8");

    if (!hasBearerToken(req, token)) {
      sendJson(res, 401, { error: "unauthorized" });
      req.resume();
      return;
    }

    try {
      if (req.method === "GET" && req.url === "/v1/status") {
        req.resume();
        sendJson(res, 200, await this.opts.status());
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/v1/events")) {
        req.resume();
        const url = new URL(req.url, "http://127.0.0.1");
        if (url.pathname !== "/v1/events") {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        const after = parseBoundedInteger(
          url.searchParams.get("after"),
          0,
          Number.MAX_SAFE_INTEGER,
        );
        const waitMs = parseBoundedInteger(url.searchParams.get("waitMs"), 0, 25_000);
        const resetCursor = after > this.nextEventId - 1;
        if (!resetCursor) await this.acknowledgeEvents(after);
        const page = resetCursor
          ? { events: [], cursor: after }
          : await this.eventsAfter(after, waitMs);
        sendJson(res, 200, {
          streamId: this.eventStreamId,
          events: page.events,
          cursor: page.cursor,
          ...(resetCursor ? { resetCursor: true } : {}),
        });
        return;
      }
      if (req.method === "POST" && req.url === "/v1/events/result") {
        const body = await readJsonBody(req, 16 * 1024);
        const parsed = parseOutboxRelayReport(body);
        if (
          !parsed ||
          !isPlainRecord(body) ||
          typeof body.streamId !== "string" ||
          !Number.isSafeInteger(body.eventId)
        ) {
          throw new GatewayControlRequestError("invalid event result", 400);
        }
        const report = {
          ...parsed,
          streamId: body.streamId,
          eventId: body.eventId as number,
          ...(typeof body.deliveryKey === "string" ? { deliveryKey: body.deliveryKey } : {}),
        };
        sendJson(res, 200, { recorded: await this.reportEventResult(report) });
        return;
      }
      if (req.method === "POST" && req.url === "/v1/events/live") {
        const body = await readJsonBody(req, 4 * 1024);
        const { streamId, eventId } = isPlainRecord(body) ? body : {};
        if (typeof streamId !== "string" || !Number.isSafeInteger(eventId)) {
          throw new GatewayControlRequestError("invalid event reference", 400);
        }
        sendJson(res, 200, { live: this.isEventLive(streamId, eventId as number) });
        return;
      }
      if (req.method === "POST" && req.url === "/v1/open") {
        req.resume();
        sendJson(res, 200, await this.opts.open());
        return;
      }
      if (req.method === "POST" && req.url === "/v1/close") {
        req.resume();
        await this.opts.close();
        sendJson(res, 200, { closed: true });
        return;
      }
      if (req.method === "POST" && req.url === "/v1/pairing-url") {
        req.resume();
        sendJson(res, 200, await this.opts.pairingUrl());
        return;
      }
      if (req.method === "POST" && req.url === "/v1/session/route" && this.opts.routeSession) {
        const body = parseSessionRouteRequest(await readJsonBody(req, 64 * 1024));
        if ((await this.opts.isSessionRouteReady?.()) === false) {
          throw new GatewayControlRequestError("会话路由正在启动，消息将稍后重试", 503);
        }
        sendJson(res, 200, await this.opts.routeSession(body));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/pet/chat/start" && this.opts.petChat) {
        const body = parsePetChatRequest(await readJsonBody(req, 32 * 1024 * 1024));
        await this.assertPetChatReady();
        sendJson(res, 202, this.chatRequests.start(body));
        return;
      }
      if (
        req.method === "GET" &&
        req.url?.startsWith("/v1/pet/chat/result/") &&
        this.opts.petChat
      ) {
        req.resume();
        const url = new URL(req.url, "http://127.0.0.1");
        const id = url.pathname.slice("/v1/pet/chat/result/".length);
        const waitMs = parseBoundedInteger(url.searchParams.get("waitMs"), 0, 25_000);
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once("close", onClose);
        try {
          const result = await this.chatRequests.poll(id, waitMs, abort.signal);
          sendJson(res, "pending" in result ? 202 : 200, result);
        } finally {
          res.off("close", onClose);
        }
        return;
      }
      if (req.method === "POST" && req.url === "/v1/pet/chat" && this.opts.petChat) {
        const body = parsePetChatRequest(await readJsonBody(req, 32 * 1024 * 1024));
        await this.assertPetChatReady();
        sendJson(res, 200, await this.opts.petChat(body));
        return;
      }
      req.resume();
      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      const status =
        error instanceof GatewayControlRequestError || error instanceof GatewayChatRequestError
          ? error.status
          : 500;
      sendJson(res, status, {
        error: "operation_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async assertPetChatReady(): Promise<void> {
    if ((await this.opts.isPetChatReady?.()) === false) {
      // Reject before creating a correlated ticket: a cached startup failure
      // would otherwise prevent the durable inbox from retrying once ready.
      throw new GatewayControlRequestError("Mimi Pet 正在启动，消息将稍后重试", 503);
    }
  }

  private prepareDescriptorParent(): void {
    const dir = dirname(this.opts.descriptorPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirInfo = lstatSync(dir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error(`IM gateway control descriptor parent is not a regular directory: ${dir}`);
    }
    if (process.platform !== "win32") chmodSync(dir, 0o700);
  }

  private assertDescriptorAvailable(
    own?: DesktopControlDescriptor,
  ): DesktopControlDescriptor | undefined {
    this.assertLegacyDesktopGatewayAvailable();
    const current = this.readDescriptor();
    if (current && current.token !== own?.token && isProcessAlive(current.pid)) {
      throw new Error(
        `IM gateway control descriptor belongs to a running desktop (PID ${current.pid})`,
      );
    }
    return current;
  }

  private assertLegacyDesktopGatewayAvailable(): void {
    const path =
      this.opts.legacyDesktopGatewayLockPath ??
      join(dirname(this.opts.descriptorPath), "gateway.lock");
    const raw = readOwnerOnlyControlFile(path, "IM gateway legacy instance lock");
    if (raw === undefined) return;
    const owner = parseLegacyGatewayOwner(raw);
    if (!owner) throw new Error("IM gateway legacy instance lock is invalid");
    // CLI gateways legitimately launch Desktop to obtain its control endpoint.
    // A different Desktop owner, however, may already have queued messages for
    // its still-live control server even when that server's descriptor is gone.
    if (
      owner.pid !== process.pid &&
      owner.owner.startsWith("CodeShell Desktop") &&
      isProcessAlive(owner.pid)
    ) {
      throw new Error(`IM gateway is owned by a running legacy desktop (PID ${owner.pid})`);
    }
  }

  private ensureDescriptor(descriptor: DesktopControlDescriptor): boolean {
    this.prepareDescriptorParent();
    const current = this.assertDescriptorAvailable(descriptor);
    if (
      current?.token === descriptor.token &&
      current.pid === descriptor.pid &&
      current.baseUrl === descriptor.baseUrl &&
      current.startedAt === descriptor.startedAt
    ) {
      return false;
    }
    this.writeDescriptor(descriptor);
    return true;
  }

  private startDescriptorHealthCheck(): void {
    if (this.descriptorHealthTimer) return;
    const intervalMs =
      this.opts.descriptorHealthCheckIntervalMs ?? DESCRIPTOR_HEALTH_CHECK_INTERVAL_MS;
    this.descriptorHealthTimer = setInterval(() => {
      if (!this.descriptor || !this.server?.listening || !this.instanceLease) return;
      try {
        const repaired = this.ensureDescriptor(this.descriptor);
        if (repaired || this.descriptorHealthError) {
          dlog("main", "im_gateway.control_descriptor.recovered", {
            path: this.opts.descriptorPath,
            repaired,
          });
        }
        this.descriptorHealthError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (this.descriptorHealthError !== message) {
          dlog("main", "im_gateway.control_descriptor.recovery_failed", {
            path: this.opts.descriptorPath,
            error: message,
          });
        }
        this.descriptorHealthError = message;
      }
    }, intervalMs);
    this.descriptorHealthTimer.unref?.();
  }

  private readDescriptor(): DesktopControlDescriptor | undefined {
    const raw = readOwnerOnlyControlFile(this.opts.descriptorPath, "IM gateway control descriptor");
    return raw === undefined ? undefined : parseControlDescriptor(raw);
  }

  private writeDescriptor(descriptor: DesktopControlDescriptor): void {
    try {
      const temporary = `${this.opts.descriptorPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        writeFileSync(temporary, `${JSON.stringify(descriptor, null, 2)}\n`, {
          encoding: "utf-8",
          mode: 0o600,
          flag: "wx",
        });
        renameSync(temporary, this.opts.descriptorPath);
        try {
          chmodSync(this.opts.descriptorPath, 0o600);
        } catch {
          // Best-effort on platforms without POSIX modes.
        }
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
    } catch (error) {
      throw new Error("Failed to atomically publish the IM gateway control descriptor", {
        cause: error,
      });
    }
  }

  private eventOutboxPath(): string {
    return `${this.opts.descriptorPath}.events`;
  }

  private readEventOutbox(): GatewayControlEventOutbox | undefined {
    const path = this.eventOutboxPath();
    let handle: number | undefined;
    try {
      const pathInfo = lstatSync(path);
      if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) {
        throw new Error(`Gateway event outbox is not a regular file: ${path}`);
      }
      if (process.platform !== "win32" && (pathInfo.mode & 0o077) !== 0) {
        throw new Error(`Gateway event outbox permissions must be 0600: ${path}`);
      }
      if (pathInfo.size > MAX_GATEWAY_EVENT_OUTBOX_BYTES) {
        throw new Error(`Gateway event outbox is too large: ${path}`);
      }
      const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
      handle = openSync(path, constants.O_RDONLY | noFollow);
      const openedInfo = fstatSync(handle);
      if (!openedInfo.isFile() || openedInfo.size > MAX_GATEWAY_EVENT_OUTBOX_BYTES) {
        throw new Error(`Gateway event outbox is not a bounded regular file: ${path}`);
      }
      const raw = readFileSync(handle, "utf-8");
      if (Buffer.byteLength(raw, "utf-8") > MAX_GATEWAY_EVENT_OUTBOX_BYTES) {
        throw new Error(`Gateway event outbox is too large: ${path}`);
      }
      return parseGatewayControlEventOutbox(raw, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    } finally {
      if (handle !== undefined) closeSync(handle);
    }
  }

  /**
   * Move an unreadable event outbox aside so start() can proceed with a fresh
   * one. The rename keeps the bytes beside the original for diagnosis; a
   * genuine I/O failure of the rename itself still propagates.
   */
  private quarantineEventOutbox(cause: unknown): void {
    const path = this.eventOutboxPath();
    const quarantinePath = `${path}.corrupt-${Date.now()}-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(path, quarantinePath);
    } catch (error) {
      // Already gone (racing cleanup); a fresh outbox is the right outcome.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    dlog("main", "im_gateway.event_outbox.quarantined", {
      path,
      quarantinePath,
      error: String(cause),
    });
  }

  private async writeEventOutbox(outbox: GatewayControlEventOutbox): Promise<void> {
    const validated = parseGatewayControlEventOutbox(JSON.stringify(outbox), "memory");
    const serialized = `${JSON.stringify(validated)}\n`;
    if (Buffer.byteLength(serialized, "utf-8") > MAX_GATEWAY_EVENT_OUTBOX_BYTES) {
      throw new Error("Gateway event outbox exceeds its size limit");
    }
    const path = this.eventOutboxPath();
    const dir = dirname(path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(dir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error(`Gateway event outbox parent is not a regular directory: ${dir}`);
    }
    try {
      await chmod(dir, 0o700);
    } catch {
      // Best-effort on platforms without POSIX modes.
    }

    const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, serialized, {
        encoding: "utf-8",
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporary, path);
      try {
        await chmod(path, 0o600);
      } catch {
        // Best-effort on platforms without POSIX modes.
      }
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private restoreEventOutbox(outbox: GatewayControlEventOutbox): void {
    this.eventStreamId = outbox.streamId;
    this.nextEventId = outbox.nextEventId;
    this.events.splice(0, this.events.length, ...outbox.events);
    this.retries = [...outbox.retries];
    this.settled = new Map(outbox.settled);
  }

  private acknowledgeEvents(after: number): Promise<void> {
    return this.enqueueEventMutation(() => this.persistAcknowledgement(after));
  }

  private async persistAcknowledgement(after: number): Promise<void> {
    const acknowledgedEventId = this.events.at(0)?.id
      ? this.events[0]!.id - 1
      : this.nextEventId - 1;
    const latestPublishedEventId = this.nextEventId - 1;
    // A high cursor can belong to a replaced stream. The response still
    // returns our streamId so the client can reset, but it must not erase this
    // stream's events. Repeated/older acknowledgements are no-ops.
    if (after <= acknowledgedEventId || after > latestPublishedEventId) return;
    // A copy acknowledged without a result report: past its expiry it expired;
    // otherwise the relay may or may not have sent it.
    const now = this.now();
    const unreported = this.events
      // Events restored from an older outbox may have no key: nobody to tell.
      .filter((event) => event.id <= after && !event.closed && event.deliveryKey !== undefined)
      .map((event) => ({
        key: event.deliveryKey!,
        outcome: (event.expiresAt !== undefined && now >= event.expiresAt
          ? "expired"
          : "unknown") as OutboxDeliveryOutcome,
      }));
    let settled = this.settled;
    for (const { key, outcome } of unreported)
      settled = rememberSettled(settled, key, { outcome, at: now }, now);
    await this.commitOutbox({ events: this.events.filter((event) => event.id > after), settled });
    for (const id of [...this.servedAt.keys()]) if (id <= after) this.servedAt.delete(id);
    for (const { key, outcome } of unreported) this.notifyResult(key, outcome);
  }

  private enqueueEventMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.eventMutationTail.catch(() => undefined).then(operation);
    this.eventMutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * The copies after `after` the relay may send, and the cursor past
   * everything read: closed (revoked, settled, retried) and expired copies
   * are skipped, never served, and acknowledged with the rest.
   */
  private async eventsAfter(
    after: number,
    waitMs: number,
  ): Promise<{ events: GatewayControlEvent[]; cursor: number }> {
    const read = () => {
      const now = this.now();
      const pending = this.events.filter((event) => event.id > after);
      const served = pending.flatMap((event) => this.eventForDelivery(event, now) ?? []);
      for (const event of served) this.servedAt.set(event.id, now);
      return {
        events: served.map(({ closed: _closed, ...event }) => event),
        cursor: pending.at(-1)?.id ?? after,
      };
    };
    const immediate = read();
    if (immediate.cursor > after || waitMs === 0 || !this.server) return immediate;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.eventWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      this.eventWaiters.add(done);
    });
    return read();
  }

  private wakeEventWaiters(): void {
    for (const wake of [...this.eventWaiters]) wake();
  }

  private removeOwnDescriptor(token: string): void {
    try {
      const current = this.readDescriptor();
      if (current?.token === token) rmSync(this.opts.descriptorPath, { force: true });
    } catch {
      // Already removed, malformed, or replaced by a newer desktop instance.
    }
  }
}

/** Never follow a link, allocate an unbounded read, or trust a replaced inode. */
function readOwnerOnlyControlFile(path: string, label: string): string | undefined {
  let handle: number | undefined;
  try {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(`${label} is not a regular file`);
    }
    if (process.platform !== "win32" && (entry.mode & 0o077) !== 0) {
      throw new Error(`${label} permissions must be 0600`);
    }
    if (entry.size > MAX_DESKTOP_CONTROL_DESCRIPTOR_BYTES) {
      throw new Error(`${label} exceeds its size limit`);
    }
    handle = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(handle);
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      (process.platform !== "win32" && (opened.mode & 0o077) !== 0) ||
      opened.size > MAX_DESKTOP_CONTROL_DESCRIPTOR_BYTES
    ) {
      throw new Error(`${label} changed while opening`);
    }
    const buffer = Buffer.alloc(MAX_DESKTOP_CONTROL_DESCRIPTOR_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytes = readSync(handle, buffer, length, buffer.length - length, length);
      if (!bytes) break;
      length += bytes;
    }
    if (length > MAX_DESKTOP_CONTROL_DESCRIPTOR_BYTES) {
      throw new Error(`${label} exceeds its size limit`);
    }
    return buffer.toString("utf-8", 0, length);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

function parseLegacyGatewayOwner(raw: string): { pid: number; owner: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !isPlainRecord(value) ||
    value.version !== 1 ||
    !Number.isSafeInteger(value.pid) ||
    Number(value.pid) < 1 ||
    typeof value.owner !== "string" ||
    !value.owner ||
    value.owner.length > 256 ||
    /[\0\r\n]/u.test(value.owner) ||
    typeof value.token !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      value.token,
    ) ||
    typeof value.startedAt !== "number" ||
    !Number.isFinite(value.startedAt)
  ) {
    return undefined;
  }
  return { pid: Number(value.pid), owner: value.owner };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseControlDescriptor(raw: string): DesktopControlDescriptor | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !isPlainRecord(value) ||
    value.version !== DESKTOP_CONTROL_PROTOCOL_VERSION ||
    !Number.isSafeInteger(value.pid) ||
    Number(value.pid) < 1 ||
    typeof value.baseUrl !== "string" ||
    typeof value.token !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.token) ||
    typeof value.startedAt !== "number" ||
    !Number.isFinite(value.startedAt)
  ) {
    return undefined;
  }
  try {
    const url = new URL(value.baseUrl);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      !url.port ||
      url.pathname !== "/" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return value as unknown as DesktopControlDescriptor;
}

function parseGatewayControlEventOutbox(raw: string, source: string): GatewayControlEventOutbox {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid Gateway event outbox JSON: ${source}`, { cause: error });
  }
  if (!isPlainRecord(value)) {
    throw new Error(`Invalid Gateway event outbox: ${source}`);
  }
  const legacy = value.version === 1;
  // Version 2 had no retry copies or settled deliveries yet.
  const allowedKeys = legacy
    ? ["version", "streamId", "nextEventId", "events"]
    : value.version === 2
      ? ["version", "streamId", "acknowledgedEventId", "nextEventId", "events"]
      : [
          "version",
          "streamId",
          "acknowledgedEventId",
          "nextEventId",
          "events",
          "retries",
          "settled",
        ];
  if (
    !hasOnlyKeys(value, allowedKeys) ||
    (!legacy && value.version !== 2 && value.version !== GATEWAY_EVENT_OUTBOX_VERSION) ||
    typeof value.streamId !== "string" ||
    !GATEWAY_EVENT_STREAM_ID_RE.test(value.streamId) ||
    !Number.isSafeInteger(value.nextEventId) ||
    Number(value.nextEventId) < 1 ||
    !Array.isArray(value.events) ||
    value.events.length > MAX_GATEWAY_EVENTS
  ) {
    throw new Error(`Invalid Gateway event outbox: ${source}`);
  }
  const events = value.events.map(parseGatewayControlEvent);
  const acknowledgedEventId = legacy
    ? (events.at(0)?.id ?? 1) - 1
    : Number(value.acknowledgedEventId);
  if (
    !Number.isSafeInteger(acknowledgedEventId) ||
    acknowledgedEventId < 0 ||
    acknowledgedEventId >= Number(value.nextEventId)
  ) {
    throw new Error(`Gateway event outbox acknowledgement is invalid: ${source}`);
  }
  for (let index = 1; index < events.length; index++) {
    if (events[index]!.id !== events[index - 1]!.id + 1) {
      throw new Error(`Gateway event outbox ids are not contiguous: ${source}`);
    }
  }
  if (events.at(0)?.id !== undefined && events[0]!.id !== acknowledgedEventId + 1) {
    throw new Error(`Gateway event outbox first id is invalid: ${source}`);
  }
  const expectedNextEventId = events.length > 0 ? events.at(-1)!.id + 1 : acknowledgedEventId + 1;
  if (value.nextEventId !== expectedNextEventId || !Number.isSafeInteger(expectedNextEventId)) {
    throw new Error(`Gateway event outbox cursor is invalid: ${source}`);
  }
  const rawRetries = value.retries ?? [];
  const rawSettled = value.settled ?? [];
  if (
    !Array.isArray(rawRetries) ||
    rawRetries.length > MAX_GATEWAY_EVENTS ||
    !Array.isArray(rawSettled) ||
    rawSettled.length > 1_000
  ) {
    throw new Error(`Invalid Gateway event outbox deliveries: ${source}`);
  }
  return {
    version: GATEWAY_EVENT_OUTBOX_VERSION,
    streamId: value.streamId,
    acknowledgedEventId,
    nextEventId: value.nextEventId as number,
    events,
    retries: rawRetries.map(parseGatewayControlEventRetry),
    settled: rawSettled.map(parseSettledDelivery),
  };
}

function parseGatewayControlEventRetry(value: unknown): GatewayControlEventRetry {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, ["event", "dueAt"]) ||
    !isPlainRecord(value.event)
  )
    throw new Error("Invalid Gateway event retry");
  const {
    id: _id,
    closed: _closed,
    ...event
  } = parseGatewayControlEvent({ ...value.event, id: 1 });
  if (!event.deliveryKey || event.attempt === undefined || !Number.isSafeInteger(value.dueAt))
    throw new Error("Invalid Gateway event retry");
  return {
    event: { ...event, deliveryKey: event.deliveryKey, attempt: event.attempt },
    dueAt: value.dueAt as number,
  };
}

export function parseGatewayControlEvent(value: unknown): GatewayControlEvent {
  if (!isPlainRecord(value)) throw new Error("Invalid Gateway control event");
  const rawAttachments = value.attachments ?? [];
  if (
    !hasOnlyKeys(value, [
      "id",
      "createdAt",
      "deliveryKey",
      "type",
      "text",
      "title",
      "button",
      "attachments",
      "target",
      "expiresAt",
      "maxAttempts",
      "attempt",
      "closed",
    ]) ||
    (value.expiresAt !== undefined && !Number.isSafeInteger(value.expiresAt)) ||
    (value.maxAttempts !== undefined &&
      (!Number.isSafeInteger(value.maxAttempts) ||
        Number(value.maxAttempts) < 1 ||
        Number(value.maxAttempts) > MAX_OUTBOX_ATTEMPTS)) ||
    (value.attempt !== undefined &&
      (!Number.isSafeInteger(value.attempt) || Number(value.attempt) < 1)) ||
    (value.closed !== undefined &&
      value.closed !== "retried" &&
      !isOutboxDeliveryOutcome(value.closed)) ||
    !Number.isSafeInteger(value.id) ||
    Number(value.id) < 1 ||
    !Number.isSafeInteger(value.createdAt) ||
    Number(value.createdAt) < 0 ||
    typeof value.type !== "string" ||
    !GATEWAY_EVENT_TYPES.has(value.type as GatewayControlEventInput["type"]) ||
    typeof value.text !== "string" ||
    !value.text.trim() ||
    value.text.length > MAX_GATEWAY_EVENT_TEXT_LENGTH ||
    GATEWAY_EVENT_CONTROL_CHARACTER_RE.test(value.text) ||
    (value.deliveryKey !== undefined &&
      (typeof value.deliveryKey !== "string" ||
        !GATEWAY_EVENT_DELIVERY_KEY_RE.test(value.deliveryKey))) ||
    (value.title !== undefined && !isValidGatewayEventLabel(value.title)) ||
    (value.button !== undefined && !isValidGatewayEventButton(value.button)) ||
    (value.target !== undefined && !isValidGatewayEventTarget(value.target)) ||
    !Array.isArray(rawAttachments) ||
    rawAttachments.length > 4
  ) {
    throw new Error("Invalid Gateway control event");
  }
  const attachments = rawAttachments.map(parseGatewayControlEventAttachment);
  return {
    id: value.id as number,
    createdAt: value.createdAt as number,
    type: value.type as GatewayControlEventInput["type"],
    text: value.text,
    ...(value.deliveryKey === undefined ? {} : { deliveryKey: value.deliveryKey as string }),
    ...(value.title === undefined ? {} : { title: value.title as string }),
    ...(value.button === undefined
      ? {}
      : { button: { ...(value.button as { text: string; url: string }) } }),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(value.target === undefined
      ? {}
      : { target: { ...(value.target as { channel: string; target: string }) } }),
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt as number }),
    ...(value.maxAttempts === undefined ? {} : { maxAttempts: value.maxAttempts as number }),
    ...(value.attempt === undefined ? {} : { attempt: value.attempt as number }),
    ...(value.closed === undefined
      ? {}
      : { closed: value.closed as NonNullable<GatewayControlEvent["closed"]> }),
  };
}

function parseGatewayControlEventAttachment(value: unknown): GatewayControlEventAttachment {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, ["kind", "name", "mimeType", "size", "path"]) ||
    typeof value.kind !== "string" ||
    !["image", "file", "audio", "video"].includes(value.kind) ||
    typeof value.name !== "string" ||
    !value.name.trim() ||
    value.name.length > 255 ||
    /[\\/\u0000-\u001f\u007f]/u.test(value.name) ||
    typeof value.mimeType !== "string" ||
    !value.mimeType.trim() ||
    value.mimeType.length > 255 ||
    /[\u0000-\u001f\u007f]/u.test(value.mimeType) ||
    (value.kind === "image" && !value.mimeType.startsWith("image/")) ||
    (value.kind === "audio" && !value.mimeType.startsWith("audio/")) ||
    (value.kind === "video" && !value.mimeType.startsWith("video/")) ||
    !Number.isSafeInteger(value.size) ||
    Number(value.size) < 1 ||
    Number(value.size) > MAX_GATEWAY_EVENT_ATTACHMENT_BYTES ||
    typeof value.path !== "string" ||
    value.path.length > 32_768 ||
    value.path.includes("\0") ||
    !isAbsolute(value.path)
  ) {
    throw new Error("Invalid Gateway control event attachment");
  }
  return {
    kind: value.kind as PetChatControlAttachmentKind,
    name: value.name,
    mimeType: value.mimeType,
    size: value.size as number,
    path: value.path,
  };
}

function isValidGatewayEventLabel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Boolean(value.trim()) &&
    value.length <= 256 &&
    !GATEWAY_EVENT_CONTROL_CHARACTER_RE.test(value)
  );
}

function isValidGatewayEventButton(value: unknown): value is { text: string; url: string } {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, ["text", "url"]) ||
    !isValidGatewayEventLabel(value.text) ||
    typeof value.url !== "string" ||
    value.url.length > 2_048
  ) {
    return false;
  }
  try {
    const url = new URL(value.url);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

function validOptionalRouteField(value: unknown, limit: number): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.trim().length > 0 &&
    value.length <= limit && !GATEWAY_EVENT_CONTROL_CHARACTER_RE.test(value));
}

function isValidGatewayEventTarget(value: unknown): value is { channel: string; target: string } {
  return (
    isPlainRecord(value) &&
    hasOnlyKeys(value, ["channel", "target", "accountId", "threadId"]) &&
    validOptionalRouteField(value.accountId, 128) &&
    validOptionalRouteField(value.threadId, 256) &&
    typeof value.channel === "string" &&
    /^[a-z0-9_-]{1,64}$/u.test(value.channel) &&
    typeof value.target === "string" &&
    Boolean(value.target.trim()) &&
    value.target.length <= 4_096 &&
    !GATEWAY_EVENT_CONTROL_CHARACTER_RE.test(value.target)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key));
}

function parseBoundedInteger(value: string | null, min: number, max: number): number {
  if (value === null || value === "") return min;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new GatewayControlRequestError("invalid event cursor or waitMs");
  }
  return parsed;
}

class GatewayControlRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentType = String(req.headers["content-type"] ?? "")
    .split(";", 1)[0]
    ?.trim();
  if (contentType !== "application/json") {
    req.resume();
    throw new GatewayControlRequestError("content-type must be application/json", 415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > maxBytes) {
      req.resume();
      throw new GatewayControlRequestError("request body is too large", 413);
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    throw new GatewayControlRequestError("request body is not valid JSON");
  }
}

function parsePetChatRequest(value: unknown): PetChatControlRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid Mimi Pet request");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.message !== "string" ||
    record.message.length > 100_000 ||
    (record.attachments !== undefined && !Array.isArray(record.attachments))
  ) {
    throw new GatewayControlRequestError("invalid Mimi Pet request");
  }
  const attachments = (record.attachments ?? []) as unknown[];
  if (attachments.length > 4) throw new GatewayControlRequestError("too many attachments");
  const parsedAttachments = attachments.map((attachment) => {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
      throw new GatewayControlRequestError("invalid attachment");
    }
    const item = attachment as Record<string, unknown>;
    if (
      typeof item.id !== "string" ||
      !["image", "file", "audio", "video"].includes(String(item.kind)) ||
      typeof item.size !== "number" ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      typeof item.dataBase64 !== "string" ||
      (item.name !== undefined && typeof item.name !== "string") ||
      (item.mimeType !== undefined && typeof item.mimeType !== "string")
    ) {
      throw new GatewayControlRequestError("invalid attachment");
    }
    return item as unknown as PetChatControlAttachment;
  });
  if (!record.message.trim() && parsedAttachments.length === 0) {
    throw new GatewayControlRequestError("message or attachment is required");
  }
  const origin = parseOrigin(record.origin);
  return {
    message: record.message,
    ...(parsedAttachments.length > 0 ? { attachments: parsedAttachments } : {}),
    ...(origin ? { origin } : {}),
  };
}

function parseOrigin(value: unknown): PetChatControlRequest["origin"] | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid message origin");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) =>
        key !== "channel" &&
        key !== "target" &&
        key !== "senderId" &&
        key !== "isDirectMessage" &&
        key !== "accountId" &&
        key !== "threadId" &&
        key !== "messageId" &&
        key !== "capabilities" &&
        key !== "channels",
    ) ||
    typeof record.channel !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(record.channel) ||
    typeof record.target !== "string" ||
    typeof record.senderId !== "string" ||
    !validOptionalRouteField(record.accountId, 128) ||
    !validOptionalRouteField(record.threadId, 256) ||
    (record.isDirectMessage !== undefined && typeof record.isDirectMessage !== "boolean") ||
    (record.messageId !== undefined && typeof record.messageId !== "string") ||
    (record.channels !== undefined && !Array.isArray(record.channels)) ||
    record.capabilities === undefined
  ) {
    throw new GatewayControlRequestError("invalid message origin");
  }
  const capabilities = parseChannelCapabilities(record.capabilities);
  const channels = parseGatewayChannels(record.channels, record.channel, capabilities);
  return {
    channel: record.channel,
    target: record.target,
    senderId: record.senderId,
    ...(record.accountId && { accountId: record.accountId }),
    ...(record.threadId && { threadId: record.threadId }),
    ...(typeof record.isDirectMessage === "boolean"
      ? { isDirectMessage: record.isDirectMessage }
      : {}),
    ...(record.messageId ? { messageId: record.messageId } : {}),
    capabilities,
    ...(channels ? { channels } : {}),
  };
}

function parseGatewayChannels(
  value: unknown,
  currentChannel: string,
  currentCapabilities: PetChatControlChannelCapabilities,
): PetChatControlGatewayChannel[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new GatewayControlRequestError("invalid Gateway channel catalog");
  }
  const seen = new Set<string>();
  const channels = value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new GatewayControlRequestError("invalid Gateway channel catalog");
    }
    const record = entry as Record<string, unknown>;
    if (
      Object.keys(record).some((key) => key !== "channel" && key !== "capabilities") ||
      typeof record.channel !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(record.channel) ||
      record.capabilities === undefined ||
      seen.has(record.channel)
    ) {
      throw new GatewayControlRequestError("invalid Gateway channel catalog");
    }
    seen.add(record.channel);
    const capabilities = parseChannelCapabilities(record.capabilities);
    if (
      record.channel === currentChannel &&
      !sameChannelCapabilities(capabilities, currentCapabilities)
    ) {
      throw new GatewayControlRequestError(
        "Gateway channel catalog contradicts the current route capability",
      );
    }
    return {
      channel: record.channel,
      capabilities: record.channel === currentChannel ? currentCapabilities : capabilities,
    };
  });
  if (!seen.has(currentChannel)) {
    throw new GatewayControlRequestError("Gateway channel catalog omits the current route");
  }
  return channels;
}

function sameChannelCapabilities(
  left: PetChatControlChannelCapabilities,
  right: PetChatControlChannelCapabilities,
): boolean {
  return (
    left.inbound.attachments.join("\0") === right.inbound.attachments.join("\0") &&
    left.outbound.proactive === right.outbound.proactive &&
    left.outbound.direct === right.outbound.direct &&
    left.outbound.maxTextLength === right.outbound.maxTextLength &&
    left.outbound.button === right.outbound.button &&
    left.outbound.attachments.join("\0") === right.outbound.attachments.join("\0") &&
    left.outbound.maxAttachments === right.outbound.maxAttachments &&
    left.outbound.maxAttachmentBytes === right.outbound.maxAttachmentBytes
  );
}

function parseChannelCapabilities(value: unknown): PetChatControlChannelCapabilities {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid channel capabilities");
  }
  const record = value as Record<string, unknown>;
  const inbound = parseCapabilityDirection(record.inbound, false);
  const outbound = parseCapabilityDirection(record.outbound, true);
  return {
    inbound: { text: true, attachments: inbound.attachments },
    outbound: {
      text: true,
      ...(outbound.proactive === undefined ? {} : { proactive: outbound.proactive }),
      ...(outbound.direct === undefined ? {} : { direct: outbound.direct }),
      ...(outbound.maxTextLength === undefined ? {} : { maxTextLength: outbound.maxTextLength }),
      button: outbound.button!,
      attachments: outbound.attachments,
      ...(outbound.maxAttachments === undefined ? {} : { maxAttachments: outbound.maxAttachments }),
      ...(outbound.maxAttachmentBytes === undefined
        ? {}
        : { maxAttachmentBytes: outbound.maxAttachmentBytes }),
    },
  };
}

function parseCapabilityDirection(
  value: unknown,
  outbound: boolean,
): {
  attachments: PetChatControlAttachmentKind[];
  button?: "native" | "link";
  proactive?: boolean;
  direct?: boolean;
  maxTextLength?: number;
  maxAttachments?: number;
  maxAttachmentBytes?: number;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid channel capabilities");
  }
  const record = value as Record<string, unknown>;
  const allowedKeys = outbound
    ? new Set([
        "text",
        "attachments",
        "button",
        "proactive",
        "direct",
        "maxTextLength",
        "maxAttachments",
        "maxAttachmentBytes",
      ])
    : new Set(["text", "attachments"]);
  if (
    // An unknown boolean outbound flag from a newer Gateway is ignored (and dropped below) so
    // additive capability flags never break older peers; any other unknown key or value shape is
    // still rejected. This tolerance is only safe for flags whose ABSENCE is the conservative
    // default. A future restrictive flag (e.g. `restricted: true`) must not rely on it: an older
    // parser would drop it and behave permissively.
    Object.keys(record).some(
      (key) => !allowedKeys.has(key) && !(outbound && typeof record[key] === "boolean"),
    ) ||
    record.text !== true ||
    !Array.isArray(record.attachments) ||
    record.attachments.length > 4 ||
    !record.attachments.every((kind) =>
      ["image", "file", "audio", "video"].includes(String(kind)),
    ) ||
    new Set(record.attachments).size !== record.attachments.length ||
    (outbound && record.button !== "native" && record.button !== "link") ||
    (!outbound && record.button !== undefined) ||
    (record.proactive !== undefined && (!outbound || typeof record.proactive !== "boolean")) ||
    (record.direct !== undefined && (!outbound || typeof record.direct !== "boolean")) ||
    (record.maxTextLength !== undefined &&
      (!outbound ||
        !Number.isSafeInteger(record.maxTextLength) ||
        Number(record.maxTextLength) < 1 ||
        Number(record.maxTextLength) > 8_000)) ||
    (record.maxAttachments !== undefined &&
      (!outbound ||
        !Number.isSafeInteger(record.maxAttachments) ||
        Number(record.maxAttachments) < 1 ||
        Number(record.maxAttachments) > 4)) ||
    (record.maxAttachmentBytes !== undefined &&
      (!outbound ||
        !Number.isSafeInteger(record.maxAttachmentBytes) ||
        Number(record.maxAttachmentBytes) < 1 ||
        Number(record.maxAttachmentBytes) > 10 * 1024 * 1024))
  ) {
    throw new GatewayControlRequestError("invalid channel capabilities");
  }
  return {
    attachments: record.attachments as PetChatControlAttachmentKind[],
    ...(outbound ? { button: record.button as "native" | "link" } : {}),
    ...(typeof record.proactive === "boolean" ? { proactive: record.proactive } : {}),
    ...(typeof record.direct === "boolean" ? { direct: record.direct } : {}),
    ...(typeof record.maxTextLength === "number" ? { maxTextLength: record.maxTextLength } : {}),
    ...(typeof record.maxAttachments === "number" ? { maxAttachments: record.maxAttachments } : {}),
    ...(typeof record.maxAttachmentBytes === "number"
      ? { maxAttachmentBytes: record.maxAttachmentBytes }
      : {}),
  };
}

function hasBearerToken(req: IncomingMessage, expected: string): boolean {
  const raw = req.headers.authorization;
  if (!raw?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(raw.slice("Bearer ".length), "utf-8");
  const target = Buffer.from(expected, "utf-8");
  return supplied.length === target.length && timingSafeEqual(supplied, target);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export interface SessionRouteControlRequest {
  channel: string;
  target: string;
  senderId: string;
  messageId?: string;
  text: string;
  hasAttachments?: boolean;
  isDirectMessage: boolean;
}

function boundedField(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new GatewayControlRequestError("invalid session route request", 400);
  }
  return value;
}

function parseSessionRouteRequest(body: unknown): SessionRouteControlRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new GatewayControlRequestError("invalid session route request", 400);
  }
  const input = body as Record<string, unknown>;
  if (typeof input.isDirectMessage !== "boolean") {
    throw new GatewayControlRequestError("invalid session route request", 400);
  }
  if (input.messageId !== undefined && typeof input.messageId !== "string") {
    throw new GatewayControlRequestError("invalid session route request", 400);
  }
  if (input.hasAttachments !== undefined && typeof input.hasAttachments !== "boolean") {
    throw new GatewayControlRequestError("invalid session route request", 400);
  }
  // Attachment-only messages also probe routing before reaching their destination.
  // Their bytes remain in the gateway; the bound runner validates supported content.
  if (typeof input.text !== "string" || input.text.length > 32_000) {
    throw new GatewayControlRequestError("invalid session route request", 400);
  }
  return {
    channel: boundedField(input.channel, 64),
    target: boundedField(input.target, 256),
    senderId: boundedField(input.senderId, 256),
    ...(input.messageId ? { messageId: input.messageId.slice(0, 256) } : {}),
    text: input.text,
    ...(input.hasAttachments === true ? { hasAttachments: true } : {}),
    isDirectMessage: input.isDirectMessage,
  };
}
