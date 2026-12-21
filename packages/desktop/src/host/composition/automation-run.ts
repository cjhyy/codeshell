import { randomUUID } from "node:crypto";
import { Worker, MessageChannel } from "node:worker_threads";
import { resolveWritePolicy } from "@cjhyy/code-shell-core/internal";
import type { SessionSettingChoices } from "@cjhyy/code-shell-core/session-v2";
import type { CronJob, CronRunResult } from "@cjhyy/code-shell-core/internal";
import { isOperationLedgerRequest } from "@cjhyy/code-shell-core/internal/operations";
import {
  resolveDesktopAutomationWorkspace,
  type AutomationSessionMeta,
} from "../../main/automation-host.js";
import { CronPeer, nodeCronPort } from "../automation/peer.js";
import type { HostRunOperations, OperationCap } from "./run-operations.js";

export type AutomationRunNotice =
  | { type: "session"; meta: AutomationSessionMeta }
  | { type: "ended"; sessionId: string };

interface AutomationRunServices {
  operations: Pick<HostRunOperations, "open">;
  notice(message: AutomationRunNotice): void;
  admitRun?: import("../../main/run-admission-client.js").AdmitRun;
  register?(
    id: string,
    proofId: string,
    createdAt: number,
    cwd: string,
    settings?: SessionSettingChoices,
  ): Promise<void>;
  share(sessionId: string, enabled: boolean): void;
  publish(sessionId: string, event: unknown): void;
  drain(): Promise<void>;
}

