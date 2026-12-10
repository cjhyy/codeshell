import { afterEach, expect, mock, test } from "bun:test";
import { MobileMessageDraft } from "../src/message-draft";
import {
  MOBILE_INLINE_IMAGE_BYTES,
  prepareMobileAttachments,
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
  delete() {
    cache.delete(this.uri);
  }
}
mock.module("react-native", () => ({ Platform: { OS: "ios" } }));
mock.module("expo-file-system", () => ({ File: FixtureFile, Paths: { cache: "cache" } }));
mock.module("expo-crypto", () => ({ randomUUID: () => "fixture-id" }));
mock.module("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ assets: [asset] }),
}));
mock.module("expo-image-picker", () => ({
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
for (const { caption, name, mime, bytes } of [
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
    draft.addAttachments(await pickPhoneAttachments("photos", 1, (key) => key));
    for (const finish of copies.splice(0)) finish();
    // The compressed source has already been deleted when the delayed JPEG copy runs.
    // Separately evict even a successfully copied GIF before Send.
    expect(cache.has("resized.jpg")).toBe(false);
    if (mime === "image/gif") cache.clear();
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
  doc!.dispose?.();
  expect(cache.size).toBe(1);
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
