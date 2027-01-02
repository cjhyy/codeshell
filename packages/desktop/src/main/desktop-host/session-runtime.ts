import {
  sessionV3, type SessionRuntimeCapabilities, type SessionControlResult, type SessionV3Params,
} from "@cjhyy/code-shell-core/session-v2";
import {
  SessionRuntime, nativeSessionCapabilities, type SessionRuntimeAdapter,
} from "@cjhyy/code-shell-host/session-v2";
import type { ExternalRuntimeDescriptor } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import { isQuickChatAddress } from "../../shared/desktop-agent-methods.js";
import type { ExternalRuntimeSessionView } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import { InvalidParams, type DesktopHostMethod } from "./server.js";

const capabilities = "session-v2/sessions/runtimeCapabilities";
const control = "session-v2/sessions/control";
type Params = Record<string, unknown>;
type Adapter = SessionRuntimeAdapter<Params>;
type Target = SessionV3Params<typeof capabilities>["target"];
export interface RuntimeBindings {
  hostId(): Promise<string>;
  workspace<T>(target: Target, ctx: HostRequestContext, read: (cwd: string) => Promise<T>): Promise<T>;
  descriptor(key: string, cwd?: string): ExternalRuntimeDescriptor | undefined;
  view(id: string): ExternalRuntimeSessionView | undefined;
  visibility?(id: string): Promise<"visible" | "absent" | "hidden">;
  /** Its sender took this message back from the running turn. */
  withdrawn?(sessionId: string, id: string): Promise<void>;
  append?(id: string, owner: number, input: Parameters<Adapter["append"]>[0]): ReturnType<Adapter["append"]>;
}

export { externalSessionCapabilities } from "../session-capabilities.js";
import { boundCapabilities, modelCapabilities } from "../session-capabilities.js";

function completed(value: unknown): SessionControlResult {
  return { kind: "completed", value: JSON.parse(JSON.stringify(value ?? null)) };
}

function steered(result: unknown) {
  const accepted = (result as { accepted?: unknown } | null)?.accepted;
  return accepted === true ? "pending" as const : accepted === false ? "stale" as const : "unknown" as const;
}

/** Only this transport adapter knows the private Worker and CLI dialects.
 * Each underlying method retains its workspace, ownership and admission checks. */
export class DesktopSessionRuntime {
  private readonly service = new SessionRuntime();
  constructor(
    private readonly methods: ReadonlyMap<string, DesktopHostMethod>,
    private readonly bindings?: RuntimeBindings,
  ) {}

  finish(id: string, event: unknown) {
    const end = event as { type?: string; runId?: string } | null;
    if (end?.type === "turn_complete" && end.runId) this.service.finish(id, end.runId);
  }

  private resolve(model: string | null, cwd?: string, includeSessionMessages = false) {
    const caps = this.capabilities(model, cwd);
    return caps && includeSessionMessages ? { ...caps, sessionMessages: !caps.handoff } : caps;
  }

  /** The same answer for a desktop window, a phone turn and a phone control. */
  capabilities(model: string | null, cwd?: string) {
    return modelCapabilities(model, key => this.bindings?.descriptor(key, cwd));
  }

  private async check(ctx: HostRequestContext, hostId: string) {
    if (!this.bindings || hostId !== await this.bindings.hostId()) throw new HostRevokedError();
    ctx.assertCurrent();
  }

  /** Any window may act on a Session it can open. Native methods check their own;
   * this runs before an external start, which may be what creates the Session. */
  private async checkExternal(ctx: HostRequestContext, sessionId: string) {
    if (!ctx.historical) return;
    if (await this.bindings?.visibility?.(sessionId) === "hidden") throw new HostRevokedError();
    ctx.assertCurrent();
  }

  method(method: string): DesktopHostMethod | undefined {
    if (!this.bindings) return;
    if (method === capabilities) {
      const parse = (p: unknown) => sessionV3[capabilities].params.parse(p);
      return {
        historyRead: "operation",
        optionalSessionId(p) {
          const { target } = parse(p);
          if ("sessionId" in target) return workId(target.sessionId);
        },
        run: async (ctx, p) => {
          const { hostId, target, model, includeSessionMessages } = parse(p);
          await this.check(ctx, hostId);
          return this.bindings!.workspace(target, ctx, async cwd => ({
            hostId, capabilities: this.resolve(model, cwd, includeSessionMessages),
          }));
        },
      };
    }
    if (method !== control) return;
    const parse = (p: unknown) => sessionV3[control].params.parse(p);
    return {
      admission: true,
      sessionId: p => workId(parse(p).sessionId),
      run: async (ctx, p) => {
        const request = parse(p);
        const { hostId, sessionId, action } = request;
        await this.check(ctx, hostId);
        const view = this.bindings!.view(sessionId);
        const live = view?.live ? view : undefined;
        if (live) await this.checkExternal(ctx, sessionId);
        const adapter = this.adapter(ctx, sessionId, live);
        const result = await this.service.control(sessionId, adapter, action);
        if (action.kind === "withdraw" && result.kind === "completed" &&
            (result.value as { removed?: unknown } | null)?.removed === true)
          await this.bindings!.withdrawn?.(sessionId, action.id);
        return result;
      },
    };
  }

