import { expect, jest, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import type { SessionAttachmentRead } from "@cjhyy/code-shell-host/session-v2";
import { HubConfigurationError } from "../hub/configuration.js";
import { createSessionAttachmentHttp, sessionAttachmentPath } from "./session-attachment.js";

const shared = {
  hostId: "host",
  attachmentId: "att_1111111111111111_11111111-1111-1111-1111-111111111111",
};
const item = { ...shared, sessionId: "session", itemId: "a".repeat(64) };
const v2 = { ...item, projectId: "project", after: "cursor" };
const v3 = { ...item, turnId: "turn" };
const thumb = { ...v3, variant: "thumbnail" };
const room = {
  ...shared,
  roomId: "room_test_abc",
  thread: "thread",
  workspace: "/fixture",
  seq: "7",
  offset: "0",
};
const image = {
  status: "ok",
  name: "图.png",
  mime: "image/png",
  bytes: Buffer.from("image"),
} as const;

function request(
  handle: ReturnType<typeof createSessionAttachmentHttp>,
  query: Record<string, string> | URLSearchParams,
  authorized = () => true,
  onWrite = () => {},
) {
  const url = new URL(sessionAttachmentPath, "http://127.0.0.1");
  url.search = new URLSearchParams(query).toString();
  const headers = new Headers();
  const chunks: Buffer[] = [];
  const response = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      onWrite();
      done();
    },
  }) as ServerResponse;
  response.setHeader = (name, value) => {
    headers.set(name, String(value));
    return response;
  };
  const done = handle(
    { method: "GET" } as IncomingMessage,
    response,
    url,
    "device",
    authorized,
  ).catch((error) => {
    if (error instanceof HubConfigurationError) return error.status;
    throw error;
  });
  return { response, done, chunks, headers };
}

test("三种地址拒绝重复、缺失、混用及额外字段，校验失败不调用任何读取器", async () => {
  let reads = 0;
  const read = async () => {
    reads++;
    return image;
  };
  const handle = createSessionAttachmentHttp(read, undefined, read, read);
  const invalid = async (query: URLSearchParams | Record<string, string>) => {
    expect(await request(handle, query).done, new URLSearchParams(query).toString()).toBe(400);
  };
  for (const address of [v2, room, v3]) {
    for (const [key, value] of Object.entries(address)) {
      const params = new URLSearchParams(address);
      params.append(key, value);
      await invalid(params);
      params.delete(key);
      await invalid(params);
    }
    for (const [key, value] of Object.entries({ ...v2, ...room, ...v3, path: "/fixture" })) {
      if (!Object.hasOwn(address, key)) await invalid({ ...address, [key]: value });
    }
    for (const variant of ["", "original", "Thumbnail"]) await invalid({ ...address, variant });
    const duplicate = new URLSearchParams({ ...address, variant: "thumbnail" });
    duplicate.append("variant", "thumbnail");
    await invalid(duplicate);
  }
  await invalid({ ...v3, ...v2 });
  await invalid({ ...v3, ...room });
  await invalid({ ...v3, sessionId: "../session" });
  await invalid({ ...v3, attachmentId: "file.png" });
  await invalid({ ...v3, turnId: "" });
  await invalid({ ...v3, itemId: "字".repeat(513) });
  expect(reads).toBe(0);
});

test("缺少对应读取器时返回 404，不借用其他地址的读取器", async () => {
  let reads = 0;
  const read = async () => {
    reads++;
    return image;
  };
  const withoutV3 = createSessionAttachmentHttp(read, undefined, read);
  expect(await request(withoutV3, v3).done).toBe(404);
  expect(await request(withoutV3, thumb).done).toBe(404);
  expect(
    await request(createSessionAttachmentHttp(undefined, undefined, read, read), v2).done,
  ).toBe(404);
  expect(
    await request(createSessionAttachmentHttp(read, undefined, undefined, read), room).done,
  ).toBe(404);
  expect(reads).toBe(0);
});

