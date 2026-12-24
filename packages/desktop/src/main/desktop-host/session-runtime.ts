import {
  sessionV3, type SessionRuntimeCapabilities, type SessionControlResult, type SessionV3Params, type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  SessionRuntime, nativeSessionCapabilities, type SessionRuntimeAdapter,
} from "@cjhyy/code-shell-host/session-v2";
import type { ExternalRuntimeDescriptor } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { withCurrentProjection } from "../../shared/current-projection.js";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import { isQuickChatAddress } from "../../shared/desktop-agent-methods.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import { isSessionModelKey } from "../../shared/session-model-default.js";
import type { ExternalRuntimeSessionView } from "../external-runtime-control.js";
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
  append?(id: string, owner: number, input: Parameters<Adapter["append"]>[0]): ReturnType<Adapter["append"]>;
}

export { externalSessionCapabilities } from "../session-capabilities.js";
import { externalSessionCapabilities } from "../session-capabilities.js";

function completed(value: unknown): SessionControlResult {
  return { kind: "completed", value: JSON.parse(JSON.stringify(value ?? null)) };
}

/** Only this transport adapter knows the private Worker and CLI dialects.
 * Each underlying method retains its workspace, ownership and admission checks. */
export class DesktopSessionRuntime {
  private readonly service = new SessionRuntime();
  constructor(
    private readonly methods: ReadonlyMap<string, DesktopHostMethod>,
    private readonly bindings?: RuntimeBindings,
    private readonly history?: {
      reads: ReadonlyMap<string, DesktopHostMethod>;
      checkDelivery?(result: unknown): void;
    },
  ) {}

  finish(id: string, event: unknown) {
    const end = event as { type?: string; runId?: string } | null;
    if (end?.type === "turn_complete" && end.runId) this.service.finish(id, end.runId);
  }

  private resolve(model: string | null, cwd?: string) {
    if (!model) return nativeSessionCapabilities();
    if (!isSessionModelKey(model)) return null;
    if (!parseExternalRuntimeModelKey(model))
      return model.startsWith("external-runtime/") ? null : nativeSessionCapabilities();
    const descriptor = this.bindings?.descriptor(model, cwd);
    return descriptor ? externalSessionCapabilities(descriptor) : null;
  }

  private async check(ctx: HostRequestContext, hostId: string) {
    if (!this.bindings || hostId !== await this.bindings.hostId()) throw new HostRevokedError();
    ctx.assertCurrent();
  }

  // Called after the handler has validated the full request and work ID.
  isTurnControl(method: string, params?: Params) {
    return method === control && isTurnAction(params?.action);
  }

  /** Stop works from any window. Interrupt-and-send is that window's next input. */
  isStop(method: string, params?: Params) {
    const action = params?.action as { kind?: unknown; keepGoal?: unknown } | undefined;
    return method === control && action?.kind === "stop" && action.keepGoal !== true;
  }

  // Use the existing registered history grant, including its project,
  // workspace and publication fences. No adapter command (even yieldGoal)
  // is allowed from a spectator. Only the renderer holds the queued draft.
  private async observeTurn(ctx: HostRequestContext, request: SessionV3Params<typeof control>) {
    const { hostId, sessionId, action } = request;
    if (action.kind !== "append") return { kind: "unsupported" } as const;
    const open = "session-v2/sessions/open";
    const reader = this.history?.reads.get(open);
    const checkDelivery = this.history?.checkDelivery;
    if (!reader || !checkDelivery || ctx.sessionProtocol !== 3) throw new HostRevokedError();
    // Output can advance while the Host opens history. Refresh only the
    // snapshot under the original lease, never the append decision below.
    const snapshot = await withCurrentProjection(
      () => ctx.assertCurrent(),
      async () => await reader.run(ctx, {
        hostId, sessionId, initialTurnsPage: { limit: 1, itemsView: "notLoaded" },
      }) as SessionV3Result<typeof open>,
    );
    const current = (id: string) => {
      ctx.assertCurrent();
      checkDelivery(snapshot);
      const turn = snapshot.turns.at(-1);
      const view = this.bindings!.view(sessionId);
      return snapshot.session.sessionId === sessionId && snapshot.session.archivedAt === undefined &&
        turn?.turnId === id && turn.status === "inProgress" &&
        (!view?.live || (view.runActive && view.runId === id));
    };
    if (!current(action.expectedRunId)) return { kind: "stale" } as const;
    return this.service.control(sessionId, {
      capabilities: { ...nativeSessionCapabilities(), append: false },
      current,
      append: async () => "unsupported",
      queue() {},
      control: async () => ({ kind: "unsupported" }),
    }, action);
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
          const { hostId, target, model } = parse(p);
          await this.check(ctx, hostId);
          return this.bindings!.workspace(target, ctx, async cwd => ({
            hostId, capabilities: this.resolve(model, cwd),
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
        const otherOwner = live && live.ownerWebContentsId !== ctx.identity.webContentsId;
        if (ctx.readOnlyTurn || ((ctx.historical || otherOwner) && isTurnAction(action)))
          return this.observeTurn(ctx, request);
        if (otherOwner && !this.isStop(method, { action })) throw new HostRevokedError();
        const adapter = this.adapter(ctx, sessionId, live);
        return this.service.control(sessionId, adapter, action);
      },
    };
  }

  async send(channel: "native" | "external", params: Params, ctx: HostRequestContext) {
    const sessionId = workId(params.sessionId);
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
      const defaults = nativeSessionCapabilities();
      if (!external) return defaults;
      const declared = live?.modelKey ? this.resolve(live.modelKey, live.cwd) : null;
      return {
        ...(declared ?? defaults),
        append: declared?.append === true,
        goal: live?.goalToolsAvailable === true && declared?.goal === true,
      };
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
        const result = await invoke("agent/steer", { ...args, sessionId, clientMessageId: inputId });
        const accepted = (result as { accepted?: unknown } | null)?.accepted;
        return accepted === true ? "pending" : accepted === false ? "stale" : "unknown";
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

function isTurnAction(action: unknown) {
  const kind = (action as { kind?: unknown } | undefined)?.kind;
  return kind === "append" || kind === "withdraw";
}

function workId(id: unknown) {
  if (!isDesktopSessionId(id) || isQuickChatAddress(id)) throw new InvalidParams();
  return id;
}
