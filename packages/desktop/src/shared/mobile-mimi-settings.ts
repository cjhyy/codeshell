/** Directly paired phones render only the fields published by the connected desktop. */
export type MimiFieldValue = string | number | boolean;
export type MimiFieldGroup =
  | "外观"
  | "活动与记忆"
  | "对话"
  | "角色设定"
  | "通知"
  | "简报与心跳"
  | "规则"
  | "消息连接";
export interface MobileMimiField {
  id: string;
  group: MimiFieldGroup;
  label: string;
  value: MimiFieldValue;
  kind: "toggle" | "choice" | "text" | "number" | "time" | "status" | "rule";
  options?: { label: string; value: string }[];
  limit?: number;
  min?: number;
  max?: number;
  version?: number;
}
export interface MobileMimiView {
  fields: MobileMimiField[];
}
