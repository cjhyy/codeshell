/**
 * Built-in agent presets.
 *
 * Presets keep the core engine domain-agnostic while letting callers choose
 * a default prompt, default tools, and safe permission shortcuts.
 *
 * System prompts are assembled from reusable markdown sections in
 * src/prompt/sections/*.md — each preset declares which sections to include.
 */

import type { PermissionRule } from "../types.js";
import { loadSection } from "../prompt/section-loader.js";
import type { ResolvedPromptSection } from "../prompt/section-cache.js";
import {
  deriveBuiltinPresetExposure,
  deriveToolGatedPromptSections,
  type BuiltinTool,
} from "../tool-system/builtin/index.js";
import type { CapabilityToolSelectionContext } from "../capabilities/index.js";
import type { TaskToolRoutingPolicy } from "./task-tool-routing.js";

export const AGENT_PRESET_NAMES = ["harness-min", "general"] as const;
/** Built-in preset names. Module presets use arbitrary strings via AgentModule.engine.presets. */
export type BuiltinPresetName = (typeof AGENT_PRESET_NAMES)[number];
/** Any preset name — built-in or module-contributed. */
export type AgentPresetName = BuiltinPresetName | (string & {});

export interface AgentPreset {
  name: AgentPresetName;
  label: string;
  description: string;
  /** Ordered list of prompt section filenames (without .md). */
  promptSections: readonly string[];
  builtinTools: string[];
  /** Initial model tools. Other eligible tools require ToolSearch selection. Omit for eager hosts. */
  initialToolNames?: readonly string[];
  /** Task-specific initial schemas only; never grants tool eligibility or permission. */
  initialToolRouting?: TaskToolRoutingPolicy;
  defaultPermissionRules: PermissionRule[];
}

// Initial prompt policy belongs to presets; eligibility and permission stay independent.
const INITIAL_GENERAL_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "AskUserQuestion",
  "AskUserQuestionAsync",
  "Agent",
  "ToolSearch",
  "TodoWrite",
  "Skill",
  "SaveContextNote",
  "NewContext",
  "SearchHistory",
  "complete_goal",
  "cancel_goal",
] as const;

const GENERAL_ROUTING_RULES = [
  {
    id: "research",
    terms: [
      "research",
      "web",
      "website",
      "internet",
      "browse",
      "search",
      "调研",
      "搜索",
      "网页",
      "网站",
      "联网",
      "查找",
    ],
    toolNames: ["WebSearch", "WebFetch"],
  },
  {
    id: "sources",
    terms: [
      "source",
      "sources",
      "data source",
      "dataset",
      "collection",
      "uploaded",
      "attachment",
      "document",
      "documents",
      "mcp",
      "资料",
      "数据源",
      "资料集",
      "附件",
      "上传",
      "文档",
    ],
    toolNames: ["ListSources", "ReadSource", "ListMcpResources", "ReadMcpResource"],
  },
  {
    id: "files",
    terms: [
      "file",
      "files",
      "folder",
      "folders",
      "directory",
      "read",
      "write",
      "edit",
      "image",
      "文件",
      "目录",
      "文件夹",
      "读取",
      "写入",
      "编辑",
      "图片",
    ],
    toolNames: ["Read", "Glob", "Grep", "Write", "Edit", "view_image"],
  },
  {
    id: "automation",
    terms: [
      "automation",
      "schedule",
      "scheduled",
      "cron",
      "remind",
      "reminder",
      "recurring",
      "monitor",
      "自动化",
      "定时",
      "提醒",
      "周期",
      "监控",
    ],
    toolNames: ["CronList", "CronCreate", "CronDelete", "Sleep"],
  },
  {
    id: "history",
    terms: [
      "history",
      "previous conversation",
      "previous session",
      "memory",
      "memories",
      "notes",
      "历史",
      "上次对话",
      "之前的会话",
      "记忆",
      "笔记",
    ],
    toolNames: ["SearchHistory", "MemoryList", "MemoryRead", "MemoryFlag", "Read"],
  },
] as const;

