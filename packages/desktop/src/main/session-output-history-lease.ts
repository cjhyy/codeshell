import { randomUUID } from "node:crypto";
import { OutputHistoryFence } from "../shared/output-history-fence.js";

// Synchronous projection for native callers preparing work before it reaches Host.
const native = new OutputHistoryFence();
export const captureOutputHistoryWrite = (id: string) => native.capture(id);
export const outputHistoryRecoveryRevision = (id: string) => native.revision(id);
export const assertOutputHistoryWriteAvailable = (id: string, revision?: number) =>
  native.assertAvailable(id, revision);

export function acquireOutputHistoryRecovery(sessionId: string): () => void {
  const token = randomUUID();
  native.hold(sessionId, token);
  return () => native.release(sessionId, token);
}

export async function acquireHostedOutputHistoryRecovery(
  sessionId: string,
  confirm: (sessionId: string, token: string) => Promise<() => void>,
): Promise<() => void> {
  const token = randomUUID();
  native.hold(sessionId, token);
  try {
    const releaseHost = await confirm(sessionId, token);
    return () => {
      releaseHost();
      native.release(sessionId, token);
    };
  } catch (error) {
    native.release(sessionId, token);
    throw error;
  }
}
