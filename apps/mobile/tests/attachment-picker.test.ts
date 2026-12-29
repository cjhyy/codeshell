import "./react-native-fixture";
import { afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { MobileMessageDraft } from "../src/message-draft";
import {
  MOBILE_INLINE_IMAGE_BYTES,
  prepareMobileAttachments,
  type MobileNativeFile,
} from "../../../packages/web/src/lib/mobileAttachments";

const cache = new Map<string, Uint8Array<ArrayBuffer>>();
const copies: Array<() => void> = [];
let cameraPermission = true;
let cameraCanceled = false;
let asset: { uri: string; name: string; mimeType: string };
class FixtureFile {
  uri: string;
  constructor(...parts: string[]) {
    this.uri = parts.join("/");
  }
  get exists() {
    return cache.has(this.uri);
  }
  get size() {
    return cache.get(this.uri)?.length ?? 0;
  }
  async arrayBuffer() {
    const content = cache.get(this.uri);
    if (!content) throw Error("Missing file " + this.uri);
    return content.slice().buffer;
  }
  copy(target: FixtureFile) {
    // Like Expo 58 iOS, neither the destination nor its bytes exist until copy completes.
    const done = new Promise<void>((resolve, reject) =>
      copies.push(() => {
        const content = cache.get(this.uri);
        if (!content) return reject(Error("Copy source disappeared"));
        cache.set(target.uri, content.slice());
        resolve();
      }),
    );
    void done.catch(() => {}); // The regression discarded this promise.
    return done;
  }
  /** The person's picker copy becomes ours; nothing is left behind. */
  async move(target: FixtureFile) {
    const from = this.uri;
    await this.copy(target);
    cache.delete(from);
    this.uri = target.uri;
  }
  get name() {
    return this.uri.split("/").at(-1)!;
  }
  get type() {
    return "";
  }
  open() {
    const { uri } = this;
    return {
      offset: 0,
      async readBytes(length: number) {
        reads.push(length);
        return cache.get(uri)!.slice(this.offset, this.offset + length);
      },
      close() {
        reads.push(0);
      },
    };
  }
  async digest(algorithm: string) {
    expect(algorithm).toBe("SHA-256");
    return createHash("sha256").update(cache.get(this.uri)!).digest("hex").toUpperCase();
  }
  delete() {
    cache.delete(this.uri);
  }
}
/** Bytes per read of an open file; 0 when it was closed. */
const reads: number[] = [];
mock.module("expo-file-system", () => ({
  File: FixtureFile,
  FileMode: { ReadOnly: "r" },
  Paths: {
    cache: {
      toString: () => "cache",
      list: () => [...cache.keys()].map((uri) => new FixtureFile(uri)),
    },
  },
}));
mock.module("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ assets: [asset] }),
}));
mock.module("expo-image-picker", () => ({
  UIImagePickerPreferredAssetRepresentationMode: { Current: "current" },
  requestCameraPermissionsAsync: async () => ({ granted: cameraPermission }),
  launchCameraAsync: async () =>
    cameraCanceled
      ? { canceled: true, assets: [] }
      : { assets: [{ ...asset, fileName: asset.name }] },
  launchImageLibraryAsync: async () => ({ assets: [{ ...asset, fileName: asset.name }] }),
}));
mock.module("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg" },
  ImageManipulator: {
    manipulate: () => ({
      renderAsync: async () => ({
        width: 1,
        height: 1,
        release() {},
        saveAsync: async () => {
          cache.set("resized.jpg", cache.get(asset.uri)!.slice());
          return { uri: "resized.jpg" };
        },
      }),
    }),
  },
}));
const { pickPhoneAttachments } = await import("../src/attachment-picker");
afterEach(() => {
  for (const finish of copies.splice(0)) finish();
  cache.clear();
  cameraPermission = true;
  cameraCanceled = false;
});

