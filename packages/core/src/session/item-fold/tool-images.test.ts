import { test, expect } from "bun:test";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  serializeFoldState,
  sessionItemLimits,
  type FoldEvent,
} from "./index.js";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4AWTIsQkAAADCsOL/P+sqWugSGdyL6SAAAAD//7Xpw9QAAAAGSURBVAMAU7oH/8VQya4AAAAASUVORK5CYII=";
const webp =
  "UklGRhwCAABXRUJQVlA4WAoAAAAgAAAABQAAAgAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDggLgAAAJABAJ0BKgYAAwABQCYloAJ0ugADmAD++qLP/6bN/9Nm/+mzf+mzftSiCkrYAAA=";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
function image(data: unknown = png, media_type = "image/png", type = "base64") {
  return { type: "image", source: { data, media_type, type } };
}
const result = (contentBlocks: unknown, extra: object = {}) => ({
  type: "tool_result",
  result: {
    id: "shot",
    toolName: "view_image",
    result: "original",
    contentBlocks,
    ...extra,
  },
});
function project(events: object[]) {
  const state = createFoldState("images"),
    snapshot = createFoldSnapshot();
  for (const [i, e] of events.entries()) {
    const ops = foldEvent(state, { ordinal: i + 1, event: { runId: "run", ...e } as FoldEvent });
    for (const body of [png, webp, gif])
      expect(JSON.stringify(ops) + serializeFoldState(state)).not.toContain(body);
    applyFoldOps(snapshot, ops);
  }
  return snapshot.items.run?.shot;
}
const expected = { mediaType: "image/png", totalLength: png.length };

test("filter malformed, nested, external and non-raster sources independently", () => {
  expect(project([result([image("i")])])).toMatchObject({ result: { text: "original" } });
  const blocks = [
    null,
    {},
    image(1),
    image(""),
    image("QUJD"),
    image(png, "image/jpeg"),
    image(png + "===="),
    image(png, "image/svg+xml"),
    image("https://example.invalid/img", "image/png", "url"),
    image(Buffer.from("<svg><rect width='2'/></svg>").toString("base64")),
    { type: "tool_result", content: [image()] },
    image(),
    { type: "text", text: "image/png" },
    image(gif, "image/gif"),
    image(webp, "image/webp"),
  ];
  expect(project([result(blocks)])).toMatchObject({
    images: [
      expected,
      { mediaType: "image/gif", totalLength: gif.length },
      { mediaType: "image/webp", totalLength: webp.length },
    ],
  });
  for (const input of [{}, null, [{ type: "text", text: "image" }], blocks.slice(0, 11)])
    expect(project([result(input)])).not.toHaveProperty("images");
  expect(project([result(Array(64).fill(image()))])).toMatchObject({
    imageCount: 64,
    images: Array(sessionItemLimits.toolImages).fill(expected),
  });
});
test("the actual tool item owns the first effective result, even without a start", () => {
  for (const type of [
    "commandExecution",
    "fileRead",
    "fileChange",
    "search",
    "webSearch",
    "mcpToolCall",
    "toolCall",
  ]) {
    const events = [result([image()], { presentation: type }), result([image(gif, "image/gif")])];
    const start = {
      type: "tool_use_start",
      toolCall: { id: "shot", toolName: "view_image", args: {}, presentation: type },
    };
    for (const frames of [events, [start, ...events]])
      expect(project(frames)).toMatchObject({ type, status: "completed", images: [expected] });
  }
  expect(project([result([image()], { result: png, error: png })])).not.toHaveProperty("result");
  for (const flags of [{ sensitive: true }, { withheld: true }]) {
    const row = project([result([image()], { ...flags, displayResult: "preview " + png })]);
    expect(row).toMatchObject({ withheld: true });
    expect(row).not.toHaveProperty("result");
  }
});
test("an undone launch ignores a late result until a new start; work takeover clears its images", () => {
  const start = {
    type: "tool_use_start",
    toolCall: { id: "shot", toolName: "view_image", args: {} },
  };
  const undo = [start, { type: "tombstone", messageId: "shot" }, result([image()])];
  expect(project(undo)).toBeUndefined();
  expect(project([...undo, start, result([image(gif, "image/gif")])])).toMatchObject({
    images: [{ mediaType: "image/gif" }],
  });
  expect(project([start, { ...result([image()]), runId: "forgotten" }])).not.toHaveProperty(
    "images",
  );
  const work = {
    type: "background_work_started",
    workKind: "shell",
    workId: "work",
    toolCallId: "shot",
    background: true,
  };
  const taken = project([start, result([image()]), work]);
  expect(taken).not.toHaveProperty("images");
  expect(taken).not.toHaveProperty("imageCount");
});
