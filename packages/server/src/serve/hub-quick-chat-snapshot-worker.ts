import { parentPort, workerData } from "node:worker_threads";
import {
  createNativeQuickChatSnapshot,
  type NativeQuickChatSnapshot,
} from "@cjhyy/code-shell-host/session-v2";

if (!parentPort) throw Error("Quick Chat writer requires a private worker");
createNativeQuickChatSnapshot(workerData as NativeQuickChatSnapshot);
parentPort.postMessage("created");
parentPort.close();
