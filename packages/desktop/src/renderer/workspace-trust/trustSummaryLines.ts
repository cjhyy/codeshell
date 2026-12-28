import type { ProjectTrustSummary } from "@cjhyy/code-shell-core/internal";
import { fromSettingsPermissionMode, permissionLabelKey } from "../chat/PermissionPill";
import type { TFunction } from "../i18n/I18nProvider";
import type { TranslationKey } from "../i18n/dict";

/** What trusting the project switches on, one line each. Empty when there is nothing. */
export function trustSummaryLines(summary: ProjectTrustSummary, t: TFunction): string[] {
  const line = (key: TranslationKey, value: number | boolean | string[]): string[] => {
    if (Array.isArray(value)) return value.length ? [t(key, { names: value.join(", ") })] : [];
    return value ? [t(key, { n: Number(value) })] : [];
  };
  return [
    ...(summary.defaultPermission === undefined
      ? []
      : [
          t("auto.trust.riskDefaultPermission", {
            mode: t(permissionLabelKey(fromSettingsPermissionMode(summary.defaultPermission))),
          }),
        ]),
    ...line("auto.trust.riskPermissions", summary.permissionRules),
    ...line("auto.trust.riskHooks", summary.hooks),
    ...line("auto.trust.riskSetup", summary.setupScripts),
    ...line("auto.trust.riskMcp", summary.mcpServers),
    ...line("auto.trust.riskEnv", summary.envKeys),
    ...line("auto.trust.riskCredentialEnv", summary.credentialEnvKeys),
    ...line("auto.trust.riskCredentialUse", summary.credentialsWithoutAsking),
    ...line("auto.trust.riskModels", summary.modelConnections),
    ...line("auto.trust.riskSandbox", summary.sandbox),
    ...line("auto.trust.riskCapabilities", summary.capabilities),
    ...line("auto.trust.riskPanels", summary.panels),
    ...line("auto.trust.riskOther", summary.otherSettings),
    ...summary.agents.map((config) =>
      t("auto.trust.riskAgent", {
        agent: config.agent === "codex" ? "Codex" : "Claude Code",
        items: [
          ...line("auto.trust.riskAgentHooks", config.hooks),
          ...line("auto.trust.riskAgentMcp", config.mcpServers),
          ...line("auto.trust.riskAgentCommands", config.commands),
          ...line("auto.trust.riskAgentOther", config.otherSettings),
        ].join("; "),
      }),
    ),
    ...line("auto.trust.riskUnreadable", summary.unreadable),
    ...line("auto.trust.skippedInstructions", summary.skippedInstructions ?? []),
  ];
}
