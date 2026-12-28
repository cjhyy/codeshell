import { persistedExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { SessionManager } from "@cjhyy/code-shell-core/extension";
import { CodexRuntime, CodexWriterOccupied } from "../codex/runtime.js";
import type { CodexThreadWriter } from "../codex/thread-writer.js";
import { confirmBinding } from "./external-runtime-binding-commit.js";
import {
  bindingUnavailable,
  resolveRuntimeBinding,
  type BindingSelection,
} from "./external-runtime-binding-identity.js";
import {
  readExternalRuntimeBinding,
  writeExternalRuntimeBinding,
} from "./external-runtime-binding.js";

export interface WriterConflict {
  createdAt: number;
  projectId?: string;
  cwd: string;
  model?: string;
  retry(check: () => void): Promise<boolean>;
  fork(check: () => void): Promise<(child: string) => void>;
}

/** The actual thread, launcher and profile stay in the adapter. No turn, bridge
 * token, tool grants, user input or UI-supplied thread id crosses this operation. */
export function codexWriterConflict(
  id: string,
  target: BindingSelection,
  thread: string,
  launch: { command: string; env?: NodeJS.ProcessEnv },
  writer: () => CodexThreadWriter,
  enabled: () => boolean,
): WriterConflict {
  const source = SessionManager.readSessionState(id);
  if (!source || target.kind !== "codex" || target.runtimeId) throw bindingUnavailable();
  const { startedAt: createdAt, runId } = source;
  const model = persistedExternalRuntimeModelKey(source);
  const assertBinding = () => {
    const current = SessionManager.readSessionState(id);
    if (
      !enabled() ||
      current?.startedAt !== createdAt ||
      current.runId !== runId ||
      persistedExternalRuntimeModelKey(current) !== model ||
      resolveRuntimeBinding(id, target, true, true) !== thread
    )
      throw bindingUnavailable();
  };
  async function open(fork: boolean, check: () => void) {
    const guard = () => {
      check();
      assertBinding();
    };
    guard();
    const runtime = new CodexRuntime({
      businessSessionId: id,
      cwd: target.cwd,
      model: target.model,
      client: launch,
      threadWriter: writer(),
      ...(fork ? { forkRuntimeSessionId: thread } : { resumeRuntimeSessionId: thread }),
    });
    try {
      await runtime.start(guard);
      guard();
      if (!runtime.runtimeSessionId) throw bindingUnavailable();
      return runtime.runtimeSessionId;
    } finally {
      await runtime.close();
    }
  }
  return {
    createdAt,
    projectId: source.project?.projectId,
    cwd: target.cwd,
    model,
    async retry(check) {
      try {
        await open(false, check);
        return true;
      } catch (error) {
        if (error instanceof CodexWriterOccupied) return false;
        throw error;
      }
    },
    async fork(check) {
      const childThread = await open(true, check);
      return (child) => {
        const guard = () => {
          check();
          assertBinding();
        };
        guard();
        const seenRunId = readExternalRuntimeBinding(id)?.seenRunId;
        confirmBinding(
          child,
          { ...target, seenRunId },
          childThread,
          writeExternalRuntimeBinding,
          guard,
        );
      };
    },
  };
}
