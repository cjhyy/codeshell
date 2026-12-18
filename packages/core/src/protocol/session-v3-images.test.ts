import { expect, test } from "bun:test";
import { sessionV3Methods } from "./session-v3.js";
import { sessionItem } from "./session-v3-items.js";
import { sessionItemLimits } from "../session/item-fold/limits.js";

const { params, result } = sessionV3Methods["session-v2/items/read"];
const address = { hostId: "host", sessionId: "session", turnId: "run", itemIds: ["tool"] };
const range = { field: "image", offset: 1, length: 3, imageIndex: 0, updatedOrdinal: 2 };
const image = { mediaType: "image/png", totalLength: 96 };
const row = {
  itemId: "tool",
  turnId: "run",
  toolCallId: "tool",
  type: "toolCall",
  source: { channel: "native" },
  ordinal: 1,
  ordinalInFrame: 0,
  updatedOrdinal: 2,
  status: "completed",
  images: [image],
};

test("a tool image requires one versioned item and its own index", () => {
  expect(params.parse({ ...address, range }).range).toEqual(range);
  for (const extra of [
    { imageIndex: undefined },
    { updatedOrdinal: undefined },
    { updatedOrdinal: 0 },
    { updatedOrdinal: 2.1 },
    { imageIndex: 1.1 },
    { imageIndex: -1 },
    { imageIndex: sessionItemLimits.toolImages },
    { path: "x" },
    { field: "text" },
    { field: "args", imageIndex: undefined },
    { field: "result", updatedOrdinal: undefined },
    { length: 262145 },
    { offset: -1 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
  ])
    expect(params.safeParse({ ...address, range: { ...range, ...extra } }).success).toBe(false);
  for (const extra of [
    { filePage: { offset: 0, updatedOrdinal: 2 } },
    { itemIds: ["tool", "tool"] },
    { imageIndex: 0 },
  ])
    expect(params.safeParse({ ...address, range, ...extra }).success).toBe(false);
  expect(
    params.safeParse({ ...address, range: { field: "text", offset: 0, length: 262144 } }).success,
  ).toBe(true);
});

test("image metadata is bounded, public, and never includes data or locations", () => {
  expect(sessionItem.parse(row)).toEqual(row);
  for (const extra of [
    { images: [] },
    { images: Array(sessionItemLimits.toolImages + 1).fill(image) },
    { images: [{ ...image, data: "sample" }] },
    { images: [{ ...image, mediaType: "image/svg+xml" }] },
    { images: [{ ...image, totalLength: 0 }] },
    { images: [{ ...image, totalLength: 95 }] },
    { withheld: true },
    { type: "fileChange", scope: "turn" },
    { toolCallId: undefined },
  ])
    expect(sessionItem.safeParse({ ...row, ...extra }).success).toBe(false);
});

test("an image reply must identify the returned revision and exact descriptor", () => {
  const part = {
    field: "image",
    status: "ok",
    imageIndex: 0,
    updatedOrdinal: 2,
    totalLength: 96,
    offset: 1,
    end: false,
    text: "VBO",
  };
  const reply = { data: [row], missing: [], range: part };
  expect(result.parse(reply)).toEqual(reply);
  for (const extra of [
    { field: "result" },
    { imageIndex: undefined },
    { imageIndex: 1 },
    { updatedOrdinal: 3 },
    { totalLength: 92 },
    { text: "" },
    { text: "ú" },
    { text: "=" },
    { end: true },
    { text: "a".repeat(262145) },
  ])
    expect(result.safeParse({ ...reply, range: { ...part, ...extra } }).success).toBe(false);
  for (const extra of [{ data: [] }, { data: [row, row] }, { missing: ["tool"] }])
    expect(result.safeParse({ ...reply, ...extra }).success).toBe(false);
});
