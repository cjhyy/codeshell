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

test("accepted Mimi photos keep bounded previews until the conversation closes", () => {
  const draft = new MobileMessageDraft();
  for (let i = 0; i < 9; i++) {
    const file = picture(String(i));
    draft.addAttachments([file]);
    draft.acceptAttachments("message-" + i);
    expect(draft.attachments).toHaveLength(0);
    expect(file.dispose).toHaveBeenCalledTimes(1);
  }
  expect(draft.sentPreviews.has("message-0")).toBe(false);
  expect(draft.sentPreviews.get("message-8")?.[0]?.uri).toBe("blob:8");
  draft.dispose();
  expect(draft.sentPreviews.size).toBe(0);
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
    async fail() {
      input.onRejected?.("upload failed");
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
  expect([draft.text, draft.awaiting.length, draft.deliveryUncertain, draft.locked]).toEqual([
    "",
    1,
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
  expect(draft.awaiting).toHaveLength(1);
  expect(image.dispose).not.toHaveBeenCalled();
  status.value = "accepted";
  await draft.verify(check, "session", "session", refresh);
  expect(asked).toEqual([first.id, first.id]);
  expect([draft.awaiting.length, draft.text]).toEqual([0, ""]);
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
  expect([draft.text, draft.deliveryUncertain, draft.awaiting.length]).toEqual(["", false, 1]);
});

test("an answer read while the row appears still reaches the message, and a second request reads again", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  await first.lose();
  const answers: Array<(status: "unknown" | "rejected") => void> = [];
  const check = () => new Promise<"unknown" | "rejected">((resolve) => answers.push(resolve));
  const reads = [draft.verify(check, "session", "session", refresh)];
  // The reader left and came back, or its row was drawn, before the first read answered.
  expect(first.show()).toBe(true);
  reads.push(draft.verify(check, "session", "session", refresh));
  expect(answers).toHaveLength(1);
  answers[0]!("unknown");
  await Promise.resolve();
  await Promise.resolve();
  expect(answers).toHaveLength(2);
  answers[1]!("rejected");
  await Promise.all(reads);
  expect([draft.text, draft.awaiting, draft.unsent]).toEqual(["first", [], []]);
});

test("a refused message comes back to an empty composer with its files and a new key", async () => {
  const draft = new MobileMessageDraft();
  const image = picture("one");
  draft.edit("first");
  draft.addAttachments([image]);
  const first = sending(draft);
  first.show();
  await first.refuse();
  expect([draft.text, draft.attachments, draft.unsent]).toEqual(["first", [image], []]);
  expect(image.dispose).not.toHaveBeenCalled();
  const again = sending(draft);
  expect(again.id).not.toBe(first.id);
  expect(again.input.resend).toBeUndefined();
  await again.accept();
});

test("a refused message waits beside a newer one and is put back only by the person", async () => {
  const draft = new MobileMessageDraft();
  const files = ["a", "b", "c"].map(picture);
  draft.edit("first");
  draft.addAttachments(files);
  const first = sending(draft);
  first.show();
  draft.edit("/compact now");
  draft.command = { name: "/compact", revision: "r" };
  const next = ["d", "e"].map(picture);
  draft.addAttachments(next);
  await first.refuse();
  // Neither message takes anything from the other, so no limit can be exceeded.
  expect([draft.text, draft.command, draft.attachments]).toEqual([
    "/compact now",
    { name: "/compact", revision: "r" },
    next,
  ]);
  expect(draft.unsent.map((message) => [message.text, message.attachments])).toEqual([
    ["first", files],
  ]);
  // Emptying the composer to write something else does not fill it again.
  draft.edit("");
  await draft.verify(async () => "unknown", "session", "session", refresh);
  expect(draft.text).toBe("");
  draft.edit("/compact now");
  draft.command = { name: "/compact", revision: "r" };

  draft.restore(first.id);
  expect([draft.text, draft.command, draft.attachments]).toEqual(["first", undefined, files]);
  // What was being written changed places with it.
  const [waiting] = draft.unsent;
  expect(draft.unsent).toHaveLength(1);
  const restored = sending(draft);
  expect([restored.input.text, restored.input.command]).toEqual(["first", undefined]);
  await restored.accept();
  draft.restore(waiting!.id);
  expect([draft.text, draft.command, draft.attachments, draft.unsent]).toEqual([
    "/compact now",
    { name: "/compact", revision: "r" },
    next,
    [],
  ]);
  for (const file of next) expect(file.dispose).not.toHaveBeenCalled();
});

test("a late refusal does not cost a message being resent its original key", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  first.show();
  await first.lose();
  draft.edit("second");
  const second = sending(draft);
  second.show();
  await second.lose();
  const answers: Record<string, "missing" | "rejected" | "unknown"> = {
    [first.id]: "unknown",
    [second.id]: "missing",
  };
  const check = async (_kind: string, _id: string, id: string) => answers[id]!;
  await draft.verify(check, "session", "session", refresh);
  expect(draft.text).toBe("second");
  answers[first.id] = "rejected";
  await draft.verify(check, "session", "session", refresh);
  expect([draft.text, draft.unsent.map((message) => message.text)]).toEqual(["second", ["first"]]);

  // Changing places keeps the key of the one put aside, too.
  draft.restore(first.id);
  expect([draft.text, draft.unsent.map((message) => message.id)]).toEqual(["first", [second.id]]);
  draft.restore(second.id);
  const again = sending(draft);
  expect([again.id, again.input.resend, again.input.text]).toEqual([second.id, true, "second"]);
  await again.accept();
  expect(draft.unsent.map((message) => message.text)).toEqual(["first"]);
});

test("a resend that fails before leaving the phone keeps the original key", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  first.show();
  await first.lose();
  await draft.verify(async () => "missing", "session", "session", refresh);
  const again = sending(draft);
  // The transcript still has the earlier attempt, so the message moves there at once.
  expect(again.show()).toBe(true);
  await again.fail();
  expect(draft.text).toBe("first");
  const third = sending(draft);
  expect([third.id, third.input.resend]).toEqual([first.id, true]);
  await third.accept();
});