const GENERAL_CORE_TOOLS = [
  "ToolSearch",
  "AskUserQuestion",
  "AskUserQuestionAsync",
  "Agent",
  "TodoWrite",
  "complete_goal",
  "cancel_goal",
  "SaveContextNote",
  "NewContext",
  "SearchHistory",
] as const;

const GENERAL_INITIAL_TOOL_ROUTING: TaskToolRoutingPolicy = {
  managedToolNames: [
    ...new Set([
      ...INITIAL_GENERAL_TOOLS,
      ...GENERAL_ROUTING_RULES.flatMap((rule) => rule.toolNames),
    ]),
  ],
  coreToolNames: GENERAL_CORE_TOOLS,
  rules: GENERAL_ROUTING_RULES,
  minInitialTools: 8,
  maxInitialTools: 15,
};

const HARNESS_MIN_EXPOSURE = deriveBuiltinPresetExposure("harness-min");
const GENERAL_EXPOSURE = deriveBuiltinPresetExposure("general");

// ─── Preset definitions ──────────────────────────────────────────

export const BUILTIN_AGENT_PRESETS: Record<BuiltinPresetName, AgentPreset> = {
  "harness-min": {
    name: "harness-min",
    label: "Minimal Agent Harness",
    description: "Domain-neutral orchestration with the minimal reusable tool surface.",
    promptSections: ["harness-base", "orchestration", "tone"],
    builtinTools: HARNESS_MIN_EXPOSURE.builtinTools,
    initialToolNames: INITIAL_GENERAL_TOOLS,
    initialToolRouting: GENERAL_INITIAL_TOOL_ROUTING,
    defaultPermissionRules: HARNESS_MIN_EXPOSURE.defaultPermissionRules,
  },
  general: {
    name: "general",
    label: "General Orchestrator",
    description:
      "Domain-agnostic orchestration for research, operations, automation, and long-running tasks.",
    promptSections: ["base", "orchestration", "browser", "control-surfaces", "tone"],
    builtinTools: GENERAL_EXPOSURE.builtinTools,
    initialToolNames: INITIAL_GENERAL_TOOLS,
    initialToolRouting: GENERAL_INITIAL_TOOL_ROUTING,
    defaultPermissionRules: GENERAL_EXPOSURE.defaultPermissionRules,
  },
};

export const DEFAULT_AGENT_PRESET: AgentPresetName = "harness-min";
/** @deprecated Product hosts should ship a module declaring `defaultPreset`. */
export const DEFAULT_CLI_PRESET: AgentPresetName = DEFAULT_AGENT_PRESET;

/** List the built-in preset names. Module-contributed presets live in the composition. */
export function listPresetNames(): string[] {
  return [...AGENT_PRESET_NAMES];
}

export function resolveAgentPreset(name?: string): AgentPreset {
  const resolvedName = name ?? DEFAULT_AGENT_PRESET;
  const builtin = BUILTIN_AGENT_PRESETS[resolvedName as BuiltinPresetName];
  if (builtin) return builtin;
  const allowed = listPresetNames().join(", ");
  throw new Error(`Unknown agent preset "${resolvedName}". Available presets: ${allowed}`);
}

/** Prompt-section capability links are contributed by builtin exposure metadata. */
const TOOL_GATED_SECTIONS = deriveToolGatedPromptSections();

export interface BuildPresetSystemPromptOptions {
  fullAccess?: boolean;
  activeToolNames?: readonly string[];
  platform?: NodeJS.Platform;
  promptSections?: Readonly<Record<string, string>>;
  toolCatalog?: readonly BuiltinTool[];
}

function isActiveToolNamesList(
  value: BuildPresetSystemPromptOptions | readonly string[] | undefined,
): value is readonly string[] {
  return Array.isArray(value);
}

