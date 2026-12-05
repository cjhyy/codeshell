import { withBrowserDownloads, releaseBrowserDownloads } from "../browser-driver/electron-download.js";
import { runBrowserInput } from "../browser-driver/input-control.js";
import { readDesktopCookie } from "../credential-file-client.js";
import { isRestorableCookieJar, restoreCookiesToBrowser } from "../credentials-service.js";
import { prepareAutomationPartition } from "./automation-profile-migration.js";
export { partitionForAutomation } from "./automation-profile-migration.js";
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
  used: boolean;
  credential?: Promise<{ ok: boolean; count?: number; verified?: number; error?: string }>;
}

/** One instance per private scheduler connection. A run token grants only its own window. */
export class AutomationBrowsers {
  private readonly leases = new Map<string, JobBrowser>();

  private generation = 0;

  async open(jobId: unknown, signal?: AbortSignal): Promise<string> {
    if (typeof jobId !== "string" || !jobId.trim() || jobId.length > 256)
      throw new Error("Invalid automation job identity");
    const token = randomUUID();
    const generation = this.generation;
    const partition = await prepareAutomationPartition(jobId);
    signal?.throwIfAborted();
    if (this.generation !== generation) throw new Error("Automation scheduler disconnected");
    this.leases.set(token, {
      partition,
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
    job.used = true;
    const result = await withBrowserDownloads(token, request, () => runBrowserInput(undefined, request.action, async (globalStop) => {
      const current = globalStop ? AbortSignal.any([signal, globalStop]) : signal;
      if (job.credential && !(await job.credential).ok)
        throw new Error("Job Cookie credential incomplete");
      current.throwIfAborted();
      if (this.leases.get(token) !== job) throw new Error("Automation browser run ended");
      const cancel = () => backgroundBrowserRuntime.cancelPending(token);
      current.addEventListener("abort", cancel, { once: true });
      try {
        if (
          ["requestTakeover", "resumeControl", "upload", "requestPanelAccess"].includes(
            request.action,
          )
        )
          return JSON.stringify({
            ok: false,
            code: "NEEDS_HUMAN",
            detail: "This unattended job needs human input.",
          });
        const reply = await dispatchBrowserBridgeAction(request, job.lease.bridge);
        current.throwIfAborted();
        return reply;
      } finally {
        current.removeEventListener("abort", cancel);
      }
    }));
    return JSON.parse(result);
  }

  close(token: unknown): void {
    if (typeof token !== "string" || !this.leases.has(token)) return;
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
