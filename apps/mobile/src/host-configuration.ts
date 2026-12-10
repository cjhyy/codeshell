import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkbenchApi } from "./workbench-api";

/**
 * The subset of the Host's `/api/v1/configuration` snapshot the App shows.
 * The Desktop web client reads the same resource; credentials never appear.
 */
export type ParameterValue = string | number | boolean;
export interface ConnectionEdit {
  id: string;
  catalogId: string;
  model: string;
  expectedRevision: string | null;
  baseUrl?: string;
  apiKey?: string;
  paramValues?: Record<string, ParameterValue | null>;
}
export interface HostConnection {
  revision?: string;
  paramValues?: Record<string, ParameterValue>;
  unavailableParameters?: string[];
  id: string;
  catalogId: string;
  tag: string;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  needsKey: boolean;
}

export interface HostModelPreset {
  value: string;
  label: string;
  maxContextTokens?: number;
  supportsVision?: boolean;
  parameters?: Array<{
    name: string;
    label: string;
    control: "enum" | "number" | "toggle";
    options?: string[];
    min?: number;
    max?: number;
    default?: ParameterValue;
  }>;
}

export interface HostConfiguration {
  workspace: { path: string; settingsScope?: "local" | "user"; skillDirectories: string[] };
  defaults: {
    text?: string;
    auxText?: string;
    permissionMode?: "default" | "acceptEdits" | "bypassPermissions" | "plan";
  };
  connections: HostConnection[];
  catalog: Array<{
    id: string;
    displayName: string;
    adapterKind?: string;
    defaultBaseUrl?: string;
    needsKey?: boolean;
    modelPresets?: HostModelPreset[];
  }>;
  canEditModelConnections?: boolean;
  /** Older Desktop hosts can still edit skills and defaults without a plugin inventory. */
  plugins?: Array<{ name: string; enabled: boolean }>;
  skills: Array<{
    name: string;
    description: string;
    source: string;
    enabled: boolean;
    disabledReason?: string;
  }>;
  mcpServers: Array<{ name: string; transport: string; enabled: boolean }>;
  restartRequired: boolean;
}

const PATH = "/api/v1/configuration";

/**
 * The last snapshot read per computer and workspace, so returning to Settings
 * shows it at once while a fresh read runs. Keyed by the computer's API object:
 * another computer never sees this one's settings.
 */
const snapshots = new WeakMap<WorkbenchApi, Map<string, HostConfiguration>>();
const snapshotKey = (path: string, cwd: string | undefined) => JSON.stringify([path, cwd ?? null]);
export function cachedHostConfiguration(
  api: WorkbenchApi,
  path: string,
  cwd: string | undefined,
): HostConfiguration | null {
  return snapshots.get(api)?.get(snapshotKey(path, cwd)) ?? null;
}
export function rememberHostConfiguration(
  api: WorkbenchApi,
  path: string,
  cwd: string | undefined,
  value: HostConfiguration,
): void {
  let entries = snapshots.get(api);
  if (!entries) snapshots.set(api, (entries = new Map()));
  entries.set(snapshotKey(path, cwd), value);
}

function valid(value: HostConfiguration, global: boolean): HostConfiguration {
  if (
    !value ||
    !value.workspace ||
    (global
      ? value.workspace.settingsScope !== "user" || value.workspace.path !== ""
      : !value.workspace.path || value.workspace.settingsScope === "user") ||
    !value.defaults ||
    !Array.isArray(value.connections) ||
    !Array.isArray(value.catalog) ||
    !Array.isArray(value.skills) ||
    (value.plugins !== undefined && !Array.isArray(value.plugins)) ||
    !Array.isArray(value.mcpServers)
  )
    throw new Error("电脑返回了无效的设置，请刷新后重试。");
  return value;
}