test("a chosen Goal is not attached to a late unsent message", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  first.show();
  const goal = { action: "create" as const, revision: "r" };
  draft.setGoal(goal);
  await first.refuse();
  expect([draft.text, draft.goalInput, draft.unsent.length]).toEqual(["", goal, 1]);
  draft.edit("reach it");
  draft.restore(first.id);
  expect([draft.text, draft.goalInput]).toEqual(["first", undefined]);
  expect(draft.unsent).toMatchObject([{ text: "reach it", goalInput: goal }]);
});

test("a resend whose model was changed is another message under another key", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  first.show();
  await first.lose();
  await draft.verify(async () => "missing", "session", "session", refresh);
  draft.model = { kind: "external", id: "codex:model", label: "Codex" };
  const again = sending(draft);
  expect([again.id === first.id, again.input.resend, again.input.modelKey]).toEqual([
    false,
    undefined,
    "codex:model",
  ]);
  expect(draft.holds(first.id)).toBe(true);
  await again.accept();
});

test("an unsent message can be dropped, or turn out to be queued after all", async () => {
  const draft = new MobileMessageDraft();
  const image = picture("one");
  draft.edit("first");
  draft.addAttachments([image]);
  const first = sending(draft);
  first.show();
  await first.lose();
  draft.edit("second");
  await draft.verify(async () => "missing", "session", "session", refresh);
  expect(draft.unsent).toHaveLength(1);
  const app = { activeSessionId: "session", chat: {} as never };
  const row = { id: first.id, status: "queued" as const };
  expect(draft.reconcile({ ...app, turnQueue: queue([row]) }, "session")).toBe(true);
  expect([draft.unsent, draft.text]).toEqual([[], "second"]);
  expect(image.dispose).toHaveBeenCalledTimes(1);

  const other = sending(draft);
  other.show();
  await other.lose();
  draft.edit("third");
  await draft.verify(async () => "missing", "session", "session", refresh);
  draft.discard(other.id);
  expect([draft.unsent, draft.text, draft.holds(other.id)]).toEqual([[], "third", true]);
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
  // It is offered beside the composer, so the transcript no longer calls it unconfirmed.
  expect([draft.text, draft.unsent.map((message) => message.id), draft.holds(first.id)]).toEqual([
    "newer",
    [first.id],
    true,
  ]);
  draft.edit("");
  await draft.verify(check, "session", "session", refresh);
  expect(asked).toBe(1);
  expect(draft.text).toBe("");
  draft.restore(first.id);
  expect([draft.text, draft.awaiting.length, draft.holds(first.id), draft.unsent]).toEqual([
    "first",
    0,
    true,
    [],
  ]);
  const again = sending(draft);
  expect([again.id, again.input.resend, again.input.checkOnly]).toEqual([
    first.id,
    true,
    undefined,
  ]);
  await again.accept();
});

