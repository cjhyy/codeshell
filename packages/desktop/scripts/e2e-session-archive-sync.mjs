/* global window */
// Production Host and two workbench windows, followed by a fresh application using the same HOME.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";

const isolated = await makeIsolatedElectronHome("codeshell-archive-sync-");
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const projectKey = "__no_repo__";
const rowId = "sidebar-archive-fixture";
let app;
try {
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  const manager = new SessionManager(join(isolated.codeShellHome, "sessions"));
  const { state } = manager.create(isolated.home, "fixture", "fixture");
  const engineId = state.sessionId;
  manager.setSessionArchived(engineId, Date.now());
  const directory = join(isolated.codeShellHome, "desktop");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "session-catalog.json"),
    JSON.stringify({
      version: 1,
      revision: 1,
      deletedSessionIds: {},
      indices: {
        [projectKey]: {
          activeSessionId: rowId,
          sessions: [
            {
              id: rowId,
              engineSessionId: engineId,
              title: "Archive verification",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        },
      },
    }),
    { mode: 0o600 },
  );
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
    await page.waitForFunction(
      async ({ projectKey, rowId, archived }) => {
        const catalog = await window.codeshell.sessionCatalog.load();
        const index = catalog.indices[projectKey];
        const row = index?.sessions.find((r) => r.id === rowId);
        return row && !!row.archived === archived && index.activeSessionId !== rowId;
      },
      { projectKey, rowId, archived },
      { timeout: 20000 },
    );
  };
  const first = await launch();
  await waitForMarker(first, true);
  const opening = app.waitForEvent("window");
  await first.evaluate(() => window.codeshell.newWindow());
  const second = await opening;
  await second.locator("#root").waitFor();
  await second.evaluate(
    ({ projectKey, rowId }) => {
      window.archiveChanges = [];
      window.codeshell.sessionCatalog.onChanged((snapshot) => {
        const row = snapshot.indices[projectKey]?.sessions.find((r) => r.id === rowId);
        if (row) window.archiveChanges.push(!!row.archived);
      });
    },
    { projectKey, rowId },
  );
  await first.evaluate((id) => window.codeshell.setSessionArchived(id, false), engineId);
  await second.waitForFunction(() => window.archiveChanges.includes(false));
  await waitForMarker(second, false);
  assert.equal(manager.readSessionArchivedAt(engineId), undefined);
  await first.evaluate((id) => window.codeshell.setSessionArchived(id, true), engineId);
  await second.waitForFunction(() => window.archiveChanges.at(-1) === true);
  await waitForMarker(second, true);
  assert.equal(typeof manager.readSessionArchivedAt(engineId), "number");
  await app.close();
  app = undefined;
  // Model a prior process that committed the Core change just before exiting.
  manager.setSessionArchived(engineId, undefined);
  await waitForMarker(await launch(), false);
  console.log(
    "PASS: cold repair, two-window archive and restore notifications, and recovery after a disk-only restore.",
  );
} finally {
  try {
    await app?.close();
  } finally {
    await isolated.cleanup();
  }
}
