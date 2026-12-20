import { SessionV2Directory, type DirectoryCommand } from "@cjhyy/code-shell-host/session-v2";
import { serveStorageReader } from "@cjhyy/code-shell-core/internal/storage";
import { sessionIndexReads } from "@cjhyy/code-shell-server/storage";
import { taskReads } from "../task-inbox/task-reads.js";

// The Host's storage read thread: no SQL runs on the Host scheduling thread.
let directory: SessionV2Directory | undefined;
await serveStorageReader({
  ...sessionIndexReads,
  ...taskReads,
  "session-v2/committedPage"({ sessionsRoot, config }, command) {
    const { historyDirectory, unassignedRoot } = config as {
      historyDirectory: string;
      unassignedRoot: string;
    };
    try {
      directory ??= new SessionV2Directory(
        historyDirectory,
        sessionsRoot,
        unassignedRoot,
        Date.now,
        { readOnly: true },
      );
      return command === null
        ? directory.hostId
        : directory.directory.readPage(command as DirectoryCommand);
    } catch {
      // First open, a busy snapshot, or a missing projection requires the writer.
      directory?.close();
      directory = undefined;
      return null;
    }
  },
});
