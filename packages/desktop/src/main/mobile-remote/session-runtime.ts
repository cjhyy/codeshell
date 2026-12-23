import { SessionRuntime, nativeSessionCapabilities } from "@cjhyy/code-shell-host/session-v2";
import type { SessionControl, SessionControlResult } from "@cjhyy/code-shell-core/session-v2";
import { builtinExternalRuntimes } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { AgentBridge } from "../agent-bridge.js";
import type { OrchestratorCtx, injectAndAwaitResult } from "./handle-client-event.js";
import { externalSessionCapabilities } from "../session-capabilities.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";

// A viewer selection and its owner, never the phone's last rendered model,
// select the actual producer. Admission still belongs to that producer.
export const mobileRuntime = new SessionRuntime();

export function mobileCapabilities(external: boolean, model?: string) {
  if (!external) return nativeSessionCapabilities();
  const parsed = parseExternalRuntimeModelKey(model);
  const descriptor = parsed && !parsed.runtimeId && builtinExternalRuntimes.get(parsed.kind);
  if (descriptor) return externalSessionCapabilities(descriptor);
  // A legacy live binding can lack a model key. Its Goal owner must still
  // prove consent and tools before every operation. Never elevate a local CLI.
  return {
    ...nativeSessionCapabilities(), permissionModes: parsed?.runtimeId ? ["default" as const]
      : ["default" as const, "acceptEdits" as const, "bypassPermissions" as const],
    goal: !parsed?.runtimeId, append: false, quickChat: false, effort: false, compact: false,
    handoff: true,
  };
}

export function mobileSessionControls(
  ctx: OrchestratorCtx, bridge: AgentBridge, inject: typeof injectAndAwaitResult,
  sessionId: string, viewer: string | undefined, device: string | undefined,
) {
  const commands = ctx.externalCommands;
  const external = commands?.isExternal(sessionId, viewer) === true;
  const adapter = {
    capabilities: mobileCapabilities(external, external ? commands?.boundModel?.(sessionId) : undefined),
    async control(action: Exclude<SessionControl, { kind: "append" }>): Promise<SessionControlResult> {
      if (action.kind === "stop") {
        if (external) await commands!.stop(viewer, device, sessionId, action.expectedRunId);
        else bridge.injectWorkerMessage(JSON.stringify({
          jsonrpc: "2.0", id: `mobile-cancel-${Date.now()}`, method: "agent/cancel",
          params: { sessionId, expectedRunId: action.expectedRunId },
        }), { origin: "mobile", producer: "mobile-run-stop" });
        return { kind: "completed", value: null };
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
    async run(action: SessionControl) {
      const result = await mobileRuntime.control(sessionId, adapter, action);
      if (result.kind !== "completed") throw Error("所选会话不支持此操作。");
      return result.value;
    },
  };
}
