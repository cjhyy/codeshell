/**
 * Where each phone setting lives. Kept free of React Native so the navigation
 * rules can be tested on their own.
 *
 * - 账号设置 (`account`): the account plus this computer's connection.
 * - 电脑设置 (`computer`, global scope): models, default permission, Mimi, usage.
 * - 项目设置 (`workspace`, project scope): plugins, Skill, MCP and the
 *   project's own model defaults.
 * - 手机设置 (`phone`): language and notifications.
 */
export type SettingsTarget = { kind: "global" } | { kind: "project"; cwd?: string };
export type SettingsSection =
  | "workspace"
  | "computer"
  | "phone"
  | "account"
  | "plugins"
  | "skills"
  | "mcp"
  | "models"
  | "permissions"
  | "usage";

/** Entries on the computer (global) page that open a sub-page of their own. */
export const computerSections = [{ id: "models", title: "模型", icon: "cpu" }] as const;

/** Entries on a project's page; each reads and writes that project's settings. */
export const projectSections = [
  { id: "plugins", title: "插件", icon: "package" },
  { id: "skills", title: "Skill", icon: "book-open" },
  { id: "mcp", title: "MCP 服务", icon: "server" },
  { id: "models", title: "模型", icon: "cpu" },
] as const;

/** Sub-pages that read the computer's configuration snapshot. */
export function readsConfiguration(section: SettingsSection | null): boolean {
  return (
    section === "workspace" ||
    section === "computer" ||
    section === "permissions" ||
    projectSections.some((item) => item.id === section)
  );
}

/** The page one step back from `section`; `null` is the settings root. */
export function parentSettingsSection(
  section: SettingsSection | null,
  global: boolean,
): SettingsSection | null {
  if (section === "usage" || section === "permissions") return "computer";
  if (section === "models") return global ? "computer" : "workspace";
  if (section === "plugins" || section === "skills" || section === "mcp") return "workspace";
  return null;
}
