import { usePhoneLanguage } from "./phone-language";
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type { PendingApproval, RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { ApprovalScope, ApprovalPathScope } from "@cjhyy/code-shell-core";
import { useNow } from "@codeshell/web/approvalDeadline";
import { approvalRouteKey } from "@codeshell/web/hooks/remoteAppSync";
import { phoneAutoResolveText } from "./phone-messages";
import { colors, ui } from "./theme";

const RISK_COLOR = { low: colors.ok, medium: colors.warn, high: colors.err } as const;
const RISK_LABEL = { low: "riskLow", medium: "riskMedium", high: "riskHigh" } as const;

export function ApprovalCard(props: ApprovalCardProps) {
  // A worker can reuse an id. Never transfer an answer or remembered scope
  // to a different request, even when the new card replaces it in one render.
  return <RequestCard key={approvalRouteKey(props.approval)} {...props} />;
}

type ApprovalCardProps = {
  approval: PendingApproval;
  relayDrafts?: RemoteApp["relayDrafts"];
  respond: RemoteApp["respondApproval"];
  respondQuestions?: (answers: Record<string, string>) => void;
  keepWaiting?: RemoteApp["keepWaitingApproval"];
  rememberScope?: boolean;
  online?: boolean;
};

function reviewText(text: string) {
  let end = 0;
  let count = 0;
  let lines = 1;
  let hidden = 0;
  for (const char of text) {
    count++;
    if (char === "\n") lines++;
    if (count > 360 || lines > 24) hidden++;
    else end += char.length;
  }
  return { text, preview: text.slice(0, end), hidden };
}

function RequestCard({
  approval,
  relayDrafts,
  respond,
  respondQuestions,
  keepWaiting,
  rememberScope = false,
  online = true,
}: ApprovalCardProps) {
  const { t, language } = usePhoneLanguage();
  // The first keystroke can pause a deadline and re-render this request.
  // Leave the native field in charge of edits while that reply is in flight.
  const saved = relayDrafts?.forQuestion(approval);
  const [initial] = useState(() => saved?.read() ?? "");
  const answer = useRef(initial.trim());
  const [canAnswer, setCanAnswer] = useState(!!answer.current);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [scope, setScope] = useState<ApprovalScope>("once");
  const [pathScope, setPathScope] = useState<ApprovalPathScope>("file");
  const [waitState, setWaitState] = useState<"idle" | "pending" | "failed">("idle");
  const waiting = useRef(false);
  const deadline = approval.expiresAt;
  const now = useNow(deadline);
  const remainingMs = deadline === undefined ? undefined : deadline - now;
  const editable = online && !approval.offline && !approval.submitted && (remainingMs === undefined || remainingMs > 0);
  const canKeepWaiting = approval.keepWaitable && !approval.roomId && keepWaiting;
  const oneTimeOnly = approval.purpose === "room-permission-mode";
  const [expanded, setExpanded] = useState(false);
  const details = useMemo(
    () =>
      reviewText(
        approval.parameters
          ? [approval.description, t("approvalDetails"), approval.parameters]
              .filter(Boolean)
              .join("\n")
          : "",
      ),
    [approval.description, approval.parameters, t],
  );
  const canRemember =
    !approval.tooLong && rememberScope && !approval.relayedBy && !approval.roomId && !oneTimeOnly;

  const allowLabel = oneTimeOnly
    ? t("approveFullAccess")
    : (canRemember || approval.relayedBy) && scope === "once"
      ? t("homeOnce")
      : t("allow");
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
    if (approval.tooLong || !editable) return;
    const savedScope = canRemember ? scope : "once";
    respond(approval.requestId, "approve", {
      scope: savedScope,
      ...(savedScope !== "once" && approval.pathScoped ? { pathScope } : {}),
    });
  };
  const isQuestion =
    !approval.tooLong &&
    !approval.parameters &&
    (approval.toolName === "__ask_user__" ||
      approval.toolName === "AskUserQuestion" ||
      !!approval.options?.length);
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
        <Text style={ui.title}>{t("multipleQuestions")}</Text>
        <Text style={ui.muted}>{t("answerOnDesktop")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <View style={ui.row}>
        <Text style={[ui.title, { flex: 1 }]}>
          {isQuestion
            ? t("answerNeeded")
            : oneTimeOnly
              ? t("approvePermission")
              : t("toolPermission", { tool: approval.toolName })}
        </Text>
        {!isQuestion && RISK_COLOR[risk] ? (
          <Text style={{ color: RISK_COLOR[risk], fontSize: 12 }}>{t(RISK_LABEL[risk])}</Text>
        ) : null}
      </View>
      {approval.submitted ? <Text style={ui.muted}>{t("approvalSubmitted")}</Text> : null}
      {approval.summary ? (
        <Text style={[ui.text, { marginTop: 6 }]} selectable>
          {approval.summary}
        </Text>
      ) : null}
      {details.text ? (
        <View style={{ marginTop: 8, gap: 6 }}>
          {expanded ? (
            <ScrollView nestedScrollEnabled style={{ maxHeight: 320 }}>
              <Text selectable style={ui.text}>
                {details.text}
              </Text>
            </ScrollView>
          ) : (
            <Text selectable style={ui.text}>
              {details.preview}
            </Text>
          )}
          {details.hidden > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setExpanded((v) => !v)}
              style={ui.ghostButton}
            >
              <Text style={ui.ghostText}>
                {expanded ? t("approvalCollapse") : t("approvalViewAll")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {remainingMs !== undefined ? (
        <View style={{ marginTop: 8, gap: 6 }}>
          <Text style={ui.muted}>
            {remainingMs <= 0
              ? t("deadlinePassed")
              : approval.keepWaitable
                ? phoneAutoResolveText(t, remainingMs, approval.recommended)
                : t("deadlineTime", { time: new Date(deadline!).toLocaleTimeString(language) })}
          </Text>
          {canKeepWaiting && remainingMs > 0 ? (
            <Pressable
              style={ui.ghostButton}
              accessibilityRole="button"
              disabled={!editable || waitState === "pending"}
              onPress={hold}
            >
              <Text style={ui.ghostText}>{t("keepWaiting")}</Text>
            </Pressable>
          ) : null}
          {waitState === "failed" ? (
            <Text accessibilityRole="alert" style={ui.text}>
              {t("keepWaitingFailed")}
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
                {approval.recommendedOptions?.includes(option) ? t("recommended") : ""}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {isQuestion && !approval.optionsOnly ? (
        <View style={[ui.row, { marginTop: 10, gap: 8 }]}>
          <TextInput
            style={[ui.input, { flex: 1 }]}
            editable={editable}
            defaultValue={initial}
            onChangeText={(value) => {
              saved?.edit(value);
              answer.current = value.trim();
              setCanAnswer(!!answer.current);
              if (answer.current && waitState === "idle") hold();
            }}
            placeholder={t("enterAnswer")}
            placeholderTextColor={colors.muted}
          />
          <Pressable
            style={ui.button}
            accessibilityRole="button"
            accessibilityLabel={t("questionAnswer")}
            accessibilityState={{ disabled: !editable || !canAnswer }}
            disabled={!editable || !canAnswer}
            onPress={() => {
              if (editable && answer.current)
                respond(approval.requestId, "approve", { answer: answer.current });
            }}
          >
            <Text style={ui.buttonText}>{t("questionAnswer")}</Text>
          </Pressable>
        </View>
      ) : null}

      {!isQuestion && canRemember ? (
        <View style={{ marginTop: 10, gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: optionsOpen }}
            style={{ minHeight: 44, justifyContent: "center" }}
            onPress={() => {
              if (optionsOpen) {
                setScope("once");
                setPathScope("file");
              }
              setOptionsOpen(!optionsOpen);
            }}
          >
            <Text style={ui.ghostText}>
              {t("homeOther")} {optionsOpen ? "⌃" : "⌄"}
            </Text>
          </Pressable>
          {optionsOpen && (
            <ScopePicker
              label={t("approvalScope")}
              disabled={!editable}
              value={scope}
              onChange={setScope}
              options={[
                ["once", t("once")],
                ["session", t("sessionScope")],
                ["project", t("projectScope")],
              ]}
            />
          )}
          {optionsOpen && approval.pathScoped && scope !== "once" ? (
            <ScopePicker
              label={t("fileScope")}
              disabled={!editable}
              value={pathScope}
              onChange={setPathScope}
              options={[
                ["file", t("currentFile")],
                ["dir", t("parentDirectory")],
                ["tool", t("toolScope")],
              ]}
            />
          ) : null}
        </View>
      ) : null}
      {approval.tooLong ? (
        <Text style={{ color: colors.err, marginTop: 8 }}>{t("approvalTooLong")}</Text>
      ) : !expanded && details.hidden > 0 ? (
        <Text style={[ui.text, { marginTop: 8 }]}>
          {t("approvalRemaining", { count: details.hidden })}
        </Text>
      ) : null}
      <View style={[ui.row, { marginTop: 10, gap: 8, justifyContent: "flex-end" }]}>
        {isQuestion ? (
          approval.skippable ? (
            <Pressable
              style={ui.ghostButton}
              disabled={!editable}
              onPress={() => respond(approval.requestId, "reject")}
            >
              <Text style={ui.ghostText}>{t("skip")}</Text>
            </Pressable>
          ) : null
        ) : (
          <>
            <Pressable
              style={[ui.ghostButton, { flex: 1, backgroundColor: colors.panel }]}
              onPress={() => respond(approval.requestId, "reject")}
              disabled={!editable}
              accessibilityRole="button"
              accessibilityLabel={oneTimeOnly ? t("keepMode") : t("deny")}
            >
              <Text style={ui.ghostText}>{oneTimeOnly ? t("keepMode") : t("deny")}</Text>
            </Pressable>
            {!approval.tooLong && (
              <Pressable
                style={[ui.button, { flex: 1, opacity: editable ? 1 : 0.55 }]}
                disabled={!editable}
                onPress={acceptApproval}
                accessibilityRole="button"
                accessibilityLabel={allowLabel}
              >
                <Text style={ui.buttonText}>{allowLabel}</Text>
              </Pressable>
            )}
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
            aria-checked={key === value}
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
  const { t } = usePhoneLanguage();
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
            accessibilityLabel={t("questionOtherAnswer", { question: q.question })}
            editable={editable}
            placeholder={t("otherAnswer")}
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
        <Text style={ui.buttonText}>{t("submitAnswers")}</Text>
      </Pressable>
      <Pressable
        style={ui.ghostButton}
        accessibilityRole="button"
        disabled={!editable}
        onPress={reject}
      >
        <Text style={ui.ghostText}>{t("deny")}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 16,
    marginVertical: 6,
    padding: 15,
    borderRadius: 18,
    backgroundColor: colors.warn + "14",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warn + "52",
  },
});
