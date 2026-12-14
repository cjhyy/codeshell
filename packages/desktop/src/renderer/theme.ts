import { DEFAULT_PACK_ID, THEME_PACKS, THEME_SURFACE_NAMES, type ThemePack } from "./theme-packs";
import { refreshInstalledThemes, resolveThemePack } from "./installedThemes";
import { resolveThemeSurface } from "./theme-appearance";

export type Theme = "light" | "dark" | "system";

const KEY = "codeshell.theme";
const PACK_KEY = "codeshell.theme-pack";
/** id of the managed <style> holding the active pack's variable overrides. */
const PACK_STYLE_ID = "cs-theme-pack";

let accountTheme: Theme | undefined;
export const DESKTOP_THEME_CHANGE = "codeshell:theme-preference-changed";
export function deviceTheme(): Theme | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    if (raw === "system" || raw === "dark" || raw === "light") return raw;
  } catch {
    /* Storage can be unavailable in read-only surfaces. */
  }
  return undefined;
}
export function loadTheme(): Theme {
  return deviceTheme() ?? accountTheme ?? "system";
}
function publishTheme() {
  if (typeof window === "undefined") return;
  applyTheme(loadTheme());
  window.dispatchEvent(new Event(DESKTOP_THEME_CHANGE));
}
export function setDesktopAccountTheme(value: Theme | undefined) {
  if (accountTheme === value) return;
  accountTheme = value;
  publishTheme();
}
export function saveTheme(t: Theme): void {
  localStorage.setItem(KEY, t);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DESKTOP_THEME_CHANGE));
}

export function applyTheme(t: Theme): void {
  const resolved =
    t === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : t;
  // shadcn/Tailwind reads dark mode from a `.dark` class (see tailwind.css).
  document.documentElement.classList.toggle("dark", resolved === "dark");
}

export function loadThemePackId(): string {
  // Tolerate environments without Storage (SSR / mini-DOM component tests).
  let raw: string | null = null;
  try {
    raw = typeof localStorage === "undefined" ? null : localStorage.getItem(PACK_KEY);
  } catch {
    raw = null;
  }
  if (!raw) return DEFAULT_PACK_ID;
  // Accept a builtin id, or any id resolveThemePack can satisfy (installed).
  if (THEME_PACKS.some((pack) => pack.id === raw)) return raw;
  return resolveThemePack(raw).id === raw ? raw : DEFAULT_PACK_ID;
}

export function saveThemePackId(id: string): void {
  localStorage.setItem(PACK_KEY, id);
}

function renderVars(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([name, value]) => `  ${name}: ${value};`)
    .join("\n");
}

/**
 * Apply a theme pack by rewriting a managed <style> that overrides the base
 * `--cs-*` variables for both modes. The rules mirror the base sheet's
 * :root / .dark selectors and are appended after it, so equal-specificity
 * overrides win while the `.dark` class keeps deciding the active mode. The
 * default pack restores the base palette and clears all optional decoration.
 */
export function applyThemePack(
  id: string,
  resolvePack: (id: string) => ThemePack = resolveThemePack,
): void {
  const pack = resolvePack(id);
  let style = document.getElementById(PACK_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("id", PACK_STYLE_ID);
    document.head.appendChild(style);
  }
  const light = renderVars({ ...pack.colors.light, ...decorationVars(pack, "light") });
  const dark = renderVars({ ...pack.colors.dark, ...decorationVars(pack, "dark") });
  const next = `:root {\n${light}\n}\n.dark {\n${dark}\n}\n`;
  // No-op when nothing changed. A cross-window `storage` event re-applies the
  // same pack in every window; rewriting identical CSS would still trigger a
  // style recalc/repaint (visible flicker in a window mid-animation).
  if (style.textContent === next) return;
  style.textContent = next;
}

/**
 * Wallpaper CSS variables for a mode. `--cs-wallpaper` is a CSS `image` value
 * (`url("…")` or `none`) retained for legacy packs; the window surface now
 * paints that image above its base color. Absent
 * wallpaper writes `none`/`0` so the default pack cleanly clears any prior image.
 */
