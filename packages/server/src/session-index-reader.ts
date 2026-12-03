import { serveStorageReader } from "@cjhyy/code-shell-core/internal/storage";
import { sessionIndexReads } from "./session-index-reads.js";

await serveStorageReader(sessionIndexReads);
