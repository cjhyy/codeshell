import { useEffect, useRef } from "react";
import {
  OPEN_NOTIFICATION_SESSION_EVENT,
  resolveNotificationSession,
} from "./notificationSessionNavigation";

interface Params {
  selectSession: (projectId: string | null, sessionId: string) => void;
  unavailable: (sessionId: string) => void;
}

/** Native notifications and history actions share the normal session navigation. */
export function useNotificationSessionNavigation(params: Params): void {
  const latest = useRef(params);
  latest.current = params;
  useEffect(() => {
    let generation = 0;
    const open = (sessionId: string) => {
      if (typeof sessionId !== "string" || !sessionId.trim()) return;
      const request = ++generation;
      const isCurrent = () => request === generation;
      void (async () => {
        try {
          const target = await resolveNotificationSession(sessionId);
          if (!isCurrent()) return;
          if (target) latest.current.selectSession(target.projectId, target.session.id);
          else latest.current.unavailable(sessionId);
        } catch {
          if (isCurrent()) latest.current.unavailable(sessionId);
        }
      })();
    };
    const onOpen = (event: Event) => open((event as CustomEvent).detail?.sessionId);
    window.addEventListener(OPEN_NOTIFICATION_SESSION_EVENT, onOpen);
    const unsubscribe = window.codeshell.onNotificationOpenSession?.(open);
    return () => {
      generation += 1;
      unsubscribe?.();
      window.removeEventListener(OPEN_NOTIFICATION_SESSION_EVENT, onOpen);
    };
  }, []);
}
