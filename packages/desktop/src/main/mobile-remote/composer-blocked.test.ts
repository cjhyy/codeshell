import { expect, test } from "bun:test";
import type { MobileComposerCatalog } from "@cjhyy/code-shell-core";
import { answerComposer } from "./composer.js";
import type { OrchestratorCtx } from "./handle-client-event.js";

async function read(state: { external: boolean; selected?: boolean }) {
  const catalogs: MobileComposerCatalog[] = [];
  const ctx = {
    getBridge: () => ({}),
    remote: {
      hasAuthenticatedViewer: () => true,
      sendToViewer: (_viewer: string, event: { catalog: MobileComposerCatalog }) =>
        catalogs.push(event.catalog),
    },
    externalCommands: {
      isExternal: () => state.external,
      captureSelectedAuthority() {
        if (state.selected === false) throw Error("not selected");
        return { key: "selection", assertCurrent() {} };
      },
      authorizeNative: async () => {
        throw Error("not a native Session");
      },
    },
  } as unknown as OrchestratorCtx;
  await answerComposer(
    ctx,
    {
      type: "composer.read",
      requestId: "read",
      viewerId: "tab",
      deviceId: "phone",
      target: { kind: "work", id: "s" },
    },
    () => false,
  );
  return catalogs[0];
}

test("a phone is told why it cannot change the permission, and only for its own Session", async () => {
  expect(await read({ external: true })).toMatchObject({ approvalBlocked: "desktopOnly" });
  expect(await read({ external: false })).toMatchObject({ approvalBlocked: "busy" });
  expect(await read({ external: true, selected: false })).toEqual({
    target: { kind: "work", id: "s" },
  });
});
