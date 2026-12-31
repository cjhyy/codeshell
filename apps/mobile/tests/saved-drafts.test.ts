// What the phone keeps of drafts and unconfirmed messages across an app restart.
// Synthetic identities and an in-memory storage only.
import { expect, mock, test } from "bun:test";
import { hostStorageKey } from "../src/host-target";
import { MobileMessageDraft, roomDraftKey } from "../src/message-draft";
import { DraftKeeper, SavedDrafts, SAVED_DRAFT_AGE, SAVED_DRAFT_CHARS } from "../src/saved-drafts";

const LAN = "http://192.0.2.10:4000";
const RELAY = "https://one.example";
const PHONE = JSON.stringify(["host-1", "phone-1"]);
const OTHER = JSON.stringify(["host-1", "phone-2"]);
const work = (session: string, authority = PHONE) =>
  JSON.stringify([authority, "project", "/work", session]);
const room = (id: string, thread?: string, phone = "phone-1") => {
  const app = {
    roomDraftAuthority: JSON.stringify(["env", "host-1", phone]),
    activeRoom: { id, sessionId: thread },
  };
  return roomDraftKey(app, id);
};
const PENDING = JSON.stringify(["pending-work", PHONE, "project"]);
const settle = async () => {
  for (let round = 0; round < 20; round++) await Promise.resolve();
};
const refresh = () => {};

function disk() {
  const data = new Map<string, string>();
  const io = { data, writes: 0, failRead: false, gate: undefined as Promise<void> | undefined };
  const storage = {
    async getItem(key: string) {
      if (io.failRead) throw new Error("unavailable");
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      io.writes++;
      await io.gate;
      data.set(key, value);
    },
    async removeItem(key: string) {
      data.delete(key);
    },
    getAllKeys: async () => [...data.keys()],
  };
  return Object.assign(io, { storage, text: () => [...data.values()].join("\n") });
}

/** One run of the app on this disk. */
async function start(
  io: ReturnType<typeof disk>,
  { origin = LAN, authority = PHONE, now = Date.now } = {},
) {
  const store = new SavedDrafts(io.storage, now);
  const drafts = new Map<string, MobileMessageDraft>();
  const keeper = new DraftKeeper(store, drafts, refresh);
  const close = keeper.open(origin, authority);
  await settle();
  return {
    store,
    drafts,
    keeper,
    close,
    draft(key: string, home?: string) {
      if (!drafts.has(key)) drafts.set(key, new MobileMessageDraft(home));
      return drafts.get(key)!;
    },
    async flush() {
      keeper.flush();
      await settle();
    },
  };
}
type App = Awaited<ReturnType<typeof start>>;

const photo = (name: string) => ({
  clientId: name,
  file: new File([new Uint8Array([1])], name, { type: "image/png" }),
});

/** Sends the composer's message and leaves its outcome unknown. */
async function lose(app: App, key: string, kind: "session" | "room" = "session") {
  let id = "";
  await app.draft(key).send(
    async (input) => {
      id = input.clientMessageId!;
      input.onUncertain?.(id);
      return false;
    },
    "s",
    () => app.keeper.changed(),
    undefined,
    kind,
  );
  return id;
}

test("a draft comes back after a restart, for its own Session, computer and device only", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(work("a")).edit("half a thought");
  await first.flush();

  const again = await start(io);
  expect([...again.drafts.keys()]).toEqual([work("a")]);
  expect(again.draft(work("a")).text).toBe("half a thought");
  // The same device name on another computer, then another device on this one.
  expect((await start(io, { origin: RELAY })).drafts.size).toBe(0);
  expect((await start(io, { authority: OTHER })).drafts.size).toBe(0);
  // That device took this one's place on this address: nothing of it stays behind.
  expect(io.text()).not.toContain("half a thought");
});

test("typing is written once it pauses, and at once when the app leaves the foreground", async () => {
  const io = disk();
  const app = await start(io);
  for (const text of ["a", "ab", "abc"]) {
    app.draft(work("a")).edit(text);
    app.keeper.changed();
  }
  await settle();
  expect(io.writes).toBe(0);
  await app.flush();
  expect(io.writes).toBe(1);
  expect(io.text()).toContain("abc");
  // Emptying the draft removes it, and with it the last trace of the text.
  app.draft(work("a")).edit("");
  await app.flush();
  expect(io.data.size).toBe(0);
});