test("text edited while the message leaves is the next draft; a refusal keeps both", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const first = sending(draft);
  draft.edit("first, reworded");
  first.show();
  expect(draft.text).toBe("first, reworded");
  await first.refuse();
  expect([draft.text, draft.unsent.map((message) => message.text)]).toEqual([
    "first, reworded",
    ["first"],
  ]);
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
  // The composer is taken; the message waits beside it.
  draft.restore(first.id);
  expect(draft.text).toBe("second");
  await second.accept();
  draft.restore(first.id);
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
  expect(draft.unused).toBe(false);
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

test("a message whose upload was interrupted keeps its key until its content changes", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  draft.addAttachments([picture("one")]);
  const released: string[] = [];
  const interrupt = async () => {
    const first = sending(draft);
    const release = () => void released.push(first.id);
    first.input.onUploadProgress?.({ sent: 1, total: 4, waiting: false });
    expect([draft.uploadMoving, draft.pausedUpload]).toEqual([true, undefined]);
    first.input.onUploadProgress?.({ sent: 1, total: 4, waiting: true });
    expect(draft.uploadMoving).toBe(false);
    first.input.onUploadPaused?.(first.id, { sent: 1, total: 4, at: Date.now(), release });
    await first.fail();
    return first;
  };
  const first = await interrupt();
  expect(draft.pausedUpload).toMatchObject({ sent: 1, total: 4 });
  // Refused on the phone, before the computer was asked: the part is still there.
  await sending(draft).fail();
  const second = await interrupt();
  expect([second.id, second.input.resend]).toEqual([first.id, undefined]);
  // The composer shows it, so nothing else does.
  expect(draft.holds(first.id)).toBe(true);
  // Other words are another message. The same ones again are not.
  draft.edit("other words");
  expect(draft.pausedUpload).toBeUndefined();
  draft.edit("first");
  expect([draft.pausedUpload?.sent, released]).toEqual([1, []]);
  draft.edit("other words");
  const third = await interrupt();
  expect(third.id).not.toBe(first.id);
  expect(released).toEqual([first.id]);
  draft.setGoal({ action: "create", revision: "a".repeat(64) });
  const fourth = await interrupt();
  expect(released).toEqual([first.id, third.id]);
  draft.addAttachments([picture("two")]);
  expect(released).toEqual([first.id, third.id, fourth.id]);
  const fifth = await interrupt();
  expect(fifth.id).not.toBe(fourth.id);
  // The person gives it up while it is paused.
  draft.cancelUpload();
  expect([released.at(-1), draft.pausedUpload]).toEqual([fifth.id, undefined]);
  const sixth = sending(draft);
  expect(sixth.id).not.toBe(fifth.id);
  await sixth.fail();
  expect(sending(draft).id).not.toBe(sixth.id);
});

test("an interrupted message that was on screen already comes back whole, under its key", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  draft.addAttachments([picture("one")]);
  const first = sending(draft);
  first.show();
  first.input.onUploadPaused?.(first.id);
  await first.fail();
  expect([draft.text, draft.attachments.length, draft.holds(first.id)]).toEqual(["first", 1, true]);
  const again = sending(draft);
  expect(again.id).toBe(first.id);
  again.show();
  expect(draft.holds(first.id)).toBe(false);
  // Another message written meanwhile never goes out under that key.
  draft.edit("next");
  again.input.onUploadPaused?.(first.id);
  await again.fail();
  const next = sending(draft);
  expect(next.id).not.toBe(first.id);
});

test("closing the computer stops an upload", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("first");
  const { input } = sending(draft);
  draft.dispose();
  expect(input.cancelUpload?.aborted).toBe(true);
});

