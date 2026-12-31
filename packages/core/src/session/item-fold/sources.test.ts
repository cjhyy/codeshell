import { expect, test } from "bun:test";
import { sessionTurn } from "../../protocol/session-v3-items.js";
import type { WebSource } from "../../types.js";
import type { FoldEvent } from "./events.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
  mergeSources,
  parseFoldState,
  redactEventForJournal,
  serializeFoldState,
} from "./index.js";
import { sessionItemLimits } from "./limits.js";

const urls = (sources: readonly WebSource[]) => sources.map(({ url }) => url);
const page = (n: number) => ({ url: `https://site-${n}.example.com/page`, title: `Page ${n}` });

test("a page is listed once: without its fragment, but with its path and query", () => {
  const list = mergeSources(undefined, [
    { url: "https://docs.example.com/a#one" },
    { url: "https://docs.example.com/a#two", title: "  The\n A page " },
    { url: "https://docs.example.com/b" },
    { url: "https://docs.example.com/a?v=2" },
    { url: "https://docs.example.com/a", title: "A later name" },
  ]);
  expect(list).toEqual([
    { url: "https://docs.example.com/a", title: "The A page" },
    { url: "https://docs.example.com/b" },
    { url: "https://docs.example.com/a?v=2" },
  ]);
  expect(mergeSources(list, list)).toEqual(list);
});

test("addresses that end at one page are that page, whichever was seen first", () => {
  const end = "https://example.com/final";
  const [a, b] = ["https://short.example.com/1", "https://short.example.com/2"];
  const opened = [
    { url: end, from: [a] },
    { url: end, title: "Final", from: [b] },
  ];
  const first = mergeSources(undefined, [{ url: a, title: "From search" }, page(1), ...opened]);
  expect(urls(first)).toEqual([end, page(1).url]);
  expect(first[0]!.title).toBe("From search");
  // A later search that still names the old address adds nothing.
  expect(urls(mergeSources(undefined, [...opened, { url: a }, { url: b }]))).toEqual([end]);
  // Two entries that turn out to be one leave a single entry in the earlier place.
  const both = mergeSources([{ url: a }, page(1), { url: end }], [{ url: end, from: [a] }]);
  expect(urls(both)).toEqual([end, page(1).url]);
});

test("only public web addresses without credentials or signatures are listed", () => {
  const refused = [
    "",
    "not an address",
    "ftp://example.com/x",
    "file:///etc/hosts",
    "javascript:alert(1)",
    "https://user:secret@example.com/",
    "https://example.com/file?X-Amz-Signature=abc",
    "https://example.com/file?sig=abc",
    "https://example.com/?access_token=abc",
    "http://localhost:3000/",
    "http://intranet/wiki",
    "http://printer.local/",
    "http://wiki.corp/",
    "http://127.0.0.1/",
    "http://0x7f.1/",
    "http://10.1.2.3/",
    "http://172.20.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fd00::1]/",
    "https://example.com/" + "x".repeat(sessionItemLimits.sourceUrl),
  ];
  expect(
    mergeSources(
      undefined,
      refused.map((url) => ({ url })),
    ),
  ).toEqual([]);
  const kept = ["https://8.8.8.8/", "https://[2606:4700::1111]/", "http://example.com/?q=token"];
  expect(
    urls(
      mergeSources(
        undefined,
        kept.map((url) => ({ url })),
      ),
    ),
  ).toEqual(kept);
});

test("a title cannot move a terminal, and the list stays within its limits", () => {
  const [source] = mergeSources(undefined, [
    { url: "https://example.com/", title: "\u001b[2JHi\u202e there " + "字".repeat(500) },
  ]);
  expect(source!.title).toStartWith("[2JHi there 字");
  expect([...source!.title!]).toHaveLength(sessionItemLimits.sourceTitle);
  const many = mergeSources(
    undefined,
    Array.from({ length: 300 }, (_, n) => page(n)),
  );
  expect(many).toHaveLength(sessionItemLimits.turnSources);
  const long = Array.from({ length: 100 }, (_, n) => ({
    url: `https://example.com/${n}/` + "x".repeat(1500),
  }));
  const size = JSON.stringify(mergeSources(undefined, long)).length;
  expect(size).toBeLessThanOrEqual(sessionItemLimits.turnSourceBytes + 2);
});

const run = "run-1";
const start: FoldEvent = { type: "session_started", sessionId: "s", promptTokens: 0, runId: run };
const call = (id: string, toolName: string, extra: object = {}, agentId?: string) =>
  ({
    type: "tool_use_start",
    toolCall: { id, toolName, args: {}, presentation: "webSearch", ...extra },
    runId: run,
    ...(agentId && { agentId }),
  }) as FoldEvent;
const result = (id: string, toolName: string, extra: object, agentId?: string) =>
  ({
    type: "tool_result",
    result: { id, toolName, result: "text https://example.com/in-the-text", ...extra },
    runId: run,
    ...(agentId && { agentId }),
  }) as FoldEvent;

test("a turn lists what its main task and sub-agents found and opened, never what failed", () => {
  const agent = { agentId: "child", description: "look it up" };
  const events: FoldEvent[] = [
    start,
    call("find", "WebSearch"),
    result("find", "WebSearch", { sources: [page(1), page(2)] }),
    call("open", "WebFetch"),
    result("open", "WebFetch", { sources: [{ url: page(1).url }] }),
    call("broken", "WebFetch"),
    result("broken", "WebFetch", { isError: true, error: "Error: HTTP 404", sources: [page(9)] }),
    call("private", "WebFetch"),
    result("private", "WebFetch", { sensitive: true, sources: [page(8)] }),
    { type: "agent_start", ...agent, runId: run } as FoldEvent,
    call("child-open", "WebFetch", {}, "child"),
    { type: "turn_complete", reason: "completed", runId: run } as FoldEvent,
    // Work that outlives the turn still belongs to it.
    result("child-open", "WebFetch", { sources: [page(2), page(3)] }, "child"),
  ];
  let state = createFoldState("s");
  const snapshot = createFoldSnapshot();
  events.forEach((event, index) => {
    state = parseFoldState(serializeFoldState(state));
    const ops = foldEvent(state, { event: redactEventForJournal(event), ordinal: index + 1 });
    applyFoldOps(snapshot, ops);
    applyFoldOps(snapshot, ops);
  });
  const [turn] = listTurns(snapshot).map((row) => sessionTurn.parse(row));
  expect(turn!.sources).toEqual([page(1), page(2), page(3)]);
});
