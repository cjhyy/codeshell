import { usePhoneLanguage } from "./phone-language";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, useWindowDimensions, View } from "react-native";
import {
  type SubagentStatus,
  type RemoteSubagents,
  type SubagentView,
} from "@codeshell/web/hooks/useRemoteSubagents";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { WorkspaceFilePreview, type FileRequest } from "./WorkspaceFilePreview";
import { WorkItem } from "./WorkItemView";
import { MarkdownBody } from "./MarkdownBody";
import { colors, ui } from "./theme";

import type { PhoneMessageKey } from "./phone-messages";

const agentStatus = {
  active: "running",
  waiting: "agentWaiting",
  completed: "completed",
  failed: "failed",
  cancelled: "toolCancelled",
} as const satisfies Record<SubagentStatus, PhoneMessageKey>;
const notices = {
  pending: "agentPending",
  unsent: "agentUnsent",
  disconnected: "agentDisconnected",
  queued: "agentQueued",
  stopping: "agentStopping",
  stale: "agentStale",
  unknown: "agentUnknown",
} as const satisfies Record<NonNullable<SubagentView["controlStatus"]>, PhoneMessageKey>;

function ChildControls({
  control,
  prompt,
  setPrompt,
  act,
}: {
  control?: SubagentView["control"];
  prompt: string;
  setPrompt(text: string): void;
  act: RemoteSubagents["act"];
}) {
  const { t } = usePhoneLanguage();
  return (
    <View style={{ gap: 8 }}>
      {(control?.canGuide || !!prompt) && (
        <>
          <TextInput
            accessibilityLabel={t("steerAgent")}
            placeholder={t("steerPrompt")}
            value={prompt}
            onChangeText={setPrompt}
            maxLength={8000}
            multiline
            style={ui.input}
          />
          <Pressable
            accessibilityRole="button"
            style={ui.button}
            disabled={!control?.canGuide || !prompt.trim()}
            onPress={() => control?.canGuide && act(control.attempt, "guide", prompt)}
          >
            <Text style={ui.buttonText}>{t("sendSteering")}</Text>
          </Pressable>
        </>
      )}
      {control?.canStop && (
        <Pressable
          accessibilityRole="button"
          style={ui.ghostButton}
          onPress={() => act(control.attempt, "stop")}
        >
          <Text style={ui.ghostText}>{t("stopAgent")}</Text>
        </Pressable>
      )}
    </View>
  );
}

export function SubagentScreen({
  agents,
  view,
  read,
  online,
}: {
  agents: RemoteSubagents;
  view: SubagentView;
  read: RemoteApp["workSessionRead"];
  online: boolean;
}) {
  const { t } = usePhoneLanguage();
  const items = view.catalog;
  const [file, setFile] = useState<FileRequest>();
  const [prompts, setPrompts] = useState(new Map<string, string>());
  const key = JSON.stringify([view.parentSessionId, view.selectedId]);
  const setPrompt = (text: string) =>
    setPrompts((previous) => {
      const next = new Map(previous);
      if (text) next.set(key, text);
      else next.delete(key);
      return next;
    });
  const selected = items.find((item) => item.id === view.selectedId);
  const { width, fontScale } = useWindowDimensions();
  const compact = width / fontScale < 360;
  const title = (
    <Text numberOfLines={2} style={[ui.title, !compact && { flex: 1, minWidth: 0 }]}>
      {selected?.title ?? t("subagent")}
    </Text>
  );
  const offline = view.selectedId ? view.transcriptOffline : view.listOffline;
  const error = offline
    ? t("agentOffline")
    : view.denied
      ? t("agentDenied")
      : view.selectedId
      ? view.transcriptError
      : view.listError;
  return (
    <View style={{ flex: 1, padding: 12, gap: 8 }}>
      <View style={[ui.row, { gap: 8, justifyContent: "space-between", flexWrap: "wrap" }]}>
        <Pressable accessibilityRole="button" onPress={agents.back} style={ui.ghostButton}>
          <Text style={ui.ghostText}>{view.selectedId ? t("backToAgents") : t("backToChat")}</Text>
        </Pressable>
        {!compact && title}
        <Pressable
          disabled={!online}
          accessibilityRole="button"
          onPress={agents.refresh}
          style={ui.ghostButton}
        >
          <Text style={ui.ghostText}>{t("refresh")}</Text>
        </Pressable>
      </View>
      {compact && title}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 10 }}>
        {error && (
          <Text accessibilityRole="alert" style={ui.muted}>
            {error}
          </Text>
        )}
        {view.selectedId ? (
          <>
            <ChildControls
              control={online ? view.control : undefined}
              prompt={prompts.get(key) ?? ""}
              setPrompt={setPrompt}
              act={agents.act}
            />
            {view.controlNotice && (
              <Text accessibilityLiveRegion="polite" style={ui.text}>
                {view.controlStatus ? t(notices[view.controlStatus]) : view.controlNotice}
              </Text>
            )}
            {view.task && (
              <View style={{ gap: 6 }}>
                <Text style={ui.muted}>{view.task.description}</Text>
                {view.task.error ? (
                  <Text accessibilityRole="alert" style={{ color: colors.err }}>
                    {view.task.error.text}
                  </Text>
                ) : (
                  view.task.result && <MarkdownBody text={view.task.result.text} done />
                )}
              </View>
            )}
            {view.transcript?.items.map((item) => (
              <WorkItem
                key={item.itemId}
                item={item}
                read={read}
                sessionId={view.parentSessionId}
                hostId={read.hostId}
                openSubagent={(child) => agents.select(child.itemId)}
                openFile={(detail, target) =>
                  setFile({
                    detail,
                    target,
                    workspace: read.selection?.cwd,
                    authority: read.draftAuthority,
                  })
                }
              />
            ))}
            {!view.transcript?.items.length && !error && (
              <Text style={ui.muted}>
                {view.transcriptLoading ? t("loadingAgentHistory") : t("noAgentHistory")}
              </Text>
            )}
          </>
        ) : (
          <>
            {items.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                onPress={() => agents.select(item.id)}
                style={ui.ghostButton}
              >
                <Text style={ui.text}>{item.title}</Text>
                <Text style={ui.muted}>{t(agentStatus[item.status])}</Text>
              </Pressable>
            ))}
            {view.listPartial && <Text style={ui.muted}>{t("agentsPartial")}</Text>}
            {!items.length && !error && (
              <Text style={ui.muted}>{view.listLoading ? t("loadingAgents") : t("noAgents")}</Text>
            )}
          </>
        )}
        {view.nextCursor && (
          <Pressable accessibilityRole="button" onPress={agents.more}>
            <Text style={ui.ghostText}>{t("moreAgentItems")}</Text>
          </Pressable>
        )}
      </ScrollView>
      {file && file.detail.sessionId === read.selection?.sessionId && (
        <WorkspaceFilePreview request={file} read={read} close={() => setFile(undefined)} />
      )}
    </View>
  );
}
