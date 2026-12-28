/**
 * 数字人依赖的 desktop 执行层。
 *
 * core 的 `profile/requirements.ts` 只做计划与校验（纯函数，不碰磁盘、不起进程）；
 * 真正跑 `npx skills add` 在这里。分层的理由是安装等于**执行远程代码**：计划可以
 * 随时算，执行必须先经用户确认。
 *
 * 调用顺序：planProfileRequirements() → formatRequirementPlan() 交 UI 确认 →
 * installSkillRequirement()。
 */
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  SettingsManager,
  WorkspaceProfileRequirementsSchema,
  buildSkillInstallArgs,
  type ProfileRequirementPlan,
  type SkillRequirement,
} from "@cjhyy/code-shell-core";
import { runSkillsCli } from "@cjhyy/code-shell-core/internal/skills";

export type SkillInstallResult = { ok: true; stdout: string } | { ok: false; error: string };

/** 注入点：测试替换掉真实子进程。`args` 是 skills CLI 自己的参数，`cwd` 是目标项目。 */
export type SkillInstallRunner = (args: string[], cwd: string) => Promise<SkillInstallResult>;

/** `npx skills add` 会克隆仓库并写文件，给足超时但不无限等。 */
const INSTALL_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 1_000_000;
const MAX_INSTALL_ERROR_CHARS = 2_400;

function conciseInstallError(raw: string): string {
  const cleaned = stripVTControlCharacters(raw)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  if (!cleaned) return "安装失败，但安装器没有返回错误信息";
  if (cleaned.length <= MAX_INSTALL_ERROR_CHARS) return cleaned;
  const edge = Math.floor(MAX_INSTALL_ERROR_CHARS / 2);
  return `${cleaned.slice(0, edge)}\n…（安装日志过长，已省略中间内容）…\n${cleaned.slice(-edge)}`;
}

const defaultRunner: SkillInstallRunner = async (args, cwd) => {
  const { env, localEnvironment } = new SettingsManager(cwd, "full").get();
  const result = await runSkillsCli(args, {
    project: cwd,
    shellEnv: { ...localEnvironment?.env, ...env },
    timeoutMs: INSTALL_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_BYTES,
  });
  if (result.exitCode === 0) return { ok: true, stdout: result.stdout.trim() };
  return { ok: false, error: (result.stderr || result.error || result.stdout).trim() };
};

/**
 * 执行一条 skill 依赖。
 *
 * 安全上这是最后一道门，故即使 schema 已经校验过也重新校验完整依赖：仓库和
 * Skill 名都会变成子进程 argv，不能让选项或通配符扩大已确认的安装范围。
 * 参数始终以数组传递，不经 shell。
 */
export async function installSkillRequirement(
  requirement: SkillRequirement,
  workspaceCwd: string,
  runner: SkillInstallRunner = defaultRunner,
  beforeStart?: () => void,
): Promise<SkillInstallResult> {
  const checked = WorkspaceProfileRequirementsSchema.safeParse({ skills: [requirement] });
  if (!checked.success) {
    return { ok: false, error: "拒绝安装：Skill 依赖的仓库、名称或安装范围不合法" };
  }
  if (!isAbsolute(workspaceCwd)) {
    return { ok: false, error: "拒绝安装：需要绝对路径的工作区" };
  }
  // 第一项是包名和版本，由 runSkillsCli 自己固定。
  const [, ...args] = buildSkillInstallArgs(checked.data.skills[0]!);
  beforeStart?.();
  const result = await runner(args, workspaceCwd);
  return result.ok ? result : { ok: false, error: conciseInstallError(result.error) };
}

export interface RequirementPlanSummary {
  /** 确认后将要执行的动作，逐条人类可读。 */
  willRun: string[];
  /** 不阻断安装，但用户该知道的（例如同名 skill 被遮蔽）。 */
  warnings: string[];
  /** 装不了的外部依赖；安装本身仍可进行，但数字人不会完整可用。 */
  blockers: string[];
}

/** Render argv for review only. Execution keeps every argument in its own argv slot. */
function formatReviewedCommand(file: string, args: readonly string[]): string {
  const quote = (value: string) =>
    /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`;
  return [file, ...args].map(quote).join(" ");
}

/** 把计划摊成确认弹窗要显示的三段文字。UI 不该自己拼这些语义。 */
export function formatRequirementPlan(plan: ProfileRequirementPlan): RequirementPlanSummary {
  const willRun = plan.skillInstalls.map(({ requirement, missing }) => {
    const which = missing?.length ? missing.join("、") : "全部 skill";
    const command = formatReviewedCommand("npx", ["--yes", ...buildSkillInstallArgs(requirement)]);
    return `从 ${requirement.repo} 安装 ${which} 到项目 .agents/skills\n${command}`;
  });

  const sourceLabel = (source: ProfileRequirementPlan["conflicts"][number]["existingSource"]) => {
    switch (source) {
      case "user":
        return "用户级目录";
      case "panel-app":
        return "已安装的扩展";
      case "plugin":
        return "插件";
      case "project":
        return "项目级目录";
    }
  };
  const warnings = plan.conflicts.map(
    ({ name, existingSource }) =>
      `"${name}" 已存在于${sourceLabel(existingSource)}，安装后将被本次的项目级版本遮蔽`,
  );

  const blockers = plan.missingTools.map((tool) => {
    let base: string;
    switch (tool.reason) {
      case "not-found":
        base = "缺少外部命令 " + tool.bin;
        break;
      case "too-old":
        base = tool.bin + " 版本过低：需要 ≥" + tool.required + "，当前 " + tool.found;
        break;
      case "version-unknown":
        base = "无法确认 " + tool.bin + " 的版本：需要 ≥" + tool.required;
        break;
      case "probe-failed":
        base = tool.bin + " 版本探测失败";
        if (tool.required) base += "：需要 ≥" + tool.required;
        break;
    }
    return tool.hint ? `${base}（${tool.hint}）` : base;
  });

  return { willRun, warnings, blockers };
}
