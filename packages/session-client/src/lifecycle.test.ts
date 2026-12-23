import { expect, test } from "bun:test";
import { SessionLifecycle } from "./lifecycle.js";

test("lifecycle mutations reject mismatched results and never repeat a dispatch", async () => {
  const sdk = new SessionLifecycle();
  const address = { hostId: "host", projectId: "p", sessionId: "draft" };
  let sends = 0;
  await expect(sdk.create(address, async (row) => ({ ...row, projectId: "other" }))).rejects.toThrow("scope");
  await expect(sdk.fork({ sourceSessionId: "a", mode: "selection" }, async () =>
    ({ sessionId: "a", mode: "selection" }))).rejects.toThrow("changed");
  await expect(sdk.delete("qchat-host-private", async () => ++sends)).rejects.toThrow("Invalid");
  await expect(sdk.archive("a", true, async () => { sends++; throw Error("disconnected"); }))
    .rejects.toThrow("disconnected");
  expect(sends).toBe(1);
});

test("an outstanding deletion blocks new mutations for that session only", async () => {
  const sdk = new SessionLifecycle();
  let finish!: () => void;
  const deleting = sdk.delete("a", () => new Promise<void>((resolve) => { finish = resolve; }));
  await expect(sdk.archive("a", true, async () => {})).rejects.toThrow("progress");
  expect(await sdk.archive("b", true, async (id, archived) => ({ id, archived })))
    .toEqual({ id: "b", archived: true });
  finish();
  await deleting;
});
