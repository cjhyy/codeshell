import { expect, test } from "bun:test";
import * as coding from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import {
  RoomHistoryReader,
  RoomManager,
  roomProcessLauncher,
} from "@cjhyy/code-shell-host/external-rooms";
import * as compat from "./external-room-compat.js";
import * as mobileRemote from "./index.mobile-remote.js";
import * as root from "./index.js";

const codingBindings = [
  "buildControlResponse",
  "CODEX_FORKED_NOTICE",
  "codexArgsForTurn",
  "codexResumeBlockedByWriter",
  "codexStderrError",
  "extractThreadId",
  "parseCodexJsonLine",
  "parseStreamJsonLine",
  "pathWithCommonBins",
  "sandboxForMode",
  "sealEventOnExit",
] as const;

test("exposes only the existing legacy room bindings from the Server compatibility adapter", () => {
  expect(Object.keys(compat).sort()).toEqual(
    [...codingBindings, "CodexRoomAgent", "ResidentAgentProcess"].sort(),
  );
  for (const name of codingBindings) {
    expect(compat[name]).toBe(coding[name]);
    expect(mobileRemote[name]).toBe(compat[name]);
    expect(root[name]).toBe(compat[name]);
  }
});

test("shares Server room wrappers and Host room services across both Server entry points", () => {
  expect(Object.getPrototypeOf(compat.CodexRoomAgent)).toBe(coding.CodexRoomAgent);
  expect(Object.getPrototypeOf(compat.ResidentAgentProcess)).toBe(coding.ResidentAgentProcess);
  for (const entry of [root, mobileRemote]) {
    expect(entry.CodexRoomAgent).toBe(compat.CodexRoomAgent);
    expect(entry.ResidentAgentProcess).toBe(compat.ResidentAgentProcess);
    expect(entry.RoomHistoryReader).toBe(RoomHistoryReader);
    expect(entry.RoomManager).toBe(RoomManager);
    expect(entry.roomProcessLauncher).toBe(roomProcessLauncher);
  }
});
