import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { PendingApproval, RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { colors, ui } from "./theme";

const RISK_COLOR = { low: colors.ok, medium: colors.warn, high: colors.err } as const;
const RISK_LABEL = { low: "低风险", medium: "中风险", high: "高风险" } as const;

export function ApprovalCard({
  approval,
  respond,
}: {
  approval: PendingApproval;
  respond: RemoteApp["respondApproval"];
}) {
  const [answer, setAnswer] = useState("");
  const isQuestion = approval.toolName === "__ask_user__";
  const risk = approval.risk as keyof typeof RISK_COLOR;

  if (approval.questions?.length) {
    return (
      <View style={styles.card}>
        <Text style={ui.title}>有一组问题需要回答</Text>
        <Text style={ui.muted}>多问题表单暂未在 App 中支持，请在电脑上回答。</Text>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <View style={ui.row}>
        <Text style={[ui.title, { flex: 1 }]} numberOfLines={1}>
          {isQuestion ? "需要你回答" : `请求使用 ${approval.toolName}`}
        </Text>
        {!isQuestion && RISK_COLOR[risk] ? (
          <Text style={{ color: RISK_COLOR[risk], fontSize: 12 }}>{RISK_LABEL[risk]}</Text>
        ) : null}
      </View>
      {approval.summary ? (
        <Text style={[ui.text, { marginTop: 6 }]} selectable numberOfLines={8}>
          {approval.summary}
        </Text>
      ) : null}
      {approval.error ? (
        <Text style={{ color: colors.err, marginTop: 4 }}>{approval.error}</Text>
      ) : null}

      {isQuestion && approval.options?.length ? (
        <View style={{ marginTop: 10, gap: 8 }}>
          {approval.options.map((option) => (
            <Pressable
              key={option}
              style={ui.ghostButton}
              onPress={() => respond(approval.requestId, "approve", { answer: option })}
            >
              <Text style={ui.ghostText}>{option}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {isQuestion && !approval.optionsOnly ? (
        <View style={[ui.row, { marginTop: 10, gap: 8 }]}>
          <TextInput
            style={[ui.input, { flex: 1 }]}
            value={answer}
            onChangeText={setAnswer}
            placeholder="输入回答"
            placeholderTextColor={colors.muted}
          />
          <Pressable
            style={ui.button}
            disabled={!answer.trim()}
            onPress={() => respond(approval.requestId, "approve", { answer: answer.trim() })}
          >
            <Text style={ui.buttonText}>发送</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={[ui.row, { marginTop: 10, gap: 8, justifyContent: "flex-end" }]}>
        {isQuestion ? (
          approval.skippable ? (
            <Pressable style={ui.ghostButton} onPress={() => respond(approval.requestId, "reject")}>
              <Text style={ui.ghostText}>跳过</Text>
            </Pressable>
          ) : null
        ) : (
          <>
            <Pressable
              style={ui.ghostButton}
              onPress={() => respond(approval.requestId, "reject")}
              accessibilityLabel="拒绝"
            >
              <Text style={ui.ghostText}>拒绝</Text>
            </Pressable>
            <Pressable
              style={ui.button}
              onPress={() => respond(approval.requestId, "approve", { scope: "once" })}
              accessibilityLabel="允许"
            >
              <Text style={ui.buttonText}>允许</Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    margin: 10,
    padding: 12,
    borderRadius: 12,
    backgroundColor: colors.panelAlt,
    borderWidth: 1,
    borderColor: colors.warn,
  },
});
