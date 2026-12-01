import {
  resolveWritePolicy,
  type CronJob,
  type CronRunner,
  type CronRunResult,
} from "@cjhyy/code-shell-core/internal";
import {
  buildDesktopAutomationRunner,
  type AutomationSessionMeta,
} from "../../main/automation-host.js";
import { ConfiguredBrowserRuntime } from "../../main/browser-runtime/configured-runtime.js";
import { DedicatedPlaywrightBackend } from "../../main/browser-runtime/playwright-backend.js";

import type { EngineConfig } from "@cjhyy/code-shell-core";
import type { BrowserActionRequest } from "../../main/browser-driver/automation-host.js";
import type { CronPeer } from "../automation/peer.js";
import type { BrowserRuntimeLike } from "../../main/browser-runtime/configured-runtime.js";
import { browserActionBridge } from "../../shared/browser-action-bridge.js";
import { existsSync } from "node:fs";
import {
  defaultBrowserRuntimeProfilesRoot,
  browserRuntimeProfilePath,
} from "../../main/browser-runtime/profile.js";
import type { HostRunOperations } from "./run-operations.js";

export type AutomationRunNotice =
  | { type: "session"; meta: AutomationSessionMeta }
  | { type: "ended"; sessionId: string };

interface AutomationRunServices {
  operations: Pick<HostRunOperations, "open">;
  notice(message: AutomationRunNotice): void;
  share(sessionId: string, enabled: boolean): void;
  publish(sessionId: string, event: unknown): void;
  drain(): Promise<void>;
}

/** Only the native scheduler can submit a persisted job. The utility derives its
 * execution policy from the job and publishes output directly to the durable stream. */
export class HostAutomationRuns {
  private readonly runtime = new ConfiguredBrowserRuntime(
    [new DedicatedPlaywrightBackend()],
    "dedicated-playwright",
  );
  private readonly running = new Map<string, Promise<CronRunResult>>();
  constructor(private readonly services: AutomationRunServices) {}

  private runner(
    runtime: Pick<BrowserRuntimeLike, "acquire">,
    credentialForWorkspace?: (cwd: string) => EngineConfig["injectCredentialToBrowser"],
  ): CronRunner {
    const services = this.services;
    return buildDesktopAutomationRunner(
      (sessionId, event) => {
        services.publish(sessionId, event);
        if ((event as { type?: string })?.type === "run_result")
          services.notice({ type: "ended", sessionId });
      },
      (meta) => {
        services.share(meta.sessionId, true);
        services.notice({ type: "session", meta });
      },
      runtime,
      async (id) => {
        try {
          await services.drain();
        } finally {
          services.share(id, false);
        }
      },
      services.operations,
      credentialForWorkspace,
    );
  }

  async run(
    job: CronJob,
    searchPath: string,
    signal: AbortSignal,
    native: Pick<CronPeer, "call">,
  ): Promise<CronRunResult> {
    signal.throwIfAborted();
    if (job.resumeSessionId) throw new Error("A continuation requires the active session");
    if (this.running.has(job.id)) throw new Error("The automation is already running");
    // Includes the login-shell and managed helper paths installed after utility startup.
    process.env.PATH = searchPath;
    let token: Promise<string> | undefined;
    const runToken = () => {
      signal.throwIfAborted();
      return (token ??= native.call<string>("browser/open", job.id));
    };
    let needsHuman = false;
    const isolated: Pick<BrowserRuntimeLike, "acquire"> = {
      acquire: async ({ ownerId, profileId, visibility }) => ({
        ownerId,
        profileId,
        visibility,
        backendKind: "in-app",
        canReveal: false,
        bridge: browserActionBridge(async <T>(request: BrowserActionRequest): Promise<T> => {
          signal.throwIfAborted();
          if (needsHuman) throw new Error("Automation blocked awaiting human input");
          const response = await native.call<T>(
            "browser/action",
            { token: await runToken(), request },
            signal,
          );
          if (response && typeof response === "object") {
            const state = response as { code?: string; needsHuman?: string };
            needsHuman = !!state.needsHuman || state.code === "NEEDS_HUMAN";
          }
          return response;
        }),
        show: async () => {
          throw new Error("Automation requires human input");
        },
        hide: () => {},
        release: () => {},
      }),
    };
    const hasLegacyProfile = existsSync(
      browserRuntimeProfilePath(defaultBrowserRuntimeProfilesRoot(), `automation:${job.id}`),
    );
    const execute = hasLegacyProfile
      ? this.runner(this.runtime)
      : this.runner(
          isolated,
          (cwd) =>
            async (id, scope = "full", approval) =>
              native.call(
                "browser/credential",
                { token: await runToken(), cwd, id, scope, approval },
                signal,
              ),
        );
    const result = execute({
      job,
      prompt: job.prompt,
      ...resolveWritePolicy(job.permissionLevel),
      signal,
    });
    this.running.set(job.id, result);
    try {
      const outcome = await result;
      return needsHuman
        ? { text: "Automation blocked awaiting human input", reason: "needs-human" }
        : outcome;
    } finally {
      try {
        if (token) await native.call("browser/close", await token);
      } finally {
        this.running.delete(job.id);
      }
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.running.values());
    this.runtime.closeAll();
  }
}
