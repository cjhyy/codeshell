import { recordBrowserActivity } from "./activity.js";
import type {
  BrowserTakeoverReason,
  BrowserTakeoverReceipt,
  BrowserSnapshot,
} from "@cjhyy/code-shell-core";
import { captureTakeoverTarget } from "./takeover-target.js";
import { browserTakeovers } from "./takeover.js";
import {
  withBrowserDownloads,
  releaseBrowserDownloads,
} from "../browser-driver/electron-download.js";
import { runBrowserInput } from "../browser-driver/input-control.js";
import { readDesktopCookie } from "../credential-file-client.js";
import { isRestorableCookieJar, restoreCookiesToBrowser } from "../credentials-service.js";
import { app } from "electron";
import { resolveAutomationPartition } from "./automation-partition.js";
export { partitionForAutomation } from "./automation-partition.js";
import { randomUUID } from "node:crypto";
import {
  backgroundBrowserRuntime,
  type BackgroundBrowserLease,
} from "../browser-driver/background-runtime.js";
import {
  dispatchBrowserBridgeAction,
  type BrowserActionRequest,
} from "../browser-driver/automation-host.js";

interface JobBrowser {
  lease: BackgroundBrowserLease;
  partition: string;
  sessionId?: string;
  handoffId?: string;
  used: boolean;
  credential?: Promise<{ ok: boolean; count?: number; verified?: number; error?: string }>;
}

/** One instance per private scheduler connection. A run token grants only its own window. */
export class AutomationBrowsers {
  private readonly leases = new Map<string, JobBrowser>();

  private generation = 0;
  constructor(
    private readonly notifyHandoff?: (sessionId: string, receipt: BrowserTakeoverReceipt) => void,
  ) {}

  async open(input: unknown, signal?: AbortSignal): Promise<string> {
    const binding =
      typeof input === "object" && input !== null
        ? (input as { jobId?: unknown; sessionId?: unknown })
        : undefined;
    const jobId = binding ? binding.jobId : input;
    const sessionId = binding?.sessionId;
    if (binding && (typeof sessionId !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(sessionId)))
      throw new Error("Invalid automation session");
    if (typeof jobId !== "string" || !jobId.trim() || jobId.length > 256)
      throw new Error("Invalid automation job identity");
    const token = randomUUID();
    const generation = this.generation;
    signal?.throwIfAborted();
    const partition = await resolveAutomationPartition(jobId, app.getPath("sessionData"));
    signal?.throwIfAborted();
    if (this.generation !== generation) throw new Error("Automation scheduler disconnected");
    this.leases.set(token, {
      partition,
      sessionId: typeof sessionId === "string" ? sessionId : undefined,
      used: false,
      lease: backgroundBrowserRuntime.acquire({
        ownerId: token,
        partition,
        title: "CodeShell 自动化",
        unattended: true,
      }),
    });
    return token;
  }

  async inject(input: unknown, signal: AbortSignal) {
    const { token, cwd, id, scope, approval } = input as Record<string, unknown>;
    const job = typeof token === "string" ? this.leases.get(token) : undefined;
    if (
      !job ||
      job.used ||
      job.credential ||
      typeof cwd !== "string" ||
      typeof id !== "string" ||
      typeof approval !== "string" ||
      !approval ||
      (scope !== "full" && scope !== "project")
    )
      return { ok: false, error: "A job credential must be approved and selected before browsing" };
    signal.throwIfAborted();
    job.credential = (async () => {
      const resolved = await readDesktopCookie(cwd, id, scope, approval);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      if (!isRestorableCookieJar(resolved.jar))
        return { ok: false, error: "Invalid Cookie credential" };
      const { session } = await import("electron");
      signal.throwIfAborted();
      if (this.leases.get(token as string) !== job) throw new Error("Automation browser run ended");
      const result = await restoreCookiesToBrowser(
        resolved.jar,
        resolved.switchMode,
        session.fromPartition(job.partition),
      );
      if (result.failed || !result.count || result.verified !== result.count)
        return { ok: false, error: "Job Cookie credential could not be verified" };
      return {
        ok: true,
        count: result.count,
        verified: result.verified,
        partition: job.partition,
        target: "partition-only",
      };
    })().catch((error: unknown) => ({
      ok: false,
      error: error instanceof Error ? error.message : "Credential restore failed",
    }));
    return job.credential;
  }

