import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";
import { workbenchClient } from "../session-connection";

type Capabilities = SessionRuntimeCapabilities | null;
// Last answer per connection owner, target and model. Revisiting a Session
// shows it at once while the current answer is read; the Host still decides
// every submission.
const known = new WeakMap<object, Map<string, SessionRuntimeCapabilities>>();
function knownFor(client: object) {
  let map = known.get(client);
  if (!map) known.set(client, (map = new Map()));
  return map;
}

/**
 * `undefined` means the first read has not answered yet, `null` that it failed.
 * No dependency on the model inventory, its loading state or the selected row.
 */
export function useSessionCapabilities(
  target: RendererConfigurationTarget,
  model: string | null,
  enabled: boolean,
  settingsRevision: number,
  includeSessionMessages = false,
) {
  const client = workbenchClient();
  const hello = useSyncExternalStore(
    notify => client?.observe(notify) ?? (() => {}),
    () => client?.hello,
  );
  const revoked = useSyncExternalStore(
    notify => client?.observe(notify) ?? (() => {}),
    () => "sessionId" in target && !!client?.isRevoked(target.sessionId),
  );
  const [revision, invalidate] = useState(0);
  useEffect(() => window.codeshell.externalRuntime?.onCatalogChanged?.(() => {
    // Approval changes share the catalog notification. Re-read the descriptor,
    // never the model list. A failed refresh grants no new capabilities.
    invalidate(v => v + 1);
  }), []);
  const binding = useMemo(() => ({ target, model, enabled, hello, settingsRevision, revision, revoked, includeSessionMessages }),
    [target, model, enabled, hello, settingsRevision, revision, revoked, includeSessionMessages]);
  const [answer, setAnswer] = useState<{
    binding: typeof binding;
    value: Capabilities;
  }>();
  const key = JSON.stringify([hello?.hostId, target, model, includeSessionMessages]);
  useEffect(() => {
    if (client && revoked) knownFor(client).delete(key);
  }, [client, revoked, key]);
  useEffect(() => {
    if (!client || !binding.enabled || !binding.hello || binding.revoked) return;
    let current = true;
    const save = (value: Capabilities) => {
      if (!current) return;
      if (value) knownFor(client).set(key, value);
      // A failed refresh must not leave an older grant behind.
      else knownFor(client).delete(key);
      setAnswer({ binding, value });
    };
    void client.runtimeCapabilities({
      target: binding.target, model: binding.model,
      ...(binding.includeSessionMessages && { includeSessionMessages: true as const }),
    })
      .then(save, () => save(null));
    return () => { current = false; };
  }, [binding, client, key]);
  if (revoked) return null;
  if (answer?.binding === binding) return answer.value;
  return client && enabled && hello ? knownFor(client).get(key) : undefined;
}
