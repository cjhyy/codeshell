import { randomBytes } from "node:crypto";
import type {
  MobileClientEvent,
  MobileComposerApproval,
  MobileComposerTarget,
  MobileRemotePermissionMode,
} from "@cjhyy/code-shell-core";

export type ComposerRequest = Extract<
  MobileClientEvent,
  { type: "composer.read" | "composer.setMode" }
> & {
  viewerId: string;
  deviceId: string;
};

function choices(kind: MobileComposerTarget["kind"]): MobileComposerApproval["options"] {
  const codex = kind === "codex";
  const work = kind === "work";
  return [
    {
      value: "default",
      label: codex ? "只读" : "请求批准",
      risk: "normal",
      description: codex ? "在只读沙箱中运行。" : "需要授权的操作将先请求批准。",
    },
    {
      value: "acceptEdits",
      label: codex ? "工作区写入" : "接受编辑",
      risk: "elevated",
      description: codex
        ? "允许在工作区内写入。"
        : work
          ? "允许自动编辑文件，需在电脑确认。"
          : "允许 Claude Code 自动编辑文件。",
    },
    {
      value: "bypassPermissions",
      label: "完全访问",
      risk: "high",
      description: codex
        ? "高风险，关闭沙箱并跳过批准。"
        : work
          ? "高风险，电脑确认后跳过工具审批。"
          : "高风险，Claude Code 将重启并跳过工具审批。",
    },
  ];
}

// A read issues a proposal, never a permission. Only the same live viewer may
// consume it once. The owning runtime still decides whether to apply the change.
export class ComposerProposals {
  private active = new Map<string, { revision: string; binding: string }>();
  private binding(event: ComposerRequest, mode: MobileRemotePermissionMode, stamp: string) {
    const { deviceId, target } = event;
    return JSON.stringify([
      deviceId,
      target.kind,
      target.id,
      target.kind === "work" ? null : target.sessionId,
      mode,
      stamp,
    ]);
  }
  revoke(viewer: string) {
    this.active.delete(viewer);
  }
  issue(
    event: ComposerRequest,
    current: MobileRemotePermissionMode,
    stamp: string,
  ): MobileComposerApproval {
    const revision = randomBytes(32).toString("hex");
    this.revoke(event.viewerId);
    if (this.active.size >= 256) this.revoke(this.active.keys().next().value!);
    this.active.set(event.viewerId, { revision, binding: this.binding(event, current, stamp) });
    return { current, revision, options: choices(event.target.kind) };
  }
  consume(event: ComposerRequest, current: MobileRemotePermissionMode, stamp: string) {
    const proposal = this.active.get(event.viewerId);
    if (event.type !== "composer.setMode" || !proposal || proposal.revision !== event.revision)
      throw Error("批准方式已过期，请刷新后重试。");
    this.revoke(event.viewerId);
    if (
      proposal.binding !== this.binding(event, current, stamp) ||
      event.mode === current ||
      !choices(event.target.kind).some((item) => item.value === event.mode) ||
      (event.mode === "bypassPermissions" && event.confirmed !== true)
    )
      throw Error("批准方式或授权已改变，请重新选择。");
  }
}
