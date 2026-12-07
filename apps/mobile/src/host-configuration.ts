import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkbenchApi } from "./workbench-api";

/**
 * The subset of the Host's `/api/v1/configuration` snapshot the App shows.
 * The Desktop web client reads the same resource; credentials never appear.
 */
export interface HostConnection {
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
}

export interface HostConfiguration {
  workspace: { path: string; skillDirectories: string[] };
  defaults: { text?: string; auxText?: string };
  connections: HostConnection[];
  catalog: Array<{ id: string; displayName: string; modelPresets?: HostModelPreset[] }>;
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

function valid(value: HostConfiguration): HostConfiguration {
  if (
    !value ||
    !value.defaults ||
    !Array.isArray(value.connections) ||
    !Array.isArray(value.catalog) ||
    !Array.isArray(value.skills) ||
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
  return { provider: provider?.displayName ?? connection.catalogId, preset };
}

/** Reads one workspace's configuration and applies writes from the snapshot they return. */
export function useHostConfiguration(api: WorkbenchApi, cwd: string | undefined, enabled = true) {
  const [value, setValue] = useState<HostConfiguration | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setError("");
    try {
      const next = valid(await api.read<HostConfiguration>(PATH, cwd));
      if (id === request.current) setValue(next);
    } catch (cause) {
      if (id === request.current)
        setError(cause instanceof Error ? cause.message : "无法读取电脑设置。");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [api, cwd]);

  useEffect(() => {
    setValue(null);
    if (enabled) void refresh();
    return () => {
      request.current++;
    };
  }, [enabled, refresh]);

  const write = useCallback(
    async (resource: "defaults" | "skills", body: object) => {
      setSaving(true);
      setError("");
      try {
        const next = valid(await api.put<HostConfiguration>(`${PATH}/${resource}`, body, cwd));
        request.current++;
        setValue(next);
        return true;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "保存失败。");
        return false;
      } finally {
        setSaving(false);
      }
    },
    [api, cwd],
  );

  return { value, error, loading, saving, refresh, write };
}