test("a paused part goes with its computer or its delivery, and never comes back after a cancel", async () => {
  const released: string[] = [];
  const pause = async (draft: MobileMessageDraft, before = () => {}) => {
    const message = sending(draft);
    before();
    message.input.onUploadPaused?.(message.id, {
      sent: 1,
      total: 4,
      at: Date.now(),
      release: () => void released.push(message.id),
    });
    await message.fail();
    return message.id;
  };
  const start = () => {
    const draft = new MobileMessageDraft();
    draft.addAttachments([picture("one")]);
    return draft;
  };
  const closed = start();
  const first = await pause(closed);
  closed.dispose();
  expect(released).toEqual([first]);

  const cancelled = start();
  const second = await pause(cancelled, () => cancelled.cancelUpload());
  expect([released.at(-1), cancelled.pausedUpload]).toEqual([second, undefined]);

  // Taken by the computer: deleting its files now could break the message.
  const accepted = start();
  await pause(accepted);
  await sending(accepted).accept();
  accepted.dispose();
  expect(released).toHaveLength(2);

  // Another message is not a reason to drop the one waiting beside the composer.
  const beside = start();
  const third = await pause(beside);
  beside.carry("written elsewhere");
  await sending(beside).accept();
  expect(released).toHaveLength(2);
  beside.restore(third);
  beside.restore(beside.unsent[0]?.id ?? "");
  expect(beside.pausedUpload?.sent).toBe(1);
  expect(sending(beside).id).toBe(third);
});

test("a paused part stays known until the computer answers again, and no longer than it is kept", async () => {
  const draft = new MobileMessageDraft();
  draft.addAttachments([picture("one")]);
  const released: string[] = [];
  const attempt = async (name: string, at?: number, sent = 0) => {
    const message = sending(draft);
    // The connection broke before the computer answered this attempt.
    message.input.onUploadProgress?.({ sent: 0, total: 4, waiting: true });
    message.input.onUploadPaused?.(message.id, {
      sent,
      total: 4,
      at,
      release: () => void released.push(name),
    });
    await message.fail();
    return message.id;
  };
  const id = await attempt("first", Date.now(), 2);
  expect(await attempt("second")).toBe(id);
  expect(draft.pausedUpload).toMatchObject({ sent: 2, total: 4 });
  // The computer can hold it under the tickets of either attempt.
  draft.cancelUpload();
  expect(released.sort()).toEqual(["first", "second"]);

  // It rested on the computer while the phone waited for a connection.
  await attempt("third", Date.now() - 31 * 60 * 1000, 2);
  expect(draft.pausedUpload).toBeUndefined();
});

for (const outcome of ["fail", "lose", "accept"] as const) {
  test(`editing before the first transcript row preserves a separate input on ${outcome}`, async () => {
    const draft = new MobileMessageDraft();
    draft.edit("first");
    const first = sending(draft);
    draft.edit("next");
    await first[outcome]();
    expect(draft.text).toBe("next");
    const pending = outcome === "lose" ? draft.awaiting : draft.unsent;
    expect(pending.map((item) => [item.id, item.text])).toEqual(
      outcome === "accept" ? [] : [[first.id, "first"]],
    );
  });
}

test("a picked model goes out with what it replaced, once", async () => {
  const draft = new MobileMessageDraft();
  draft.model = { kind: "external", id: "codex/two", label: "Two", base: "codex/one" };
  draft.edit("first");
  const first = sending(draft);
  expect(first.input).toMatchObject({ modelKey: "codex/two", expectedModel: "codex/one" });
  // Its row in the transcript can appear before the answer.
  first.show();
  await first.accept();
  expect(draft.model).toBeUndefined();
  draft.edit("second");
  const second = sending(draft);
  expect(second.input).not.toHaveProperty("modelKey");
  expect(second.input).not.toHaveProperty("expectedModel");
  await second.accept();
});

test("a refused message keeps its picked model, and a late receipt uses it up", async () => {
  const draft = new MobileMessageDraft();
  draft.model = { kind: "native", id: "text", label: "Text", base: null };
  draft.edit("first");
  const first = sending(draft);
  expect(first.input).toMatchObject({ nativeConnectionId: "text", expectedModel: null });
  await first.refuse();
  expect(draft.model?.id).toBe("text");
  const again = sending(draft);
  again.show();
  await again.lose();
  expect(draft.model?.id).toBe("text");
  await draft.verify(async () => "accepted", "session", "session", refresh);
  expect(draft.model).toBeUndefined();
});
