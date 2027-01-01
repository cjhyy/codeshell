import { expect, test } from "bun:test";
import React, { act } from "react";
import { ensureMiniDom } from "../../test-utils/renderHook";

ensureMiniDom();
const { createRoot } = await import("react-dom/client");
const { delta, done, fixture, user } = await import("../../../../scripts/session-items-fixture");
const { SessionMessages } = await import("./SessionMessages");

const search = (id: string, extra: object) => ({
  type: "tool_result",
  result: { id, toolName: "WebSearch", presentation: "webSearch", result: "text", ...extra },
});

for (const [name, results, line] of [
  ["none", [], undefined],
  [
    "one",
    [search("a", { sources: [{ url: "https://example.com/" }] })],
    ["E", "来源，共 1 个网页"],
  ],
  [
    "a failed search beside two pages",
    [
      search("a", { sources: [{ url: "https://example.com/" }, { url: "https://b.example/" }] }),
      search("b", { isError: true, error: "no", sources: [{ url: "https://c.example/" }] }),
    ],
    ["E+1", "来源，共 2 个网页"],
  ],
] as const) {
  test("the pages a turn used sit below its answer: " + name, async () => {
    const f = await fixture([user("q"), ...results, delta("a"), done("a")] as never);
    const el = document.createElement("div"),
      root = createRoot(el);
    const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
    const nodes = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(nodes)];
    const text = (n: any): string =>
      n.childNodes?.length
        ? Array.from(n.childNodes).map(text).join("")
        : (n.nodeValue ?? n.textContent ?? "");
    try {
      await act(async () => {
        root.render(<SessionMessages client={f.client} />);
        await f.client.open("s");
      });
      const row = nodes(el).find((n) => props(n)["data-turn-sources"]);
      const button = row && nodes(row).find((n) => n.tagName === "BUTTON");
      expect(button && [text(button), props(button)["aria-label"]]).toEqual(line as never);
    } finally {
      act(() => root.unmount());
      f.client.dispose();
    }
  });
}
