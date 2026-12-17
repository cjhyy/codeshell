import { createSessionHistoryWorker } from "@cjhyy/code-shell-host/session-v2";
import { serveSessionIndexWorker } from "./session-index-host.js";

await serveSessionIndexWorker({ createHistory: createSessionHistoryWorker });
