import { describe, expect, test } from "bun:test";
import React from "react";
import { Text } from "../../render/index.js";
import { chatStore, type ChatEntry } from "../store.js";
import { ChatMessageList } from "./ChatMessageList.js";
import { FullscreenModeContext } from "../fullscreen-mode.js";
import { VirtualMessageList, type VirtualMessageListHandle } from "./VirtualMessageList.js";
import { flush, mount } from "../../../../../tests/render-fixtures.js";

function entries(count: number): ChatEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `e${i}`,
    type: "assistant_text",
    text: `message ${i}`,
    streaming: false,
  }));
}

async function waitForHandle(getHandle: () => VirtualMessageListHandle | null) {
  for (let i = 0; i < 10; i++) {
    await flush();
    const handle = getHandle();
    if (handle) return handle;
  }
  throw new Error("VirtualMessageList handle was not attached");
}

describe("VirtualMessageList scroll-away notifications", () => {
  test("notifies when user scrolling breaks sticky bottom", async () => {
    let handle: VirtualMessageListHandle | null = null;
    let scrollAwayCalls = 0;
    const harness = mount(
      <FullscreenModeContext.Provider
        value={{ fullscreen: true, setFullscreen: () => {}, toggleFullscreen: () => {} }}
      >
        <VirtualMessageList
          ref={(r) => {
            handle = r;
          }}
          entries={entries(40)}
          renderEntry={(entry) => <Text>{entry.type}</Text>}
          columns={80}
          onScrollAway={() => {
            scrollAwayCalls++;
          }}
        />
      </FullscreenModeContext.Provider>,
      { columns: 80, rows: 16 },
    );

    try {
      const list = await waitForHandle(() => handle);

      list.scrollBy(-3);
      await flush();

      expect(scrollAwayCalls).toBe(1);
    } finally {
      harness.unmount();
    }
  });
});

test.each([false, true])(
  "main stream commits only to the visible chat (agent view %s)",
  async (agentView) => {
    const prior = chatStore.getEntries();
    const history = entries(3);
    const update = (i: number) =>
      chatStore.setEntries([
        ...history,
        { id: "tail", type: "assistant_text", text: String(i), streaming: true },
      ]);
    update(0);
    let commits = 0;
    let historicalRows = 0;
    let tails = 0;
    const h = mount(
      <React.Profiler
        id="chat"
        onRender={() => {
          commits++;
        }}
      >
        <ChatMessageList
          agentEntries={agentView ? entries(2) : undefined}
          columns={80}
          cursorIndex={null}
          renderEntry={(entry) => {
            if (entry.id === "tail") tails++;
            else historicalRows++;
            return <Text>{entry.type === "assistant_text" ? entry.text : entry.type}</Text>;
          }}
        />
      </React.Profiler>,
    );
    try {
      await flush();
      await flush();
      expect(commits).toBeGreaterThan(0);
      const before = { commits, historicalRows, tails };
      for (let i = 1; i <= 12; i++) {
        update(i);
        await flush();
      }
      expect(historicalRows).toBe(before.historicalRows);
      expect(tails - before.tails).toBe(agentView ? 0 : 12);
      if (agentView) expect(commits).toBe(before.commits);
    } finally {
      h.unmount();
      chatStore.setEntries(prior);
    }
  },
);
