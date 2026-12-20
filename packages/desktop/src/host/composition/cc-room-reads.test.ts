import { expect, test } from "bun:test";
import { ccRoomReads } from "./cc-room-reads.js";

function reads() {
  const calls: unknown[] = [];
  const history = {
    externalSessions: async (input: unknown) => {
      calls.push(input);
      return { sessions: [], hasMore: false } as never;
    },
  };
  return { calls, rooms: ccRoomReads(history) };
}

test("both window and native CLI routes only expose discovery", () => {
  const { rooms } = reads();
  const methods = ["ccRoom/probe", "ccRoom/sessions"];
  expect(rooms.methods.map(([name]) => name)).toEqual(methods);
  expect(Object.keys(rooms.native).sort()).toEqual(methods);
});

test("discovery rejects history selectors before reading any CLI files", async () => {
  const { calls, rooms } = reads();
  const read = rooms.read(new AbortController().signal);
  for (const selector of [
    { sessionId: "../other" },
    { sessionId: "" },
    { sessionId: 7 },
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
  ]) {
    await expect(
      read("ccRoom/sessions", { kind: "codex", cwd: "/fixture", ...selector }),
    ).rejects.toThrow("Unexpected business read arguments");
  }
  expect(calls).toEqual([]);
});
