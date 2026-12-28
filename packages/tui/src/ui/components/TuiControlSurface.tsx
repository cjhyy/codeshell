import type { LocalSession } from "@cjhyy/code-shell-session-client";
import { memo, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import {
  asyncAgentRegistry,
  recommendedAnswer,
  type OnboardingResult,
} from "@cjhyy/code-shell-core/internal";
import { Box, Text } from "../../render/index.js";
import { CommandInput } from "./CommandInput.js";
import { AskUserPrompt } from "./AskUserPrompt.js";
import {
  answerPendingQuestion,
  type PendingQuestion,
  type QuestionDraft,
} from "../pending-questions.js";
export type { PendingQuestion } from "../pending-questions.js";
import { OnboardingPrompt } from "./OnboardingPrompt.js";
import { ModelSelector, type ModelEntry } from "./ModelSelector.js";
import { ModelManager, type ProviderManagerEntry } from "./ModelManager.js";
import { ProviderModelFlow } from "./ProviderModelFlow.js";
import { SessionPicker, type SessionPickerEntry } from "./SessionPicker.js";
import { getVisibleAgents, MAX_VISIBLE, type DockViewMode } from "./AgentDock.js";
import { chatStore, createEntry } from "../store.js";

export interface ModelManagerState {
  entries: ModelEntry[];
  snapshot: { count: number; fetchedAt: string };
  providers: ProviderManagerEntry[];
}

interface CommandDef {
  name: string;
  description: string;
  usage?: string;
}

interface TuiControlSurfaceProps {
  client: LocalSession;
  cwd: string;
  screen: "prompt" | "transcript";
  cursorIdx: number | null;
  showOnboarding: boolean;
  setShowOnboarding: Dispatch<SetStateAction<boolean>>;
  modelManager: ModelManagerState | null;
  setModelManager: Dispatch<SetStateAction<ModelManagerState | null>>;
  modelEntries: ModelEntry[] | null;
  setModelEntries: Dispatch<SetStateAction<ModelEntry[] | null>>;
  sessionEntries: SessionPickerEntry[] | null;
  setSessionEntries: Dispatch<SetStateAction<SessionPickerEntry[] | null>>;
  wizard: "flow" | null;
  setWizard: Dispatch<SetStateAction<"flow" | null>>;
  pendingQuestion: PendingQuestion | null;
  onQuestionResolved: (question: PendingQuestion) => void;
  onQuestionDeferred: (requestId: string) => void;
  onQuestionDraftChange: (requestId: string, draft: QuestionDraft) => void;
  onQuestionSubmittingChange: (requestId: string, submitting: boolean) => void;
  pendingApproval: boolean;
  sessionId: string | undefined;
  sidRef: MutableRefObject<string | undefined>;
  applyModelConfigureResult: (result: unknown) => string;
  addStatus: (status: string) => void;
  refreshModelManagerState: () => Promise<void>;
  handleSlashCommand: (command: string) => void;
  queuedInputCount: number;
  pausedInputCount: number;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  dictationRevision?: number;
  vimEnabled?: boolean;
  handleSubmit: (input: string, historyId?: string) => void;
  commands: CommandDef[];
  isRunning: boolean;
  dockFocusIdx: number | null;
  setDockFocusIdx: Dispatch<SetStateAction<number | null>>;
  viewMode: DockViewMode;
}

/**
 * Bottom-of-screen modal/input router, kept separate from protocol state.
 * Memoized: App re-renders on every 50 ms stream flush, and every prop here
 * is stable across those flushes (App passes memoized callbacks).
 */
export const TuiControlSurface = memo(function TuiControlSurface(props: TuiControlSurfaceProps) {
  const {
    client,
    cwd,
    screen,
    cursorIdx,
    showOnboarding,
    setShowOnboarding,
    modelManager,
    setModelManager,
    modelEntries,
    setModelEntries,
    sessionEntries,
    setSessionEntries,
    wizard,
    setWizard,
    pendingQuestion,
    onQuestionResolved,
    onQuestionDeferred,
    onQuestionDraftChange,
    onQuestionSubmittingChange,
    pendingApproval,
    sessionId,
    sidRef,
    applyModelConfigureResult,
    addStatus,
    refreshModelManagerState,
    handleSlashCommand,
    queuedInputCount,
    pausedInputCount,
    input,
    setInput,
    dictationRevision,
    vimEnabled,
    handleSubmit,
    commands,
    isRunning,
    dockFocusIdx,
    setDockFocusIdx,
    viewMode,
  } = props;

  if (screen === "transcript") {
    return (
      <Box marginLeft={2}>
        <Text dim>{"Transcript mode · ctrl+o to return · ↑↓ navigate"}</Text>
        {cursorIdx !== null && <Text dim>{` · selected: ${cursorIdx + 1}`}</Text>}
      </Box>
    );
  }

  if (showOnboarding) {
    return (
      <OnboardingPrompt
        existingProviders={(modelManager?.providers ?? []).map((provider) => ({
          key: provider.key,
          label: provider.label ?? provider.key,
          kind: provider.kind as never,
          baseUrl: provider.baseUrl ?? "",
          apiKey: provider.apiKey,
        }))}
        existingModelKeys={(modelManager?.entries ?? []).map((model) => model.key)}
        existingModelIds={(modelManager?.entries ?? []).map((model) => model.model)}
        onComplete={async (result: OnboardingResult) => {
          setShowOnboarding(false);
          setModelManager(null);
          try {
            const response = await client.configure({
              sessionId: sidRef.current ?? sessionId,
              reloadModels: true,
              model: result.key,
            });
            const activeModel = applyModelConfigureResult(response);
            addStatus(`✓ 配置已保存,已切换到: ${result.key} (${activeModel})`);
          } catch (error) {
            addStatus(
              `✓ 配置已保存 (${result.model})。热加载失败,请重启 code-shell: ${(error as Error).message}`,
            );
          }
        }}
        onCancel={() => {
          setShowOnboarding(false);
          setModelManager(null);
          addStatus("已取消配置。");
        }}
      />
    );
  }

  if (modelEntries) {
    return (
      <ModelSelector
        entries={modelEntries}
        onSelect={async (key) => {
          setModelEntries(null);
          try {
            const result = await client.configure({
              sessionId: sidRef.current ?? sessionId,
              model: key,
            });
            const newModel = applyModelConfigureResult(result);
            addStatus(`✓ 切换到: ${key} (${newModel})`);
          } catch (error) {
            addStatus(`切换失败: ${(error as Error).message}`);
          }
        }}
        onCancel={() => setModelEntries(null)}
      />
    );
  }

  if (sessionEntries) {
    return (
      <SessionPicker
        entries={sessionEntries}
        cwd={cwd}
        onSelect={(id) => {
          setSessionEntries(null);
          handleSlashCommand(`/resume ${id}`);
        }}
        onCancel={() => setSessionEntries(null)}
      />
    );
  }

  if (wizard === "flow" && modelManager) {
    return (
      <ProviderModelFlow
        existingProviders={modelManager.providers.map((provider) => ({
          key: provider.key,
          label: provider.label ?? provider.key,
          kind: provider.kind as never,
          baseUrl: provider.baseUrl ?? "",
          apiKey: provider.apiKey,
          protocol: provider.protocol as never,
          modelsPath: provider.modelsPath,
        }))}
        existingModelKeys={modelManager.entries.map((model) => model.key)}
        existingModelIds={modelManager.entries.map((model) => model.model)}
        detectedEnvKeys={[]}
        switchToNewModelOnFinish={false}
        onFinish={async (result) => {
          const failures: string[] = [];
          try {
            if (result.addedProvider) {
              await client.query("provider_add", { provider: result.addedProvider } as never);
            }
          } catch (error) {
            failures.push(`provider ${result.addedProvider?.key}: ${(error as Error).message}`);
          }
          for (const model of result.addedModels) {
            try {
              await client.query("model_add", { model } as never);
            } catch (error) {
              failures.push(`model ${model.key}: ${(error as Error).message}`);
            }
          }
          setWizard(null);
          try {
            await client.configure({ sessionId: sidRef.current ?? sessionId, reloadModels: true });
          } catch {
            // Best effort: the refreshed manager below still reports persisted state.
          }
          await refreshModelManagerState();
          if (failures.length > 0) {
            chatStore.update((previous) => [
              ...previous,
              createEntry({ type: "status", reason: `添加部分失败: ${failures.join("; ")}` }),
            ]);
          }
        }}
        onCancel={() => setWizard(null)}
      />
    );
  }

  if (modelManager) {
    return (
      <ModelManager
        entries={modelManager.entries}
        snapshot={modelManager.snapshot}
        providers={modelManager.providers}
        onSwitch={async (key) => {
          const result = await client.configure({
            sessionId: sidRef.current ?? sessionId,
            model: key,
          });
          applyModelConfigureResult(result);
          setModelManager((previous) =>
            previous
              ? {
                  ...previous,
                  entries: previous.entries.map((model) => ({
                    ...model,
                    active: model.key === key,
                  })),
                }
              : previous,
          );
        }}
        onSync={async () => {
          const core = await import("@cjhyy/code-shell-core");
          const result = await core.syncOpenRouterCatalog();
          const snapshot = core.getOpenRouterSnapshot();
          setModelManager((previous) =>
            previous
              ? { ...previous, snapshot: { count: snapshot.count, fetchedAt: snapshot.fetchedAt } }
              : previous,
          );
          return result;
        }}
        onOpenFlow={() => setWizard("flow")}
        onRefreshProvider={async (key) => {
          try {
            const result = (await client.query("provider_refresh", { key } as never)) as {
              count?: number;
              error?: string;
            };
            await refreshModelManagerState();
            return {
              count: result?.count ?? 0,
              ...(result?.error ? { error: result.error } : {}),
            };
          } catch (error) {
            return { count: 0, error: (error as Error).message };
          }
        }}
        onDeleteProvider={async (key) => {
          try {
            await client.query("provider_delete", { key } as never);
            await refreshModelManagerState();
            return { ok: true };
          } catch (error) {
            return { ok: false, error: (error as Error).message };
          }
        }}
        onDeleteModel={async (key) => {
          await client.query("model_delete", { key } as never);
          await refreshModelManagerState();
        }}
        onClose={() => setModelManager(null)}
      />
    );
  }

  if (pendingQuestion) {
    return (
      <AskUserPrompt
        key={pendingQuestion.requestId}
        question={pendingQuestion.question}
        header={pendingQuestion.header}
        options={pendingQuestion.options}
        multiSelect={pendingQuestion.multiSelect}
        draft={pendingQuestion.draft}
        submitting={pendingQuestion.submitting}
        onSubmittingChange={(submitting) =>
          onQuestionSubmittingChange(pendingQuestion.requestId, submitting)
        }
        onDraftChange={(draft) => onQuestionDraftChange(pendingQuestion.requestId, draft)}
        onDefer={
          pendingQuestion.asynchronous
            ? () => onQuestionDeferred(pendingQuestion.requestId)
            : undefined
        }
        deadline={pendingQuestion.keepWaitable ? pendingQuestion.expiresAt : undefined}
        recommended={recommendedAnswer(pendingQuestion)}
        skippable={pendingQuestion.skippable}
        onKeepWaiting={() => {
          if (!pendingQuestion.sessionId) return Promise.reject(new Error("no session"));
          return client
            .keepWaiting(pendingQuestion.sessionId, pendingQuestion.requestId)
            .catch((error) => {
              addStatus(`Could not keep the question open: ${String(error)}`);
              throw error;
            });
        }}
        onAnswer={(answer) => {
          return answerPendingQuestion(client, pendingQuestion, { approved: true, answer })
            .then(() => onQuestionResolved(pendingQuestion))
            .catch((error) => {
              addStatus(`Could not submit answer: ${String(error)}`);
              throw error;
            });
        }}
        onCancel={() => {
          // A model question declined without a reason is reported as a skip.
          return answerPendingQuestion(
            client,
            pendingQuestion,
            pendingQuestion.skippable
              ? { approved: false }
              : { approved: false, reason: "(user declined to answer)" },
          )
            .then(() => onQuestionResolved(pendingQuestion))
            .catch((error) => {
              addStatus(`Could not dismiss question: ${String(error)}`);
              throw error;
            });
        }}
      />
    );
  }

  if (pendingApproval) return null;

  return (
    <>
      {pausedInputCount > 0 && (
        <Text color="yellow">
          {`已暂停 ${pausedInputCount} 条草稿。/queue resume 继续发送，/queue clear 丢弃`}
        </Text>
      )}
      {queuedInputCount > 0 && (
        <Box marginLeft={2}>
          <Text dim>
            {`⌛ 已缓存 ${queuedInputCount} 条，将在本轮结束后依次发送（/force 立即打断并优先发送）`}
          </Text>
        </Box>
      )}
      <CommandInput
        key={vimEnabled ? "vim:" + (sessionId ?? "") : "plain"}
        running={isRunning}
        value={input}
        onChange={setInput}
        dictationRevision={dictationRevision}
        vimEnabled={vimEnabled}
        onSubmit={handleSubmit}
        commands={commands}
        placeholder={isRunning ? "Interrupt… (Ctrl+C to cancel)" : undefined}
        disabled={dockFocusIdx !== null}
        onArrowOut={(direction) => {
          if (direction !== "down") return;
          const visible = getVisibleAgents(
            asyncAgentRegistry
              .getSnapshot()
              .filter((agent) => sessionId && agent.sessionId === sessionId),
            Date.now(),
          );
          if (visible.length === 0) return;
          if (viewMode.kind === "agent") {
            const index = visible.findIndex((agent) => agent.agentId === viewMode.agentId);
            if (index >= 0 && index < MAX_VISIBLE) {
              setDockFocusIdx(index + 1);
              return;
            }
          }
          setDockFocusIdx(0);
        }}
      />
    </>
  );
});
