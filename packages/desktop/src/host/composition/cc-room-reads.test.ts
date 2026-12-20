import { expect, test } from "bun:test";
import { ccRoomReads } from "./cc-room-reads.js";

function reads() {
  const calls: unknown[] = [];
  const history = {
    externalSessions: async (input: unknown) => {
      calls.push(input);
      return { sessions: [], hasMore: false } as never;
    },
    externalHistory: async (input: unknown) => {
      calls.push(input);
      return { messages: [], hasMore: false, totalCount: 0 } as never;
    },
  };
  return { calls, rooms: ccRoomReads(history) };
}

test("windows can only probe and list CLI sessions; CLI history stays on the phone routes", () => {
  const { rooms } = reads();
  expect(rooms.methods.map(([name]) => name)).toEqual(["ccRoom/probe", "ccRoom/sessions"]);
  expect(Object.keys(rooms.native).sort()).toEqual([
    "ccRoom/history",
    "ccRoom/probe",
    "ccRoom/sessions",
  ]);
});

test("the phone's CLI history read rejects a session id outside the project before any I/O", async () => {
  const { calls, rooms } = reads();
  const read = rooms.read(new AbortController().signal);
  for (const sessionId of ["../other", "", 7])
    await expect(
      read("ccRoom/history", {
        kind: "claude-code",
        cwd: "/fixture",
        sessionId: sessionId as string,
        limit: 4,
      }),
    ).rejects.toThrow("Invalid CLI history request");
  for (const limit of [0, 501, 1.5])
    await expect(
      read("ccRoom/history", { kind: "codex", cwd: "/fixture", sessionId: "thread", limit }),
    ).rejects.toThrow("Invalid CLI history request");
  expect(calls).toEqual([]);
});
