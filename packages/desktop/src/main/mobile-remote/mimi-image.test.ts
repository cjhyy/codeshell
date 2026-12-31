import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { markAttachmentsSent, stageImageBytes } from "@cjhyy/code-shell-server/storage";
import type { MimiChatPage } from "@cjhyy/code-shell-pet/browser";
import { mobileWorkbench } from "./workbench.js";
import { mimiImageRequest, readMimiImage } from "./mimi-image.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const sessionId = "mimi-demo";
const query = "sessionId=mimi-demo&seq=7&index=0";

test("a phone can only name a Mimi chat row and image slot, never a computer path", () => {
  for (const extra of ["&path=/etc/file.png", "&index=1", "&variant=original", "&sessionId=b"])
    expect(mimiImageRequest(new URLSearchParams(query + extra))).toBeUndefined();
  expect(mimiImageRequest(new URLSearchParams(query + "&variant=thumbnail"))).toEqual({
    sessionId,
    seq: 7,
    index: 0,
    thumbnail: true,
  });
});

test("Mimi history verifies the owner message and sent bytes again at read and delivery", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mobile-mimi-image-"));
  try {
    const image = await stageImageBytes({
      cwd,
      sessionId,
      origin: "mobile",
      name: "photo.png",
      mime: "image/png",
      bytes: png,
    });
    const page: MimiChatPage = {
      petSessionId: sessionId,
      entries: [
        {
          id: "owner",
          at: 1,
          seq: 7,
          rev: 7,
          who: "you",
          kind: "text",
          text: "",
          attachments: [
            { kind: "image", name: "photo.png", path: image.absPath, mime: image.mime },
          ],
        },
      ],
      hasMore: false,
    };
    const images = { cwd: () => cwd, thumbnail: () => ({ bytes: png, mime: "image/png" }) };
    const ref = mimiImageRequest(new URLSearchParams(query))!;
    const signal = new AbortController().signal;
    const read = (change = {}) =>
      readMimiImage({ ...ref, ...change }, images, async () => page, signal);
    expect(await read()).toBeUndefined();
    await markAttachmentsSent(cwd, sessionId, [image]);
    expect((await read())?.bytes).toEqual(png);
    expect((await read({ thumbnail: true }))?.bytes).toEqual(png);
    expect(await read({ index: 1 })).toBeUndefined();
    expect(await read({ seq: 6 })).toBeUndefined();
    expect(await read({ sessionId: "other" })).toBeUndefined();
    const owner = page.entries[0]!;
    owner.who = "mimi";
    expect(await read()).toBeUndefined();
    owner.who = "you";
    owner.attachments![0]!.path = join(cwd, "other.png");
    expect(await read()).toBeUndefined();
    owner.attachments![0]!.path = image.absPath;
    const never = () => {
      throw Error("unexpected call");
    };
    let active = sessionId;
    const route = mobileWorkbench({
      windows: new Set(),
      list: never,
      externalSessions: never,
      recentSessions: never,
      chat: never,
      mimiImages: images,
      mimiSessionId: async () => active,
      chatLog: async (request) => {
        expect(request).toEqual({ beforeSeq: 8, limit: 1 });
        return page;
      },
    });
    async function get(authorizations: boolean[]) {
      let status = 0;
      let body: unknown;
      const res = Object.assign(new EventEmitter(), {
        writeHead(code: number) {
          status = code;
        },
        end(data: unknown) {
          body = data;
        },
      });
      await route(
        { method: "GET", url: "/api/v1/mobile-workbench/mimi/attachments?" + query } as never,
        res as never,
        { isAuthorized: async () => authorizations.shift() ?? false } as never,
      );
      return { status, body };
    }
    expect(await get([true, true])).toEqual({ status: 200, body: png });
    expect((await get([true, false])).status).toBe(401);
    active = "another";
    expect((await get([true, true])).status).toBe(410);
    await writeFile(image.absPath, Buffer.alloc(png.length));
    expect(await read()).toBeUndefined();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
