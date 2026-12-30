import React from "react";
import { useAccountSession } from "./AccountSessionProvider.js";
import { useFieldFeedback } from "./useFieldFeedback.js";
import { currentWorkbenchText, useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";

// The account service accepts these three providers. Suggestions are local so opening the
// dialog never sends a key or probes a provider. Keep provider-specific API IDs intact.
const providers = {
  openai: {
    label: "OpenAI",
    keys: "https://platform.openai.com/api-keys",
    models: [
      { id: "gpt-5.4-mini", name: "GPT-5.4 mini", hint: "cloudModelEveryday" },
      { id: "gpt-5.4", name: "GPT-5.4", hint: "cloudModelAdvanced" },
    ],
  },
  deepseek: {
    label: "DeepSeek",
    keys: "https://platform.deepseek.com/api_keys",
    models: [
      { id: "deepseek-flash", name: "DeepSeek Flash", hint: "cloudModelEveryday" },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", hint: "cloudModelAdvanced" },
    ],
  },
  openrouter: {
    label: "OpenRouter",
    keys: "https://openrouter.ai/keys",
    models: [
      { id: "openai/gpt-5.4-mini", name: "GPT-5.4 mini" },
      { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      { id: "anthropic/claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
      { id: "openai/gpt-5.4", name: "GPT-5.4" },
    ],
  },
} as const;
type Provider = keyof typeof providers;
export type CloudModelDefaults = Partial<Record<Provider, string>>;
type ModelUpdate = { key: string; model?: string } | { expectedModel: string; model: string };
export interface CloudModel {
  provider: Provider;
  model: string;
}

export function cloudModelName({ provider, model }: CloudModel) {
  return providers[provider]?.models.find((item) => item.id === model)?.name ?? model;
}

// A legacy name could be an alias or a model we do not know. Offer a safe,
// explicit switch only when the account service can reuse this provider's key.
export function savedDeepSeekRecommendation(
  saved: CloudModel | null,
  defaults?: CloudModelDefaults,
): CloudModel | undefined {
  const target = defaults?.deepseek;
  if (
    !target ||
    saved?.provider !== "deepseek" ||
    saved.model === target ||
    providers.deepseek.models.some((model) => model.id === saved.model)
  )
    return;
  return { provider: saved.provider, model: target };
}

function initialChoice(
  provider: Provider,
  saved: CloudModel | null,
  defaults?: CloudModelDefaults,
) {
  const { models } = providers[provider];
  if (saved?.provider !== provider) return defaults?.[provider] || models[0].id;
  // Keep a legacy name as a selectable option without exposing a required ID
  // field when the user only wants to return to the recommendation.
  if (savedDeepSeekRecommendation(saved, defaults)) return saved.model;
  // A previously configured model outside the shortlist stays editable.
  return models.find((item) => item.id === saved.model)?.id ?? "";
}

export function CloudModelButton({
  model,
  loading,
  offline,
  onClick,
}: {
  model: CloudModel | null;
  loading: boolean;
  offline?: boolean;
  onClick: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  return (
    <button
      className="model-button cloud-model-button"
      disabled={loading}
      aria-haspopup="dialog"
      title={model?.model ?? translate("cloudModelService")}
      onClick={onClick}
    >
      <WorkbenchIcon name="layers" />
      <span>
        {offline
          ? translate("retry")
          : loading && !model
            ? translate("connecting")
            : model
              ? cloudModelName(model)
              : translate("cloudConnectModel")}
      </span>
      <WorkbenchIcon name="chevron" />
    </button>
  );
}

export function CloudModelDialog({
  model,
  defaults,
  onChange,
  onDismiss,
}: {
  model: CloudModel | null;
  defaults?: CloudModelDefaults;
  onChange: (next: CloudModel | null) => void;
  onDismiss: () => void;
}) {
  const { request } = useAccountSession();
  const { translate } = useWorkbenchLanguage();
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [provider, setProvider] = React.useState<Provider>(model?.provider ?? "openai");
  const [choice, setChoice] = React.useState<string>(() =>
    initialChoice(provider, model, defaults),
  );
  const [manual, setManual] = React.useState(false);
  const [replaceKey, setReplaceKey] = React.useState(false);
  const existing = model?.provider === provider ? model : null;
  // The original service requires both fields. Only reuse a credential when the server
  // advertises key-only setup and the provider still matches the saved account model.
  const savedKey = existing && defaults?.[provider] && !replaceKey ? existing : null;
  const automatic = !existing && !manual;
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const fields = useFieldFeedback<"model" | "key">();
  const service = providers[provider];
  const recommendation = savedDeepSeekRecommendation(savedKey, defaults);
  const selected = service.models.find((item) => item.id === choice);
  const extraOptions = [
    ...new Set([defaults?.[provider], recommendation && savedKey?.model, choice]),
  ].filter((id): id is string => !!id && !service.models.some((item) => item.id === id));
  const hintId = React.useId();
  const keyId = React.useId();
  const titleId = React.useId();

  React.useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const update = async (change: ModelUpdate | null) => {
    if (saving) return;
    setError("");
    fields.clear();
    setSaving(true);
    try {
      if (change) {
        onChange(await request<CloudModel>("/chat/model", "PUT", { ...change, provider }));
      } else {
        await request("/chat/model", "DELETE", {});
        onChange(null);
      }
      onDismiss();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : currentWorkbenchText(change ? "cloudSaveModelFailed" : "cloudRemoveModelFailed"),
      );
      setSaving(false);
    }
  };

  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setError("");
    const data = new FormData(event.currentTarget);
    const name = choice || String(data.get("model") ?? "").trim();
    const key = String(data.get("key") ?? "").trim();
    if (!name) return fields.report("model", translate("cloudModelRequired"));
    // Model IDs are shown in the composer and saved in plain text. Reject a misplaced key.
    if (name.startsWith("sk-")) return fields.report("model", translate("cloudModelKeyInId"));
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,100}$/.test(name))
      return fields.report("model", translate("cloudModelInvalid"));
    if (savedKey) {
      void update({ expectedModel: savedKey.model, model: name });
      return;
    }
    if (!key) return fields.report("key", translate("cloudKeyRequired"));
    if (!/^sk-[A-Za-z0-9_-]{20,400}$/.test(key))
      return fields.report("key", translate("cloudKeyInvalid", { provider: service.label }));
    void update(automatic && defaults?.[provider] ? { key } : { model: name, key });
  };

  return (
    <dialog
      ref={dialog}
      className="environment-dialog cloud-model-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onDismiss();
      }}
    >
      <header>
        <h2 id={titleId}>{translate("cloudModelService")}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={translate("close")}
          disabled={saving}
          onClick={onDismiss}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M6 6l12 12M18 6 6 18"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      <p>{translate("cloudModelHint")}</p>
      <form className="cloud-chat-model-form" noValidate onSubmit={save}>
        <fieldset className="cloud-services" disabled={saving}>
          <legend>{translate("cloudModelProvider")}</legend>
          <div>
            {(Object.keys(providers) as Provider[]).map((id) => (
              <label key={id}>
                <input
                  type="radio"
                  name="provider"
                  value={id}
                  checked={provider === id}
                  onChange={() => {
                    setProvider(id);
                    setManual(false);
                    setReplaceKey(false);
                    setChoice(initialChoice(id, model, defaults));
                    fields.clear();
                    setError("");
                  }}
                />
                <span>{providers[id].label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        {savedKey ? (
          <div className="cloud-connection-row">
            <span>{translate("cloudKeySaved")}</span>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setReplaceKey(true);
                setError("");
              }}
            >
              {translate("cloudKeyReplace")}
            </button>
          </div>
        ) : (
          <div className="cloud-key-field">
            <div>
              <label htmlFor={keyId}>API Key</label>
              <a href={service.keys} target="_blank" rel="noopener noreferrer">
                {translate("cloudGetKey")} <span aria-hidden="true">↗</span>
              </a>
            </div>
            {/* Changing providers must discard the old key. Changing models keeps it. */}
            <input
              key={provider}
              id={keyId}
              {...fields.input("key")}
              autoCapitalize="none"
              spellCheck={false}
              placeholder={
                existing && !defaults?.[provider]
                  ? translate("cloudKeyAgain")
                  : translate("cloudKeyHint", { provider: service.label })
              }
              type="password"
              autoComplete="off"
              required
              disabled={saving}
              maxLength={403}
            />
            {fields.feedback("key")}
          </div>
        )}
        {automatic ? (
          <div className="cloud-connection-row">
            <span aria-live="polite">
              {translate("cloudAutomaticModel", {
                model: cloudModelName({ provider, model: choice }),
              })}
            </span>
            <button type="button" disabled={saving} onClick={() => setManual(true)}>
              {translate("cloudChangeModel")}
            </button>
          </div>
        ) : (
          <>
            <label>
              <span className="cloud-model-label">
                {translate("cloudModelName")}
                <small id={hintId} aria-live="polite">
                  {selected && "hint" in selected ? translate(selected.hint) : null}
                </small>
              </span>
              <span className="cloud-provider">
                <select
                  aria-label={translate("cloudModelName")}
                  aria-describedby={hintId}
                  value={choice}
                  disabled={saving}
                  onChange={(event) => {
                    setChoice(event.target.value);
                    fields.clear();
                    setError("");
                  }}
                >
                  {service.models.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                  {extraOptions.map((id) => (
                    <option key={id} value={id}>
                      {cloudModelName({ provider, model: id })}
                    </option>
                  ))}
                  <option value="">{translate("cloudModelOther")}</option>
                </select>
                <WorkbenchIcon name="chevron" />
              </span>
            </label>
            {recommendation && savedKey && choice === savedKey.model && (
              <div className="cloud-connection-row">
                <span>{translate("cloudCustomModel")}</span>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void update({ expectedModel: savedKey.model, model: recommendation.model })
                  }
                >
                  {translate("cloudUseRecommended", { model: cloudModelName(recommendation) })}
                </button>
              </div>
            )}
            {!choice && (
              <label>
                {translate("cloudModelId")}
                <input
                  {...fields.input("model")}
                  aria-label={translate("cloudModelId")}
                  placeholder={translate("cloudModelIdHint", { id: service.models[0].id })}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  defaultValue={
                    model?.provider === provider &&
                    (!initialChoice(provider, model, defaults) || recommendation)
                      ? model.model
                      : ""
                  }
                  required
                  disabled={saving}
                  maxLength={101}
                />
                {fields.feedback("model")}
              </label>
            )}
          </>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="website-action-row">
          {model && (
            <button
              type="button"
              className="ghost"
              disabled={saving}
              onClick={() => void update(null)}
            >
              {translate("cloudRemoveModel")}
            </button>
          )}
          <button type="button" className="ghost" disabled={saving} onClick={onDismiss}>
            {translate("cancel")}
          </button>
          <button type="submit" className="library-button primary" disabled={saving}>
            {translate(saving ? "cloudModelSaving" : automatic ? "cloudSaveKey" : "cloudSaveModel")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
