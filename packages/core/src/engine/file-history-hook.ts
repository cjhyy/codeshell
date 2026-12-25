import type { HookRegistry } from "../hooks/registry.js";
import type { HookHandler } from "../hooks/registry.js";
import { FileHistory, type CreatedMarker } from "../session/file-history.js";
import { followFileLink } from "../utils/user-file.js";
import type { RunScopedDisposer } from "./run-types.js";
import type { CapabilityFileHistoryContribution } from "../capabilities/index.js";
import { resolve } from "node:path";
import { TurnDiffTracker } from "../session/turn-diff.js";
import {
  consistentSource,
  turnSourceReader,
  type TurnDiffObservation,
} from "./turn-diff-source.js";
import type { TurnDiffSnapshot } from "../types.js";

export interface RegisterFileHistoryHookOptions {
  hooks: Pick<HookRegistry, "register" | "unregister">;
  sessionDir: string;
  cwd: string;
  getTurnSeq: () => number | undefined;
  contributions?: readonly CapabilityFileHistoryContribution[];
  /** Ephemeral runs still publish file evidence without creating persistent history. */
  ephemeral?: boolean;
  /** Final execution observation, after formatter/file_changed hooks have settled. */
  observeCompletion?: (
    observer: (toolCallId: string, isError: boolean) => void | Promise<void>,
  ) => () => void;
  turnDiff?: TurnDiffObservation & {
    turnId: string;
    onUpdate(snapshot: TurnDiffSnapshot): void | Promise<void>;
  };
}

export function registerFileHistoryHook(
  options: RegisterFileHistoryHookOptions,
): RunScopedDisposer & { publishInitial(): Promise<void> } {
  const history = options.ephemeral ? undefined : FileHistory.loadFromDir(options.sessionDir);
  const diff = options.turnDiff
    ? new TurnDiffTracker({
        turnId: options.turnDiff.turnId,
        cwd: options.cwd,
        ...(options.ephemeral ? {} : { sessionDir: options.sessionDir }),
      })
    : undefined;
  const observe = options.turnDiff && turnSourceReader(options.turnDiff, options.cwd);
  const starts = new Map<string, TurnDiffSnapshot["captureSource"]>();
  // Injected continuations keep the original baseline across runs. Never
  // resample an old snapshot, even if its source was not recorded.
  let previous = diff?.current();
  let publishing = Promise.resolve();
  // Per running call: the files it is about to create, and those undo will miss.
  const calls = new Map<string, { created: CreatedMarker[]; missed: string[] }>();
  const describeMiss = (path: string, error: unknown) =>
    `  ${path} (${error instanceof Error ? error.message : String(error)})`;
  const startHandler: HookHandler = async (context) => {
    const toolName = context.data?.toolName as string;
    const args = context.data?.args as Record<string, unknown> | undefined;
    const toolCallId = context.data?.toolCallId;
    const turnSeq = options.getTurnSeq();
    const contribution = options.contributions?.find((item) => item.toolName === toolName);
    const directPath =
      (toolName === "Write" || toolName === "Edit") && typeof args?.file_path === "string"
        ? resolve(options.cwd, args.file_path)
        : undefined;
    if (args && typeof toolCallId === "string") {
      const targets = directPath
        ? [directPath]
        : ((contribution?.resolveDiffTargets ?? contribution?.resolveTargets)?.(
            args,
            options.cwd,
          ) ?? []);
      if (targets.length) {
        if (observe) starts.set(toolCallId, await observe(targets, false));
        diff?.begin(toolCallId, targets);
      }
    }
    if (!history || !args) return {};
    const created: CreatedMarker[] = [];
    const missed: string[] = [];
    const changing = directPath
      ? [followFileLink(directPath)]
      : (contribution?.resolveTargets(args, options.cwd) ?? []);
    for (const path of changing) {
      try {
        const marker = history.prepareChange(path, turnSeq);
        if (marker) created.push(marker);
      } catch (error) {
        missed.push(describeMiss(path, error));
      }
    }
    if (typeof toolCallId === "string" && (created.length || missed.length))
      calls.set(toolCallId, { created, missed });
    return {};
  };
  const endHandler: HookHandler = async (context) => {
    const toolCallId = context.data?.toolCallId;
    if (typeof toolCallId !== "string") return {};
    const call = calls.get(toolCallId);
    if (call?.created.length && context.data?.isError !== true) {
      try {
        history?.commitCreated(call.created);
      } catch (error) {
        call.missed.push(...call.created.map((marker) => describeMiss(marker.filePath, error)));
      }
    }
    if (!options.observeCompletion) await publishDiff(toolCallId, context.data?.isError === true);
    return {};
  };
  // The executor adds this to the result of a call that succeeded.
  const noticeHandler: HookHandler = async (context) => {
    const toolCallId = context.data?.toolCallId as string;
    const missed = calls.get(toolCallId)?.missed ?? [];
    calls.delete(toolCallId);
    if (missed.length === 0) return {};
    return {
      additionalContext:
        "The change to these files could not be recorded, so it cannot be undone:\n" +
        missed.join("\n"),
    };
  };
  const publishDiff = async (toolCallId: string, isError: boolean) => {
    const completed = diff?.end(toolCallId, !isError);
    const snapshot = diff?.refresh() ?? completed;
    const before = starts.get(toolCallId);
    starts.delete(toolCallId);
    if (!snapshot) return;
    // Observe only changed receipts, never token deltas or initial replay.
    // Keep receipt order even when multiple tools finish concurrently.
    const sample = observe?.(snapshot.trackedPaths, true);
    const publish = publishing.then(async () => {
      if (sample) {
        const first = previous ? previous.captureSource : before;
        snapshot.captureSource = consistentSource(first, before ?? first, await sample);
        diff?.confirmSource(snapshot);
      }
      previous = snapshot;
      await options.turnDiff?.onUpdate(snapshot);
    });
    publishing = publish.catch(() => {});
    await publish;
  };
  const removeObserver = options.observeCompletion?.(publishDiff);
  const removeStart = options.hooks.register(
    "on_tool_start",
    startHandler,
    100,
    "file_history_backup",
  );
  const removeEnd = options.hooks.register("on_tool_end", endHandler, 100, "file_history_backup");
  const removeNotice = options.hooks.register(
    "post_tool_use",
    noticeHandler,
    100,
    "file_history_backup",
  );

  let disposed = false;
  return {
    async publishInitial() {
      if (previous) await options.turnDiff?.onUpdate(previous);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      calls.clear();
      starts.clear();
      removeObserver?.();
      void removeNotice();
      void removeEnd();
      void removeStart();
    },
  };
}
