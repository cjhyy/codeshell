import React from "react";
import { useThemePreference } from "./ThemeToggle.js";

/** Load just the visible illustration, including when the OS theme changes. */
export function SiteLandscape() {
  const [theme] = useThemePreference();
  return (
    <picture className="site-scenery" aria-hidden="true">
      {theme === "system" && (
        <source media="(prefers-color-scheme: dark)" srcSet="/assets/ridge-night.webp" />
      )}
      <img
        src={theme === "dark" ? "/assets/ridge-night.webp" : "/assets/ridge-day.webp"}
        alt=""
        width="1881"
        height="836"
        fetchPriority="high"
      />
    </picture>
  );
}
