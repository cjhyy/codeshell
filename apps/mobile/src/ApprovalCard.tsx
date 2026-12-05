import { useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { PendingApproval, RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { ApprovalScope, ApprovalPathScope } from "@cjhyy/code-shell-core";
import { autoResolveText, useNow } from "@codeshell/web/approvalDeadline";
import { colors, ui } from "./theme";

const RISK_COLOR = { low: colors.ok, medium: colors.warn, high: colors.err } as const;
const RISK_LABEL = { low: "低风险", medium: "中风险", high: "高风险" } as const;

export function ApprovalCard({
  approval,
  respond,
  respondQuestions,
  keepWaiting,
  rememberScope = false,
  online = true,
}: {
  approval: PendingApproval;
  respond: RemoteApp["respondApproval"];
  respondQuestions?: (answers: Record<string, string>) => void;
  keepWaiting?: RemoteApp["keepWaitingApproval"];
  rememberScope?: boolean;
  online?: boolean;
}) {
  const [answer, setAnswer] = useState("");
  const [scope, setScope] = useState<ApprovalScope>("once");
  const [pathScope, setPathScope] = useState<ApprovalPathScope>("file");
  const [waitState, setWaitState] = useState<"idle" | "pending" | "failed">("idle");
  const waiting = useRef(false);
  const deadline = approval.expiresAt;
  const now = useNow(deadline);
  const remainingMs = deadline === undefined ? undefined : deadline - now;
  const editable = online && (remainingMs === undefined || remainingMs > 0);
  const canKeepWaiting = approval.keepWaitable && !approval.roomId && keepWaiting;
  const oneTimeOnly = approval.purpose === "room-permission-mode";
  const canRemember = rememberScope && !approval.roomId && !oneTimeOnly;

  const hold = () => {
    if (!canKeepWaiting || !editable || remainingMs === undefined || waiting.current) return;
    waiting.current = true;
    setWaitState("pending");
    void canKeepWaiting(approval.requestId)
      .then(
        () => setWaitState("idle"),
        () => setWaitState("failed"),
      )
      .finally(() => {
        waiting.current = false;
      });
  };

  const acceptApproval = () => {
    const savedScope = canRemember ? scope : "once";
    respond(approval.requestId, "approve", {
      scope: savedScope,
      ...(savedScope !== "once" && approval.pathScoped ? { pathScope } : {}),
    });
  };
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
        editable={editable}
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
          {isQuestion
            ? "需要你回答"
            : oneTimeOnly
              ? "审批权限模式切换"
              : `请求使用 ${approval.toolName}`}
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
      {remainingMs !== undefined ? (
        <View style={{ marginTop: 8, gap: 6 }}>
          <Text style={ui.muted}>
            {remainingMs <= 0
              ? "已到确认期限"
              : approval.keepWaitable
                ? autoResolveText(remainingMs, approval.recommended)
                : `请在 ${new Date(deadline!).toLocaleTimeString()} 前确认`}
          </Text>
          {canKeepWaiting && remainingMs > 0 ? (
            <Pressable
              style={ui.ghostButton}
              accessibilityRole="button"
              disabled={!editable || waitState === "pending"}
              onPress={hold}
            >
              <Text style={ui.ghostText}>一直等</Text>
            </Pressable>
          ) : null}
          {waitState === "failed" ? (
            <Text accessibilityRole="alert" style={ui.text}>
              没能改为一直等，请重试。
            </Text>
          ) : null}
        </View>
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
              disabled={!editable}
              onPress={() => respond(approval.requestId, "approve", { answer: option })}
            >
              <Text style={ui.ghostText}>
                {option}
                {approval.recommendedOptions?.includes(option) ? "（推荐）" : ""}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {isQuestion && !approval.optionsOnly ? (
        <View style={[ui.row, { marginTop: 10, gap: 8 }]}>
          <TextInput
            style={[ui.input, { flex: 1 }]}
            value={answer}
            editable={editable}
            onChangeText={(value) => {
              setAnswer(value);
              if (value.trim() && waitState === "idle") hold();
            }}
            placeholder="输入回答"
            placeholderTextColor={colors.muted}
          />
          <Pressable
            style={ui.button}
            disabled={!editable || !answer.trim()}
            onPress={() => respond(approval.requestId, "approve", { answer: answer.trim() })}
          >
            <Text style={ui.buttonText}>发送</Text>
          </Pressable>
        </View>
      ) : null}

      {!isQuestion && canRemember ? (
        <View style={{ marginTop: 10, gap: 8 }}>
          <ScopePicker
            label="授权范围"
            disabled={!editable}
            value={scope}
            onChange={setScope}
            options={[
              ["once", "仅本次"],
              ["session", "本会话"],
              ["project", "本项目"],
            ]}
          />
          {approval.pathScoped && scope !== "once" ? (
            <ScopePicker
              label="文件范围"
              disabled={!editable}
              value={pathScope}
              onChange={setPathScope}
              options={[
                ["file", "当前文件"],
                ["dir", "所在目录"],
                ["tool", "此工具"],
              ]}
            />
          ) : null}
        </View>
      ) : null}
      <View style={[ui.row, { marginTop: 10, gap: 8, justifyContent: "flex-end" }]}>
        {isQuestion ? (
          approval.skippable ? (
            <Pressable
              style={ui.ghostButton}
              disabled={!editable}
              onPress={() => respond(approval.requestId, "reject")}
            >
              <Text style={ui.ghostText}>跳过</Text>
            </Pressable>
          ) : null
        ) : (
          <>
            <Pressable
              style={ui.ghostButton}
              onPress={() => respond(approval.requestId, "reject")}
              disabled={!editable}
              accessibilityLabel={oneTimeOnly ? "保持当前模式" : "拒绝"}
            >
              <Text style={ui.ghostText}>{oneTimeOnly ? "保持当前模式" : "拒绝"}</Text>
            </Pressable>
            <Pressable
              style={ui.button}
              disabled={!editable}
              onPress={acceptApproval}
              accessibilityLabel={oneTimeOnly ? "批准全放行" : "允许"}
            >
              <Text style={ui.buttonText}>{oneTimeOnly ? "批准全放行" : "允许"}</Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

function ScopePicker<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (value: T) => void;
  disabled: boolean;
}) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ gap: 4 }}>
      <Text style={ui.muted}>{label}</Text>
      <View style={[ui.row, { gap: 6, flexWrap: "wrap" }]}>
        {options.map(([key, title]) => (
          <Pressable
            key={key}
            accessibilityRole="radio"
            accessibilityState={{ checked: key === value, disabled }}
            disabled={disabled}
            style={key === value ? ui.button : ui.ghostButton}
            onPress={() => onChange(key)}
          >
            <Text style={key === value ? ui.buttonText : ui.ghostText}>{title}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function RoomQuestions({
  questions,
  submit,
  reject,
  editable,
}: {
  questions: NonNullable<PendingApproval["questions"]>;
  submit: (answers: Record<string, string>) => void;
  reject: () => void;
  editable: boolean;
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
                accessibilityState={{ checked: selected, disabled: !editable }}
                disabled={!editable}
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
            editable={editable}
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
        disabled={!editable || !complete}
        accessibilityRole="button"
        onPress={() => submit(answers)}
      >
        <Text style={ui.buttonText}>提交全部回答</Text>
      </Pressable>
      <Pressable
        style={ui.ghostButton}
        accessibilityRole="button"
        disabled={!editable}
        onPress={reject}
      >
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
