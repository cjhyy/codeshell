import { expect, test } from "bun:test";
import type { FoldState } from "@cjhyy/code-shell-core/session-v2";
import { EndedShells } from "./session-ended-shells.js";

const work = (over: object = {}) =>
  ({ turnId: "t", itemId: "i", itemType: "commandExecution", done: false, ...over }) as never;
const state = (works: Record<string, unknown>) => ({ works }) as Pick<FoldState, "works">;

function setup(publish: (id: string, event: Record<string, unknown>) => boolean = () => true) {
  const events: Record<string, unknown>[] = [],
    advanced: string[] = [],
    asked: string[] = [];
  const shells = new EndedShells({
    publish: (id, event) => {
      events.push(event);
      return publish(id, event);
    },
    advanced: (id) => advanced.push(id),
    startedAt: 5,
    ended: (_session, id, before) => {
      asked.push(`${id}:${before}`);
      return id === "live" ? undefined : { lastOutputAt: 3 };
    },
  });
  return { shells, events, advanced, asked };
}

test("records the end of a command that is gone, once, and tells readers", async () => {
  const { shells, events, advanced, asked } = setup();
  const works = state({ gone: work(), live: work() });
  shells.observe("s", works);
  expect(events).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  shells.observe("s", works);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(events).toEqual([
    expect.objectContaining({
      type: "background_agent_completed",
      agentId: "gone",
      workKind: "shell",
      status: "cancelled",
      enqueuedAt: 3,
    }),
  ]);
  expect(advanced).toEqual(["s"]);
  expect(asked).toEqual(["gone:5", "live:5", "live:5"]);
});

test("leaves finished, foreground and other work alone", () => {
  const { shells, asked } = setup();
  const works = {
    done: work({ done: true }),
    front: work({ foreground: true }),
    agent: work({ itemType: "subAgent" }),
  };
  expect(shells.settle("s", state(works))).toBe(false);
  expect(asked).toEqual([]);
});

test("a refused write is not repeated on every read", () => {
  const { shells, events } = setup(() => {
    throw new Error("disk full");
  });
  expect(shells.settle("s", state({ gone: work() }))).toBe(false);
  expect(shells.settle("s", state({ gone: work() }))).toBe(false);
  expect(events).toHaveLength(1);
});
