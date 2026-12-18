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
  imageCount: 1,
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
    { imageIndex: Number.MAX_SAFE_INTEGER + 1 },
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
    { imageCount: undefined },
    { imageCount: 2 },
    { imageCount: 0 },
    { images: undefined },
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

test("a descriptor continuation addresses exactly one whole page of one revision", () => {
  const page = { offset: 12, updatedOrdinal: 2 };
  const paramsFor = (imagePage: unknown, extra: object = {}) =>
    params.safeParse({ ...address, imagePage, ...extra }).success;
  expect(paramsFor(page)).toBe(true);
  for (const patch of [
    { offset: undefined },
    { offset: 0 },
    { offset: 1 },
    { offset: -12 },
    { offset: 12.5 },
    { offset: 2 ** 54 },
    { updatedOrdinal: undefined },
    { updatedOrdinal: 0 },
    { limit: 13 },
    { path: "file" },
  ])
    expect(paramsFor({ ...page, ...patch })).toBe(false);
  for (const extra of [{ range }, { filePage: page }, { itemIds: ["tool", "tool"] }])
    expect(paramsFor(page, extra)).toBe(false);
  const images = Array(12).fill(image);
  const item = { ...row, images, imageCount: 25 };
  const imagePage = { status: "ok", ...page, images };
  const reply = { data: [item], missing: [], imagePage };
  expect(result.parse(reply)).toEqual(reply);
  const last = { ...imagePage, offset: 24, images: [image] };
  expect(result.parse({ ...reply, imagePage: last }).imagePage).toEqual(last);
  for (const extra of [
    { offset: 24 },
    { offset: 36 },
    { offset: 0 },
    { updatedOrdinal: 3 },
    { images: [] },
    { images: [image] },
    { images: [...images, image] },
    { images: [...images.slice(1), { ...image, data: "raw" }] },
  ])
    expect(result.safeParse({ ...reply, imagePage: { ...imagePage, ...extra } }).success).toBe(
      false,
    );
  for (const extra of [
    { range: { status: "missing" } },
    { data: [row] },
    { missing: ["tool"] },
    { data: [] },
    { data: [item, item] },
  ])
    expect(result.safeParse({ ...reply, ...extra }).success).toBe(false);
  const part = {
    status: "ok",
    field: "image",
    imageIndex: 24,
    updatedOrdinal: 2,
    text: "iVBO",
    offset: 0,
    totalLength: 96,
    end: false,
  };
  expect(params.parse({ ...address, range: { ...range, imageIndex: 24 } }).range?.imageIndex).toBe(
    24,
  );
  const body = { data: [item], missing: [], range: part };
  expect(result.parse(body)).toEqual(body);
  for (const patch of [{ imageIndex: 25 }, { totalLength: 97 }, { totalLength: 2 ** 25 }])
    expect(result.safeParse({ ...body, range: { ...part, ...patch } }).success).toBe(false);
});
