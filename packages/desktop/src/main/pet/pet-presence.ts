import { DEFAULT_PRESENCE_IDLE_SEC } from "./pet-notice-settings.js";
import type { PresenceDetector, PresenceDetectorOptions } from "./pet-notice-wiring-types.js";

/**
 * Presence for notice routing: recently active AND a focused CodeShell
 * window. Any probe failure reads as "away", so a notice errs toward IM
 * rather than a desktop surface nobody is looking at.
 */
export function createPresenceDetector(options: PresenceDetectorOptions): PresenceDetector {
  const idleSec = options.idleSec ?? DEFAULT_PRESENCE_IDLE_SEC;
  return {
    isPresent(): boolean {
      try {
        const idle = options.getSystemIdleTimeSec();
        if (typeof idle !== "number" || !Number.isFinite(idle) || idle >= idleSec) return false;
        return options.hasFocusedWindow() === true;
      } catch {
        return false;
      }
    },
  };
}