// Synthetic one-pixel pictures. Four JPEG comment segments exercise the PUT threshold.
const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EB//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EB//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EB//2Q==",
  "base64",
);
const comment = Buffer.alloc(65537);
comment.set([0xff, 0xfe, 0xff, 0xff]);
test("files an earlier start of the app left behind are removed once", async () => {
  cache.set("cache/codeshell-file-old", Uint8Array.of(1));
  cache.set("cache/other", Uint8Array.of(1));
  cameraCanceled = true;
  await pickPhoneAttachments("camera", 1, (key) => key);
  expect([...cache.keys()]).toEqual(["cache/other"]);
  // From here on they belong to drafts of this run.
  cache.set("cache/codeshell-file-new", Uint8Array.of(1));
  await pickPhoneAttachments("camera", 1, (key) => key);
  expect(cache.has("cache/codeshell-file-new")).toBe(true);
  cameraCanceled = false;
  cache.clear();
});

for (const { caption, name, mime, bytes } of [
  {
    caption: "截图",
    name: "screenshot.png",
    mime: "image/png",
    bytes: Uint8Array.from(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    ),
  },
  {
    caption: "",
    name: "animated.gif",
    mime: "image/gif",
    bytes: Uint8Array.from(
      Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"),
    ),
  },
  {
    caption: "看这张图",
    name: "photo.jpg",
    mime: "image/jpeg",
    bytes: Uint8Array.from(
      Buffer.concat([jpeg.subarray(0, 2), ...Array(4).fill(comment), jpeg.subarray(2)]),
    ),
  },
]) {
  test(`native ${mime} survives cache loss and a send retry`, async () => {
    asset = { uri: "picker/" + name, name, mimeType: mime };
    cache.set(asset.uri, bytes);
    const draft = new MobileMessageDraft();
    draft.edit(caption);
    const picked = await pickPhoneAttachments("photos", 1, (key) => key);
    expect(picked[0]?.previewUri).toBe(asset.uri);
    draft.addAttachments(picked);
    for (const finish of copies.splice(0)) finish();
    // A draft must survive eviction of the source, thumbnail and any cached copies.
    expect(cache.has("resized.jpg")).toBe(false);
    cache.clear();
    for (const accepted of [false, true]) {
      await draft.send(
        async ({ text, attachments }) => {
          expect(text).toBe(caption);
          let put = false;
          const [descriptor] = await prepareMobileAttachments(attachments, {
            beginUpload: async ({ clientId }) => ({
              clientId,
              uploadId: "ticket",
              putUrl: "/local",
              expiresAt: 1,
            }),
            fetch: async (_, init) => {
              expect(new Uint8Array(init!.body as ArrayBuffer)).toEqual(bytes);
              put = true;
              return new Response(null, { status: 201 });
            },
          });
          if (bytes.length > MOBILE_INLINE_IMAGE_BYTES) {
            expect(put).toBe(true);
            expect(descriptor?.transport).toBe("upload");
          } else {
            expect(descriptor).toMatchObject({
              transport: "inline",
              dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
            });
          }
          return accepted;
        },
        "ordinary-session",
        () => {},
      );
      expect(draft.empty).toBe(accepted);
    }
  });
}