test("an unconfirmed message comes back under its key, is only looked up, and disappears once accepted", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(work("a")).edit("deploy it");
  // Written when it leaves, without waiting for a pause: the app can end right here.
  const id = await lose(first, work("a"));
  await settle();
  expect(io.text()).toContain(id);

  const again = await start(io);
  const draft = again.draft(work("a"));
  expect([draft.text, draft.awaiting.map((message) => [message.id, message.text])]).toEqual([
    "",
    [[id, "deploy it"]],
  ]);
  const check = mock(async () => "accepted" as const);
  await draft.verify(check, "session", "a", () => again.keeper.changed());
  expect(check.mock.calls as unknown[]).toEqual([["session", "a", id]]);
  expect([draft.awaiting.length, draft.unsent.length, draft.text]).toEqual([0, 0, ""]);
  await settle();
  expect(io.data.size).toBe(0);
});

for (const answer of ["missing", "rejected"] as const)
  test(`a ${answer} message becomes a draft again and never replaces newer text`, async () => {
    const io = disk();
    const first = await start(io);
    first.draft(work("a")).edit("deploy it");
    const id = await lose(first, work("a"));
    await settle();

    const empty = await start(io);
    await empty.draft(work("a")).verify(async () => answer, "session", "a", refresh);
    expect(empty.draft(work("a")).text).toBe("deploy it");
    // Only the person sends it. A message the Host never had keeps its key.
    const sent: Array<[string | undefined, boolean | undefined]> = [];
    await empty.draft(work("a")).send(
      async (input) => {
        sent.push([input.clientMessageId, input.resend]);
        return true;
      },
      "a",
      refresh,
    );
    if (answer === "missing") expect(sent).toEqual([[id, true]]);
    else {
      expect(sent[0]![0]).not.toBe(id);
      expect(sent[0]![1]).toBeUndefined();
    }

    const newer = await start(io);
    newer.draft(work("a")).edit("something newer");
    await newer.draft(work("a")).verify(async () => answer, "session", "a", refresh);
    expect(newer.draft(work("a")).text).toBe("something newer");
    expect(newer.draft(work("a")).unsent.map((message) => message.text)).toEqual(["deploy it"]);
    // Both survive the next restart, still as two messages.
    await newer.flush();
    const last = await start(io);
    expect(last.draft(work("a")).text).toBe("something newer");
    expect(last.draft(work("a")).unsent.map(({ id, unsent }) => [id, unsent])).toEqual([
      [id, answer],
    ]);
  });

test("a message the app ended on while sending is unconfirmed, not a draft to send twice", async () => {
  const io = disk();
  const first = await start(io);
  const draft = first.draft(work("a"));
  draft.edit("deploy it");
  let id = "";
  void draft.send(
    (input) => {
      id = input.clientMessageId!;
      return new Promise<boolean>(() => {});
    },
    "a",
    () => first.keeper.changed(),
  );
  draft.edit("and then rest");
  await first.flush();
  const again = await start(io);
  expect(again.draft(work("a")).awaiting.map((message) => [message.id, message.text])).toEqual([
    [id, "deploy it"],
  ]);
  expect(again.draft(work("a")).text).toBe("and then rest");
});

test("text typed before the saved draft was read stays in the composer", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(work("a")).edit("older");
  await first.flush();
  const drafts = new Map([[work("a"), new MobileMessageDraft()]]);
  drafts.get(work("a"))!.edit("newer");
  new DraftKeeper(new SavedDrafts(io.storage), drafts, refresh).open(LAN, PHONE);
  await settle();
  const draft = drafts.get(work("a"))!;
  expect([draft.text, draft.unsent.map((message) => message.text)]).toEqual(["newer", ["older"]]);
});