  /** The Host's own delivery of a waiting message into the running turn. Only
   * an external runtime acts through a window; Core reads its worker directly. */
  async append(
    sessionId: string, action: Parameters<Adapter["append"]>[0],
    steer: (params: Params) => Promise<unknown>, window?: HostRequestContext,
  ): Promise<SessionControlResult> {
    const view = this.bindings?.view(sessionId);
    if (view?.live) {
      if (!window) return { kind: "unsupported" };
      await this.checkExternal(window, sessionId);
      return this.service.control(sessionId, this.adapter(window, sessionId, view), action);
    }
    return this.service.control(sessionId, {
      capabilities: nativeSessionCapabilities(),
      current: () => !this.bindings?.view(sessionId)?.live,
      append: async ({ kind: _, inputId, ...args }) =>
        steered(await steer({ ...args, sessionId, clientMessageId: inputId })),
      queue() {},
      control: async () => ({ kind: "unsupported" }),
    }, action);
  }

  async send(channel: "native" | "external", params: Params, ctx: HostRequestContext) {
    const sessionId = workId(params.sessionId);
    if (channel === "external") await this.checkExternal(ctx, sessionId);
    const startup = params.startup as Params | undefined;
    const choice = startup ?? params;
    const view = this.bindings?.view(sessionId);
    const key = channel === "external" ? startup?.modelKey ?? view?.modelKey : params.model;
    const caps = this.resolve(typeof key === "string" ? key : null,
      typeof params.cwd === "string" ? params.cwd : view?.cwd);
    if (this.bindings && (!caps || caps.handoff !== (channel === "external")))
      throw new InvalidParams("Session runtime binding changed");
    const adapter = this.adapter(ctx, sessionId, view, channel, caps ?? undefined);
    return this.service.send(adapter, params, {
      goal: !!ctx.progress?.goal || choice.hasGoal === true,
      permission: choice.planMode ? "plan" : choice.permissionMode as string | undefined,
      effort: params.effort,
    });
  }

  private adapter(
    ctx: HostRequestContext, sessionId: string, live?: ExternalRuntimeSessionView,
    channel = live ? "external" : "native", selected?: SessionRuntimeCapabilities,
  ): Adapter {
    const external = channel === "external";
    const invoke = async (method: string, params: Params) => {
      const handler = this.methods.get(method);
      if (!handler) throw new InvalidParams("Session operation unavailable");
      ctx.assertCurrent();
      return handler.run(ctx, params);
    };
    const current = (turnId: string) => {
      ctx.assertCurrent();
      const view = this.bindings?.view(sessionId);
      // Native checks expectedRunId atomically with enqueue in Core.
      return !external ? !view?.live : !!view?.runActive && view.runtimeEpoch === live?.runtimeEpoch &&
        view.runId === turnId;
    };
    // Stop and withdrawal must remain available when a previously approved
    // descriptor disappears. Access and the turn are still checked above.
    const capabilitiesForTurn = () => {
      if (selected) return selected;
      if (!external) return nativeSessionCapabilities();
      const declared = live?.modelKey ? this.resolve(live.modelKey, live.cwd) : null;
      return boundCapabilities(declared, live?.goalToolsAvailable === true);
    };
    return {
      get capabilities() { return capabilitiesForTurn(); },
      current,
      send: async params => {
        if (!external) return invoke("agent/run", params);
        const goal = ctx.progress?.goal;
        if (goal?.kind === "answerGoal" && !(Array.isArray(params.attachments) && params.attachments.length)) {
          let pending: Promise<void> | undefined;
          while ((pending = ctx.progress?.pendingStop?.())) await pending;
          const accepted = await invoke("external/answerRunningGoal", {
            sessionId, clientMessageId: params.clientMessageId,
            sessionInputToken: params.sessionInputToken, key: goal.questionKey, answer: params.text,
          });
          if (accepted === true) return ctx.progress!.accepted();
          if (accepted !== false) throw Error("Missing Goal answer decision");
        }
        if (!params.startup) return invoke("external/send", params);
        const { startup, cwd, ...turn } = params;
        if (!ctx.progress || typeof cwd !== "string") throw new InvalidParams("Session startup unavailable");
        const ready = await invoke("external/start", { ...startup as object, sessionId, cwd });
        const target = (ready as { submissionTarget?: unknown } | null)?.submissionTarget;
        if (typeof target !== "string" || !target) throw Error("Missing external runtime submission target");
        return invoke("external/send", { ...turn, submissionTarget: target });
      },
      append: async input => {
        if (external) return this.bindings?.append?.(sessionId, ctx.identity.webContentsId, input) ?? "unsupported";
        const { kind: _, inputId, ...args } = input;
        return steered(await invoke("agent/steer", { ...args, sessionId, clientMessageId: inputId }));
      },
      queue: () => {
        // The existing queue already holds the draft. Yield only once for this input.
        if (external) void invoke("external/yieldGoal", { sessionId }).catch(() => {});
      },
      control: async ({ kind, ...params }) => {
        if (kind === "stop") {
          if (!external) return completed(await invoke("agent/cancel", { ...params, sessionId }));
          const reply = await invoke("external/interrupt", { ...params, sessionId, ifOwned: true }) as
            { handled?: boolean; stopped?: boolean };
          return completed({ ok: reply?.handled === true, stopped: reply?.handled === true && reply.stopped !== false });
        }
        if (kind === "withdraw")
          return external ? { kind: "unsupported" } : completed(await invoke("agent/unsteer", { ...params, sessionId }));
        return completed(await invoke("agent/" + kind, { ...params, sessionId }));
      },
    };
  }
}

function workId(id: unknown) {
  if (!isDesktopSessionId(id) || isQuickChatAddress(id)) throw new InvalidParams();
  return id;
}
