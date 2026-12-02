import { expect, test } from "bun:test";
import { MobileMessageDraft } from "../apps/mobile/src/message-draft";

const refresh = () => {};

test("one send in flight per draft, and even editing back to the same text preserves it", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  let calls = 0;
  let acknowledge!: (ok: boolean) => void;
  const pending = draft.send(
    (input) => {
      calls++;
      expect(input.expectedSessionId).toBe("A");
      return new Promise<boolean>((resolve) => {
        acknowledge = resolve;
      });
    },
    "A",
    refresh,
  );
  await draft.send(
    async () => {
      calls++;
      return true;
    },
    "A",
    refresh,
  );
  expect(calls).toBe(1);
  draft.edit("second");
  draft.edit("first");
  acknowledge(true);
  await pending;
  expect(draft.text).toBe("first");
  expect(draft.sending).toBe(false);
});

test("an uncertain receipt stays attached to the unchanged draft until accepted", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("retry me");
  await draft.send(
    async (input) => {
      expect(input.clientMessageId).toBeUndefined();
      input.onUncertain?.("original-id");
      return false;
    },
    "A",
    refresh,
  );
  await draft.send(
    async (input) => {
      expect(input.clientMessageId).toBe("original-id");
      return true;
    },
    "A",
    refresh,
  );
  expect(draft.text).toBe("");
});

test("editing the draft while a receipt is pending starts a distinct intent", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  await draft.send(
    async (input) => {
      draft.edit("second");
      input.onUncertain?.("old-id");
      return false;
    },
    "A",
    refresh,
  );
  await draft.send(
    async (input) => {
      expect(input.text).toBe("second");
      expect(input.clientMessageId).toBeUndefined();
      return true;
    },
    "A",
    refresh,
  );
});
