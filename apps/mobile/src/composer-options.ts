import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { HostConfiguration } from "./host-configuration";

/** Presentation data only. The caller must bind it to the current authorized target.
 * Workspace skills alone do not imply support for slash invocation. */
export type ComposerTarget = { id: string; kind: "work" | "codex" | "claude-code" };
export type ComposerCommand = {
  command: string;
  revision?: string;
  name: string;
  description: string;
  source: string;
};

export type CommandCatalog = { target: ComposerTarget; commands: readonly ComposerCommand[] };
export function sameTarget(current?: ComposerTarget, declared?: ComposerTarget) {
  return !!current?.id && current.id === declared?.id && current.kind === declared.kind;
}

export function commandSuggestions(text: string, commands?: readonly ComposerCommand[]) {
  if (!commands || !/^\/[^\s/]*$/u.test(text)) return [];
  const needle = text.slice(1).toLowerCase();
  const matches = new Map<string, ComposerCommand | null>();
  for (const item of commands) {
    if (
      !/^\/[^\s/]+$/u.test(item.command) ||
      !/^[a-f0-9]{64}$/.test(item.revision ?? "") ||
      !item.name.trim() ||
      !item.description.trim() ||
      !item.source.trim()
    )
      continue;
    const key = item.command.toLowerCase();
    if (matches.has(key)) matches.set(key, null);
    else matches.set(key, item);
  }
  return [...matches.values()].filter(
    (item): item is ComposerCommand =>
      !!item &&
      (item.command.slice(1).toLowerCase().startsWith(needle) ||
        item.name.toLowerCase().includes(needle)),
  );
}

type Mode = RemoteApp["permissionMode"];
/** Controlled by an authorized Host selection. A mode echo is not a list of grants. */
export type PermissionPanel = {
  target: ComposerTarget;
  current: Mode;
  options: readonly {
    value: Mode;
    label: string;
    description: string;
    risk?: "normal" | "elevated" | "high";
  }[];
  request: (mode: Mode) => void;
};
export function permissionChoices(panel?: PermissionPanel) {
  if (
    !panel ||
    panel.options.length < 2 ||
    !panel.options.some((option) => option.value === panel.current) ||
    new Set(panel.options.map((option) => option.value)).size !== panel.options.length ||
    panel.options.some((option) => !option.label.trim() || !option.description.trim())
  )
    return [];
  return panel.options;
}

/** The name a person knows a model by. The key itself only when nothing names it. */
export function modelName(
  key: string,
  external: readonly { key: string; label: string }[] | undefined,
  connections: readonly { id: string; label: string }[] | undefined,
  configuration?: HostConfiguration | null,
): string {
  const listed =
    external?.find((model) => model.key === key)?.label ??
    connections?.find((model) => model.id === key)?.label;
  if (listed) return listed;
  const connection = configuration?.connections.find((c) => c?.id === key && c.tag === "text");
  if (!connection) return key;
  const provider = configuration!.catalog.find((item) => item?.id === connection.catalogId);
  const presets = provider?.modelPresets;
  const preset = Array.isArray(presets)
    ? presets.find((item) => item?.value === connection.model)
    : undefined;
  return preset?.label ?? connection.model ?? key;
}

/** Display the connection's explicit setting, never a catalog default or an inferred
 * model capability. Selecting it still sends only the selectable connection ID. */
export function configuredEffort(
  model: { id: string; label: string },
  configuration?: HostConfiguration | null,
): string | undefined {
  if (!configuration) return;
  const connections = configuration.connections.filter((c) => c?.id === model.id);
  const connection = connections[0];
  if (connections.length !== 1 || connection?.tag !== "text") return;
  const providers = configuration.catalog.filter((item) => item?.id === connection.catalogId);
  const models = providers[0]?.modelPresets;
  if (providers.length !== 1 || !Array.isArray(models)) return;
  const presets = models.filter((item) => item?.value === connection.model);
  const preset = presets[0];
  if (
    presets.length !== 1 ||
    !preset ||
    preset.label !== model.label ||
    !Array.isArray(preset.parameters)
  )
    return;
  const specs = preset.parameters.filter(
    (p) => p?.name === "reasoning" || p?.name === "reasoning_effort",
  );
  const spec = specs[0];
  if (
    specs.length !== 1 ||
    spec?.control !== "enum" ||
    (connection.unavailableParameters &&
      (!Array.isArray(connection.unavailableParameters) ||
        connection.unavailableParameters.includes(spec.name)))
  )
    return;
  const value = connection.paramValues?.[spec.name];
  return typeof value === "string" &&
    value.trim() &&
    Array.isArray(spec.options) &&
    spec.options.includes(value)
    ? value
    : undefined;
}
