import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { withUsageOwner } from "../cost-ledger/context.js";
import { UsageLedger } from "../cost-ledger/store.js";
import { resolveLLMConfigForTag } from "./resolve-llm-config.js";
import { auxCachedRequest } from "../llm/aux-prompt-cache.js";
import { createLLMClient } from "../llm/client-factory.js";
import { isTruncatedStop } from "../llm/stop-reason.js";
import { withModelTraceContext } from "../model-traces/context.js";
import { SessionManager } from "../session/session-manager.js";
import { sessionsRoot } from "../session/session-paths.js";
import { SettingsManager } from "../settings/manager.js";
import type { ToolContext } from "../tool-system/context.js";
import { ToolRegistry } from "../tool-system/registry.js";
import type { TranscriptEvent } from "../types.js";
import { runDreamConsolidation } from "../services/dream-consolidation.js";
import { planMemoryClosure, withMemoryClosureLease } from "../services/memory-closure.js";
import {
  MemoryOrchestrator,
  runDueDream,
  type MemoryOrchestratorOptions,
} from "../services/memory-orchestrator.js";

type Settings = ReturnType<SettingsManager["get"]>;
export interface DetachedMemorySnapshot {
  sessionId: string;
  runId: string;
  cwd: string;
  events: readonly TranscriptEvent[];
  provider?: "native";
  nativeConnection?: string;
  assertCurrent(): void;
}
interface DetachedMemoryOptions {
  log: (
    source: "external-runtime" | "desktop-host",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
  storageDir?: string;
  recoverLegacyOwner?: boolean;
  onAttempt?(): void;
  readSettings?: (cwd: string) => Settings;
  createClient?: typeof createLLMClient;
}
type ExternalMemoryCachePlan = NonNullable<
  Parameters<MemoryOrchestratorOptions["callLLM"]>[2]
>["cache"];
/** External-runtime memory calls are cached apart from core's own memory calls. */
export const EXTERNAL_MEMORY_CACHE_PURPOSE_PREFIX = "external-runtime-";
function memorySettingsFingerprint(settings: Settings): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        memories: settings.memories,
        defaults: { text: settings.defaults?.text, auxText: settings.defaults?.auxText },
        connections: settings.modelConnections,
        credentials: settings.credentials,
      }),
    )
    .digest("hex");
}

/** Unlike the bootstrap resolver, an explicit override must never pick another account. */
function resolveMemoryModel(
  settings: Settings,
  nativeConnection?: string,
):
  | { kind: "none" }
  | { kind: "api"; config: NonNullable<ReturnType<typeof resolveLLMConfigForTag>> } {
  const key = settings.memories?.extractionModel || settings.defaults?.auxText || nativeConnection;
  if (!key) return { kind: "none" };
  const connections = settings.modelConnections?.filter((entry) => entry.id === key) ?? [];
  const config = resolveLLMConfigForTag(
    { ...settings, modelConnections: connections, defaults: { ...settings.defaults, text: key } },
    "text",
    key,
  );
  if (!config) throw new Error(`Memory model connection is unavailable: ${key}`);
  return { kind: "api", config };
}

export function resolveExternalMemoryModel(settings: Settings) {
  return resolveMemoryModel(settings);
}