function wallpaperVars(pack: ThemePack, mode: "light" | "dark"): Record<string, string> {
  const url = pack.wallpaper?.[mode] ?? pack.wallpaper?.light;
  if (!url) return { "--cs-wallpaper": "none", "--cs-wallpaper-opacity": "0" };
  const opacity = pack.wallpaper?.opacity;
  return {
    "--cs-wallpaper": `url("${cssUrlEscape(url)}")`,
    "--cs-wallpaper-opacity": String(typeof opacity === "number" ? opacity : 1),
  };
}

/** Emit every slot on every apply so switching packs cannot retain decoration. */
function decorationVars(pack: ThemePack, mode: "light" | "dark"): Record<string, string> {
  const vars = wallpaperVars(pack, mode);
  // Let a skin own the new-chat background, including an intentionally blank surface.
  // Plain built-in accent packs tint the default landscape with their own primary.
  if (
    pack.source === "installed" ||
    pack.wallpaper ||
    pack.surfaces?.window ||
    pack.surfaces?.chat
  ) {
    vars["--cs-welcome-art"] = "none";
    vars["--cs-welcome-background"] = "transparent";
    vars["--cs-welcome-width"] = "100%";
  }
  for (const name of THEME_SURFACE_NAMES) {
    const surface = resolveThemeSurface(pack, name, mode);
    const prefix = `--cs-surface-${name}`;
    vars[`${prefix}-image`] = surface.image ? `url("${cssUrlEscape(surface.image)}")` : "none";
    vars[`${prefix}-opacity`] = String(surface.opacity);
    vars[`${prefix}-fit`] = surface.fit;
    vars[`${prefix}-position`] = surface.position;
    vars[`${prefix}-background`] = surface.background;
    vars[`${prefix}-background-opacity`] = String(surface.backgroundOpacity);
  }
  vars["--cs-frame-color"] = pack.frame?.[mode] ?? pack.frame?.light ?? "var(--cs-border)";
  vars["--cs-frame-corner-fill"] =
    (pack.frame?.width ?? 0) > 0 ? "hsl(var(--cs-frame-color))" : "transparent";
  vars["--cs-frame-width"] = `${pack.frame?.width ?? 0}px`;
  vars["--cs-frame-radius"] = `${pack.frame?.radius ?? 0}px`;
  return vars;
}

/** Escape a url for safe embedding inside a CSS url("…") token. */
function cssUrlEscape(url: string): string {
  // Backslash-escape the quote/backslash that would close the token, and strip
  // control chars (newlines, CR, and stray `)` handled by the surrounding
  // quotes) that could break out of the declaration.
  return url.replace(/["\\]/g, "\\$&").replace(/[\n\r]/g, "");
}

export function initTheme(): Theme {
  const t = loadTheme();
  applyTheme(t);
  // Apply synchronously with whatever is cached (builtin default on first paint),
  // then load installed packs and re-apply so an installed active pack lands
  // without a flash of the base palette.
  applyThemePack(loadThemePackId());
  void refreshInstalledThemes().then(() => applyThemePack(loadThemePackId()));
  // A mode selected after startup decides whether later OS changes apply.
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (loadTheme() === "system") applyTheme("system");
  });
  // Same-origin windows (the pet popout) share this localStorage; a `storage`
  // event fires in the OTHER windows when one writes. Re-apply so switching the
  // theme or pack in the main window updates the widget window live too.
  window.addEventListener("storage", (event) => {
    if (event.key === KEY || event.key === null) publishTheme();
    if (event.key === PACK_KEY || event.key === null) applyThemePack(loadThemePackId());
  });
  // A pack install/uninstall in any window refreshes the cache and re-applies.
  const shell = globalThis.window?.codeshell as
    | { onThemesChanged?: (cb: () => void) => void }
    | undefined;
  shell?.onThemesChanged?.(() => {
    void refreshInstalledThemes().then(() => applyThemePack(loadThemePackId()));
  });
  return t;
}
