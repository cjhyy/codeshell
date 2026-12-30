import { currentWorkbenchText } from "./workbench-i18n.js";
import { api, browserId } from "./auth.js";
import { apiUrl } from "./api-context.js";

export interface HubConnection {
  id: string;
  revision?: string;
  catalogId: string;
  tag: string;
  model: string;
  baseUrl: string;
  accountModel?: boolean;
  hasApiKey: boolean;
  needsKey: boolean;
  /** Safe, declared scalar values only; credentials never appear here. */
  paramValues?: Record<string, string | number | boolean>;
  unavailableParameters?: string[];
}

export interface HubModelParameter {
  name: string;
  label: string;
  control: "enum" | "number" | "toggle";
  options?: string[];
  min?: number;
  max?: number;
  default?: string | number | boolean;
}

export interface HubModelPreset {
  value: string;
  label: string;
  maxContextTokens?: number;
  supportsVision?: boolean;
  parameters: HubModelParameter[];
}

export interface HubCatalogEntry {
  id: string;
  displayName: string;
  adapterKind: string;
  defaultBaseUrl: string;
  needsKey: boolean;
  modelPresets?: HubModelPreset[];
}

export interface HubSkill {
  name: string;
  description: string;
  source: "project" | "user" | "plugin" | "panel-app";
  enabled: boolean;
  disabledReason?: string;
}

export interface HubConfiguration {
  workspace: { path: string; settingsScope: "local"; skillDirectories: string[] };
  defaults: { text?: string; auxText?: string };
  connections: HubConnection[];
  catalog: HubCatalogEntry[];
  skills: HubSkill[];
  mcpServers: { name: string; transport: string; enabled: boolean }[];
  restartRequired: boolean;
}

/** The catalog preset's display name ("OpenAI: GPT-6.1 Sol"), else the raw model id. */
export function connectionModelLabel(
  configuration: Pick<HubConfiguration, "catalog"> | null | undefined,
  connection: Pick<HubConnection, "catalogId" | "model" | "accountModel">,
): string {
  if (connection.accountModel) return currentWorkbenchText("accountModel");
  const provider = configuration?.catalog.find((item) => item.id === connection.catalogId);
  return (
    provider?.modelPresets?.find((item) => item.value === connection.model)?.label ??
    connection.model
  );
}

export interface ConnectionDraft {
  expectedRevision?: string | null;
  id: string;
  catalogId: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  /** The public URL can omit private URL credentials; never echo it unchanged. */
  originalBaseUrl?: string;
  /** A patch created only by explicit parameter edits; null clears one value. */
  paramValues?: Record<string, string | number | boolean | null>;
}

/** A blank key means keep the server's credential; secrets are never loaded into a draft. */
export function connectionDraft(connection?: HubConnection): ConnectionDraft {
  return {
    expectedRevision: connection ? connection.revision : null,
    id: connection?.id ?? "",
    catalogId: connection?.catalogId ?? "",
    model: connection?.model ?? "",
    baseUrl: connection?.baseUrl ?? "",
    ...(connection ? { originalBaseUrl: connection.baseUrl ?? "" } : {}),
    apiKey: "",
  };
}

export function connectionPayload(draft: ConnectionDraft): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    id: draft.id.trim(),
    catalogId: draft.catalogId,
    model: draft.model.trim(),
  };
  if (draft.originalBaseUrl === undefined || draft.baseUrl.trim() !== draft.originalBaseUrl.trim())
    payload.baseUrl = draft.baseUrl.trim();
  if (draft.expectedRevision !== undefined) payload.expectedRevision = draft.expectedRevision;
  if (draft.apiKey.trim()) payload.apiKey = draft.apiKey.trim();
  if (draft.paramValues && Object.keys(draft.paramValues).length)
    payload.paramValues = draft.paramValues;
  return payload;
}

function checkConfiguration(value: HubConfiguration): HubConfiguration {
  if (
    !value ||
    typeof value.workspace?.path !== "string" ||
    !value.defaults ||
    !Array.isArray(value.connections) ||
    !Array.isArray(value.catalog) ||
    !Array.isArray(value.skills) ||
    !Array.isArray(value.mcpServers) ||
    !Array.isArray(value.workspace.skillDirectories)
  ) {
    throw new Error(currentWorkbenchText("manageInvalidSettingsResponse"));
  }
  return value;
}

export async function readConfiguration(signal?: AbortSignal): Promise<HubConfiguration> {
  return checkConfiguration(await api("/api/v1/configuration", { signal }));
}

