import { test, expect } from "bun:test";
import { quickChatRead, type PhoneQuickChat, type WorkRead } from "../src/quick-chat";

test("the side transcript expands and reads only its own items, without inheriting parent commands", async () => {
  const calls: string[] = [];
  let active = true;
  const parent = {
    selection: { sessionId: "main" },
    sessions: [{ sessionId: "main" }],
    projects: [],
    draftTarget: { sessionId: "main" },
    readFile() {
      throw Error("parent file");
    },
    readItem() {
      throw Error("parent item");
    },
    expand() {
      throw Error("parent turn");
    },
  } as unknown as WorkRead;
  const child = {
    current: () => active,
    view: {
      state: { session: { projectId: "p", sessionId: "child" }, hasOlder: true },
      async readItems({ turnId }: { turnId: string }) {
        calls.push(turnId);
        return { data: [{ itemId: "child-item" }] };
      },
      async expand(id: string) {
        calls.push(id);
      },
      async older() {
        calls.push("older");
      },
    },
  } as unknown as PhoneQuickChat;
  const read = quickChatRead(parent, child)!;
  expect(read.selection?.sessionId).toBe("child");
  expect(read.draftTarget).toBeUndefined();
  expect(parent.selection?.sessionId).toBe("main");
  expect(await read.readItem("turn", "child-item")).toMatchObject({ itemId: "child-item" });
  await read.expand("expand");
  await read.loadEarlier();
  expect(calls).toEqual(["turn", "expand", "older"]);
  active = false;
  expect(quickChatRead(parent, child)).toBeUndefined();
  await expect(read.readItem("turn", "child-item")).rejects.toThrow();
  expect(calls).toHaveLength(3);
});
