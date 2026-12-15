import { phoneText } from "./phone-messages";
import { HostAccessLost } from "./display-state";
import { useMemo, useCallback, useEffect, useRef, useState } from "react";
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

// An implicit "current workspace" can change on the desktop without a path change.
const snapshotKey = (path: string, cwd: string | undefined) => JSON.stringify([path, cwd ?? null]);
export function cachedHostConfiguration(api: WorkbenchApi, path: string, cwd: string | undefined) {
  return api.display.get<HostConfiguration>(snapshotKey(path, cwd)) ?? null;
}
export function rememberHostConfiguration(
  api: WorkbenchApi,
  path: string,
  cwd: string | undefined,
  value: HostConfiguration,
) {
  if (path === PATH + "/global" || (cwd && value.workspace.path === cwd))
    api.display.remember(snapshotKey(path, cwd), value);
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
    throw new Error(phoneText("invalidHostSettings"));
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
  const resource = useMemo(
    () => ({ path, cwd, display: api.display, enabled }),
    [api.display, path, cwd, enabled],
  );
  const [snapshot, setSnapshot] = useState<{
    resource: typeof resource;
    value: HostConfiguration | null;
    verified: boolean;
  }>();
  const current = snapshot?.resource === resource ? snapshot : undefined;
  const value = current ? current.value : enabled ? cachedHostConfiguration(api, path, cwd) : null;
  const verified = current?.verified === true;
  const [pulling, setPulling] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  const writing = useRef(false);

  const refresh = useCallback(
    async (manual = false) => {
      if (!enabled || writing.current) return;
      const id = ++request.current;
      setLoading(true);
      setPulling(manual);
      setSnapshot((previous) => ({
        resource,
        verified: false,
        value:
          api.display.owner && (global || cwd) && previous?.resource === resource
            ? previous.value
            : cachedHostConfiguration(api, path, cwd),
      }));
      setError("");
      try {
        const load = () => api.read<HostConfiguration>(path, cwd);
        const next = valid(
          await (global || cwd ? api.display.read(snapshotKey(path, cwd), load) : load()),
          global,
        );
        if (!global && cwd && next.workspace.path !== cwd)
          throw new HostAccessLost(phoneText("settingsProjectChanged"));
        if (id === request.current) {
          rememberHostConfiguration(api, path, cwd, next);
          setSnapshot({ resource, value: next, verified: true });
          return next;
        }
      } catch (cause) {
        if (id === request.current) {
          if (cause instanceof HostAccessLost) {
            api.display.forget(snapshotKey(path, cwd));
            setSnapshot({ resource, value: null, verified: false });
          }
          setError(cause instanceof Error ? cause.message : phoneText("hostSettingsUnavailable"));
        }
      } finally {
        if (id === request.current) setLoading(false);
      }
    },
    [api, cwd, enabled, path, global, resource],
  );

  useEffect(() => {
    setError("");
    setSnapshot(undefined);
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
      if (!enabled || !verified || !value || writing.current) return false;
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
            throw new Error(phoneText("invalidMcpSettings"));
          const server = result.servers.find((item) => item.name === change.name);
          if (!server || server.enabled !== change.enabled)
            throw new Error(phoneText("mcpUpdateFailed"));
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
        if (next.workspace.path !== workspace) throw new Error(phoneText("settingsProjectChanged"));
        rememberHostConfiguration(api, path, cwd, next);
        setSnapshot({ resource, value: next, verified: true });
        return true;
      } catch (cause) {
        if (id === request.current) {
          if (cause instanceof HostAccessLost) {
            api.display.forget(snapshotKey(path, cwd));
            setSnapshot({ resource, value: null, verified: false });
          }
          setError(cause instanceof Error ? cause.message : phoneText("couldNotSave"));
        }
        return false;
      } finally {
        if (id === request.current) {
          writing.current = false;
          setSaving(false);
        }
      }
    },
    [api, enabled, value, global, path, cwd, verified, resource],
  );

  return { value, error, loading, pulling: pulling && loading, saving, verified, refresh, write };
}
