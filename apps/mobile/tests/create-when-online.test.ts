import { expect, test } from "bun:test";
import { DeferredUntilOnline, type ConnectWait } from "../src/create-when-online";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred(waitMs = 20, noticeMs = 20) {
  const states: ConnectWait[] = [];
  return { states, gate: new DeferredUntilOnline((state) => states.push(state), waitMs, noticeMs) };
}

test("a tap made while connecting runs once the computer is online", () => {
  const { states, gate } = deferred();
  const ran: string[] = [];
  gate.defer(() => ran.push("first"));
  gate.defer(() => ran.push("latest"));
  expect(states.at(-1)).toBe("waiting");
  gate.online();
  gate.online();
  expect(ran).toEqual(["latest"]);
  expect(states.at(-1)).toBeUndefined();
  gate.dispose();
});

test("a tap that waited too long is dropped with a visible failure that clears", async () => {
  const { states, gate } = deferred();
  const ran: string[] = [];
  gate.defer(() => ran.push("late"));
  await sleep(30);
  expect(states.at(-1)).toBe("failed");
  gate.online();
  expect(ran).toEqual([]);
  await sleep(30);
  expect(states.at(-1)).toBeUndefined();
});

test("cancelling forgets the waiting tap", () => {
  const { states, gate } = deferred();
  const ran: string[] = [];
  gate.defer(() => ran.push("cancelled"));
  gate.cancel();
  gate.online();
  expect(ran).toEqual([]);
  expect(states).toEqual(["waiting", undefined]);
});
