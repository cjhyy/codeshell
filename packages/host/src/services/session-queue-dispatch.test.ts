import { expect, test } from "bun:test";
import { SessionQueueDispatcher } from "./session-queue-dispatch.js";

test("a slow runtime cannot exhaust the Host or starve the next Session", async () => {
  const pending = Array.from({ length: 10 }, (_, i) => ({
    sessionId: String(i),
    projectId: "p",
    version: 1,
    principal: "desktop",
    grant: null,
    dispatchId: "desktop",
  }));
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((ready) => {
    release = ready;
  });
  const service = new SessionQueueDispatcher({
    heads: async () => pending,
    async authorize({ sessionId }) {
      seen.push(sessionId);
      await gate;
      return undefined;
    },
  });
  await service.scan();
  await service.scan();
  expect(seen).toEqual(pending.slice(0, 8).map((head) => head.sessionId));
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await service.scan();
  expect(seen.slice(8, 10)).toEqual(["8", "9"]);
  service.close();
  const count = seen.length;
  await service.scan();
  expect(seen).toHaveLength(count);
});
