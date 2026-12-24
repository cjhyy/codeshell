import { describe, expect, test } from "bun:test";
import {
  applyMimiChatLines,
  EMPTY_MIMI_CHAT_VIEW,
  type MimiChatAddedEntry,
  type MimiChatLine,
  type MimiChatPatch,
  type MimiChatView,
} from "@cjhyy/code-shell-pet/browser";
import type { Message } from "../types";
import {
  mimiDelegationGroups,
  petChatDraft,
  selectMimiChatRows,
  type PetChatDraft,
  type PetPendingSend,
} from "./mimiChatView";

let seq = 0;
function add(entry: Partial<MimiChatAddedEntry> & Pick<MimiChatAddedEntry, "id">): MimiChatLine {
  seq += 1;
  return {
    seq,
    op: "add",
    entry: { who: "mimi", kind: "text", text: "", at: seq, ...entry } as MimiChatAddedEntry,
  };
}
function set(id: string, patch: MimiChatPatch): MimiChatLine {
  seq += 1;
  return { seq, op: "set", id, at: seq, patch };
}
function view(...lines: MimiChatLine[]): MimiChatView {
  return applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, lines);
}
const you = (id: string, text: string, from = "desktop") => add({ id, who: "you", text, from });

function stream(...items: Array<string | { tool: string }>): Message[] {
  return items.map((item, index) =>
    typeof item === "string"
      ? ({ kind: "assistant", id: `a${index}`, text: item, done: true } as Message)
      : ({
          kind: "tool",
          id: `t${index}`,
          toolName: item.tool,
          toolCallId: `t${index}`,
          args: {},
          status: "succeeded",
        } as unknown as Message),
  );
}

describe("selectMimiChatRows", () => {
  test("shows each row of her chat once, in the order it was written", () => {
    const rows = selectMimiChatRows({
      view: view(
        you("a", "帮我看下这个"),
        add({ id: "progress:a:0", kind: "progress", text: "我先查一下", answers: "a" }),
        add({ id: "reply:a", text: "查完了", answers: "a" }),
        you("b", "微信那边说一声", "wechat"),
        add({
          id: "reply:b",
          text: "好",
          answers: "b",
          delivery: { channel: "wechat", state: "sent" },
        }),
      ),
      sourceLabel: (from) => (from === "wechat" ? "个人微信" : undefined),
    });
    expect(rows).toEqual([
      { id: "a", role: "user", text: "帮我看下这个" },
      { id: "progress:a:0", role: "assistant", text: "我先查一下", progress: true },
      { id: "reply:a", role: "assistant", text: "查完了" },
      { id: "b", role: "user", text: "微信那边说一声", source: "个人微信" },
      {
        id: "reply:b",
        role: "assistant",
        text: "好",
        delivery: { channel: "wechat", state: "sent" },
      },
    ]);
  });

  test("a later write to a row changes the row in place", () => {
    const rows = selectMimiChatRows({
      view: view(
        you("a", "两件事"),
        you("b", "第二件"),
        set("b", { input: "merged" }),
        add({
          id: "closure:t1:1",
          text: "初版结果",
          answers: "a",
          work: { sessionId: "s-1", title: "整理", taskId: "t1" },
        }),
        set("closure:t1:1", { text: "更正后的结果", edited: true }),
      ),
    });
    expect(rows.find((row) => row.id === "b")?.inputStatus).toBe("merged");
    expect(rows.find((row) => row.id === "closure:t1:1")).toEqual({
      id: "closure:t1:1",
      role: "assistant",
      text: "更正后的结果",
      edited: true,
      work: { sessionId: "s-1", title: "整理", taskId: "t1" },
    });
  });

  test("work Mimi started is a card that can open its Session", () => {
    const rows = selectMimiChatRows({
      view: view(
        you("a", "去修一下"),
        add({
          id: "work:d1",
          kind: "work",
          text: "修复登录",
          answers: "a",
          work: {
            sessionId: "s-9",
            title: "修复登录",
            taskId: "t9",
            workspace: "/w",
            resumed: true,
          },
        }),
      ),
    });
    expect(rows[1]).toEqual({
      id: "work:d1",
      role: "delegation",
      text: "修复登录",
      delegation: {
        clientMessageId: "work:d1",
        task: "修复登录",
        workspacePath: "/w",
        sessionId: "s-9",
        taskId: "t9",
        reusedSession: true,
      },
    });
  });

  test("a topic divider sits before the message that opened the topic; the history note does not open one", () => {
    const rows = selectMimiChatRows({
      view: view(
        add({ id: "divider:history", who: "system", kind: "divider", text: "更早的对话不在这里" }),
        you("a", "旧话题"),
        you("b", "新话题"),
        add({ id: "divider:seg-2", who: "system", kind: "divider", text: "上段纪要", before: "b" }),
      ),
    });
    expect(rows.map((row) => [row.id, row.role, row.topic ?? false])).toEqual([
      ["divider:history", "segment-divider", false],
      ["a", "user", false],
      ["divider:seg-2", "segment-divider", true],
      ["b", "user", false],
    ]);
  });

  test("a failed turn offers to send the desktop message again; a stopped or IM turn does not", () => {
    const rows = selectMimiChatRows({
      view: view(
        you("a", "第一句"),
        add({
          id: "error:a",
          who: "system",
          text: "Mimi 这次没能回复",
          error: "model down",
          answers: "a",
        }),
        you("b", "第二句"),
        add({ id: "stopped:b", who: "system", text: "已停止", answers: "b" }),
        you("c", "微信来的", "wechat"),
        add({ id: "error:c", who: "system", text: "没能回复", error: "boom", answers: "c" }),
      ),
    });
    expect(rows.filter((row) => row.role === "system")).toEqual([
      {
        id: "error:a",
        role: "system",
        text: "Mimi 这次没能回复",
        error: "model down",
        retry: { text: "第一句" },
      },
      { id: "stopped:b", role: "system", text: "已停止" },
      { id: "error:c", role: "system", text: "没能回复", error: "boom" },
    ]);
  });

  test("attachments show as images and file chips", () => {
    const rows = selectMimiChatRows({
      view: view(
        add({
          id: "a",
          who: "you",
          text: "看图",
          from: "wechat",
          attachments: [
            {
              kind: "image",
              name: "shot.png",
              path: "/w/.code-shell/attachments/s-1/shot.png",
              mime: "image/png",
            },
            { kind: "file", name: "notes.txt", path: "/w/notes.txt" },
          ],
        }),
      ),
    });
    expect(rows[0]).toMatchObject({
      images: [
        {
          path: "/w/.code-shell/attachments/s-1/shot.png",
          name: "shot.png",
          mime: "image/png",
          cwd: "/w",
          sessionId: "s-1",
          seq,
        },
      ],
      files: [{ path: "/w/notes.txt", name: "notes.txt" }],
    });
  });

  test("a send shows until her chat has it; a failed one keeps its error", () => {
    const pending: PetPendingSend[] = [
      { clientMessageId: "a", message: "已到", draft: "已到", paths: [] },
      { clientMessageId: "b", message: "排队中", draft: "排队中", paths: [], queued: true },
      {
        clientMessageId: "c",
        message: "没发出去",
        draft: "没发出去",
        paths: ["/x"],
        failure: { error: "offline", retryable: true },
      },
    ];
    const rows = selectMimiChatRows({ view: view(you("a", "已到")), pending });
    expect(rows).toEqual([
      { id: "a", role: "user", text: "已到" },
      { id: "b", role: "user", text: "排队中", inputStatus: "queued" },
      {
        id: "c",
        role: "user",
        text: "没发出去",
        failure: {
          clientMessageId: "c",
          message: "没发出去",
          draft: "没发出去",
          paths: ["/x"],
          error: "offline",
          retryable: true,
        },
      },
    ]);
  });

  test("what she is saying shows after the owner's message until a row answers it", () => {
    const draft: PetChatDraft = {
      turnId: "a",
      segments: [
        { text: "我先查一下", progress: true },
        { text: "查到了", progress: false },
      ],
      confirming: false,
    };
    const asked = view(you("a", "查一下"));
    expect(selectMimiChatRows({ view: asked, draft }).slice(1)).toEqual([
      { id: "draft:a:0", role: "assistant", text: "我先查一下", draft: true, progress: true },
      { id: "draft:a:1", role: "assistant", text: "查到了", draft: true },
    ]);
    // Sent from this window and not in her chat yet: still the owner's turn.
    expect(
      selectMimiChatRows({
        view: EMPTY_MIMI_CHAT_VIEW,
        pending: [{ clientMessageId: "a", message: "查一下", draft: "查一下", paths: [] }],
        draft,
      }).map((row) => row.id),
    ).toEqual(["a", "draft:a:0", "draft:a:1"]);
    const answered = applyMimiChatLines(asked, [
      add({ id: "reply:a", text: "查到了", answers: "a" }),
    ]);
    expect(selectMimiChatRows({ view: answered, draft }).map((row) => row.id)).toEqual([
      "a",
      "reply:a",
    ]);
  });

  test("a turn the host started (a completion or report) is never drafted", () => {
    const rows = selectMimiChatRows({
      view: view(you("a", "早先的消息")),
      draft: {
        turnId: "pet-closure:t1:1",
        segments: [{ text: "总结", progress: false }],
        confirming: false,
      },
    });
    expect(rows.map((row) => row.id)).toEqual(["a"]);
  });
});

