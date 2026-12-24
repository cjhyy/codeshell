import type { contextForks } from "./context-fork.js";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { randomUUID } from "node:crypto";
import {
  desktopAgentMethods,
  targetsQuickChat,
  type DesktopAgentMethod,
} from "../../shared/desktop-agent-methods.js";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import {
  isHostQuickChatId,
  SessionCommandQueue,
  SessionCommandStopped,
} from "@cjhyy/code-shell-host/session-v2";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import { InvalidParams, type DesktopHostMethod } from "./server.js";
import type { WorkbenchRequest } from "./ingress-wire.js";

const ownedOnly = new Set<DesktopAgentMethod>([
  "agent/cancel",
  "agent/steer",
  "agent/unsteer",
  "agent/approve",
  "agent/approvalKeepWaiting",
  "agent/closeSession",
]);

function scope(method: DesktopAgentMethod, p?: Record<string, unknown>): string | undefined {
  if (!p) throw new InvalidParams();
  if (
    targetsQuickChat(p) &&
    !(isHostQuickChatId(p.sessionId) &&
      (method === "agent/approve" || method === "agent/approvalKeepWaiting"))
  )
    throw new HostRevokedError();
  if (method === "agent/query") {
    if (p.type !== "compact" && p.type !== "permission_profile") throw new InvalidParams();
    if (p.type === "permission_profile" && Object.keys(p).some((key) => key !== "type" && key !== "sessionId"))
      throw new InvalidParams();
  }
  if (
    method === "agent/configure" &&
    Object.keys(p).some(
      (key) =>
        ![
          "sessionId",
          "model",
          "permissionMode",
          "planMode",
          "reloadModels",
          "reloadSettings",
        ].includes(key),
    )
  )
    throw new InvalidParams();
  if (method === "agent/configure" && p.sessionId === undefined) return;
  if (
    method === "agent/forkSession" &&
    p.targetSessionId !== undefined &&
    !isDesktopSessionId(p.targetSessionId)
  )
    throw new InvalidParams();
  if (method === "agent/backgroundShells" && !["list", "output", "kill"].includes(String(p.action)))
    throw new InvalidParams();
  const id = method === "agent/forkSession" ? p.sourceSessionId : p.sessionId;
  if (!isDesktopSessionId(id)) throw new InvalidParams("A valid sessionId is required");
  return id;
}

/** A request is admitted by the document owning the transferred port. A cold
 * session needs a visible disk row; fresh runs still pass native project
 * registration and the shared cwd/trust normalizer. */
