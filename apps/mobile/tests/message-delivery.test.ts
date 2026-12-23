import { expect, mock, test } from "bun:test";
import type { MobileTurnQueueState } from "@cjhyy/code-shell-core";
import { MobileMessageDraft, type PhoneAttachment } from "../src/message-draft";
import { sessionQueueView } from "../src/room-queue-view";

type Send = Parameters<MobileMessageDraft["send"]>[0];
type Sent = Parameters<Send>[0];

const refresh = () => {};
const picture = (id: string): PhoneAttachment & { dispose: ReturnType<typeof mock> } => ({
  clientId: id,
  kind: "image",
  file: new File([new Uint8Array([1])], id + ".png", { type: "image/png" }),
  previewUri: "blob:" + id,
  dispose: mock(() => {}),
});

/** One Session send whose Host answer the test decides. */
function sending(draft: MobileMessageDraft) {
  const calls: Sent[] = [];
  let answer!: (accepted: boolean) => void;
  const done = draft.send(
    (input) => {
      calls.push(input);
      return new Promise<boolean>((resolve) => (answer = resolve));
    },
    "session",
    refresh,
  );
  const input = calls[0]!;
  return {
    id: input.clientMessageId!,
    input,
    show: () => draft.project(new Set([input.clientMessageId!])),
    async accept() {
      answer(true);
      await done;
    },
    async lose() {
      input.onUncertain?.(input.clientMessageId!);
      answer(false);
      await done;
    },
    async refuse() {
      input.onRetired?.();
      input.onRejected?.("refused");
      answer(false);
      await done;
    },
  };
}

test("a message leaves the composer once the transcript shows it, and the next one can be written", async () => {
  const draft = new MobileMessageDraft();
  const image = picture("one");
  draft.edit("first");
  draft.addAttachments([image]);
  const first = sending(draft);
  // Until its row exists the composer is the one place that shows it.
  expect([draft.text, draft.holds(first.id), draft.locked]).toEqual(["first", true, true]);
  expect(first.show()).toBe(true);
  expect([draft.text, draft.attachments, draft.holds(first.id), draft.locked]).toEqual([
    "",
    [],
    false,
    false,
  ]);
  draft.edit("second");
  draft.addAttachments([picture("two")]);
  await first.accept();
  expect([draft.text, draft.attachments.map((item) => item.clientId)]).toEqual(["second", ["two"]]);
  expect(image.dispose).toHaveBeenCalledTimes(1);
});

test("an unconfirmed message stays in the transcript, is only looked up by its key, and never sent again", async () => {
  const draft = new MobileMessageDraft();
  const image = picture("one");
  draft.edit("first");
  draft.addAttachments([image]);
  const first = sending(draft);
  first.show();
  await first.lose();
  expect([draft.text, draft.awaitingReceipt, draft.deliveryUncertain, draft.locked]).toEqual([
    "",
    true,
    false,
    false,
  ]);
  const asked: string[] = [];
  const status = { value: "unknown" as "unknown" | "accepted" };
  const check = async (_kind: string, _id: string, id: string) => {
    asked.push(id);
    return status.value;
  };
  await draft.verify(check, "session", "session", refresh);
  expect(draft.awaitingReceipt).toBe(true);
  expect(image.dispose).not.toHaveBeenCalled();
  status.value = "accepted";
  await draft.verify(check, "session", "session", refresh);
  expect(asked).toEqual([first.id, first.id]);
  expect([draft.awaitingReceipt, draft.text]).toEqual([false, ""]);
  expect(image.dispose).toHaveBeenCalledTimes(1);
  await draft.verify(check, "session", "session", refresh);
  expect(asked).toHaveLength(2);
});

test("an answer that arrives before the row is drawn still leaves one copy", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  await first.lose();
  expect([draft.deliveryUncertain, draft.holds(first.id)]).toEqual([true, true]);
  expect(first.show()).toBe(true);
  expect([draft.text, draft.deliveryUncertain, draft.awaitingReceipt]).toEqual(["", false, true]);
});

test("a refused message comes back with its files, before anything written since", async () => {
  const draft = new MobileMessageDraft();
  const image = picture("one");
  draft.edit("first");
  draft.addAttachments([image]);
  const first = sending(draft);
  first.show();
  draft.edit("second");
  draft.addAttachments([picture("two")]);
  await first.refuse();
  expect(draft.text).toBe("first\n\nsecond");
  expect(draft.attachments.map((item) => item.clientId)).toEqual(["one", "two"]);
  expect(image.dispose).not.toHaveBeenCalled();
  const again = sending(draft);
  expect(again.id).not.toBe(first.id);
  expect(again.input.resend).toBeUndefined();
  await again.accept();
});