  async act(input: unknown, signal: AbortSignal) {
    const { token, request } = input as { token: string; request: BrowserActionRequest };
    const job = this.leases.get(token);
    if (!job) throw new Error("Automation browser run ended");
    signal.throwIfAborted();
    if (request.action === "takeoverStatus")
      return browserTakeovers.status(
        token,
        request.takeoverId ?? "",
        request.timeoutMs,
        request.cancelTakeover,
      );
    if (job.handoffId && browserTakeovers.waiting(token)) {
      if (request.action === "listTabs") return [];
      const { takeover } = await browserTakeovers.status(token, job.handoffId);
      return {
        ok: false,
        code: "NEEDS_HUMAN",
        detail: "The user is operating this job's browser.",
        takeover,
      };
    }
    job.used = true;
    const result = await withBrowserDownloads(token, request, () =>
      runBrowserInput(
        undefined,
        request.action,
        async (current) => {
          if (job.credential && !(await job.credential).ok)
            throw new Error("Job Cookie credential incomplete");
          current.throwIfAborted();
          if (this.leases.get(token) !== job) throw new Error("Automation browser run ended");
          const cancel = () => backgroundBrowserRuntime.cancelPending(token);
          current.addEventListener("abort", cancel, { once: true });
          try {
            if (request.action === "requestTakeover" && job.sessionId)
              return JSON.stringify(
                await this.handoff(token, job, request.reason ?? "other", current),
              );
            if (["requestTakeover", "resumeControl", "upload"].includes(request.action))
              return JSON.stringify({
                ok: false,
                code: "NEEDS_HUMAN",
                detail: "This unattended job needs human input.",
              });
            const reply = await dispatchBrowserBridgeAction(request, job.lease.bridge);
            current.throwIfAborted();
            if (job.sessionId && request.action === "snapshot") {
              const snapshot = JSON.parse(reply) as BrowserSnapshot;
              if (snapshot.needsHuman) {
                const handoff = await this.handoff(token, job, "login", current);
                return JSON.stringify({ ...snapshot, takeover: handoff.takeover });
              }
            }
            if (job.sessionId)
              recordBrowserActivity(
                job.sessionId,
                request,
                job.lease.takeoverContents?.(),
                reply,
                () =>
                  !current.aborted &&
                  this.leases.get(token) === job &&
                  !browserTakeovers.waiting(token),
              );
            return reply;
          } finally {
            current.removeEventListener("abort", cancel);
          }
        },
        { signal, expiresAt: request.expiresAt },
      ),
    );
    return JSON.parse(result);
  }

  private async handoff(
    token: string,
    job: JobBrowser,
    reason: BrowserTakeoverReason,
    signal: AbortSignal,
  ) {
    if (job.handoffId && browserTakeovers.waiting(token))
      return browserTakeovers.status(token, job.handoffId);
    const sessionId = job.sessionId!;
    const id = randomUUID();
    job.handoffId = id;
    const result = await browserTakeovers.start(sessionId, token, id, reason, async () => {
      signal.throwIfAborted();
      await job.lease.show();
      signal.throwIfAborted();
      const page = job.lease.takeoverContents?.();
      if (!page || page.isDestroyed() || !this.leases.has(token))
        throw new Error("Automation browser closed");
      return captureTakeoverTarget(
        page,
        async () => {
          const { BrowserWindow } = await import("electron");
          const win = BrowserWindow.fromWebContents(page);
          if (win && !win.isDestroyed()) {
            win.show();
            win.focus();
          }
        },
        async () => {
          const restored = await job.lease.bridge.resumeControl?.();
          if (!restored?.ok)
            throw new Error(restored?.detail ?? "Automation browser could not be returned");
          return job.lease.bridge.snapshot();
        },
        () => {},
      );
    });
    if (result.takeover?.state === "waiting") this.notifyHandoff?.(sessionId, result.takeover);
    return result;
  }

  close(token: unknown): void {
    if (typeof token !== "string" || !this.leases.has(token)) return;
    browserTakeovers.cancelOwner(token);
    releaseBrowserDownloads(token);
    this.leases.get(token)!.lease.release();
    this.leases.delete(token);
    backgroundBrowserRuntime.close(token);
  }

  disconnect(): void {
    this.generation++;
    for (const token of this.leases.keys()) this.close(token);
  }
}
