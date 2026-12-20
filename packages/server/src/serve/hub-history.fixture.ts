import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { environmentIdentity } from "../environment-identity.js";

// Tests supply the exact records they created and the fixture's actual mount.
export async function registerHubFixtures(
  dataDir: string,
  root: string,
  cwd: string,
  ids: string[],
) {
  const projectId = await environmentIdentity(dataDir);
  const path = realpathSync(cwd);
  const { dev, ino } = statSync(path, { bigint: true });
  const mainRootId = createHash("sha256")
    .update(JSON.stringify([path, String(dev), String(ino)]))
    .digest("hex");
  const directory = new SessionV2Directory(join(dataDir, "session-v2"), root);
  const manager = new SessionManager(root);
  try {
    for (const sessionId of ids) {
      const state = manager.readSessionState(sessionId);
      if (!state) throw Error("Missing fixture state");
      manager.saveStateOrUpdateFields(state, {
        project: { projectId, mainRootId },
        sessionV2CreatedAt: state.startedAt,
      });
      if (!directory.register({ sessionId, projectId, createdAt: state.startedAt }))
        throw Error("Fixture registration failed");
    }
  } finally {
    directory.close();
  }
}