test("a missing receipt offers the original for a manual resend under its key, never over a newer draft", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  first.show();
  await first.lose();
  // The Host's answer is read once; afterwards the key is no longer looked up.
  let asked = 0;
  const check = async () => (asked++ ? ("unknown" as const) : ("missing" as const));
  draft.edit("newer");
  await draft.verify(check, "session", "session", refresh);
  expect([draft.text, draft.holds(first.id)]).toEqual(["newer", false]);
  draft.edit("");
  await draft.verify(check, "session", "session", refresh);
  expect(asked).toBe(1);
  expect([draft.text, draft.awaitingReceipt, draft.holds(first.id)]).toEqual([
    "first",
    false,
    true,
  ]);
  const again = sending(draft);
  expect([again.id, again.input.resend, again.input.checkOnly]).toEqual([
    first.id,
    true,
    undefined,
  ]);
  await again.accept();
});

test("text edited while the message leaves is the next draft and is not duplicated on refusal", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  draft.edit("first, reworded");
  first.show();
  expect(draft.text).toBe("first, reworded");
  await first.refuse();
  expect(draft.text).toBe("first, reworded");
});

test("a refusal that arrives while the next message leaves waits, and loses neither one's files", async () => {
  const draft = new MobileMessageDraft();
  const image = picture("one");
  draft.edit("first");
  draft.addAttachments([image]);
  const first = sending(draft);
  first.show();
  await first.lose();
  draft.edit("second");
  draft.addAttachments([picture("two")]);
  const second = sending(draft);
  await draft.verify(async () => "rejected", "session", "session", refresh);
  expect([draft.text, second.input.attachments.length]).toEqual(["second", 1]);
  await second.accept();
  expect([draft.text, draft.attachments]).toEqual(["first", [image]]);
  expect(image.dispose).not.toHaveBeenCalled();
});

test("a message replaced instead of resent does not linger as unconfirmed", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  first.show();
  await first.lose();
  await draft.verify(async () => "missing", "session", "session", refresh);
  draft.edit("first, reworded");
  expect(draft.holds(first.id)).toBe(true);
  const second = sending(draft);
  expect([second.id === first.id, second.input.resend]).toEqual([false, undefined]);
  await second.accept();
  expect(draft.holds(first.id)).toBe(true);
});

test("closing the Session releases the files of messages still waiting for an answer", async () => {
  const draft = new MobileMessageDraft();
  const image = picture("one");
  draft.addAttachments([image]);
  const first = sending(draft);
  first.show();
  await first.lose();
  expect(draft.canMoveToReplacement).toBe(false);
  draft.dispose();
  expect(image.dispose).toHaveBeenCalledTimes(1);
});

test("an enqueued message whose reply was lost leaves the composer to its queue row", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("queued");
  const first = sending(draft);
  await first.lose();
  await draft.verify(async () => "missing", "session", "session", refresh);
  expect(draft.text).toBe("queued");
  const app = {
    activeSessionId: "session",
    chat: {} as never,
    turnQueue: queue([{ id: first.id, status: "queued" }]),
  };
  expect(draft.reconcile(app, "session")).toBe(true);
  expect(draft.empty).toBe(true);
});

function queue(
  rows: Array<{ id: string; status: MobileTurnQueueState["entries"][number]["status"] }>,
): MobileTurnQueueState {
  return {
    target: { kind: "session", sessionId: "session" },
    epoch: "one",
    revision: 1,
    entries: rows.map(({ id, status }) => ({
      id,
      clientMessageId: id,
      text: id,
      attachments: [],
      status,
      createdAt: 1,
      ownDevice: true,
    })),
  };
}

test("a queued message being submitted is on screen once: as its transcript row, or as its queue row", () => {
  const view = (optimistic: object[], visibleItems: object[] = []) =>
    sessionQueueView(
      {
        activeSessionId: "session",
        status: "online",
        loading: {},
        turnQueue: queue([
          { id: "leaving", status: "uncertain" },
          { id: "next", status: "queued" },
        ]),
        workSessionRead: {
          selection: { sessionId: "session", session: { optimistic, visibleItems } } as never,
        },
      },
      "session",
    )!;
  const ids = (value: ReturnType<typeof view>) => value.entries.map((entry) => entry.id);
  const row = (status: string) => [{ clientMessageId: "leaving", status }];
  expect([ids(view(row("sending"))), view(row("sending")).unproven]).toEqual([["next"], false]);
  expect(ids(view(row("accepted")))).toEqual(["next"]);
  expect(ids(view([], [{ type: "userMessage", clientMessageId: "leaving" }]))).toEqual(["next"]);
  // Unproven, or known only to the queue: its row and controls stay.
  expect([ids(view(row("unknown"))), view(row("unknown")).unproven]).toEqual([
    ["leaving", "next"],
    true,
  ]);
  expect(ids(view([]))).toEqual(["leaving", "next"]);
});
