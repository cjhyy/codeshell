import { SessionRuntime, nativeSessionCapabilities } from "@cjhyy/code-shell-host/session-v2";
import type { SessionControl, SessionControlResult } from "@cjhyy/code-shell-core/session-v2";
import type { AgentBridge } from "../agent-bridge.js";
import type { OrchestratorCtx, injectAndAwaitResult } from "./handle-client-event.js";
import { ExternalStopUnconfirmed } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { boundCapabilities, modelCapabilities } from "../session-capabilities.js";
import type { SessionInputDispatchContext } from "./dispatch-session-input.js";

// A viewer selection and its owner, never the phone's last rendered model,
// select the actual producer. Admission still belongs to that producer.
export const mobileRuntime = new SessionRuntime();

/** `null` is a native Session, `undefined` a bound runtime whose model was never recorded. */
export async function readModelCapabilities(
  ctx: Pick<SessionInputDispatchContext, "modelCapabilities">,
  model: string | null | undefined,
  cwd?: string,
) {
  // Its Goal owner still proves consent and tools before every operation. The rest must be declared.
  if (model === undefined)
    return {
      ...boundCapabilities(null),
      goal: true,
      quickChat: false,
      effort: false,
      compact: false,
    };
  return ctx.modelCapabilities?.(model, cwd) ?? modelCapabilities(model);
}

export function mobileSessionControls(
  ctx: OrchestratorCtx, bridge: AgentBridge, inject: typeof injectAndAwaitResult,
  sessionId: string, viewer: string | undefined, device: string | undefined,
) {
  const commands = ctx.externalCommands;
  const external = commands?.isExternal(sessionId, viewer) === true;
  const adapter = {
    // Stop needs none: it works when the runtime's descriptor is already gone.
    capabilities: nativeSessionCapabilities(),
    async control(action: Exclude<SessionControl, { kind: "append" }>): Promise<SessionControlResult> {
      if (action.kind === "stop") {
        if (external) {
          const stopped = await commands!
            .stop(viewer, device, sessionId, action.expectedRunId)
            .catch((error) => {
              if (error instanceof ExternalStopUnconfirmed) return "unknown" as const;
              throw error;
            });
          if (stopped === "unknown") return { kind: "unknown" };
          return stopped ? { kind: "completed", value: { ok: true, stopped } } : { kind: "stale" };
        }
        if (viewer && commands && action.expectedRunId) {
          const grant = await commands.authorizeNative(viewer, device, sessionId);
          grant.assertCurrent();
        }
        const reply = await inject(bridge, "agent/cancel", {
          sessionId, expectedRunId: action.expectedRunId,
        }, { origin: "mobile", producer: "mobile-run-stop" });
        if (!reply.ok) return { kind: reply.code === undefined ? "unknown" : "unsupported" };
        const result = reply.result as { ok?: boolean; stopped?: boolean } | null;
        if (result?.ok === false) return { kind: "unsupported" };
        if (result?.stopped === false) return { kind: "stale" };
        if (result?.ok !== true || (action.expectedRunId && result.stopped !== true))
          return { kind: "unknown" };
        return { kind: "completed", value: { ok: true, stopped: true } };
      }
      if (action.kind === "withdraw") return { kind: "unsupported" };
      if (!commands) throw Error("Native Session authority unavailable");
      const authority = external
        ? commands.captureSelectedAuthority(viewer!, device!, sessionId)
        : await commands.authorizeNative(viewer, device, sessionId);
      authority.assertCurrent();
      const { kind, ...fields } = action;
      const method = "agent/" + kind;
      const params = { ...fields, sessionId };
      const reading = kind === "goalGet";
      const cold = !external && reading && ctx.readColdGoal && !bridge.hasLiveWorker()
        ? await ctx.readColdGoal(sessionId) : undefined;
      authority.assertCurrent();
      if (cold?.external) throw Error("External Goal controls require the Desktop owner");
      const reply = external
        ? await commands.goalControl(viewer, device, sessionId, method, params)
        : cold ? { ok: true as const, result: cold.goal }
        : await inject(bridge, method, params, { origin: "mobile", producer: "mobile-goal-control" },
            undefined, reading ? undefined : authority.assertCurrent);
      authority.assertCurrent();
      if (!reply.ok) throw Error(reply.message);
      return { kind: "completed", value: JSON.parse(JSON.stringify(reply.result ?? null)) };
    },
  };
  return {
    readUnavailable: external,
    async stop(expectedRunId?: string) {
      const selection = expectedRunId && viewer && device
        ? commands?.stopScope(viewer, device, sessionId) : undefined;
      const result = await mobileRuntime.control(
        sessionId, adapter, { kind: "stop", expectedRunId }, selection,
      );
      if (result.kind === "completed") return "accepted" as const;
      if (result.kind === "stale" || result.kind === "unknown") return result.kind;
      return "rejected" as const;
    },
    async run(action: SessionControl) {
      const capabilities = await readModelCapabilities(
        ctx,
        external ? commands?.boundModel?.(sessionId) : null,
      );
      if (!capabilities) throw Error("所选会话不支持此操作。");
      const result = await mobileRuntime.control(sessionId, { ...adapter, capabilities }, action);
      if (result.kind !== "completed") throw Error("所选会话不支持此操作。");
      return result.value;
    },
  };
}
