import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { connectionLabel, type HostConfiguration } from "./host-configuration";

export interface ModelOption {
  provider: string;
  publisher?: string;
  value: string;
  label: string;
  detail?: string;
}

const publisherNames = new Map(
  Object.entries({
    openai: "OpenAI",
    anthropic: "Anthropic",
    google: "Google",
    deepseek: "DeepSeek",
    moonshotai: "Moonshot AI",
    "x-ai": "xAI",
    "z-ai": "Z.ai",
    qwen: "Qwen",
    "meta-llama": "Meta",
    meta: "Meta",
    minimax: "MiniMax",
  }),
);

/** OpenRouter model IDs carry the publisher namespace, including its ~publisher aliases. */
export function modelPublisher(adapterKind: string, model: string): string | undefined {
  if (adapterKind !== "openrouter") return undefined;
  const match = /^~?([^/\s]+)\/[^/\s]/.exec(model);
  if (!match) return undefined;
  return publisherNames.get(match[1]) ?? match[1];
}

export function contextSize(tokens?: number) {
  if (!tokens) return undefined;
  return tokens >= 1_000_000
    ? `${+(tokens / 1_000_000).toFixed(1)}M 上下文`
    : `${Math.round(tokens / 1000)}K 上下文`;
}

export function modelOptions(
  config: HostConfiguration | null,
  runtimes: RemoteApp["runtimeModels"] = [],
  nativePrefix = "",
): ModelOption[] {
  const native = (config?.connections ?? [])
    .filter((c) => c.tag === "text")
    .map((c) => {
      const { provider, adapterKind, preset } = connectionLabel(config, c);
      return {
        provider,
        publisher: modelPublisher(adapterKind, c.model),
        value: nativePrefix + c.id,
        label: preset?.label ?? c.model,
        detail: [
          c.id,
          preset?.supportsVision ? "支持图片" : undefined,
          contextSize(preset?.maxContextTokens),
          c.needsKey && !c.hasApiKey ? "缺少密钥" : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
      };
    });
  return [
    ...native,
    ...runtimes.map((m) => ({
      provider: m.kind === "codex" ? "Codex" : "Claude Code",
      value: m.key,
      label: m.label,
      detail: [m.provider !== m.kind ? m.provider : undefined, contextSize(m.maxContextTokens)]
        .filter(Boolean)
        .join(" · "),
    })),
  ];
}
