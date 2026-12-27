import { expect, mock, test } from "bun:test";
import { MobileMessageDraft, moveUnusedWorkDraft } from "../src/message-draft";

test("moving an unused draft keeps the same editable text, source bytes, preview and model", async () => {
  const draft = new MobileMessageDraft();
  const dispose = mock();
  const fullImage = async () => "file://private-fixture/original.png";
  const file = new File([new Uint8Array([1, 2, 3])], "original.png", { type: "image/png" });
  draft.addAttachments([{ clientId: "source", kind: "image", file, previewUri: "blob:preview", fullImage, dispose }]);
  draft.edit("待发送的原稿");
  draft.model = { kind: "native", id: "model-vision", label: "Vision" };
  const drafts = new Map([["old", draft]]);

  moveUnusedWorkDraft(drafts, "old", "middle");
  const middle = drafts.get("middle")!;
  middle.edit("重连期间编辑");
  moveUnusedWorkDraft(drafts, "middle", "new");

  expect([...drafts.keys()]).toEqual(["new"]);
  const current = drafts.get("new")!;
  expect(current).toBe(draft);
  expect(current.text).toBe("重连期间编辑");
  expect(current.model?.id).toBe("model-vision");
  expect(current.attachments[0]?.file).toBe(file);
  expect(current.attachments[0]?.previewUri).toBe("blob:preview");
  expect(await current.attachments[0]?.fullImage?.()).toBe(await fullImage());
  expect(dispose).not.toHaveBeenCalled();
  current.dispose();
  expect(dispose).toHaveBeenCalledTimes(1);
});

test("an existing destination retains its own draft and attachments", () => {
  const original = new MobileMessageDraft();
  original.edit("old draft");
  const destination = new MobileMessageDraft();
  destination.edit("target draft");
  const drafts = new Map([["old", original], ["new", destination]]);
  moveUnusedWorkDraft(drafts, "old", "new");
  expect([...drafts]).toEqual([["old", original], ["new", destination]]);
  expect(destination.text).toBe("target draft");
});

for (const outcome of ["sending", "unknown", "accepted", "not sent"] as const) {
  test(`a draft moves unless its message is still being sent (${outcome})`, async () => {
    const draft = new MobileMessageDraft();
    draft.edit("input");
    let finish!: (accepted: boolean) => void;
    const attempt = draft.send(async (input) => {
      if (outcome === "unknown") input.onUncertain?.("old-operation");
      return new Promise((resolve) => { finish = resolve; });
    }, "old", () => {});
    const drafts = new Map([["old", draft]]);
    if (outcome === "sending") moveUnusedWorkDraft(drafts, "old", "new");
    finish(outcome === "accepted");
    await attempt;
    draft.edit("later text");
    if (outcome !== "sending") moveUnusedWorkDraft(drafts, "old", "new");
    expect([...drafts.keys()]).toEqual([outcome === "sending" ? "old" : "new"]);
    expect([draft.text, draft.locked]).toEqual(["later text", false]);
  });
}

for (const shown of [false, true]) {
  test(`a message without an answer is unsent again after the move (in the transcript: ${shown})`, async () => {
    const draft = new MobileMessageDraft();
    const file = new File([new Uint8Array([1])], "first.png", { type: "image/png" });
    draft.addAttachments([{ clientId: "first", kind: "image", file }]);
    draft.edit("first message");
    draft.model = { kind: "turn", id: "model", effort: "high", revision: "of-old", label: "Model" };
    let id = "";
    await draft.send(
      async (input) => {
        id = input.clientMessageId!;
        input.onUncertain?.(id);
        return false;
      },
      "old",
      () => {},
    );
    if (shown) {
      expect(draft.project(new Set([id]))).toBe(true);
      draft.edit("second message");
    }

    moveUnusedWorkDraft(new Map([["old", draft]]), "old", "new");

    expect([draft.awaiting, draft.deliveryUncertain]).toEqual([[], false]);
    if (shown) {
      // What the person wrote since stays in the composer, with the first message beside it.
      expect(draft.text).toBe("second message");
      expect(draft.unsent.map(({ text }) => text)).toEqual(["first message"]);
      draft.restore(id);
      expect(draft.unsent.map(({ text }) => text)).toEqual(["second message"]);
    }
    const sent: Parameters<Parameters<MobileMessageDraft["send"]>[0]>[0][] = [];
    await draft.send(
      async (input) => {
        sent.push(input);
        return true;
      },
      "new",
      () => {},
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ text: "first message", expectedSessionId: "new" });
    expect(sent[0]!.attachments.map((attachment) => attachment.file)).toEqual([file]);
    expect(sent[0]!.clientMessageId).not.toBe(id);
    expect([sent[0]!.checkOnly, sent[0]!.resend, sent[0]!.turnModel]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
}
