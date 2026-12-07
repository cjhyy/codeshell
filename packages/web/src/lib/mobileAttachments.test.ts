import { describe, expect, test } from "bun:test";
import {
  MOBILE_INLINE_IMAGE_BYTES,
  MOBILE_INLINE_TOTAL_BYTES,
  prepareMobileAttachments,
} from "./mobileAttachments";

describe("prepareMobileAttachments", () => {
  test("encodes small images inline without requesting an upload ticket", async () => {
    let begins = 0;
    const file = new File([new Uint8Array([1, 2, 3])], "small.png", { type: "image/png" });
    const result = await prepareMobileAttachments([{ clientId: "a", file }], {
      beginUpload: async () => {
        begins += 1;
        throw new Error("unused");
      },
      fetch: async () => new Response(null, { status: 201 }),
    });

    expect(begins).toBe(0);
    expect(result[0]).toMatchObject({
      transport: "inline",
      clientId: "a",
      name: "small.png",
      mime: "image/png",
      size: 3,
    });
    expect(result[0]?.transport === "inline" && result[0].dataUrl).toStartWith(
      "data:image/png;base64,",
    );
  });

  test("uploads large images with a ticket and preserves descriptor order", async () => {
    const large = new File([new Uint8Array(MOBILE_INLINE_IMAGE_BYTES + 1)], "large.jpg", {
      type: "image/jpeg",
    });
    const small = new File([new Uint8Array([4])], "small.png", { type: "image/png" });
    const puts: Array<{ url: string; size: number; type: string }> = [];
    const result = await prepareMobileAttachments(
      [
        { clientId: "large", file: large },
        { clientId: "small", file: small },
      ],
      {
        beginUpload: async (metadata) => ({
          clientId: metadata.clientId,
          uploadId: "upload-1",
          putUrl: "/api/mobile/uploads/ticket",
          expiresAt: Date.now() + 1000,
        }),
        fetch: async (url, init) => {
          const body = init?.body as Blob;
          puts.push({
            url: String(url),
            size: body.size,
            type: String(init?.headers && (init.headers as Record<string, string>)["Content-Type"]),
          });
          return new Response(null, { status: 201 });
        },
      },
    );

    expect(puts).toEqual([
      {
        url: "/api/mobile/uploads/ticket",
        size: MOBILE_INLINE_IMAGE_BYTES + 1,
        type: "image/jpeg",
      },
    ]);
    expect(result.map((attachment) => attachment.clientId)).toEqual(["large", "small"]);
    expect(result[0]).toMatchObject({ transport: "upload", uploadId: "upload-1" });
    expect(result[1]).toMatchObject({ transport: "inline" });
  });

  test("moves later small images to HTTP when the inline message budget is exhausted", async () => {
    const size = Math.floor(MOBILE_INLINE_TOTAL_BYTES / 3);
    const attachments = Array.from({ length: 4 }, (_, index) => ({
      clientId: `image-${index}`,
      file: new File([new Uint8Array(size)], `image-${index}.png`, { type: "image/png" }),
    }));
    const uploaded: string[] = [];

    const result = await prepareMobileAttachments(attachments, {
      beginUpload: async (metadata) => ({
        clientId: metadata.clientId,
        uploadId: `upload-${metadata.clientId}`,
        putUrl: `/api/mobile/uploads/${metadata.clientId}`,
        expiresAt: Date.now() + 1000,
      }),
      fetch: async (url) => {
        uploaded.push(String(url));
        return new Response(null, { status: 201 });
      },
    });

    expect(result.map((attachment) => attachment.transport)).toEqual([
      "inline",
      "inline",
      "inline",
      "upload",
    ]);
    expect(uploaded).toEqual(["/api/mobile/uploads/image-3"]);
  });

  test("rejects unsupported images when browser conversion is unavailable", async () => {
    const file = new File([new Uint8Array([1])], "photo.heic", { type: "image/heic" });
    await expect(
      prepareMobileAttachments([{ clientId: "a", file }], {
        beginUpload: async () => {
          throw new Error("unused");
        },
        fetch: async () => new Response(null, { status: 201 }),
      }),
    ).rejects.toThrow(/format/i);
  });
});

test("native image retries with a fresh ticket and uploads bytes rather than a device path", async () => {
  const size = MOBILE_INLINE_IMAGE_BYTES + 1;
  const payload = new Uint8Array(size).fill(17).buffer;
  let tickets = 0;
  const input = [
    {
      clientId: "native-fixture",
      file: {
        kind: "native-image" as const,
        name: "手机照片.png",
        type: "image/png" as const,
        size,
        arrayBuffer: async () => payload,
      },
    },
  ];
  const prepare = () =>
    prepareMobileAttachments(input, {
      beginUpload: async ({ clientId }) => {
        const uploadId = "ticket-" + ++tickets;
        return { clientId, uploadId, putUrl: "/api/mobile/uploads/" + uploadId, expiresAt: 0 };
      },
      fetch: async (url, init) => {
        expect(String(url)).toBe("/api/mobile/uploads/ticket-" + tickets);
        expect(init?.body).toBe(payload);
        return new Response(null, { status: tickets === 1 ? 401 : 201 });
      },
    });
  await expect(prepare()).rejects.toThrow("Image upload failed (401)");
  expect(await prepare()).toEqual([
    {
      clientId: "native-fixture",
      name: "手机照片.png",
      mime: "image/png",
      size,
      transport: "upload",
      uploadId: "ticket-2",
    },
  ]);
});

test("a native file keeps its bytes across retries and can share a turn with a photo", async () => {
  const payload = new Uint8Array([0, 255, 13, 10]).buffer;
  const files = [
    {
      clientId: "doc",
      kind: "file" as const,
      file: {
        kind: "native-file" as const,
        name: "原始.data",
        type: "",
        size: payload.byteLength,
        arrayBuffer: async () => payload,
      },
    },
    { clientId: "photo", file: new File(["png"], "a.png", { type: "image/png" }) },
  ];
  let tickets = 0;
  const prepare = () =>
    prepareMobileAttachments(files, {
      beginUpload: async ({ clientId, mime }) => {
        expect(mime).toBe("application/octet-stream");
        return { clientId, uploadId: "file-" + ++tickets, putUrl: "/upload", expiresAt: 1 };
      },
      fetch: async (_, init) => {
        expect(init?.body).toBe(payload);
        return new Response(null, { status: tickets === 1 ? 503 : 201 });
      },
    });
  await expect(prepare()).rejects.toThrow("File upload failed (503)");
  const [doc, photo] = await prepare();
  expect(doc).toMatchObject({
    transport: "upload",
    uploadId: "file-2",
    name: "原始.data",
    size: 4,
  });
  expect(photo).toMatchObject({ transport: "inline", name: "a.png" });
});
