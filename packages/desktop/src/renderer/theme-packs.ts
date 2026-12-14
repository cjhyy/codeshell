/**
 * Theme packs: swappable app color palettes layered over the light/dark base.
 *
 * A pack overrides a subset of the `--cs-*` semantic variables defined in
 * styles/tailwind.css. Light/dark stay orthogonal — a pack supplies which
 * values each mode uses, and the `.dark` class still decides which mode is
 * active (see theme.ts applyThemePack). Values are unitless HSL triples
 * ("H S% L%"), consumed via hsl(var(--cs-*)) exactly like the base sheet.
 *
 * Packs may also provide pet sprites, a legacy window wallpaper, independent
 * static images/colors for host surfaces, and an inset window frame. `source`
 * distinguishes bundled packs from externally installed ones.
 */

/** Whitelist of overridable variables — must match names in tailwind.css. */
export const THEME_VAR_NAMES = [
  "--cs-background",
  "--cs-foreground",
  "--cs-card",
  "--cs-card-foreground",
  "--cs-popover",
  "--cs-popover-foreground",
  "--cs-primary",
  "--cs-primary-foreground",
  "--cs-secondary",
  "--cs-secondary-foreground",
  "--cs-muted",
  "--cs-muted-foreground",
  "--cs-accent",
  "--cs-accent-foreground",
  "--cs-destructive",
  "--cs-destructive-foreground",
  "--cs-border",
  "--cs-input",
  "--cs-ring",
  "--cs-status-running",
  "--cs-status-ok",
  "--cs-status-warn",
  "--cs-status-err",
  "--cs-status-idle",
] as const;

import type { TranslationKey } from "./i18n";
import type { ThemeMusicTrack, ThemeSounds } from "../shared/theme-packs";
import { MAKI_THEME_PACK } from "./builtin-maki-theme";
import {
  MIKU_THEME_PACK,
  MUSE_THEME_PACK,
  ONODERA_THEME_PACK,
  MISAKA_THEME_PACK,
} from "./builtin-character-themes";

export type CssVarName = (typeof THEME_VAR_NAMES)[number];
export type ThemeVars = Partial<Record<CssVarName, string>>;

/**
 * Pet visual states a pack can supply a distinct sprite for. `idle`/`running`/
 * `alert` are the core trio; the rest mirror the Codex atlas's richer moods and
 * are optional — a pack that omits them just never shows those moods.
 */
export type PetSpriteState =
  | "idle"
  | "running"
  | "alert"
  | "waving"
  | "jumping"
  | "waiting"
  | "failed";

/**
 * Per-state pet sprite urls (builtin: bundled asset url; installed: cstheme://),
 * plus optional drag frame sequences. `walk` is the rightward/default run loop
 * cycled while dragging; `walkLeft` is the leftward loop (falls back to `walk`
 * when absent). A pack with no walk frames simply shows its idle sprite mid-drag.
 */
export type PetSprites = Partial<Record<PetSpriteState, string>> & {
  /** Ordered frames cycled during a rightward (or undirected) drag. */
  walk?: string[];
  /** Ordered frames for a leftward drag; falls back to `walk` when absent. */
  walkLeft?: string[];
};

export interface WallpaperSpec {
  light?: string;
  dark?: string;
  /** 0..1 blend over the base color; defaults to 1 when a url is present. */
  opacity?: number;
}

/** Static image surfaces supported by the Desktop host. */
export const THEME_SURFACE_NAMES = [
  "window",
  "sidebar",
  "titlebar",
  "chat",
  "composer",
  "panel",
] as const;

export type ThemeSurfaceName = (typeof THEME_SURFACE_NAMES)[number];

export interface ThemeSurfaceSpec extends WallpaperSpec {
  fit?: "cover" | "contain";
  position?: "center" | "top" | "bottom" | "left" | "right" | "top-right" | "bottom-right";
  /** Unitless HSL triples, independent of the image's opacity. */
  background?: { light?: string; dark?: string };
  backgroundOpacity?: number;
}

export interface ThemeFrameSpec {
  light?: string;
  dark?: string;
  /** Inset decorative border in CSS pixels; never changes the layout. */
  width?: number;
  radius?: number;
}