function platformShellGuidance(platform: NodeJS.Platform): string {
  if (platform !== "win32") return "";
  return [
    "# Windows Shell Guidance",
    "- On Windows, Bash uses Git Bash when it is available. Prefer Bash for ordinary shell commands, git operations, package-manager commands, tests, and POSIX-style command lines.",
    "- Do not choose PowerShell merely because the OS is Windows. Use PowerShell only when the user explicitly asks for it or the task requires PowerShell-specific cmdlets, Windows APIs, registry access, or `.ps1` behavior.",
    "- When writing Bash commands on Windows, use Git Bash paths such as `/d/github/project` instead of PowerShell-only syntax or raw `D:\\...` paths inside `cd` commands.",
  ].join("\n");
}

/**
 * Build the full system prompt for a preset by loading and joining its sections.
 *
 * `activeToolNames` (the turn's effective tool set, post capability-override
 * filtering) gates tool-coupled sections: the "browser" section is dropped when
 * no browser tool is active, so the browser capability is a single on/off unit
 * (tools + usage instructions disappear together). Omit `activeToolNames` to
 * include all sections (e.g. when assembling a generic/preview prompt).
 */
export function buildPresetSystemPrompt(
  preset: AgentPreset,
  optionsOrActiveToolNames?: BuildPresetSystemPromptOptions | readonly string[],
): string {
  return buildPresetSystemPromptWithSections(preset, optionsOrActiveToolNames).text;
}

export function buildPresetSystemPromptWithSections(
  preset: AgentPreset,
  optionsOrActiveToolNames?: BuildPresetSystemPromptOptions | readonly string[],
): { text: string; sections: ResolvedPromptSection[] } {
  let sections = preset.promptSections;
  const options: BuildPresetSystemPromptOptions = isActiveToolNamesList(optionsOrActiveToolNames)
    ? { activeToolNames: optionsOrActiveToolNames }
    : (optionsOrActiveToolNames ?? {});
  const activeToolNames = options.activeToolNames;
  if (activeToolNames) {
    const active = new Set(activeToolNames);
    sections = sections.filter((s) => {
      const gate = options.toolCatalog
        ? deriveToolGatedPromptSections(options.toolCatalog)[s]
        : TOOL_GATED_SECTIONS[s];
      return !gate || gate.some((t) => active.has(t));
    });
  }
  const parts = sections.map((name) => ({
    name: `preset:${name}`,
    text: loadSection(name, options.promptSections, options),
  }));
  const shell = platformShellGuidance(options.platform ?? process.platform);
  // Empty configured parts still occupy their original separator positions.
  const text = [parts.map(({ text }) => text).join("\n\n"), shell].filter(Boolean).join("\n\n");
  if (shell) parts.push({ name: "preset-platform-shell", text: shell });
  return { text, sections: parts };
}

/**
 * Composition-era tool-name resolution: the caller resolves the preset
 * object first (resolvePresetFromComposition) and passes explicit
 * adjusters instead of whole capability modules.
 */
export function resolveToolNamesForPreset(options: {
  preset: AgentPreset;
  host?: string;
  enabledBuiltinTools?: readonly string[];
  disabledBuiltinTools?: readonly string[];
  adjusters?: readonly ((names: Set<string>, context: CapabilityToolSelectionContext) => void)[];
}): string[] {
  const names = new Set(options.preset.builtinTools);
  for (const name of options.enabledBuiltinTools ?? []) {
    names.add(name);
  }
  for (const adjust of options.adjusters ?? []) {
    adjust(names, { preset: options.preset.name, host: options.host });
  }
  for (const name of options.disabledBuiltinTools ?? []) {
    names.delete(name);
  }
  return [...names];
}

export function resolveBuiltinToolNames(options?: {
  preset?: string;
  host?: string;
  enabledBuiltinTools?: string[];
  disabledBuiltinTools?: string[];
}): string[] {
  return resolveToolNamesForPreset({
    preset: resolveAgentPreset(options?.preset),
    host: options?.host,
    enabledBuiltinTools: options?.enabledBuiltinTools,
    disabledBuiltinTools: options?.disabledBuiltinTools,
  });
}