test("files are not kept: the message says so and cannot go without them unnoticed", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(work("a")).edit("see these");
  first.draft(work("a")).addAttachments([photo("one.png"), photo("two.png")]);
  await first.flush();
  expect(io.text()).not.toContain("one.png");

  const sendChat = mock(async () => true);
  const again = (await start(io)).draft(work("a"));
  expect([again.text, again.lostFiles]).toEqual(["see these", 2]);
  await again.send(sendChat, "a", refresh);
  expect(sendChat).not.toHaveBeenCalled();
  again.addAttachments([photo("one.png")]);
  await again.send(sendChat, "a", refresh);
  expect(sendChat).not.toHaveBeenCalled();
  again.addAttachments([photo("two.png")]);
  await again.send(sendChat, "a", refresh);
  expect(sendChat).toHaveBeenCalledTimes(1);

  // Or the person decides that the text alone is enough.
  const alone = (await start(io)).draft(work("a"));
  alone.dropLostFiles();
  await alone.send(sendChat, "a", refresh);
  expect(sendChat).toHaveBeenCalledTimes(2);
});

test("a missing message with files waits for them, and is then another message", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(work("a")).edit("see this");
  first.draft(work("a")).addAttachments([photo("one.png")]);
  const id = await lose(first, work("a"));
  await settle();
  const draft = (await start(io)).draft(work("a"));
  await draft.verify(async () => "missing", "session", "a", refresh);
  expect([draft.text, draft.lostFiles]).toEqual(["see this", 1]);
  draft.dropLostFiles();
  const sendChat = mock(async (input: { clientMessageId?: string }) => !!input);
  await draft.send(sendChat, "a", refresh);
  expect(sendChat.mock.calls[0]![0].clientMessageId).not.toBe(id);
});

test("a Goal, a command and a chosen turn model come back with their message", async () => {
  const io = disk();
  const first = await start(io);
  const goal = { action: "create" as const, revision: "r" };
  first.draft(work("a")).edit("reach it");
  first.draft(work("a")).setGoal(goal);
  first.draft(work("b")).edit("/compact");
  first.draft(work("b")).command = { name: "/compact", revision: "r" };
  first.draft(work("b")).model = { kind: "turn", id: "m", label: "M" };
  await first.flush();
  const again = await start(io);
  expect(again.draft(work("a")).goalInput).toEqual(goal);
  expect(again.draft(work("b")).command).toEqual({ name: "/compact", revision: "r" });
  expect(again.draft(work("b")).model).toEqual({ kind: "turn", id: "m", label: "M" });
});

test("a draft for a conversation the computer never registered returns to that new conversation", async () => {
  const io = disk();
  const first = await start(io);
  // The empty Session of an earlier start is gone from the computer.
  first.draft(work("fresh-1"), PENDING).edit("first idea");
  first.draft(work("fresh-2"), PENDING).edit("second idea");
  await first.flush();
  const again = await start(io);
  expect([...again.drafts.keys()]).toEqual([PENDING]);
  const draft = again.draft(PENDING);
  expect(draft.text).toBe("second idea");
  expect(draft.unsent.map((message) => message.text)).toEqual(["first idea"]);
  // Once a message left, the Session it went to is the only place to ask.
  again.drafts.delete(PENDING);
  again.drafts.set(work("fresh-3"), draft);
  await lose(again, work("fresh-3"));
  await settle();
  expect([...(await start(io)).drafts.keys()]).toEqual([work("fresh-3")]);
});

test("a room message without an answer is offered as unconfirmed, not locked and not called unsent", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(room("r")).edit("continue");
  const id = await lose(first, room("r"), "room");
  await settle();
  const draft = (await start(io)).draft(room("r"));
  expect([draft.text, draft.locked]).toEqual(["", false]);
  expect(draft.unsent.map((message) => [message.id, message.unsent])).toEqual([[id, "unproven"]]);
  draft.restore(id);
  const sendChat = mock(async (input: { clientMessageId?: string }) => !!input);
  await draft.send(sendChat, "r", refresh, undefined, "room");
  expect(sendChat.mock.calls[0]![0].clientMessageId).toBe(id);
});

