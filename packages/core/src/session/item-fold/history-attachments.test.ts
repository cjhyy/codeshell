import { expect, test } from "bun:test";
import { foldHistoryEvent } from "../output-history-attachments.js";
import { outputUserMessage } from "../output-user-message.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  summarizeTurn,
  type FoldEvent,
} from "./index.js";

const sessionId = "fixture";
const runId = "turn";
const sha256 = "a".repeat(64);
const file = {
  attachmentId: "att_aaaaaaaaaaaaaaaa_11111111-1111-1111-1111-111111111111",
  name: "notes.pdf",
  mime: "application/pdf",
  size: 4,
  sha256,
  leaf: "aaaaaaaaaaaaaaaa-notes.pdf",
};
const image = {
  ...file,
  name: "same.png",
  mime: "image/png",
  width: 2,
  height: 3,
  leaf: "aaaaaaaaaaaaaaaa-same.png",
};
const model = "MODEL-ONLY /fixture/.code-shell/attachments/fixture/" + file.leaf;
const message = (text: string, picture = false) => ({
  ...outputUserMessage(
    {
      clientMessageId: "request",
      content: picture
        ? [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } },
            { type: "text", text: model },
          ]
        : "<attached-file>" + model + "</attached-file>",
      historyAttachments: { text, files: [picture ? image : file] },
    },
    sessionId,
    "/fixture",
  ),
  runId,
});
function view(event: FoldEvent) {
  const state = createFoldState(sessionId);
  const ops = foldEvent(state, { event, ordinal: 1 });
  const snapshot = applyFoldOps(createFoldSnapshot(), ops);
  const item = snapshot.items[runId]?.request;
  const summary = summarizeTurn(snapshot, runId);
  return { item, summary, ops, state, snapshot };
}

for (const [description, text, picture] of [
  ["document", "附件说明", false],
  ["image", "图片说明", true],
  ["image alone", "", true],
  ["file alone", "", false],
] as const) {
  test(`the recorded user text owns both item and summary for ${description}`, () => {
    const event = message(text, picture);
    expect(event.transcriptMessage).toBeDefined();
    const { leaf, sha256: digest, ...display } = picture ? image : file;
    for (const input of [
      event,
      { ...event, text: model },
      { ...event, transcriptMessage: undefined },
    ]) {
      const result = view(input);
      expect(result.item).toMatchObject({
        type: "userMessage",
        text: { text },
        attachments: [display],
      });
      expect(result.summary).toEqual([result.item]);
      for (const value of [digest, leaf, "/fixture", "MODEL-ONLY", "YWJj"])
        expect(JSON.stringify(result)).not.toContain(value);
    }
  });
}
test("UTF-8 bounds measure the original user text, never the model prompt", () => {
  const text = "图😀".repeat(12000);
  const { item, summary } = view(message(text));
  for (const [shown, limit] of [
    [item, 65536],
    [summary[0], 1024],
  ] as const) {
    if (shown?.type !== "userMessage") throw Error("expected a user item");
    expect(shown.text.truncated).toBe(true);
    expect(shown.text.totalLength).toBe(Buffer.byteLength(text));
    expect(Buffer.byteLength(shown.text.text)).toBeLessThanOrEqual(limit);
    expect(Buffer.byteLength(shown.text.text)).toBeGreaterThan(limit - 4);
    expect(text.startsWith(shown.text.text)).toBe(true);
    expect(shown.text.text.isWellFormed()).toBe(true);
  }
});
test("malformed attachment records cannot supply public fields or model content", () => {
  for (const files of [
    [{ ...file, sha256: "f".repeat(64) }],
    [file, file],
    [{ ...file, path: "/fixture" }],
    [{ ...file, name: "/fixture/private" }],
  ]) {
    const result = view({
      ...message(""),
      historyAttachments: { text: "unverified", files, unavailable: true },
    });
    expect(result.item).not.toHaveProperty("attachments");
    expect(result.item).not.toHaveProperty("attachmentsUnavailable");
    for (const value of ["unverified", sha256, file.leaf, "MODEL-ONLY", "/fixture"])
      expect(JSON.stringify(result)).not.toContain(value);
  }
});
test("a staged storage name is never a public attachment name", () => {
  for (const name of [file.leaf, sha256]) {
    const projected = view({
      ...message("visible"),
      historyAttachments: { text: "visible", files: [{ ...file, name }] },
    });
    expect(projected.item).toMatchObject({ attachments: [{ name: "attachment" }] });
    expect(JSON.stringify(projected)).not.toContain(name);
  }
});
test("ordinary messages retain the existing text and transcript precedence", () => {
  const plain = {
    ...message(""),
    historyAttachments: undefined,
    transcriptMessage: { displayText: "shown", content: "body" },
  };
  expect(view(plain).item).toMatchObject({ text: { text: "shown" } });
  const typed = "please explain <attached-image-paths>x</attached-image-paths>";
  const result = view({ ...plain, text: typed });
  expect(result.item).toMatchObject({ text: { text: typed } });
  expect(result.summary).toEqual([result.item]);
  expect(view({ ...plain, transcriptMessage: { content: "body" } }).item).toMatchObject({
    text: { text: "body" },
  });
});

test("only this frame's accepted user upsert can own private files", () => {
  const state = createFoldState(sessionId),
    direct = createFoldState(sessionId);
  const second = { ...file, attachmentId: file.attachmentId.replace("11111111", "22222222") };
  const event = {
    ...message("visible"),
    historyAttachments: { text: "visible", files: [file, second] },
  };
  let ordinal = 0;
  const next = (event: FoldEvent) => {
    const input = { event, ordinal: ++ordinal };
    const batch = foldHistoryEvent(state, input);
    expect(batch.ordinal).toBe(ordinal);
    expect(batch.ops).toEqual(foldEvent(direct, input));
    expect(state).toEqual(direct);
    expect(JSON.stringify(batch.ops)).not.toContain(file.leaf);
    return batch.attachmentRefs;
  };
  for (const ignored of [
    { ...event, injected: true },
    { ...event, authority: "policy" as const },
    { ...event, agentId: "child" },
    { ...event, type: "text_delta" as const, text: "delta" },
  ])
    expect(next(ignored)).toEqual([]);
  expect(next(event)).toEqual(
    [file, second].map((file) => ({ turnId: runId, itemId: "request", file })),
  );
  expect(next({ ...event, historyAttachments: { text: "replayed", files: [image] } })).toEqual([]);
  expect(
    next({ ...event, runId: "next", historyAttachments: { text: "visible", files: [second] } }),
  ).toEqual([{ turnId: "next", itemId: "request", file: second }]);
  expect(
    next({
      type: "steer_injected",
      text: model,
      id: "steer",
      historyAttachments: { text: "", files: [image] },
    }),
  ).toEqual([{ turnId: "next", itemId: "steer", file: image }]);
  expect(
    next({
      ...event,
      clientMessageId: "invalid",
      historyAttachments: { text: "visible", files: [{ ...file, leaf: "../x" }] },
    }),
  ).toEqual([]);
  expect(
    next({
      ...event,
      clientMessageId: "empty",
      historyAttachments: { text: "visible", files: [], unavailable: true },
    }),
  ).toEqual([]);
});
