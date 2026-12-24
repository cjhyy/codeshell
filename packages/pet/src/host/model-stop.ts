/** Display only the provider stop reasons supported by this client. */
export function modelStopNotice(stop: unknown): string | undefined {
  if (stop === "refused") return "模型拒绝了这次请求。";
  if (stop === "filtered") return "模型提供方过滤了这次回复。";
  return undefined;
}