for (const [name, forget] of [
  ["forgetting the computer", (store: SavedDrafts) => store.forget(LAN)],
  ["signing out", (store: SavedDrafts) => store.forgetAll()],
] as const)
  test(`${name} clears the text, and a late write cannot bring it back`, async () => {
    const io = disk();
    const elsewhere = await start(io, { origin: RELAY });
    elsewhere.draft(work("b")).edit("other computer");
    await elsewhere.flush();
    const app = await start(io);
    app.draft(work("a")).edit("private");
    let open!: () => void;
    io.gate = new Promise((resolve) => (open = resolve));
    app.keeper.flush(); // This write is still on its way.
    await settle();
    const cleared = forget(app.store);
    app.draft(work("a")).edit("private, edited");
    app.keeper.flush();
    app.close();
    open();
    await cleared;
    await settle();
    expect(io.text()).not.toContain("private");
    expect(io.text().includes("other computer")).toBe(name !== "signing out");
    expect((await start(io)).drafts.size).toBe(0);
  });

test("unreadable text is set aside, and good entries beside a bad one still come back", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(work("a")).edit("good");
  await first.flush();
  const [key, text] = [...io.data][0]!;
  const file = JSON.parse(text);
  file.drafts.push({ key: work("b"), at: Date.now(), messages: [{ state: "sent", text: 7 }] });
  file.drafts.push({
    key: work("c", OTHER),
    at: Date.now(),
    messages: [{ state: "draft", text: "x" }],
  });
  io.data.set(key, JSON.stringify(file));
  const mixed = await start(io);
  expect([...mixed.drafts.keys()]).toEqual([work("a")]);

  io.data.clear();
  io.data.set(key, "{broken");
  const app = await start(io);
  expect(app.drafts.size).toBe(0);
  app.draft(work("a")).edit("new");
  await app.flush();
  expect(io.text()).toContain("{broken");
  expect((await start(io)).draft(work("a")).text).toBe("new");
  await app.store.forget(LAN);
  expect(io.data.size).toBe(0);
});

test("a storage that cannot be read is not overwritten", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(work("a")).edit("kept");
  await first.flush();
  io.failRead = true;
  const blind = await start(io);
  blind.draft(work("b")).edit("this run only");
  await blind.flush();
  io.failRead = false;
  expect([...(await start(io)).drafts.keys()]).toEqual([work("a")]);
});

test("what is kept is bounded in size and age, newest first", async () => {
  const io = disk();
  let now = 1_000_000;
  const clock = { now: () => now };
  const app = await start(io, clock);
  for (const id of ["a", "b", "c"]) {
    now++;
    app.draft(work(id)).edit(id.repeat(SAVED_DRAFT_CHARS * 0.4));
    await app.flush();
  }
  expect(io.text().length).toBeLessThanOrEqual(SAVED_DRAFT_CHARS);
  expect(new Set((await start(io, clock)).drafts.keys())).toEqual(new Set([work("b"), work("c")]));

  const relay = await start(io, { origin: RELAY, ...clock });
  relay.draft(work("d")).edit("old");
  await relay.flush();
  now += SAVED_DRAFT_AGE + 1;
  // Opening one computer also ends what another one kept for too long.
  expect((await start(io, clock)).drafts.size).toBe(0);
  await settle();
  expect(io.data.has(hostStorageKey(RELAY, "messageDrafts." + PHONE))).toBe(false);
});

test("a first message that gets its Session while it is leaving is written under it at once", async () => {
  const io = disk();
  const app = await start(io);
  const draft = app.draft(PENDING, PENDING);
  draft.edit("first message");
  void draft.send(
    () => new Promise<boolean>(() => {}),
    undefined,
    () => app.keeper.changed(),
  );
  await settle();
  app.drafts.set(work("new"), draft);
  app.drafts.delete(PENDING);
  app.keeper.changed();
  await settle();
  // Under the old key a later new conversation would be asked, and never have it.
  expect([...(await start(io)).drafts.keys()]).toEqual([work("new")]);
});

test("the same identity coming back in one run does not double its drafts", async () => {
  const io = disk();
  const app = await start(io);
  app.draft(work("a")).edit("once");
  app.close();
  await settle();
  app.keeper.open(LAN, PHONE);
  await settle();
  expect([app.draft(work("a")).text, app.draft(work("a")).unsent.length]).toEqual(["once", 0]);
});

