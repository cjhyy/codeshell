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
  test(`a draft may move only when it stays local (${outcome})`, async () => {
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
    // Editing can discard the current retry hint without proving the original
    // attempt stayed local to the composer.
    if (outcome !== "sending") moveUnusedWorkDraft(drafts, "old", "new");
    expect([...drafts.keys()]).toEqual([outcome === "not sent" ? "new" : "old"]);
  });
}
