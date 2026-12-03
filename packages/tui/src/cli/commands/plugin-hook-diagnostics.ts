import type { PluginHookDiagnostic } from "@cjhyy/code-shell-core/internal";

export function formatHookDiagnostic(item: PluginHookDiagnostic): string {
  switch (item.reason) {
    case "unsupported-event":
      return `${item.rawEvent}: unsupported hook event`;
    case "unsupported-type":
      return `${item.rawEvent}: unsupported hook type ${item.hookType}`;
    case "missing-file":
      return `${item.rawEvent}: missing plugin file ${item.path}`;
  }
}