export function connectionLabel(
  configuration: Pick<HostConfiguration, "catalog"> | null | undefined,
  connection: Pick<HostConnection, "catalogId" | "model">,
) {
  const provider = configuration?.catalog.find((item) => item.id === connection.catalogId);
  const preset = provider?.modelPresets?.find((item) => item.value === connection.model);
  return {
    provider: provider?.displayName ?? connection.catalogId,
    adapterKind: provider?.adapterKind ?? connection.catalogId,
    preset,
  };
}

/** Reads one workspace's configuration and applies writes from the snapshot they return. */
export function useHostConfiguration(
  api: WorkbenchApi,
  cwd: string | undefined,
  enabled = true,
  global = false,
) {
  const path = global ? PATH + "/global" : PATH;
  const [value, setValue] = useState<HostConfiguration | null>(() =>
    enabled ? cachedHostConfiguration(api, path, cwd) : null,
  );
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  const writing = useRef(false);

  const refresh = useCallback(async () => {
    if (!enabled || writing.current) return;
    const id = ++request.current;
    setLoading(true);
    setError("");
    try {
      const next = valid(await api.read<HostConfiguration>(path, cwd), global);
      if (id === request.current) {
        rememberHostConfiguration(api, path, cwd, next);
        setValue(next);
        return next;
      }
    } catch (cause) {
      if (id === request.current)
        setError(cause instanceof Error ? cause.message : "无法读取电脑设置。");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [api, cwd, enabled, path, global]);

  useEffect(() => {
    setValue(enabled ? cachedHostConfiguration(api, path, cwd) : null);
    setSaving(false);
    setLoading(false);
    writing.current = false;
    if (enabled) void refresh();
    return () => {
      request.current++;
    };
  }, [api, path, cwd, enabled, refresh]);

  const write = useCallback(
    async (
      change:
        | ({ resource: "connections" } & ConnectionEdit)
        | {
            resource: "permissions";
            mode: NonNullable<HostConfiguration["defaults"]["permissionMode"]>;
          }
        | { resource: "defaults"; text?: string; auxText?: string | null }
        | { resource: "skills" | "plugins" | "mcp"; name: string; enabled: boolean },
    ) => {
      if (!enabled || !value || writing.current) return false;
      const workspace = value.workspace.path;
      const id = ++request.current;
      writing.current = true;
      setLoading(false);
      setSaving(true);
      setError("");
      try {
        let next: HostConfiguration;
        if (change.resource === "mcp" && !global) {
          const result = await api.put<{
            workspacePath: string;
            servers: HostConfiguration["mcpServers"];
          }>(
            `/api/v1/mcp/servers/${encodeURIComponent(change.name)}/enabled`,
            { enabled: change.enabled },
            workspace,
          );
          if (result.workspacePath !== workspace || !Array.isArray(result.servers))
            throw new Error("电脑返回的 MCP 设置无效，请刷新。");
          const server = result.servers.find((item) => item.name === change.name);
          if (!server || server.enabled !== change.enabled)
            throw new Error("电脑未应用此更改，请刷新后查看服务状态。");
          next = {
            ...value,
            mcpServers: value.mcpServers.map((item) =>
              item.name === server.name ? { ...item, enabled: server.enabled } : item,
            ),
          };
        } else {
          const { resource, ...body } = change;
          next = valid(
            await api.put<HostConfiguration>(`${path}/${resource}`, body, workspace),
            global,
          );
        }
        if (id !== request.current) return false;
        if (next.workspace.path !== workspace) throw new Error("项目已切换，请刷新设置。");
        rememberHostConfiguration(api, path, cwd, next);
        setValue(next);
        return true;
      } catch (cause) {
        if (id === request.current) setError(cause instanceof Error ? cause.message : "保存失败。");
        return false;
      } finally {
        if (id === request.current) {
          writing.current = false;
          setSaving(false);
        }
      }
    },
    [api, enabled, value, global, path, cwd],
  );

  return { value, error, loading, saving, refresh, write };
}