/** A scheduler admission owns one disposable Engine, its stream and its native leases. */
export class HostAutomationRuns {
  private readonly running = new Map<string, Promise<CronRunResult>>();
  private readonly shutdown = new AbortController();
  // Each Engine loads the full tool catalog. Extra simultaneous deadlines stay
  // admitted by the scheduler and wait without creating additional threads.
  private freeWorkers = 4;
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly services: AutomationRunServices,
    private readonly workerUrl: URL,
  ) {}

  async run(job: CronJob, searchPath: string, source: AbortSignal, native: Pick<CronPeer, "call">) {
    const signal = AbortSignal.any([source, this.shutdown.signal]);
    signal.throwIfAborted();
    if (job.resumeSessionId) throw new Error("A continuation requires the active session");
    if (this.running.has(job.id)) throw new Error("The automation is already running");
    const run = this.runInSlot(job, searchPath, signal, native);
    this.running.set(job.id, run);
    try {
      return await run;
    } finally {
      this.running.delete(job.id);
    }
  }

  private async runInSlot(
    job: CronJob,
    searchPath: string,
    signal: AbortSignal,
    native: Pick<CronPeer, "call">,
  ) {
    if (this.freeWorkers > 0) this.freeWorkers--;
    else
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiting.delete(grant);
          reject(signal.reason);
        };
        this.waiting.add(grant);
        signal.addEventListener("abort", abort, { once: true });
      });
    try {
      signal.throwIfAborted();
      return await this.execute(job, searchPath, signal, native);
    } finally {
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else this.freeWorkers++;
    }
  }

  private async execute(
    job: CronJob,
    searchPath: string,
    signal: AbortSignal,
    native: Pick<CronPeer, "call">,
  ) {
    const { port1, port2 } = new MessageChannel();
    const creationId = randomUUID();
    let admitted: { sessionId: string; initial?: SessionSettingChoices } | undefined;
    let registration: Promise<void> | undefined;
    let worker: Worker;
    try {
      worker = new Worker(this.workerUrl, {
        workerData: { port: port2, creationId },
        transferList: [port2],
        env: { ...process.env, PATH: searchPath },
      });
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
    const services = this.services;
    let meta: AutomationSessionMeta | undefined;
    let ended = false;
    let cap: OperationCap | undefined;
    let token: Promise<string> | undefined;
    const runToken = (sessionId: string) => {
      signal.throwIfAborted();
      return (token ??= native.call<string>("browser/open", { jobId: job.id, sessionId }, signal));
    };
    const peer = new CronPeer(
      nodeCronPort(port1),
      async (method, input, requestSignal) => {
        const active = AbortSignal.any([signal, requestSignal]);
        active.throwIfAborted();
        if (method === "session/admit" && !meta && !admitted && services.admitRun) {
          const { cwd, model, effort } = input as { cwd: string; model?: string; effort?: string };
          const sessionId = randomUUID();
          const settings = await services.admitRun({
            sessionId,
            version: 3,
            requested: { model, effort },
            created: { mainRoot: cwd },
            hostMode: resolveWritePolicy(job.permissionLevel).permissionMode,
          });
          if (!settings.admission.creating) throw Error("Automation Session already exists");
          await settings.assertCurrent();
          active.throwIfAborted();
          admitted = { sessionId, initial: settings.admission.initial };
          return { sessionId, permissionMode: settings.admission.permissionMode };
        }
        if (method === "operation" && cap && isOperationLedgerRequest(input)) return cap.run(input);
        if (!meta) throw new Error("Automation session unavailable");
        if (method === "browser/action") {
          return native.call(
            method,
            { token: await runToken(meta.sessionId), request: input },
            active,
          );
        }
        if (method === "browser/credential") {
          const workspace = await resolveDesktopAutomationWorkspace(job);
          if (!workspace || workspace.cwd !== meta.cwd)
            throw new Error("Automation workspace changed");
          const { id, scope, approval } = input as Record<string, unknown>;
          return native.call(
            method,
            { token: await runToken(meta.sessionId), cwd: workspace.cwd, id, scope, approval },
            active,
          );
        }
        throw new Error("Unknown automation worker request");
      },
      undefined,
      (method, input) => {
        if (method === "session") {
          const value = input as AutomationSessionMeta;
          if (
            meta ||
            value.cronJobId !== job.id ||
            !value.sessionId ||
            (services.admitRun && admitted?.sessionId !== value.sessionId)
          )
            return;
          meta = value;
          services.share(value.sessionId, true);
          services.notice({ type: "session", meta: value });
        }
        if (method !== "output") return;
        const { sessionId, event } = input as {
          sessionId: string;
          event: {
            type?: string;
            runId?: string;
            sessionId?: string;
            createdSessionAt?: number;
            agentId?: string;
          };
        };
        if (sessionId !== (meta?.sessionId ?? job.id)) return;
        if (
          meta &&
          !registration &&
          event?.type === "session_started" &&
          event.agentId === undefined &&
          event.sessionId === meta.sessionId &&
          Number.isSafeInteger(event.createdSessionAt)
        ) {
          registration = services
            .register?.(sessionId, creationId, event.createdSessionAt!, meta.cwd, admitted?.initial)
            .catch((error) =>
              console.warn("[Automation] Session registration refused", job.id, error),
            );
        }
        if (
          !cap &&
          meta &&
          event?.type === "session_started" &&
          typeof event.runId === "string" &&
          !signal.aborted
        ) {
          try {
            cap = services.operations.open(sessionId, event.runId, () => !signal.aborted);
          } catch {
            // Keep ordinary text available when ledger authority has already expired.
          }
        }
        services.publish(sessionId, event);
        if (event?.type === "run_result") {
          ended = true;
          services.notice({ type: "ended", sessionId });
        }
      },
    );
    let termination: NodeJS.Timeout | undefined;
    let workerError: Error | undefined;
    const stop = () => {
      cap?.close();
      termination = setTimeout(() => void worker.terminate(), 1500);
      termination.unref();
    };
    worker.once("error", (error) => {
      workerError = error;
      peer.close();
    });
    worker.once("exit", () => peer.close());
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await peer.call<CronRunResult>("execute", job, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw workerError ?? error;
    } finally {
      signal.removeEventListener("abort", stop);
      if (termination) clearTimeout(termination);
      cap?.close();
      peer.close();
      try {
        await worker.terminate();
        await registration;
        await services.drain();
      } finally {
        if (meta) {
          if (!ended) services.notice({ type: "ended", sessionId: meta.sessionId });
          services.share(meta.sessionId, false);
        }
        if (token) {
          const id = await token.catch(() => undefined);
          if (id) await native.call("browser/close", id);
        }
      }
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.running.values());
  }
}
