import React from "react";
import type { TurnReviewCapture } from "../../shared/turn-diff-source";
import { useT } from "../i18n/I18nProvider";

const reasons = {
  "not-git": ["采集目录不在 Git 仓库中", "Not a Git workspace"],
  changed: [
    "采集期间分支、提交或工作树发生变化",
    "Branch, commit or worktree changed during capture",
  ],
  outside: [
    "含其他根目录或嵌套仓库，无法确认统一来源",
    "No single verified source across roots or nested repositories",
  ],
  unauthorized: ["采集时工作区授权不可用", "Workspace authorization unavailable at capture"],
  unverified: ["采集时无法核实 Git 身份", "Git identity could not be verified at capture"],
};

export function TurnSnapshotOrigin({
  capture,
  cwd,
}: {
  capture?: TurnReviewCapture;
  cwd: string | null;
}) {
  const zh = useT().lang === "zh";
  const source = capture?.captureSource;
  return (
    <span className="block break-all" data-turn-snapshot-source="">
      {capture && capture.cwd !== cwd && (
        <span className="block">
          {zh ? "快照目录" : "Snapshot folder"} · {capture.cwd}
        </span>
      )}
      {source?.kind === "git" ? (
        <>
          {zh ? "采集时工作树" : "Worktree at capture"} · {source.worktree}
          {source.worktree !== source.repository && (
            <>
              {" "}
              · {zh ? "仓库" : "Repository"} · {source.repository}
            </>
          )}
          <span className="block">
            {source.branch === null ? "detached HEAD" : (zh ? "分支 " : "Branch ") + source.branch}{" "}
            · {source.commit}
          </span>
          {capture?.cwd !== cwd &&
            (zh ? "与当前会话目录不同。" : "Different from the current session folder. ")}
        </>
      ) : source?.kind === "unavailable" ? (
        reasons[source.reason][zh ? 0 : 1]
      ) : zh ? (
        "未记录分支和提交范围"
      ) : (
        "Branch and commits not recorded"
      )}
      {zh
        ? " · 本轮文件补丁从首次编辑前到最后采集，不代表任务提交范围。"
        : " · Turn file patches from before the first edit to the last capture. No task commit range."}
    </span>
  );
}
