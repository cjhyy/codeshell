import { expect, test } from "bun:test";
import { MIMI_CHAT_PAGE_MAX } from "@cjhyy/code-shell-pet/browser";
import {
  mimiChatPageRequest,
  readMobileMimiAttachments,
  sendMobileMimiMessage,
  type MobileMimiChat,
} from "./mimi-entrance.js";

type Reply = { text: string; suppressReply?: boolean };

/** A Mimi that accepts the message, then ends the turn as `result` does. */
function accepting(result: Promise<Reply>): MobileMimiChat {
  return (_message, app) => {
    app?.accepted?.();
    return result;
  };
}

test("the phone hears back once its message reached Mimi, not when she is done", async () => {
  const calls: Array<{ message: string; clientMessageId?: string }> = [];
  const chat: MobileMimiChat = (message, app) => {
    calls.push({ message, ...(app?.clientMessageId && { clientMessageId: app.clientMessageId }) });
    app?.accepted?.();
    return new Promise<Reply>(() => {});
  };
  expect(
    await sendMobileMimiMessage({ message: "hi", clientMessageId: "mobile-0123456789" }, { chat }),
  ).toEqual({ accepted: true });
  expect(calls).toEqual([{ message: "hi", clientMessageId: "mobile-0123456789" }]);
});

test("a failure before Mimi has the message is the request's; a later one is not", async () => {
  await expect(
    sendMobileMimiMessage(
      { message: "hi" },
      {
        chat: async () => {
          throw new Error("Mimi Pet 尚未就绪");
        },
      },
    ),
  ).rejects.toThrow("尚未就绪");
  const late: unknown[] = [];
  expect(
    await sendMobileMimiMessage(
      { message: "hi" },
      {
        chat: accepting(Promise.reject(new Error("worker lost"))),
        onLateFailure: (error) => late.push(error),
      },
    ),
  ).toEqual({ accepted: true });
  await Bun.sleep(0);
  expect(late).toHaveLength(1);
});

test("a started turn reports whether Mimi answered; a merged message or a decision does not", async () => {
  const outcomes: string[] = [];
  const settled = (outcome: string) => outcomes.push(outcome);
  let answer!: (value: Reply) => void;
  await sendMobileMimiMessage(
    { message: "hi" },
    { chat: accepting(new Promise((resolve) => (answer = resolve))), settled },
  );
  expect(outcomes).toEqual([]);
  answer({ text: "done" });
  await Bun.sleep(0);
  expect(outcomes).toEqual(["mimiReply"]);

  await sendMobileMimiMessage(
    { message: "hi" },
    { chat: accepting(Promise.reject(new Error("worker lost"))), settled },
  );
  await sendMobileMimiMessage(
    { message: "more" },
    { chat: accepting(Promise.resolve({ text: "", suppressReply: true })), settled },
  );
  // An answer to an open decision never reaches her queue: it ends the request itself.
  expect(
    await sendMobileMimiMessage(
      { message: "1" },
      { chat: async () => ({ text: "好的，已按你的选择处理。" }), settled },
    ),
  ).toEqual({ accepted: true });
  await Bun.sleep(0);
  expect(outcomes).toEqual(["mimiReply", "mimiFailed"]);
});

test("a chat page request takes positive whole numbers and caps the page size", () => {
  const read = (query: string) => mimiChatPageRequest(new URLSearchParams(query));
  expect(read("")).toEqual({});
  expect(read("beforeSeq=42&limit=20")).toEqual({ beforeSeq: 42, limit: 20 });
  expect(read("limit=100000")).toEqual({ limit: MIMI_CHAT_PAGE_MAX });
  for (const bad of ["beforeSeq=", "beforeSeq=0", "beforeSeq=-3", "beforeSeq=1.5", "limit=abc"])
    expect(read(bad)).toBeUndefined();
});

test("Mimi only receives bounded phone bytes, never a supplied path or IM metadata", async () => {
  const file = {
    name: "note.txt",
    kind: "file",
    mimeType: "text/plain",
    size: 2,
    dataBase64: "aGk=",
  };
  const attachments = readMobileMimiAttachments([
    { ...file, path: "/tmp/foreign", origin: "im-gateway" },
  ]);
  expect(attachments).toEqual([{ ...file, id: "0" }]);
  const received: unknown[] = [];
  await sendMobileMimiMessage(
    { message: "", upload: { sessionId: "pet-local", attachments: attachments! } },
    {
      chat: async (message, app, files) => {
        received.push([message, app?.uploadSessionId, files]);
        app?.accepted?.();
        return { text: "ok" };
      },
    },
  );
  expect(received).toEqual([["", "pet-local", attachments]]);
  for (const data of [
    undefined,
    null,
    [],
    [null],
    Array(5).fill(file),
    [{ ...file, size: 3 }],
    [{ ...file, kind: "directory" }],
    [{ ...file, kind: "image" }],
    [{ ...file, name: "../outside" }],
    [{ ...file, size: 10485761 }],
    [{ ...file, dataBase64: "aG*=" }],
    [{ ...file, mimeType: "text/plain\n" }],
  ]) {
    expect(readMobileMimiAttachments(data)).toBeUndefined();
  }
});
