import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { environmentIdentity } from "../environment-identity.js";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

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
  // A Hub that has started gave its workspace a lasting name. Before that, a Session
  // carries the older digest, which the Hub migrates as it starts.
  const named = join(dataDir, "hub", "workspaces", `${sha256(path)}.json`);
  const mainRootId = existsSync(named)
    ? (JSON.parse(readFileSync(named, "utf8")) as { id: string }).id
    : sha256(JSON.stringify([path, String(dev), String(ino)]));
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