async function updateConfiguration(
  resource: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<HubConfiguration> {
  return checkConfiguration(
    await api(`/api/v1/configuration/${resource}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  );
}

export function saveConnection(draft: ConnectionDraft, signal?: AbortSignal) {
  return updateConfiguration("connections", connectionPayload(draft), signal);
}

export function saveDefaults(
  defaults: { text?: string; auxText?: string | null },
  signal?: AbortSignal,
) {
  return updateConfiguration("defaults", defaults, signal);
}

/**
 * Only the defaults this form changed from the saved values it shows. The Hub
 * merges them under its configuration lock, so a form opened before another
 * device's save cannot write back that device's field with a stale value.
 */
export function changedDefaults(
  saved: { text?: string | null; auxText?: string | null },
  text: string,
  auxText: string,
): { text?: string; auxText?: string | null } {
  return {
    ...(text !== (saved.text ?? "") ? { text } : {}),
    ...(auxText !== (saved.auxText ?? "") ? { auxText: auxText || null } : {}),
  };
}

export function setSkillEnabled(name: string, enabled: boolean, signal?: AbortSignal) {
  return updateConfiguration("skills", { name, enabled }, signal);
}

export async function readSkill(name: string, signal?: AbortSignal): Promise<string> {
  const result = await api<{ name: string; content: string }>(
    `/api/v1/configuration/skill?name=${encodeURIComponent(name)}`,
    { signal },
  );
  if (result.name !== name || typeof result.content !== "string") {
    throw new Error(currentWorkbenchText("manageInvalidSkillResponse"));
  }
  return result.content;
}

export function filterSkills(skills: HubSkill[], query: string): HubSkill[] {
  const needle = query.trim().toLocaleLowerCase();
  return skills.filter(
    (skill) =>
      !needle ||
      skill.name.toLocaleLowerCase().includes(needle) ||
      skill.description.toLocaleLowerCase().includes(needle),
  );
}

export function configurationErrorMessage(cause: unknown): string {
  const message =
    cause instanceof Error ? cause.message : currentWorkbenchText("manageConfigurationSaveFailed");
  const translated: Record<string, string> = {
    "provide an API key when changing the endpoint origin": currentWorkbenchText(
      "manageNewEndpointNeedsKey",
    ),
    "baseUrl must be an HTTP(S) URL without credentials, query or fragment": currentWorkbenchText(
      "manageInvalidProviderUrl",
    ),
    "enable the owning plugin on the server first": currentWorkbenchText(
      "manageEnableSkillPluginFirst",
    ),
    "select an existing text connection": currentWorkbenchText("manageModelConnectionGone"),
    "configuration request failed": currentWorkbenchText("manageConfigurationOutcomeUnknown"),
    "too many model connections": currentWorkbenchText("manageTooManyModelConnections"),
    "skill not found": currentWorkbenchText("manageSkillNoLongerOnServer"),
    "unknown text provider": currentWorkbenchText("manageProviderUnavailable"),
    "existing connection provider cannot be changed": currentWorkbenchText(
      "manageProviderCannotChange",
    ),
  };
  if (translated[message]) return translated[message];
  const invalid = /^(id|catalogId|model|text|auxText|apiKey) is invalid$/.exec(message);
  if (invalid) return currentWorkbenchText("manageInvalidModelConnectionFields");
  return message;
}

export interface ModelProbeResult {
  ok: boolean;
  connectionId: string;
  model: string;
  latencyMs: number;
  checkedAt: string;
  code: string;
  message: string;
  status?: number;
}

export async function deleteConnection(
  id: string,
  replacementText?: string,
  signal?: AbortSignal,
  expectedRevision?: string,
) {
  return checkConfiguration(
    await api("/api/v1/configuration/connections", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        ...(replacementText ? { replacementText } : {}),
        ...(expectedRevision ? { expectedRevision } : {}),
      }),
      signal,
    }),
  );
}

export async function probeConnection(id: string, signal?: AbortSignal): Promise<ModelProbeResult> {
  const requestId = browserId();
  const probeUrl = apiUrl("/api/v1/configuration/connections/probe");
  const cancelUrl = apiUrl("/api/v1/configuration/connections/probe/cancel");
  let result: ModelProbeResult;
  try {
    result = await api<ModelProbeResult>(probeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, requestId }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      // Explicit cancellation also works through proxies/runtimes that keep HTTP sockets alive.
      await api(cancelUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId }),
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
    }
    throw error;
  }
  if (
    !result ||
    result.connectionId !== id ||
    typeof result.ok !== "boolean" ||
    typeof result.message !== "string" ||
    typeof result.code !== "string" ||
    !Number.isFinite(result.latencyMs)
  )
    throw new Error(currentWorkbenchText("manageInvalidProbeResponse"));
  return result;
}
