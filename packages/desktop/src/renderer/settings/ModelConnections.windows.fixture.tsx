// Separate documents, independent event delivery, one physical settings file.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../test-utils/renderHook";
import { readSettings, writeSettings } from "../../main/settings-service";
import { broadcastSettingsChange } from "../../main/settings-notices";
import { forwardAgentSideEffectEvent } from "../../preload/agent-side-effect-events";
import { SETTINGS_CONFLICT } from "../../shared/settings-edits";

ensureMiniDom();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => "zh", setItem() {} },
});
const { useModelConnections } = await import("./useModelConnections");
const { DialogProvider } = await import("../ui/DialogProvider");
const { ToastProvider } = await import("../ui/ToastProvider");
const cwd = mkdtempSync(join(tmpdir(), "settings-documents-"));
const catalog = ["a", "b"].map((id) => ({
  id,
  tag: "text",
  provider: id,
  displayName: id,
  protocol: "openai",
  needsKey: true,
  modelPresets: [{ value: "example" }],
}));
const read = () => readSettings("project", cwd);
let conflict = false;
Object.defineProperty(window, "codeshell", {
  configurable: true,
  value: {
    getSettings: read,
    getModelCatalog: async () => catalog,
    async updateSettings(_scope: string, patch: Record<string, unknown>) {
      try {
        await writeSettings("project", JSON.parse(JSON.stringify(patch)), cwd);
      } catch (error) {
        conflict = error instanceof Error && error.message === SETTINGS_CONFLICT;
        throw error;
      }
    },
  },
});
type Panel = ReturnType<typeof useModelConnections>;
const views: Panel[] = [];
function Probe({ index }: { index: number }) {
  views[index] = useModelConnections("user", undefined, "text");
  return null;
}
const roots = [0, 1].map(() => createRoot(document.createElement("div")));
const delivered: number[] = [];
const pending: Promise<void>[] = [];
const windows = [0, 1].map((index) => ({
  isDestroyed: () => false,
  webContents: {
    isDestroyed: () => false,
    send(channel: string, frame: string) {
      assert.equal(channel, "agent:msg");
      const message = JSON.parse(frame);
      assert.deepEqual(message.params, {});
      forwardAgentSideEffectEvent(message.method, () => {
        delivered.push(index);
        pending.push(views[index]!.load());
      });
    },
  },
}));
try {
  await act(async () => {
    roots.forEach((root, index) =>
      root.render(
        <DialogProvider>
          <ToastProvider>
            <Probe index={index} />
          </ToastProvider>
        </DialogProvider>,
      ),
    );
  });
  await act(async () => {
    await Promise.all(views.map((panel) => panel.load()));
  });
  for (const index of [0, 1]) {
    const panel = views[index]!;
    // B has not received any event from A.
    assert.equal(panel.instances.length, 0);
    await act(async () => {
      await panel.addFromTemplate(panel.catalog[index]!);
    });
    const instance = views[index]!.instances.find((row) => row.catalogId === catalog[index]!.id)!;
    await act(async () => {
      views[index]!.setConnectionKey(instance, "synthetic-" + index);
    });
    await act(async () => {
      await views[index]!.saveInstance(instance.id);
    });
  }
  const disk = await read();
  assert.equal((disk?.modelConnections as unknown[]).length, 2);
  assert.equal((disk?.credentials as unknown[]).length, 2);
  const item = views[0]!.instances[0]!;
  await act(async () => views[0]!.patch(item.id, { model: "uncommitted" }));
  await act(async () => views[1]!.patch(item.id, { model: "newer" }));
  await act(async () => {
    await views[1]!.saveInstance(item.id);
  });
  await act(async () => {
    broadcastSettingsChange(windows);
    await Promise.all(pending);
  });
  assert.deepEqual(delivered, [0, 1]);
  assert.equal(views[0]!.instances.length, 2);
  assert.equal(views[0]!.instances[0]!.model, "uncommitted");
  await act(async () => {
    await views[0]!.saveInstance(item.id);
  });
  assert.ok(conflict);
  assert.equal(views[0]!.instances[0]!.model, "uncommitted");
  assert.equal(((await read())!.modelConnections as { model: string }[])[0]!.model, "newer");
} finally {
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  rmSync(cwd, { recursive: true, force: true });
}
