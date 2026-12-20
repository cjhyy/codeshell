// The real desktop Session connection (installDesktopSessions) over the v3
// Host stand-in, installed on window.codeshell.sessionV3 the way main.tsx
// does, so production hooks reach it through workbenchClient(). Test-only.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { sessionV3, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import { act } from "react";
import { project, type Frame } from "../../../scripts/session-items-fixture";
import { installDesktopSessions } from "../session-connection";
import { ensureMiniDom } from "./renderHook";
import { cleanup, host, tick } from "./v3Host.fixture";

/** `codeshell`: the rest of window.codeshell (ccRoom, …) beside sessionV3. */
export async function desktopSessions(
  sessions: Record<string, Frame[]>,
  codeshell: Record<string, unknown> = {},
) {
  ensureMiniDom();
  const h = await host(sessions);
  h.client.dispose();
  let emit!: (event: any) => void;
  const numbers = new Map<string, number>();
  const bridge = {
    listen(fn: (event: any) => void) {
      emit = fn;
      return () => {};
    },
  };
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: { log() {}, ...codeshell, sessionV3: bridge },
  });
  const shell = installDesktopSessions(bridge as any, new EventTarget() as any);
  cleanup.push(() => {
    shell.dispose();
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  });
  const errors: string[] = [];
  /** Hold a method's next replies until the returned release is called. */
  const holds = new Map<string, Promise<void>>();
  await act(async () => {
    emit({
      type: "ready",
      frameGeneration: 1,
      retireSession() {},
      async request(method: keyof typeof sessionV3, raw: unknown) {
        try {
          const params = sessionV3[method].params.parse(raw);
          h.calls.push({ method, params });
          await holds.get(method);
          const handle = (h.handlers as any)[method];
          if (!handle) throw Error("unhandled " + method);
          return { ok: true, result: sessionV3[method].result.parse(await handle(params)) };
        } catch (error) {
          errors.push(String(error));
          return { ok: false, code: -32012 };
        }
      },
    });
    await shell.ready();
  });
  const notify = (sessionId: string, method: keyof typeof sessionV3Notifications, body: object) => {
    const subscriptionId = h.subscription(sessionId)!;
    const n = (numbers.get(subscriptionId) ?? 0) + 1;
    numbers.set(subscriptionId, n);
    const params = sessionV3Notifications[method].parse({ subscriptionId, n, ...body });
    emit({ type: "notice", notice: { method, params, epoch: "epoch" } });
  };
  return {
    h,
    notify,
    client: shell.client,
    errors,
    hold(method: keyof typeof sessionV3) {
      let release!: () => void;
      holds.set(
        method,
        new Promise<void>((resolve) => {
          release = () => {
            holds.delete(method);
            resolve();
          };
        }),
      );
      return release;
    },
    /** The Host appends frames to one Session and pushes its newest turn and barrier. */
    async append(sessionId: string, frames: Frame[]) {
      const stream = h.streams[sessionId]!;
      stream.frames = [...stream.frames, ...frames];
      const { open } = project(stream.frames, sessionId);
      const { items, ...turn } = open.turns[0]!;
      await act(async () => {
        notify(
          sessionId,
          turn.status === "inProgress" ? "session-v2/turn/started" : "session-v2/turn/completed",
          { turn },
        );
        for (const item of items ?? [])
          notify(
            sessionId,
            item.status === "inProgress" ? "session-v2/item/updated" : "session-v2/item/completed",
            { item },
          );
        notify(sessionId, "session-v2/synchronized", { watermark: stream.frames.length });
        await tick();
      });
    },
    /** Unsubscribe requests for a Session's current subscription. */
    released(sessionId: string) {
      const id = h.subscription(sessionId);
      return h.calls.filter(
        (c) => c.method === "session-v2/sessions/unsubscribe" && c.params.subscriptionId === id,
      ).length;
    },
  };
}
