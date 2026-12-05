import { useCallback, useRef, useState, type RefObject } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";

export interface RemotePushSettings {
  enabled: boolean;
  update(
    registration: { platform: "ios" | "android"; token: string } | null,
    refresh?: true,
  ): Promise<boolean>;
}

export function useRemotePush(send: RefObject<((event: MobileClientEvent) => boolean) | null>) {
  const [enabled, setEnabled] = useState<boolean>();
  const pending = useRef<{ id: string; finish: (ok: boolean) => void } | undefined>(undefined);
  const cancel = useCallback(() => pending.current?.finish(false), []);
  const update: RemotePushSettings["update"] = useCallback(
    (registration, refresh) => {
      cancel();
      const id =
        globalThis.crypto?.randomUUID?.() ??
        `push-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      return new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          if (pending.current?.id === id) pending.current = undefined;
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), 15_000);
        pending.current = { id, finish };
        if (!send.current?.({ type: "push.set", requestId: id, registration, refresh }))
          finish(false);
      });
    },
    [cancel, send],
  );
  const observe = useCallback(
    (event: MobileServerEvent): boolean => {
      if (event.type === "auth.ok") {
        cancel();
        setEnabled(event.capabilities?.mobilePush?.enabled);
      }
      if (event.type !== "push.state") return false;
      if (pending.current?.id === event.requestId) {
        if (event.state !== "failed") setEnabled(event.state === "enabled");
        pending.current.finish(event.state !== "failed");
      }
      return true;
    },
    [cancel],
  );
  return { settings: enabled === undefined ? undefined : { enabled, update }, observe, cancel };
}
