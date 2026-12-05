import { Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ApprovalCard } from "./ApprovalCard";
import { ui } from "./theme";

export function RoomApprovalInbox({
  app,
}: {
  app: Pick<RemoteApp, "roomAttention" | "roomApprovalReview" | "status">;
}) {
  const client = app.roomApprovalReview;
  if (app.status !== "online" || !client) return null;
  const review = client.review;
  const rooms = (app.roomAttention ?? []).filter(
    (room) => room.canInspectApprovals && room.approvalIds.length,
  );
  if (!rooms.length && !review) return null;
  return (
    <View style={{ marginHorizontal: 12, marginBottom: 12, gap: 8 }}>
      <Text style={ui.title}>待审批的外部会话</Text>
      {rooms.map((room) => (
        <View key={room.roomId} style={{ gap: 6 }}>
          <Text style={ui.text}>
            {room.name} · {room.approvalIds.length} 项待审批
          </Text>
          {room.approvalIds.map((id, index) => (
            <Pressable
              key={id}
              style={ui.ghostButton}
              accessibilityRole="button"
              accessibilityLabel={room.name + "，查看第 " + (index + 1) + " 项审批"}
              onPress={() => client.inspect(room.roomId, id)}
            >
              <Text style={ui.ghostText}>
                {room.approvalIds.length === 1 ? "查看审批" : "查看第 " + (index + 1) + " 项审批"}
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
                    : { behavior: "deny", message: "用户拒绝" },
                )
              }
              respondQuestions={(answers) =>
                client.respond(review.roomId, review.requestId, { behavior: "allow", answers })
              }
            />
          ) : (
            <Text style={ui.muted}>
              {review.status === "loading"
                ? "正在读取审批…"
                : review.status === "sending"
                  ? "等待电脑确认…"
                  : "这项审批已失效或暂不可用。"}
            </Text>
          )}
          {review.error ? (
            <Text accessibilityRole="alert" style={ui.text}>
              {review.error}
            </Text>
          ) : null}
          <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={client.close}>
            <Text style={ui.ghostText}>收起审批</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
