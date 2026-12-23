import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";
import { workbenchClient } from "../session-connection";

/** No dependency on the model inventory, its loading state or the selected row. */
export function useSessionCapabilities(
  target: RendererConfigurationTarget,
  model: string | null,
  enabled: boolean,
  settingsRevision: number,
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
  const binding = useMemo(() => ({ target, model, enabled, hello, settingsRevision, revision, revoked }),
    [target, model, enabled, hello, settingsRevision, revision, revoked]);
  const [answer, setAnswer] = useState<{
    binding: typeof binding;
    value: SessionRuntimeCapabilities | null;
  }>();
  useEffect(() => {
    if (!client || !binding.enabled || !binding.hello || binding.revoked) return;
    let current = true;
    const save = (value: SessionRuntimeCapabilities | null) => {
      if (current) setAnswer({ binding, value });
    };
    void client.runtimeCapabilities({ target: binding.target, model: binding.model })
      .then(save, () => save(null));
    return () => { current = false; };
  }, [binding, client]);
  if (revoked) return null;
  return answer?.binding === binding ? answer.value : undefined;
}
