import { useLayoutEffect, useMemo, useRef } from "react";
import {
  isRuntimeModelPresentationCurrent,
  parseExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";
import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import { workbenchClient } from "../session-connection";
import type { ModelOption } from "../chat/ModelPill";

interface WorkbenchModelSelection {
  bucket: string;
  target: RendererConfigurationTarget;
  available: boolean;
  commit: (option: ModelOption, caps?: SessionRuntimeCapabilities) => boolean;
  unavailable: (key: string) => void;
}

export function useWorkbenchModelSelection({
  bucket,
  target,
  available,
  commit,
  unavailable,
}: WorkbenchModelSelection) {
  // Each visit owns its selection intent, including a round trip to the same bucket.
  const scope = useMemo(() => ({ bucket, target, available }), [bucket, target, available]);
  const current = useRef<
    { scope: typeof scope; commit: typeof commit; unavailable: typeof unavailable } | undefined
  >(undefined);
  const intent = useRef<symbol | undefined>(undefined);
  const catalogEpoch = useRef(0);
  useLayoutEffect(() => {
    current.current = { scope, commit, unavailable };
  });
  useLayoutEffect(
    () => () => {
      current.current = undefined;
    },
    [],
  );
  useLayoutEffect(
    () =>
      window.codeshell.externalRuntime?.onCatalogChanged?.(() => {
        catalogEpoch.current++;
      }),
    [],
  );

  return (option: ModelOption, signal: AbortSignal): boolean | Promise<boolean> => {
    const selection = Symbol();
    intent.current = selection;
    const active = () =>
      current.current?.scope === scope && intent.current === selection && !signal.aborted
        ? current.current
        : undefined;
    if (!active()) return false;
    const epoch = catalogEpoch.current;
    const confirm = (row: ModelOption) => {
      if (!window.codeshell.sessionV3) return commit(row);
      const client = workbenchClient();
      if (!available || !client) return false;
      return client.runtimeCapabilities({ target, model: row.key }).catch(() => null).then(caps => {
        const live = active();
        if (!live || epoch !== catalogEpoch.current) return false;
        if (!caps) {
          live.unavailable(row.key);
          return false;
        }
        return live.commit(row, caps);
      });
    };
    if (!parseExternalRuntimeModelKey(option.key)?.runtimeId) return confirm(option);
    if (!available) return false;
    if (!isRuntimeModelPresentationCurrent(option)) {
      unavailable(option.key);
      return false;
    }
    return (async () => {
      const row = await Promise.resolve()
        .then(() => active() && window.codeshell.externalRuntime?.modelInfo?.(option.key, target))
        .catch(() => undefined);
      const live = active();
      if (!live || epoch !== catalogEpoch.current) return false;
      if (
        !row ||
        row.key !== option.key ||
        !isRuntimeModelPresentationCurrent(option) ||
        !isRuntimeModelPresentationCurrent(row) ||
        row.presentationRevision !== option.presentationRevision
      ) {
        live.unavailable(option.key);
        return false;
      }
      return confirm(row);
    })();
  };
}