test("三种地址各用自己的读取器，共享四个槽，取消 v3 后可立即复用", async () => {
  const reads: [string, unknown][] = [];
  const pending: AbortSignal[] = [];
  let hold = true;
  const loader =
    (kind: string) => async (_deviceId: string, input: unknown, signal: AbortSignal) => {
      reads.push([kind, input]);
      if (hold) {
        pending.push(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
      return image;
    };
  const handle = createSessionAttachmentHttp(loader("v2"), undefined, loader("room"), loader("v3"));
  const active = [v2, room, v3, thumb].map((query) => request(handle, query));
  try {
    expect(reads).toEqual([
      ["v2", v2],
      ["room", { ...room, seq: 7, offset: 0 }],
      ["v3", v3],
      ["v3", v3],
    ]);
    for (const query of [v3, v2, room]) expect(await request(handle, query).done).toBe(429);
    expect(reads).toHaveLength(4);
    active[3]!.response.destroy();
    await active[3]!.done;
    expect(pending.map((signal) => signal.aborted)).toEqual([false, false, false, true]);
    hold = false;
    const next = request(handle, v3);
    await next.done;
    expect(next.chunks).toEqual([image.bytes]);
    expect(reads).toHaveLength(5);
  } finally {
    for (const { response } of active) response.destroy();
    await Promise.all(active.map(({ done }) => done));
  }
});

test("v3 在 20 秒时中止读取，超时后返回的原图不能发出", async () => {
  let signal: AbortSignal | undefined;
  const handle = createSessionAttachmentHttp(
    undefined,
    undefined,
    undefined,
    async (_, _input, abort) => {
      signal = abort;
      await new Promise<void>((resolve) =>
        abort.addEventListener("abort", () => resolve(), { once: true }),
      );
      return image;
    },
  );
  jest.useFakeTimers();
  try {
    const file = request(handle, v3);
    jest.advanceTimersByTime(19_999);
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(signal?.aborted).toBe(true);
    expect(await file.done).toBe(504);
    expect(file.chunks).toHaveLength(0);
  } finally {
    jest.useRealTimers();
  }
});

test("v3 读取前和读取后撤权都返回 401，不能转换缩略图", async () => {
  let allowed = false;
  let reads = 0;
  let conversions = 0;
  const handle = createSessionAttachmentHttp(
    undefined,
    () => {
      conversions++;
      return image;
    },
    undefined,
    async () => {
      reads++;
      allowed = false;
      return image;
    },
  );
  expect(await request(handle, thumb, () => allowed).done).toBe(401);
  expect(reads).toBe(0);
  allowed = true;
  expect(await request(handle, thumb, () => allowed).done).toBe(401);
  expect(reads).toBe(1);
  expect(conversions).toBe(0);
});

test("v3 传输中撤权会中止后续分块", async () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024);
  let allowed = true;
  const handle = createSessionAttachmentHttp(undefined, undefined, undefined, async () => ({
    ...image,
    bytes,
  }));
  const transfer = request(
    handle,
    v3,
    () => allowed,
    () => {
      allowed = false;
    },
  );
  await transfer.done;
  expect(transfer.chunks.length).toBeGreaterThan(0);
  expect(Buffer.concat(transfer.chunks).length).toBeLessThan(bytes.length);
  expect(transfer.response.destroyed).toBe(true);
  expect(transfer.response.writableFinished).toBe(false);
});

test("v3 缩略图仅转换授权成功且符合大小和类型限制的原图", async () => {
  let result: SessionAttachmentRead = { status: "denied" };
  let conversions = 0;
  let thumbnail = { mime: "image/jpeg", bytes: Buffer.from("thumbnail") };
  const handle = createSessionAttachmentHttp(
    undefined,
    () => {
      conversions++;
      return thumbnail;
    },
    undefined,
    async () => result,
  );
  expect(await request(handle, thumb).done).toBe(403);
  for (const status of ["missing", "unavailable"] as const) {
    result = { status };
    expect(await request(handle, thumb).done).toBe(410);
  }
  result = { ...image, bytes: Buffer.alloc(20 * 1024 * 1024 + 1) };
  expect(await request(handle, thumb).done).toBe(413);
  result = { ...image, mime: "text/html" };
  expect(await request(handle, thumb).done).toBe(410);
  const file = request(handle, v3);
  await file.done;
  expect(file.headers.get("content-type")).toBe("application/octet-stream");
  expect(conversions).toBe(0);
  result = image;
  expect(await request(handle, thumb).done).toBe(410);
  thumbnail = { mime: "image/png", bytes: Buffer.alloc(256 * 1024 + 1) };
  expect(await request(handle, thumb).done).toBe(410);
  expect(conversions).toBe(2);
});
