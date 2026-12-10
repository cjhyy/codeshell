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

test("hand off the original composer to its own Host draft without clearing newer edits", async () => {
  const draft = new MobileMessageDraft();
  const uncertain = async () => {
    draft.edit("my message");
    await draft.send(
      async (input) => {
        input.onUncertain?.("pending");
        return false;
      },
      "A",
      refresh,
    );
  };
  const row = {
    id: "entry",
    clientMessageId: "pending",
    text: "my message",
    attachments: [],
    status: "draft" as const,
    createdAt: 1,
    ownDevice: true,
  };
  const app = {
    activeSessionId: "A",
    chat: { items: [] } as Parameters<typeof draft.reconcile>[0]["chat"],
    turnQueue: {
      target: { kind: "session" as const, sessionId: "A" },
      epoch: "h",
      revision: 1,
      entries: [row],
    },
  };
  await uncertain();
  expect(draft.reconcile({ ...app, activeSessionId: "B" }, "A")).toBe(false);
  expect(
    draft.reconcile(
      { ...app, turnQueue: { ...app.turnQueue, entries: [{ ...row, status: "uncertain" }] } },
      "A",
    ),
  ).toBe(false);
  expect(draft.reconcile(app, "A")).toBe(true);
  expect(draft.text).toBe("");
  await uncertain();
  draft.edit("new message");
  expect(draft.reconcile(app, "A")).toBe(false);
  expect(draft.text).toBe("new message");
});

test("an uncertain receipt retries the original model under the permission mode now shown", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("continue");
  draft.model = { kind: "native", id: "local-text", label: "Local text" };
  await draft.send(
    async (input) => {
      expect(input.nativeConnectionId).toBe("local-text");
      expect(input.permissionMode).toBe("acceptEdits");
      input.onUncertain?.("original-intent");
      return false;
    },
    "A",
    refresh,
    "acceptEdits",
  );
  expect(draft.deliveryUncertain).toBe(true);
  draft.model = { kind: "external", id: "codex/model", label: "Codex" };
  await draft.send(
    async (input) => {
      expect(input.clientMessageId).toBe("original-intent");
      expect(input.nativeConnectionId).toBe("local-text");
      expect(input.modelKey).toBeUndefined();
      // The Host saves the mode sent with a message; a retry must not reopen a
      // mode the Desktop tightened while the receipt was lost.
      expect(input.permissionMode).toBe("default");
      return true;
    },
    "A",
    refresh,
    "default",
  );
  expect(draft.deliveryUncertain).toBe(false);
});

test("image-only drafts retain files after rejection and release them on acceptance", async () => {
  const draft = new MobileMessageDraft();
  let disposed = 0;
  const image = {
    clientId: "picture",
    file: new File([new Uint8Array([1, 2, 3])], "phone.png", { type: "image/png" }),
    dispose: () => {
      disposed++;
    },
  };
  draft.addAttachments([image]);
  await draft.send(
    async (input) => {
      expect(input.text).toBe("");
      expect(input.attachments[0]).toBe(image);
      return false;
    },
    "A",
    refresh,
  );
  expect(draft.attachments).toEqual([image]);
  expect(disposed).toBe(0);
  await draft.send(
    async (input) => {
      expect(input.attachments[0]).toBe(image);
      return true;
    },
    "A",
    refresh,
  );
  expect(draft.attachments).toEqual([]);
  expect(disposed).toBe(1);
});

test("confirmed history recovery preserves the phone draft with a fresh delivery identity", async () => {
  const draft = new MobileMessageDraft();
  const attachment = {
    clientId: "picture",
    file: new File(["content"], "picture.png", { type: "image/png" }),
  };
  draft.edit("look");
  draft.addAttachments([attachment]);
  await draft.send(
    async (input) => {
      input.onUncertain?.("old-intent");
      return false;
    },
    "A",
    refresh,
  );
  expect(draft.deliveryUncertain).toBe(true);
  draft.retireDeliveryIdentity();
  expect(draft.deliveryUncertain).toBe(false);
  expect(draft.text).toBe("look");
  expect(draft.attachments).toEqual([attachment]);
  await draft.send(
    async (input) => {
      expect(input.clientMessageId).toBeUndefined();
      return true;
    },
    "A",
    refresh,
  );
});

test("a CLI draft identifies its bound room on the shared send path", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("continue the external transcript");
  await draft.send(
    async (input) => {
      expect(input.expectedRoomId).toBe("codex-room");
      expect(input.expectedSessionId).toBeUndefined();
      input.onUncertain?.("room-message-1");
      return false;
    },
    "codex-room",
    refresh,
    "default",
    "room",
  );
  expect(draft.deliveryUncertain).toBe(true);
  await draft.send(
    async (input) => {
      expect(input.expectedRoomId).toBe("codex-room");
      expect(input.clientMessageId).toBe("room-message-1");
      return true;
    },
    "codex-room",
    refresh,
    "default",
    "room",
  );
  expect(draft.text).toBe("");
});

test("an accepted send releases its images even when the text was edited in flight", async () => {
  const draft = new MobileMessageDraft();
  let disposed = 0;
  const image = {
    clientId: "picture",
    file: new File([new Uint8Array([1, 2, 3])], "phone.png", { type: "image/png" }),
    dispose: () => {
      disposed++;
    },
  };
  draft.edit("look at this");
  draft.addAttachments([image]);
  await draft.send(
    async (input) => {
      expect(input.attachments[0]).toBe(image);
      draft.edit("and a follow-up");
      return true;
    },
    "A",
    refresh,
  );
  expect(draft.text).toBe("and a follow-up");
  expect(draft.attachments).toEqual([]);
  expect(disposed).toBe(1);
  await draft.send(
    async (input) => {
      expect(input.text).toBe("and a follow-up");
      expect(input.attachments).toEqual([]);
      return true;
    },
    "A",
    refresh,
  );
});
