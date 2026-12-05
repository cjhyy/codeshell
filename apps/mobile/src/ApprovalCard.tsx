import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { PendingApproval, RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { colors, ui } from "./theme";

const RISK_COLOR = { low: colors.ok, medium: colors.warn, high: colors.err } as const;
const RISK_LABEL = { low: "低风险", medium: "中风险", high: "高风险" } as const;

export function ApprovalCard({
  approval,
  respond,
  respondQuestions,
}: {
  approval: PendingApproval;
  respond: RemoteApp["respondApproval"];
  respondQuestions?: (answers: Record<string, string>) => void;
}) {
  const [answer, setAnswer] = useState("");
  const isQuestion =
    approval.toolName === "__ask_user__" ||
    approval.toolName === "AskUserQuestion" ||
    !!approval.options?.length;
  const risk = approval.risk as keyof typeof RISK_COLOR;

  if (approval.questions?.length && respondQuestions) {
    return (
      <RoomQuestions
        questions={approval.questions}
        submit={respondQuestions}
        reject={() => respond(approval.requestId, "reject")}
      />
    );
  }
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

function RoomQuestions({
  questions,
  submit,
  reject,
}: {
  questions: NonNullable<PendingApproval["questions"]>;
  submit: (answers: Record<string, string>) => void;
  reject: () => void;
}) {
  const [choices, setChoices] = useState<Record<string, string[]>>({});
  const [written, setWritten] = useState<Record<string, string>>({});
  const answers = Object.fromEntries(
    questions.map((q) => [
      q.question,
      [...(choices[q.question] ?? []), (written[q.question] ?? "").trim()]
        .filter(Boolean)
        .join(", "),
    ]),
  );
  const complete = questions.every((q) => answers[q.question]?.length);
  return (
    <View style={styles.card}>
      {questions.map((q) => (
        <View key={q.question} style={{ gap: 6, marginBottom: 12 }}>
          <Text style={ui.title}>{q.question}</Text>
          {q.options.map((option) => {
            const picked = choices[q.question] ?? [];
            const selected = picked.includes(option);
            return (
              <Pressable
                key={option}
                style={ui.ghostButton}
                accessibilityRole={q.multiSelect ? "checkbox" : "radio"}
                accessibilityState={{ checked: selected }}
                onPress={() => {
                  setChoices((current) => ({
                    ...current,
                    [q.question]: selected
                      ? picked.filter((v) => v !== option)
                      : q.multiSelect
                        ? [...picked, option]
                        : [option],
                  }));
                  if (!q.multiSelect) setWritten((current) => ({ ...current, [q.question]: "" }));
                }}
              >
                <Text style={ui.ghostText}>
                  {selected ? "✓ " : ""}
                  {option}
                </Text>
              </Pressable>
            );
          })}
          <TextInput
            style={ui.input}
            value={written[q.question] ?? ""}
            accessibilityLabel={q.question + "，其他回答"}
            placeholder="其他回答"
            onChangeText={(text) => {
              setWritten((current) => ({ ...current, [q.question]: text }));
              if (!q.multiSelect && text.trim())
                setChoices((current) => ({ ...current, [q.question]: [] }));
            }}
          />
        </View>
      ))}
      <Pressable
        style={ui.button}
        disabled={!complete}
        accessibilityRole="button"
        onPress={() => submit(answers)}
      >
        <Text style={ui.buttonText}>提交全部回答</Text>
      </Pressable>
      <Pressable style={ui.ghostButton} accessibilityRole="button" onPress={reject}>
        <Text style={ui.ghostText}>拒绝</Text>
      </Pressable>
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
