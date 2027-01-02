import { expect, test } from "bun:test";
import { desktopQueues } from "./desktop-queues.js";

type Deps = Parameters<typeof desktopQueues>[0];
type Request = { action: { kind: string; outcome?: string }; waitInfo?: 1 };

/** One waiting message, read back as strictly as the directory answers. */
function queues(answer: string) {
  let status = "queued";
  let version = 1;
  const actions: string[] = [];
  const appended: object[] = [];
  const settled = Promise.withResolvers<void>();
  const head = { sessionId: "s", projectId: "p", version, principal: "desktop", grant: null };
  const boundQueue = async (_: unknown, { action, waitInfo }: Request) => {
    actions.push(action.outcome ?? action.kind);
    if (action.kind !== "read") version++;
    if (action.kind === "claim") status = "unconfirmed";
    if (action.outcome === "queued") status = "queued";
    if (action.kind === "resolve") settled.resolve();
    return {
      hostId: "h",
      sessionId: "s",
      generation: "g",
      paused: false,
      version,
      items: [
        {
          id: "q",
          inputId: "q",
          text: "also this",
          createdAt: 1,
          status,
          mine: true,
          // Only who asks is told.
          ...(waitInfo && { deliver: "current" }),
        },
      ],
      ...(action.kind === "claim" && { token: "t" }),
    };
  };
  const { dispatcher } = desktopQueues({
    service: { dispatchHeads: async () => [{ ...head, dispatchId: "desktop" }] },
    sessions: { boundQueue },
    hostId: async () => "h",
    idle: async () => false,
    admit: async () => ({ admission: { model: "native" } }),
    window: () => undefined,
    running: () => "run",
    append: async (_id: string, action: object) => {
      appended.push(action);
      if (answer === "pending") settled.resolve();
      return { kind: answer };
    },
    worker: () => ({ hasLiveWorker: () => true }),
    notify: async () => {},
    authority: { visible: () => true },
  } as unknown as Deps) as unknown as { dispatcher: { scan(): Promise<void>; close(): void } };
  return { dispatcher, actions, appended, settled: settled.promise };
}

test.each([
  ["pending", ["read", "claim"]],
  ["stale", ["read", "claim", "queued"]],
])("the desktop hands a waiting message to the running turn (%s)", async (answer, expected) => {
  const q = queues(answer);
  await q.dispatcher.scan();
  await q.settled;
  await q.dispatcher.scan();
  expect(q.appended).toEqual([
    { kind: "append", expectedRunId: "run", id: "q", inputId: "q", text: "also this" },
  ]);
  expect(q.actions).toEqual(expected);
  q.dispatcher.close();
});
