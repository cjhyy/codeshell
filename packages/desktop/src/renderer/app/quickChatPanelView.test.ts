import { expect, test } from "bun:test";
import { panelHost } from "../test-utils/quickChatHost.fixture";
import { openPanelQuickChat, quickChatBusy, quickChatRunId } from "./quickChatPanelView";

const parent = { projectId: "p", sessionId: "main" };
const child = "qchat-host-1";
const setup = (enabled = true) => panelHost(parent, { enabled });

test("the panel keeps the selected parent and the Host's child identity", async () => {
  const { client, sent } = await setup();
  try {
    const panel = await openPanelQuickChat(client, parent, () => true);
    if (panel?.kind !== "open") throw Error("missing panel");
    expect(panel.sessionId).toBe(child);
    expect(panel.view.state.session?.sessionId).toBe(child);
    expect(client.selectedSessionId).toBe(parent.sessionId);
    expect(quickChatBusy(panel.view)).toBe(false);
    await panel.handle.submit({ operationId: "op", inputId: "id", text: "hello" });
    expect(quickChatBusy(panel.view)).toBe(true);
    expect(quickChatRunId(panel.view)).toBe("physical");
    await panel.handle.close();
    expect(sent.filter((s) => s.name === "closeQuickChat")).toHaveLength(1);
    expect(client.selectedSessionId).toBe(parent.sessionId);
  } finally {
    client.dispose();
  }
});

test("a tab closed during creation releases the late view without opening its history", async () => {
  const { client, sent } = await setup();
  try {
    let live = true;
    const opening = openPanelQuickChat(client, parent, () => live);
    live = false;
    expect(await opening).toBeUndefined();
    expect(sent.filter((s) => s.name === "open").map((s) => s.input.sessionId)).toEqual(["main"]);
    expect(sent.at(-1)?.name).toBe("closeQuickChat");
  } finally {
    client.dispose();
  }
});

test("closing during the first history page releases only that tab's handle", async () => {
  let live = true;
  const { client, calls } = await panelHost(parent, {
    beforeHistory: () => {
      live = false;
    },
  });
  try {
    expect(await openPanelQuickChat(client, parent, () => live)).toBeUndefined();
    expect(calls("open").map((input) => input.sessionId)).toEqual(["main", child]);
    expect(calls("closeQuickChat")).toHaveLength(1);
    expect(client.selectedSessionId).toBe(parent.sessionId);
  } finally {
    client.dispose();
  }
});

test("a late receipt for an already completed turn cannot make the panel busy or stoppable", async () => {
  const { client } = await panelHost(parent, { completedBeforeReceipt: true });
  try {
    const panel = await openPanelQuickChat(client, parent, () => true);
    if (panel?.kind !== "open") throw Error("missing panel");
    expect(panel.view.state.turns.at(-1)?.status).toBe("completed");
    const { receipt } = await panel.handle.submit({
      operationId: "op",
      inputId: "id",
      text: "fast",
    });
    expect(receipt).toMatchObject({ status: "accepted", turnId: "physical" });
    expect(quickChatBusy(panel.view)).toBe(false);
    expect(quickChatRunId(panel.view)).toBeUndefined();
    await panel.handle.close();
  } finally {
    client.dispose();
  }
});

test("unsupported never opens a blank child or switches the parent", async () => {
  const { client, sent } = await setup(false);
  try {
    expect(await openPanelQuickChat(client, parent, () => true)).toEqual({
      kind: "unsupported",
      operation: "quickChat",
    });
    expect(sent.filter((s) => s.name === "openQuickChat")).toHaveLength(0);
    expect(client.selectedSessionId).toBe(parent.sessionId);
  } finally {
    client.dispose();
  }
});
