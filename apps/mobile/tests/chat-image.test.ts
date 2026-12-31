import { test, expect } from "bun:test";
import { phoneThumbnailEdge, imageUploadMode } from "../src/image-compression";
import { fit, zoomImage } from "../src/image-zoom";
import { ImageMemory, readImageBody } from "../src/image-transfer";

test("a tall screenshot covers the chat bubble at native density without converting its upload", () => {
  expect(phoneThumbnailEdge(1170, 2532, 3)).toBe(689);
  expect(phoneThumbnailEdge(1170, 2532, 4)).toBe(768);
  for (const type of ["image/png", "image/jpeg", "image/webp"])
    expect(imageUploadMode(type, 10, 10)).toBe("original");
  expect(imageUploadMode("image/png", 11, 10)).toBe("convert");
  expect(imageUploadMode("image/heic", 8, 10)).toBe("convert");
  expect(imageUploadMode("image/gif", 11, 10)).toBe("original");
});

test("pinch follows the focal point, clamps pan to the picture, and resets at fit", () => {
  const view = { width: 300, height: 600 };
  const source = { width: 1200, height: 2400 };
  const p = { x: 15, y: 35 };
  const next = zoomImage(fit, p, p, 2, view, source);
  expect(next).toEqual({ scale: 2, x: -15, y: -35 });
  expect(zoomImage(next, p, { x: 500, y: -700 }, 2, view, source)).toEqual({
    scale: 2,
    x: 150,
    y: -300,
  });
  expect(zoomImage(next, p, p, 0.5, view, source)).toEqual(fit);
  expect(zoomImage(next, p, p, 50, view, source).scale).toBe(8);
  expect(zoomImage(fit, p, p, 2, view, { width: 900, height: 100 }).y).toBe(0);
});

test("originals are bounded by size and conversation, and forgotten on access loss", () => {
  const a = new ImageMemory(6);
  const b = new ImageMemory(6);
  a.keep("same", "abc");
  expect(b.get("same")).toBeUndefined();
  a.keep("second", "def");
  expect(a.get("same")).toBe("abc");
  a.keep("third", "ghi");
  expect(a.get("second")).toBeUndefined();
  a.keep("huge", "0123456789");
  expect(a.get("huge")).toBeUndefined();
  a.clear();
  expect(a.get("same")).toBeUndefined();
});

test("image progress follows received bytes and stops on cancellation or oversize", async () => {
  const response = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(1));
          c.enqueue(Uint8Array.of(2, 3, 4));
          c.close();
        },
      }),
    );
  const seen: number[] = [];
  const bytes = await readImageBody(response(), 4, undefined, (f) => seen.push(f));
  expect(new Uint8Array(bytes)).toEqual(Uint8Array.of(1, 2, 3, 4));
  expect(seen.at(-1)).toBe(1);
  const stop = new AbortController();
  stop.abort();
  await expect(readImageBody(response(), 4, stop.signal, () => {})).rejects.toThrow();
  await expect(readImageBody(response(), 2, undefined, () => {})).rejects.toThrow();
});

test("closing the viewer cancels even a stream stalled between chunks", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const stalled = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
  );
  const read = readImageBody(stalled, 4, controller.signal, () => {});
  controller.abort();
  await expect(read).rejects.toThrow();
  expect(cancelled).toBe(true);
});
