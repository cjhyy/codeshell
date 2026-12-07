import { usePhoneLanguage } from "./phone-language";
import { Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ApprovalCard } from "./ApprovalCard";
import { ui } from "./theme";

export function RoomApprovalInbox({
  app,
}: {
  app: Pick<RemoteApp, "roomAttention" | "roomApprovalReview" | "status">;
}) {
  const { t } = usePhoneLanguage();
  const client = app.roomApprovalReview;
  if (app.status !== "online" || !client) return null;
  const review = client.review;
  const rooms = (app.roomAttention ?? []).filter(
    (room) => room.canInspectApprovals && room.approvalIds.length,
  );
  if (!rooms.length && !review) return null;
  return (
    <View style={{ marginHorizontal: 12, marginBottom: 12, gap: 8 }}>
      <Text style={ui.title}>{t("externalApprovals")}</Text>
      {rooms.map((room) => (
        <View key={room.roomId} style={{ gap: 6 }}>
          <Text style={ui.text}>
            {t("approvalCount", { room: room.name, count: room.approvalIds.length })}
          </Text>
          {room.approvalIds.map((id, index) => (
            <Pressable
              key={id}
              style={ui.ghostButton}
              accessibilityRole="button"
              accessibilityLabel={t("roomApprovalNumber", { room: room.name, index: index + 1 })}
              onPress={() => client.inspect(room.roomId, id)}
            >
              <Text style={ui.ghostText}>
                {room.approvalIds.length === 1
                  ? t("viewApproval")
                  : t("approvalNumber", { index: index + 1 })}
              </Text>
            </Pressable>
          ))}
        </View>
      ))}
      {review ? (
        <View>
          <Text style={ui.text}>{rooms.find((r) => r.roomId === review.roomId)?.name}</Text>
          {review.status === "ready" && review.card ? (
            <ApprovalCard
              key={review.readId}
              approval={review.card}
              respond={(id, decision, opts) =>
                client.respond(
                  review.roomId,
                  id,
                  decision === "approve"
                    ? { behavior: "allow", ...(opts?.answer ? { answer: opts.answer } : {}) }
                    : { behavior: "deny", message: t("userDenied") },
                )
              }
              respondQuestions={(answers) =>
                client.respond(review.roomId, review.requestId, { behavior: "allow", answers })
              }
            />
          ) : (
            <Text style={ui.muted}>
              {review.status === "loading"
                ? t("loadingApproval")
                : review.status === "sending"
                  ? t("waitingHost")
                  : t("approvalUnavailable")}
            </Text>
          )}
          {review.error ? (
            <Text accessibilityRole="alert" style={ui.text}>
              {review.error}
            </Text>
          ) : null}
          <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={client.close}>
            <Text style={ui.ghostText}>{t("collapseApproval")}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
