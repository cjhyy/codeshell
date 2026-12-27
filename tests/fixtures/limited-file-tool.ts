/**
 * Runs one file tool, or an undo, in a process that the parent started with a
 * small file-size limit, so a large write fails part-way like on a full disk.
 * The last line of the output is the result.
 */
import { readFileSync } from "node:fs";
import { registerFileHistoryHook } from "../../packages/core/src/engine/file-history-hook.js";
import { HookRegistry } from "../../packages/core/src/hooks/registry.js";
import { FileHistory } from "../../packages/core/src/session/file-history.js";
import { fileTools } from "./file-tools.js";

// Without a listener of our own, the lock library ends the process on this signal.
process.on("SIGXFSZ", () => {});

const [cwd, sessionDir, callFile] = process.argv.slice(2) as [string, string, string];
const { toolName, args } = JSON.parse(readFileSync(callFile, "utf8"));

if (toolName === "undo") {
  const history = FileHistory.loadFromDir(sessionDir);
  console.log(JSON.stringify(history.undoLatestTurn(history.getLatestTurnUndoPlan()!.snapshots)));
} else {
  const hooks = new HookRegistry();
  registerFileHistoryHook({ hooks, cwd, sessionDir, getTurnSeq: () => 1 });
  console.log(JSON.stringify(await fileTools({ cwd }, hooks)(toolName, args)));
}
