import { serveStorageReader } from "@cjhyy/code-shell-core/internal/storage";
import { sessionIndexReads } from "@cjhyy/code-shell-server/storage";
import { taskReads } from "../task-inbox/task-reads.js";

// The Host's storage read thread: no SQL runs on the Host scheduling thread.
await serveStorageReader({ ...sessionIndexReads, ...taskReads });
