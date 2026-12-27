import { createHash } from "node:crypto";
import type { ChannelAdapter } from "./channel.js";
import type { ConfiguredChannel } from "./config.js";

const configured = new WeakMap<ChannelAdapter, string>();

/** Keep delivery credentials out of the inbox and out of the model's origin
 * fields. A new bot must not inherit pending answers addressed to its predecessor.
 * Existing adapter-provided account identities survive token renewal. */
export function bindInboxAccount(
  adapter: ChannelAdapter,
  config: ConfiguredChannel,
): ChannelAdapter {
  if (!adapter.accountId) {
    const { allowedUserIds: _users, allowedTargetIds: _targets, ...transport } = config;
    const key = JSON.stringify(Object.entries(transport).sort(([a], [b]) => a.localeCompare(b)));
    configured.set(adapter, createHash("sha256").update(key).digest("hex"));
  }
  return adapter;
}

export function inboxAccount(adapter: ChannelAdapter) {
  return adapter.accountId ?? configured.get(adapter);
}