test("a picked document becomes available only after the native cache copy finishes", async () => {
  asset = { uri: "picker/doc", name: "doc.txt", mimeType: "text/plain" };
  cache.set(asset.uri, Uint8Array.of(1, 2, 3));
  const picked = pickPhoneAttachments("files", 1, (key) => key);
  await Promise.resolve();
  for (const finish of copies.splice(0)) finish();
  const [doc] = await picked;
  expect(doc!.file.size).toBe(3);
  expect(new Uint8Array(await doc!.file.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
  // It is sent piece by piece from the one copy this app keeps.
  const { chunks } = doc!.file as MobileNativeFile;
  expect(cache.size).toBe(1);
  expect(await chunks!.read(1, 2)).toEqual(Uint8Array.of(2, 3));
  expect(reads.splice(0)).toEqual([2, 0]);
  expect(await chunks!.sha256()).toBe(
    createHash("sha256")
      .update(Uint8Array.of(1, 2, 3))
      .digest("hex"),
  );
  doc!.dispose?.();
  expect(cache.size).toBe(0);
});

test("the connected computer decides how large a picked document may be", async () => {
  const MiB = 1024 * 1024;
  asset = { uri: "picker/big", name: "big.zip", mimeType: "application/zip" };
  const t = (key: string, args?: Record<string, unknown>) => key + " " + (args?.size ?? "");
  const pick = async (maxBytes?: number) => {
    cache.set(asset.uri, new Uint8Array(21 * MiB));
    const picked = pickPhoneAttachments("files", 1, t, maxBytes);
    picked.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const finish of copies.splice(0)) finish();
    return picked;
  };
  await expect(pick()).rejects.toThrow("fileSize 20");
  // The picker's copy of a refused file would otherwise fill the phone.
  expect(cache.has(asset.uri)).toBe(false);
  const files = await pick(200 * MiB);
  expect(files[0]!.file.size).toBe(21 * MiB);
  const draft = new MobileMessageDraft();
  expect(() => draft.addAttachments(files, t)).toThrow("attachmentLimit 20");
  draft.addAttachments(files, t, 200 * MiB);
  expect(draft.attachments).toHaveLength(1);
});

test("a draft shows how far its upload is and can stop it", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("文字");
  let refreshed = 0;
  const sent = draft.send(
    ({ cancelUpload, onUploadProgress }) =>
      new Promise((resolve) => {
        onUploadProgress!({ sent: 1, total: 4, waiting: true });
        expect(draft.upload).toEqual({ sent: 1, total: 4, waiting: true });
        cancelUpload!.addEventListener("abort", () => resolve(false));
      }),
    "ordinary-session",
    () => refreshed++,
  );
  draft.cancelUpload();
  await sent;
  expect(refreshed).toBeGreaterThan(1);
  expect(draft.upload).toBeUndefined();
  expect(draft.sending).toBe(false);
  expect(draft.text).toBe("文字");
});

test("an ordinary native draft sends only after it contains text or an attachment", async () => {
  const draft = new MobileMessageDraft();
  const submitted: string[] = [];
  const send = () =>
    draft.send(
      async (input) => {
        submitted.push(input.text);
        expect(input.attachments).toEqual([]);
        return true;
      },
      "ordinary-session",
      () => {},
    );
  draft.edit("  ");
  await send();
  expect(submitted).toEqual([]);
  draft.edit("文字");
  await send();
  expect(submitted).toEqual(["文字"]);
  expect(draft.empty).toBe(true);
});

test("camera cancel and denial preserve the draft, and a captured photo can open at full size", async () => {
  cameraPermission = false;
  await expect(pickPhoneAttachments("camera", 1, (key) => key)).rejects.toThrow(
    "photoCameraDenied",
  );
  cameraPermission = true;
  cameraCanceled = true;
  expect(await pickPhoneAttachments("camera", 1, (key) => key)).toEqual([]);
  cameraCanceled = false;
  asset = { uri: "camera/photo", name: "camera.jpg", mimeType: "image/jpeg" };
  cache.set(asset.uri, Uint8Array.from(jpeg));
  const [photo] = await pickPhoneAttachments("camera", 1, (key) => key);
  expect(await photo!.fullImage!()).toBe("data:image/jpeg;base64," + jpeg.toString("base64"));
});

test("photo from Files keeps a usable preview after the picker copy is deleted", async () => {
  asset = { uri: "picker/snap.jpg", name: "snap.jpg", mimeType: "image/jpeg" };
  cache.set(asset.uri, Uint8Array.from(jpeg));
  const [item] = await pickPhoneAttachments("files", 1, (key) => key);
  expect(cache.has(asset.uri)).toBe(false);
  expect(item?.previewUri).toBe("data:image/jpeg;base64," + jpeg.toString("base64"));
});

test("cancelling preparation discards the result and releases the picker copy", async () => {
  asset = { uri: "picker/discard.jpg", name: "discard.jpg", mimeType: "image/jpeg" };
  cache.set(asset.uri, Uint8Array.from(jpeg));
  const controller = new AbortController();
  const steps: number[][] = [];
  await expect(
    pickPhoneAttachments("files", 1, (key) => key, undefined, {
      signal: controller.signal,
      progress(index, count) {
        steps.push([index, count]);
        controller.abort();
      },
    }),
  ).rejects.toThrow();
  expect(steps).toEqual([[1, 1]]);
  expect(cache.has(asset.uri)).toBe(false);
});
