import { usePhoneLanguage } from "./phone-language";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  subagentListItems,
  SUBAGENT_GROUPS,
  type RemoteSubagents,
  type SubagentView,
} from "@codeshell/web/hooks/useRemoteSubagents";
import type { ChatItem } from "@codeshell/web/lib/streamReducer";
import { ChatItemView, transcriptRows } from "./ChatItemView";
import { ui } from "./theme";

function ChildControls({
  control,
  act,
}: {
  control: NonNullable<SubagentView["control"]>;
  act: RemoteSubagents["act"];
}) {
  const { t } = usePhoneLanguage();
  const [prompt, setPrompt] = useState("");
  return (
    <View style={{ gap: 8 }}>
      {control.canGuide && (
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
            disabled={!prompt.trim()}
            onPress={() => act(control.attempt, "guide", prompt)}
          >
            <Text style={ui.buttonText}>{t("sendSteering")}</Text>
          </Pressable>
        </>
      )}
      <Pressable
        accessibilityRole="button"
        style={ui.ghostButton}
        onPress={() => act(control.attempt, "stop")}
      >
        <Text style={ui.ghostText}>{t("stopAgent")}</Text>
      </Pressable>
    </View>
  );
}

export function SubagentScreen({
  agents,
  view,
  parentItems,
  activeSessionId,
  online,
}: {
  agents: RemoteSubagents;
  view: SubagentView;
  parentItems: ChatItem[];
  activeSessionId?: string;
  online: boolean;
}) {
  const { t } = usePhoneLanguage();
  const items = subagentListItems(
    view.parentSessionId === activeSessionId ? parentItems : [],
    view.catalog,
  );
  const selected = items.find((item) => item.id === view.selectedId);
  const error = view.selectedId ? view.transcriptError : view.listError;
  return (
    <View style={{ flex: 1, padding: 12, gap: 8 }}>
      <View style={[ui.row, { gap: 8 }]}>
        <Pressable accessibilityRole="button" onPress={agents.back} style={ui.ghostButton}>
          <Text style={ui.ghostText}>{view.selectedId ? t("backToAgents") : t("backToChat")}</Text>
        </Pressable>
        <Text numberOfLines={2} style={[ui.title, { flex: 1 }]}>
          {selected?.title ?? t("subagent")}
        </Text>
        <Pressable
          disabled={!online}
          accessibilityRole="button"
          onPress={agents.refresh}
          style={ui.ghostButton}
        >
          <Text style={ui.ghostText}>{t("refresh")}</Text>
        </Pressable>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 10 }}>
        {error && (
          <Text accessibilityRole="alert" style={ui.muted}>
            {error}
          </Text>
        )}
        {view.selectedId ? (
          <>
            {online && view.control && (
              <ChildControls key={view.control.attempt} control={view.control} act={agents.act} />
            )}
            {view.controlNotice && (
              <Text accessibilityLiveRegion="polite" style={ui.text}>
                {view.controlNotice}
              </Text>
            )}
            {view.transcript &&
              transcriptRows(view.transcript.items).map((item) =>
                item.kind === "subagent" ? (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    onPress={() => agents.select(item.agentId)}
                  >
                    <ChatItemView item={item} />
                    <Text style={ui.ghostText}>{t("viewSubagent", { name: item.label })}</Text>
                  </Pressable>
                ) : (
                  <ChatItemView key={item.id} item={item} />
                ),
              )}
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
                <Text style={ui.muted}>
                  {SUBAGENT_GROUPS.find((group) => group.status === item.status)?.label}
                </Text>
              </Pressable>
            ))}
            {!items.length && !error && (
              <Text style={ui.muted}>{view.listLoading ? t("loadingAgents") : t("noAgents")}</Text>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}
