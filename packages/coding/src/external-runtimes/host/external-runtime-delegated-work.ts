import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";

export function delegatedWorkGeneration(
  entry: ExternalRuntimeLiveSession | undefined,
  clientMessageId: string,
  runId: string | undefined,
  hasAuthority: (entry: ExternalRuntimeLiveSession) => boolean,
) {
  if (
    !entry?.lifecycle.active ||
    entry.lifecycle.faulted ||
    !entry.recorder.hasOpenRun ||
    !hasAuthority(entry) ||
    entry.recorder.outputClientMessageId !== clientMessageId ||
    !entry.recorder.outputRunId ||
    (runId && runId !== entry.recorder.outputRunId)
  )
    return undefined;
  return { runtimeEpoch: entry.runtimeEpoch, runId: entry.recorder.outputRunId };
}

export async function stopDelegatedWork(
  entry: ExternalRuntimeLiveSession,
  interrupt: () => Promise<unknown>,
): Promise<boolean> {
  if (entry.delegatedStop) return false;
  const barrier = Promise.withResolvers<void>();
  entry.delegatedStop = barrier.promise;
  try {
    await interrupt();
    return true;
  } finally {
    entry.delegatedStop = undefined;
    barrier.resolve();
  }
}