/** Execute the frozen retained messages without opening a session or instantiating an Engine. */
export async function runDetachedMemoryClosure(
  snapshot: DetachedMemorySnapshot,
  signal: AbortSignal,
  options: DetachedMemoryOptions,
): Promise<boolean> {
  const storage = options.storageDir ?? sessionsRoot();
  let attempted = false;
  await withMemoryClosureLease(storage, snapshot.sessionId, async (assertOwned) => {
    const readSettings =
      options.readSettings ?? ((cwd: string) => new SettingsManager(cwd, "full").get());
    const settings = readSettings(snapshot.cwd);
    const sessions = new SessionManager(storage);
    const source = snapshot.provider === "native" ? "desktop-host" : "external-runtime";
    let accountingId: string | null = null;
    const fingerprint = memorySettingsFingerprint(settings);
    const assertCurrent = () => {
      assertOwned();
      signal.throwIfAborted();
      snapshot.assertCurrent();
      if (
        accountingId &&
        sessions.readSessionState(snapshot.sessionId)?.costState?.accountingSessionId !==
          accountingId
      )
        throw new Error("Session accounting identity changed");
      if (memorySettingsFingerprint(readSettings(snapshot.cwd)) !== fingerprint)
        throw new Error("Memory model settings changed");
    };
    assertCurrent();
    if (settings.memories?.autoExtract === false) return;
    const selected = resolveMemoryModel(settings, snapshot.nativeConnection);
    if (selected.kind === "none") {
      // Only a model the user picked reads an external session for memories;
      // the session's own model is never borrowed for it. The cursor stays
      // put, so the stretch is read once a model is selected.
      options.log(source, "memory.closure", {
        sessionId: snapshot.sessionId,
        skipped: "no-model",
      });
      return;
    }
    const ledger = new UsageLedger({ sessionsRoot: storage });
    const state = sessions.readSessionState(snapshot.sessionId);
    if (!state) throw new Error("Memory session is unavailable");
    const plan = planMemoryClosure(snapshot.events, state.memoryCursor);
    const window = plan.window;
    if (!plan.run) {
      options.log(source, "memory.closure", {
        sessionId: snapshot.sessionId,
        skipped: plan.reason,
        freshCount: plan.window.fresh.length,
        humanCount: plan.window.humanCount,
      });
      return;
    }
    if (state.costState === undefined && options.recoverLegacyOwner) {
      if ((state.tokenUsage?.totalTokens ?? 0) > 0)
        ledger.noteHistoricalGap(snapshot.sessionId, storage);
      sessions.initializeUsageReference(
        snapshot.sessionId,
        ledger.sessionReference(snapshot.sessionId, storage),
        assertCurrent,
      );
    }
    const owner = sessions.readSessionState(snapshot.sessionId)?.costState;
    if (
      typeof owner?.accountingSessionId !== "string" ||
      !ledger.adoptSession(snapshot.sessionId, owner, storage)
    )
      throw new Error("Memory accounting owner is unavailable");
    accountingId = owner.accountingSessionId;
    assertCurrent();
    const transcript = plan.transcript;
    attempted = true;
    options.onAttempt?.();
    const client = await (options.createClient ?? createLLMClient)(selected.config, {
      retryMaxAttempts: 1,
      timeout: 60_000,
    });
    assertCurrent();
    const callLLM = async (
      systemPrompt: string,
      userMessage: string,
      options?: { maxTokens: number; cache?: ExternalMemoryCachePlan },
    ) => {
      assertCurrent();
      const response = await client.createMessage({
        systemPrompt,
        // Native recovery shares the foreground memory prefix. External sessions retain their own prefix.
        ...auxCachedRequest({
          client,
          sessionId: snapshot.sessionId,
          prompt: userMessage,
          plan: options?.cache && {
            ...options.cache,
            purpose:
              snapshot.provider === "native"
                ? options.cache.purpose
                : `${EXTERNAL_MEMORY_CACHE_PURPOSE_PREFIX}${options.cache.purpose}`,
          },
        }),
        tools: [],
        maxTokens: options?.maxTokens ?? 1024,
        signal,
        billingEnabled: true,
        requestVisible: false,
        usagePurpose: "aux_summary",
        reasoning: { mode: "off" },
      });
      assertCurrent();
      if (isTruncatedStop(response.stopReason))
        throw new Error("Memory response exceeded its output token budget");
      return response.text;
    };
    const accounted = <T>(operation: () => Promise<T>) =>
      withModelTraceContext(
        {
          storageDir: join(storage, ".model-traces"),
          sessionId: snapshot.sessionId,
          runId: snapshot.runId,
          parentSessionId: undefined,
          workspacePath: snapshot.cwd,
          source: "desktop-memory",
          purpose: "aux_summary",
          ephemeral: false,
        },
        () =>
          withUsageOwner(
            ledger.owner(snapshot.sessionId, snapshot.runId, [], "aux_summary", storage),
            operation,
          ),
      );
    const result = await accounted(() =>
      new MemoryOrchestrator({
        projectDir: snapshot.cwd,
        baseDir: dirname(storage),
        autoExtract: settings.memories?.autoExtract,
        maxCount: settings.memories?.maxCount,
        assertCurrent,
        callLLM,
      }).run(transcript, snapshot.sessionId),
    );
    // A failed extraction keeps the cursor, so the next closure reads the same stretch.
    if (result.completed && window.through) {
      assertCurrent();
      sessions.commitMemoryCursor(
        snapshot.sessionId,
        state.memoryCursor,
        { v: 1, ...window.through, closedAt: Date.now() },
        assertCurrent,
      );
    }
    options.log(source, "memory.closure", {
      sessionId: snapshot.sessionId,
      anchor: window.anchor,
      freshCount: window.fresh.length,
      humanCount: window.humanCount,
      extracted: result.extracted,
      changed: result.changed,
      completed: result.completed,
    });
    // The transcript is settled, so an interrupted consolidation never causes a
    // second extraction. It works on the memory store, not on this session: a
    // moved cursor is fine, lost ownership or changed model settings are not.
    if (!result.completed) return;
    const consolidated = await accounted(() =>
      runDueDream({
        projectDir: snapshot.cwd,
        baseDir: dirname(storage),
        sessionId: snapshot.sessionId,
        assertCurrent: () => {
          assertOwned();
          signal.throwIfAborted();
          if (memorySettingsFingerprint(readSettings(snapshot.cwd)) !== fingerprint)
            throw new Error("Memory model settings changed");
        },
        runDream: async ({ projectDir, baseDir }) => {
          const toolRegistry = new ToolRegistry({
            builtinTools: ["MemoryList", "MemoryRead", "MemorySave", "MemoryDelete"],
          });
          const { ran } = await runDreamConsolidation({
            signal,
            llmClient: client,
            toolRegistry,
            toolContext: {
              cwd: snapshot.cwd,
              memoryBaseDir: baseDir,
              llmConfig: selected.config,
              toolRegistry,
              signal,
            } as ToolContext,
            projectDir,
            baseDir,
            sessionId: snapshot.sessionId,
          });
          return ran;
        },
      }),
    );
    if (consolidated) options.log(source, "memory.consolidated", { sessionId: snapshot.sessionId });
  });
  return attempted;
}