export interface ThemePack {
  /** Stable id persisted to localStorage. */
  id: string;
  /** i18n key (builtin) or plain display name (installed). */
  name: TranslationKey | string;
  /** Representative color (unitless HSL) for the picker swatch — the pack's primary. */
  swatch: string;
  colors: {
    light: ThemeVars;
    dark: ThemeVars;
  };
  /** Optional per-state pet sprites; missing states fall back to the default dog. */
  pet?: PetSprites;
  /** Optional background image; absent means the plain color background. */
  wallpaper?: WallpaperSpec;
  /** Per-area decoration; the legacy wallpaper is the window fallback. */
  surfaces?: Partial<Record<ThemeSurfaceName, ThemeSurfaceSpec>>;
  /** Decorative outer frame for the main app window only. */
  frame?: ThemeFrameSpec;
  /** Optional short UI cues, played only after the user enables theme sounds. */
  sounds?: ThemeSounds;
  /** Local audio assets or explicit external listening links. Never auto-played. */
  music?: ThemeMusicTrack[];
  /** builtin ships with the app; installed comes from ~/.code-shell/themes/. */
  source?: "builtin" | "installed";
}

/**
 * Signals from the pet widget's activity that map to a sprite state, in priority
 * order: a transient `greeting` gesture (idle "hi, I'm here") wins briefly,
 * then active work, then a ready/completed alert, else idle. Pure so it can be
 * unit-tested and reused across windows.
 */
export function petVisualState(activity: {
  runningCount?: number;
  alertCount?: number;
  /** A short-lived "just went idle" cue → a waving gesture. */
  greeting?: boolean;
}): PetSpriteState {
  if (activity.greeting && (activity.runningCount ?? 0) === 0 && (activity.alertCount ?? 0) === 0) {
    return "waving";
  }
  if ((activity.runningCount ?? 0) > 0) return "running";
  if ((activity.alertCount ?? 0) > 0) return "alert";
  return "idle";
}

export const DEFAULT_PACK_ID = "default";

/**
 * Built-in packs. `default` overrides nothing (falls through to the base sheet,
 * i.e. the default indigo palette). Accent packs recolor the primary + focus ring
 * (and its foreground for contrast) in both modes; everything else inherits the
 * neutral base so density/contrast tuning is preserved. Character themes also
 * provide their full palette, bundled surface artwork and window frame.
 */
export const THEME_PACKS: ThemePack[] = [
  {
    id: "default",
    source: "builtin",
    name: "settingsX.appearance.pack.default",
    swatch: "244 64% 58%",
    colors: { light: {}, dark: {} },
  },
  {
    id: "ocean",
    source: "builtin",
    name: "settingsX.appearance.pack.ocean",
    swatch: "210 80% 45%",
    colors: {
      light: {
        "--cs-primary": "210 80% 45%",
        "--cs-primary-foreground": "0 0% 98%",
        "--cs-ring": "210 80% 45%",
      },
      dark: {
        "--cs-primary": "210 85% 60%",
        "--cs-primary-foreground": "0 0% 100%",
        "--cs-ring": "210 85% 60%",
      },
    },
  },
  {
    id: "forest",
    source: "builtin",
    name: "settingsX.appearance.pack.forest",
    swatch: "150 55% 36%",
    colors: {
      light: {
        "--cs-primary": "150 55% 36%",
        "--cs-primary-foreground": "0 0% 98%",
        "--cs-ring": "150 55% 36%",
      },
      dark: {
        "--cs-primary": "150 55% 50%",
        "--cs-primary-foreground": "150 30% 8%",
        "--cs-ring": "150 55% 50%",
      },
    },
  },
  {
    id: "grape",
    source: "builtin",
    name: "settingsX.appearance.pack.grape",
    swatch: "270 55% 52%",
    colors: {
      light: {
        "--cs-primary": "270 55% 52%",
        "--cs-primary-foreground": "0 0% 98%",
        "--cs-ring": "270 55% 52%",
      },
      dark: {
        "--cs-primary": "270 65% 68%",
        "--cs-primary-foreground": "0 0% 100%",
        "--cs-ring": "270 65% 68%",
      },
    },
  },
  MAKI_THEME_PACK,
  MIKU_THEME_PACK,
  MUSE_THEME_PACK,
  ONODERA_THEME_PACK,
  MISAKA_THEME_PACK,
];

export function getThemePack(id: string): ThemePack {
  return THEME_PACKS.find((pack) => pack.id === id) ?? THEME_PACKS[0]!;
}
