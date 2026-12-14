import { useLayoutEffect, useMemo, useRef } from "react";
import {
  isRuntimeModelPresentationCurrent,
  parseExternalRuntimeModelKey,
} from "../../shared/external-runtime-models";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";
import type { ModelOption } from "../chat/ModelPill";

interface WorkbenchModelSelection {
  bucket: string;
  target: RendererConfigurationTarget;
  available: boolean;
  commit: (option: ModelOption) => boolean;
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
    if (!parseExternalRuntimeModelKey(option.key)?.runtimeId) return commit(option);
    if (!available) return false;
    if (!isRuntimeModelPresentationCurrent(option)) {
      unavailable(option.key);
      return false;
    }
    const epoch = catalogEpoch.current;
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
      return live.commit(row);
    })();
  };
}