test("text carried into a new conversation does not replace what was waiting there", async () => {
  const io = disk();
  const first = await start(io);
  first.draft(PENDING, PENDING).edit("first idea");
  first.draft(PENDING).addAttachments([photo("one.png")]);
  await first.flush();
  const draft = (await start(io)).draft(PENDING);
  draft.carry("");
  expect([draft.text, draft.lostFiles]).toEqual(["first idea", 1]);
  draft.carry("from another conversation");
  expect([draft.text, draft.lostFiles]).toEqual(["from another conversation", 0]);
  expect(draft.unsent.map(({ text, lostFiles }) => [text, lostFiles])).toEqual([["first idea", 1]]);
});

test("the phone saves the pending key before a send, and keeps text on write failure", async () => {
  const io = disk(),
    app = await start(io),
    draft = app.draft(work("gate"));
  const changed = Object.assign(() => app.keeper.changed(), {
    persist: (d: MobileMessageDraft) => app.keeper.persist(d),
  });
  draft.edit("check this before sending");
  let calls = 0;
  const write = io.storage.setItem;
  io.storage.setItem = async () => {
    throw Error("storage full");
  };
  await draft.send(
    async () => {
      calls++;
      return true;
    },
    "gate",
    changed,
  );
  expect(calls).toBe(0);
  expect(draft.text).toBe("check this before sending");
  await settle();
  expect(draft.storageStatus).toBe("failed");
  io.storage.setItem = write;
  let release!: () => void;
  io.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = draft.send(
    async (input) => {
      expect(io.text()).toContain(input.clientMessageId!);
      expect(io.text()).toContain('"state":"sent"');
      calls++;
      return true;
    },
    "gate",
    changed,
  );
  await settle();
  expect(calls).toBe(0);
  release();
  await next;
  expect(calls).toBe(1);
});

test("the first thread assignment keeps the next room draft, its files and its storage key", async () => {
  const io = disk();
  const app = await start(io);
  const draft = app.draft(room("r"));
  draft.edit("first");
  await draft.send(async () => true, "r", refresh, undefined, "room");
  draft.edit("second");
  const image = photo("draft.png");
  draft.addAttachments([image]);
  await app.flush();
  expect(app.draft(room("r", "new-thread"))).toBe(draft);
  expect(app.draft(room("r", "new-thread")).attachments[0]).toBe(image);
  expect(app.draft(room("other", "new-thread")).empty).toBe(true);
  expect(app.draft(room("r", "new-thread", "phone-2")).empty).toBe(true);
  const restored = (await start(io)).draft(room("r", "new-thread"));
  expect([restored.text, restored.lostFiles]).toEqual(["second", 1]);
});

test("only a change between known room threads retires the old delivery key", async () => {
  const app = await start(disk());
  const draft = app.draft(room("r"));
  draft.edit("still here");
  const id = await lose(app, room("r"), "room");
  draft.bindRoomThread("first");
  draft.bindRoomThread(undefined);
  draft.bindRoomThread("first");
  expect(draft.deliveryUncertain).toBe(true);
  draft.bindRoomThread("other");
  expect(draft.deliveryUncertain).toBe(false);
  expect(draft.text).toBe("still here");
  const send = mock(async (input: { clientMessageId?: string }) => !!input);
  await draft.send(send, "r", refresh, undefined, "room");
  expect(send.mock.calls[0]![0].clientMessageId).not.toBe(id);
});

test("a room rebound while the phone was offline cannot reuse the previous receipt", async () => {
  const io = disk();
  const app = await start(io);
  const key = room("r", "before");
  app.draft(key).bindRoomThread("before");
  app.draft(key).edit("pending");
  const id = await lose(app, key, "room");
  await app.flush();

  const restored = (await start(io)).draft(room("r", "after"));
  restored.bindRoomThread("after");
  restored.restore(id);
  expect(restored.text).toBe("pending");
  const send = mock(async (input: { clientMessageId?: string }) => !!input);
  await restored.send(send, "r", refresh, undefined, "room");
  expect(send.mock.calls[0]![0].clientMessageId).not.toBe(id);
});
