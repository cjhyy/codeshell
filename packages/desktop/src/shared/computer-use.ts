import type { MimiCompanionSettings } from "./mimi-companion.js";

export type ComputerUsePermissionKind = "accessibility" | "screenRecording";
export type ComputerUsePermissionState = "granted" | "denied" | "unknown" | "unsupported";

export interface ComputerUsePermissionStatus {
  supported: boolean;
  accessibility: ComputerUsePermissionState;
  screenRecording: ComputerUsePermissionState;
  screenRequestAvailable: boolean;
  restartRequired: boolean;
  error?: string;
}

/** Execution gate as shown to the user. */
export interface ComputerUseInputStatus {
  /** Every computer input is refused until the user resumes. */
  stopped: boolean;
  /** Foreground input is held while the Mimi chat is open. */
  foregroundHeld: boolean;
  /** The user is using the keyboard or mouse; foreground input waits. */
  userActive: boolean;
  /** Computer use is running but the ⌘⇧Esc stop shortcut could not be registered. */
  shortcutUnavailable?: boolean;
}

/** Animation intensity: light keeps outline, field focus and travel only;
 * rich adds trails, confetti, thought bubbles (design §9). */
export const COMPANION_MOTION_LEVELS = ["light", "standard", "rich"] as const;
export type CompanionMotionLevel = (typeof COMPANION_MOTION_LEVELS)[number];

export interface ComputerUsePreferences {
  /** Draw the work-state highlights (outline, pill, lock-on…). */
  highlights: boolean;
  motion: CompanionMotionLevel;
  /** Hold input to the window the user is working in until they pause. */
  yieldToUser: boolean;
  /** Edited motion rules: JSON of a MotionProfile diff over the defaults. */
  motionProfile?: string;
}

/** Largest edited motion profile accepted (characters of JSON). */
export const MAX_MOTION_PROFILE_CHARS = 32_768;

export const DEFAULT_COMPUTER_USE_PREFERENCES: ComputerUsePreferences = {
  highlights: true,
  motion: "standard",
  yieldToUser: true,
};

export interface ComputerUseSettingsStatus {
  applicationGrants?: {
    id: string;
    bundle: string;
    path: string;
    scope: "turn" | "session" | "always";
    session?: string;
  }[];
  enabled: boolean;
  active: boolean;
  driverAvailable: boolean;
  packaged: boolean;
  restartRequired: boolean;
  permissions: ComputerUsePermissionStatus;
  companion?: MimiCompanionSettings;
  input?: ComputerUseInputStatus;
  preferences?: ComputerUsePreferences;
}

export interface ComputerUseSettingsApi {
  revokeApp(id: string): Promise<ComputerUseSettingsStatus>;
  status(): Promise<ComputerUseSettingsStatus>;
  setEnabled(enabled: boolean): Promise<ComputerUseSettingsStatus>;
  requestPermission(kind: ComputerUsePermissionKind): Promise<ComputerUseSettingsStatus>;
  openSettings(kind: ComputerUsePermissionKind): Promise<void>;
  restart(): Promise<void>;
  setCompanion(
    value: { enabled?: boolean; size?: number } | Partial<ComputerUsePreferences>,
  ): Promise<ComputerUseSettingsStatus>;
  previewCompanion(): Promise<ComputerUseSettingsStatus>;
  /** Stop or resume computer input; `forceStop` also ends the shared driver. */
  controlInput?(action: "stop" | "resume" | "forceStop"): Promise<ComputerUseSettingsStatus>;
  setCompanionChatActive?(active: boolean): Promise<void>;
}