describe("petChatDraft", () => {
  test("follows the rule her rows are written by", () => {
    expect(petChatDraft("a", stream("先看看", { tool: "Read" }, "看完了"))).toEqual({
      turnId: "a",
      segments: [
        { text: "先看看", progress: true },
        { text: "看完了", progress: false },
      ],
      confirming: false,
    });
    // Text followed by more text (a merged message started another step).
    expect(petChatDraft("a", stream("第一步", "第二步"))?.segments).toEqual([
      { text: "第一步", progress: true },
      { text: "第二步", progress: false },
    ]);
  });

  test("after a reply tool nothing more she says is shown: the host confirms the reply", () => {
    expect(petChatDraft("a", stream("我来安排", { tool: "DelegateWork" }, "已经派好了"))).toEqual({
      turnId: "a",
      segments: [{ text: "我来安排", progress: true }],
      confirming: true,
    });
  });

  test("hides the automatic-routing marker while it streams", () => {
    expect(petChatDraft("a", stream("好的\n<!--PET:AUTO"))?.segments).toEqual([
      { text: "好的", progress: false },
    ]);
    expect(petChatDraft(undefined, stream("x"))).toBeNull();
  });
});

describe("mimiDelegationGroups", () => {
  test("groups the work Mimi started by the message that asked for it", () => {
    const groups = mimiDelegationGroups(
      view(
        you("a", "两件事"),
        add({
          id: "work:d1",
          kind: "work",
          text: "一",
          answers: "a",
          work: { sessionId: "s-1", title: "一", taskId: "t1" },
        }),
        add({
          id: "work:d2",
          kind: "work",
          text: "二",
          answers: "a",
          work: { sessionId: "s-2", title: "二" },
        }),
      ),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      originClientMessageId: "a",
      delegations: [
        { clientMessageId: "work:d1", sessionId: "s-1", taskId: "t1", reusedSession: false },
        { clientMessageId: "work:d2", sessionId: "s-2", reusedSession: false },
      ],
    });
  });
});
