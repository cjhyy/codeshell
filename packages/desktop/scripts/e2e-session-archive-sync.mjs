import assert from "node:assert/strict";
import { startSessionReader } from "./workbench-session-fixture.mjs";
import { registerFixtureSessions } from "./workbench-directory-fixture.mjs";
/* global window */
// Production Host and two workbench windows, followed by a fresh application using the same HOME.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expandSidebar,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";

const isolated = await makeIsolatedElectronHome("codeshell-archive-sync-");
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rowId = "sidebar-archive-fixture";
let app;
try {
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  await registerFixtureSessions(isolated.codeShellHome, [
    { id: rowId, title: "Archive verification", archived: true },
  ]);
  const confined = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: "http://127.0.0.1:9",
  });
  const launch = async () => {
    app = await launchCodeShellElectron({
      appDir,
      ...isolated,
      env: confined.env,
      mainEntry: confined.mainEntry,
    });
    return findCodeShellWindow(app);
  };
  const waitForMarker = async (page, archived) => {
    await expandSidebar(page);
    await page.getByText("新对话", { exact: true }).first().waitFor();
    await page
      .getByText("Archive verification", { exact: true })
      .first()
      .waitFor({ state: archived ? "hidden" : "visible" });
  };
  // Observe the sidebar on its own connection. Use only the separate
  // reader for direct list requests, so the workbench keeps its subscription.
  const archivedReader = async (page) => {
    const { hostId } = await startSessionReader(page);
    const archived = await page.evaluate(
      async ({ hostId, rowId }) => {
        const result = await window.readSession("session-v2/sessions/list", {
          hostId,
          projectId: window.codeshell.sessionV3.unassignedProject,
          includeArchived: true,
          limit: 64,
        });
        return result.sessions.find((row) => row.sessionId === rowId)?.archivedAt;
      },
      { hostId, rowId },
    );
    assert.equal(typeof archived, "number");
    return hostId;
  };
  const first = await launch();
  await waitForMarker(first, true);
  const opening = app.waitForEvent("window");
  await first.evaluate(() => window.codeshell.newWindow());
  const second = await opening;
  await second.locator("#root").waitFor();
  await waitForMarker(second, true);
  const hostId = await archivedReader(first);
  const archive = (archived) =>
    first.evaluate((key) => window.readSession("session-v2/sessions/updateMeta", key), {
      hostId,
      sessionId: rowId,
      archived,
      operationId: archived ? "archive" : "restore",
    });
  await second.bringToFront();
  await archive(false);
  await waitForMarker(second, false);
  await archive(true);
  await waitForMarker(second, true);
  await app.close();
  app = undefined;
  const cold = await launch();
  await waitForMarker(cold, true);
  await archivedReader(cold);
  console.log("PASS two-window archive, restore and cold v3 directory");
} finally {
  try {
    await app?.close();
  } finally {
    await isolated.cleanup();
  }
}