export function ingressMethods(
  send: (
    request: WorkbenchRequest,
    current: () => void,
    beforeDispatch: () => void,
    /** Call immediately before the first step that can take effect. */
    sent: () => void,
    progress?: HostRequestContext["progress"],
  ) => Promise<unknown>,
  cold: (id: string) => Promise<"visible" | "absent" | "hidden">,
  fence?: OutputHistoryFence,
  authorizeFork?: ReturnType<typeof contextForks>,
  commands = new SessionCommandQueue(),
  quickChats?: Pick<ReturnType<typeof import("./session-v2-methods.js").sessionV2Methods>, "withQuickChatAccess">,
  /** The Host still holds this request as a question waiting for a person. */
  waitingQuestion: (sessionId: string, requestId: string) => boolean = () => false,
) {
  /** Inputs of one Session reach their runtime in the order they were sent. */
  function inOrder(method: DesktopAgentMethod, command: DesktopHostMethod): DesktopHostMethod {
    if (method === "agent/cancel")
      return {
        ...command,
        async run(ctx, params) {
          ctx.assertCurrent();
          const settle = !ctx.historical && params ? commands.beginStop(params) : undefined;
          let result: unknown;
          try {
            result = await command.run(ctx, params);
            return result;
          } finally {
            settle?.(result);
          }
        },
      };
    if (method !== "agent/run" && method !== "agent/steer" && method !== "agent/unsteer")
      return command;
    return {
      ...command,
      async run(ctx, params) {
        const id = scope(method, params);
        // `progress`: the Session input flow already holds the place.
        if (!id || ctx.progress) return command.run(ctx, params);
        const stoppable = method === "agent/run";
        const run = commands.run(id, async (slot) => {
          const queued = Object.create(ctx, {
            assertCurrent: {
              value() {
                ctx.assertCurrent();
                if (stoppable) slot.assertCurrent();
              },
            },
            progress: { value: { pendingStop: slot.pendingStop, handedOff: slot.release, accepted() {} } },
          }) as HostRequestContext;
          return command.run(queued, params);
        });
        return run.catch((error) => {
          if (!(error instanceof SessionCommandStopped)) throw error;
          // The same answer Core gives a run that was stopped before it started.
          return { text: "", reason: "aborted_streaming", sessionId: id, turnCount: 0 };
        });
      },
    };
  }
  return new Map<string, DesktopHostMethod>(
    desktopAgentMethods.map((method) => [
      method,
      inOrder(method, {
        admission: true,
        sessionId: (params) => scope(method, params),
        async run(ctx, params) {
          const id = scope(method, params);
          const checkSource = id ? fence?.capture(id) : undefined;
          const target = method === "agent/forkSession" ? params?.targetSessionId : undefined;
          const checkTarget = typeof target === "string" ? fence?.capture(target) : undefined;
          const isPackage =
            method === "agent/forkSession" &&
            (params?.mode === "selection" || params?.mode === "summary");
          if (isPackage && !authorizeFork) throw new HostRevokedError();
          const fork = isPackage ? await authorizeFork!(ctx, params!) : undefined;
          const assertCurrent = () => {
            fork?.check();
            ctx.assertCurrent();
            checkSource?.();
            checkTarget?.();
          };
          // Private children have no ordinary window owner. Only the document
          // holding a live view can answer, even when the child is unowned.
          if (id && isHostQuickChatId(id)) {
            if (
              !quickChats ||
              (method !== "agent/approve" && method !== "agent/approvalKeepWaiting")
            )
              throw new HostRevokedError();
            return quickChats.withQuickChatAccess(ctx, id, async (_cwd, current) => {
              const check = () => {
                assertCurrent();
                current();
              };
              check();
              const { requestId, decision, manual } = params!;
              return send(
                {
                  id: "workbench:" + randomUUID(),
                  identity: ctx.identity,
                  method,
                  params: {
                    sessionId: id,
                    requestId,
                    ...(method === "agent/approve" && { decision, manual }),
                  },
                  quickChat: true,
                },
                check,
                check,
                () => ctx.markSent?.(),
              );
            });
          }
          if (id && ctx.historical) {
            // Mimi starts Work Sessions without a window, and opening one does not
            // claim it. Any window that can see it may answer its question; the
            // worker port still accepts one answer. Everything else needs the owner.
            const answering =
              (method === "agent/approve" || method === "agent/approvalKeepWaiting") &&
              typeof params?.requestId === "string" &&
              waitingQuestion(id, params.requestId);
            if (ownedOnly.has(method) && !answering) throw new HostRevokedError();
            const visibility = await cold(id);
            ctx.assertCurrent();
            const newSession =
              (method === "agent/run" || method === "agent/configure") && visibility === "absent";
            if (visibility !== "visible" && !newSession) throw new HostRevokedError();
          }
          assertCurrent();
          const result = await send(
            {
              id: "workbench:" + randomUUID(),
              identity: ctx.identity,
              method,
              params: fork?.params ?? params!,
              ...(ctx.sessionProtocol === 3 && { sessionProtocol: 3 as const }),
            },
            ctx.assertCurrent,
            assertCurrent,
            () => ctx.markSent?.(),
            ctx.progress,
          );
          if (fork) await fork.register(result);
          return result;
        },
      }),
    ]),
  );
}
