import React from "react";
import { useThemePreference } from "./ThemeToggle.js";
import { resolveTheme, type ThemePreference } from "./theme.js";
import "./website-brand.css";

/** The reserved space has a lightweight silhouette even when images are blocked. */
function RidgeOutline({ studio }: { studio: boolean }) {
  return (
    <svg
      viewBox={studio ? "298 64 270 90" : "0 0 600 266"}
      preserveAspectRatio={studio ? "xMidYMid meet" : "xMaxYMax slice"}
      fill="var(--accent)"
    >
      <circle cx="451" cy="96" r="28" fill="#ef531e" />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        d="M378 88q6-1 10 4 2-6 8-7m-25 11q4 0 7 3 1-4 6-5"
      />
      <path fill="#7faaa3" d="M299 152l55-24 12 3 18-15 24 8 29-18 17 1 31-18 35 27 14 3 31 33Z" />
      <path fill="#3a817d" d="M315 152l60-25 13 2 26-17 10-2 18-17 18 12 12 12 14-2 64 37Z" />
      <path fill="#fff4d9" d="M391 128l23-16 10-2 18-17 18 12 12 12-25-10-8 5 5-12-19 17-6-1Z" />
      <path fill="#19545a" d="M323 152l46-11 22-10 16 3 18-9 38 10 14-2 61 19Z" />
      {!studio && (
        <>
          <path
            fill="#668f89"
            d="M0 252l98-8 105-38 43-34 54-23 51-8 37 3 37-6 42 11 45-17 88-33v167H0Z"
          />
          <path fill="#306766" d="M60 266l98-16 82-19 47-2 63-22 57-26 45-9 58-29 90-22v145Z" />
          <path
            fill="#c0d2bd"
            d="M310 266c20-27 112-31 79-51s46-34 63-44c-15 13-75 27-52 41s14 26-55 54Z"
          />
          <path fill="#133d43" d="M343 266l64-11 42-27 23-5 42-39h42l44-19v101Z" />
          <path
            fill="#12393c"
            d="M564 179l11-24h-5l9-17 9 17h-5l10 24zm-72 23 6-14h-3l7-14 7 14h-3l5 9Z"
          />
          <path fill="#ffcf85" d="M519 169h31v14h-31z" />
          <path fill="#ce451a" d="M512 170l20-14 23 14Z" />
          <path fill="#14383c" d="M524 173h4v5h-4zm8 0h4v5h-4zm8 0h6v10h-6zm-27 10h42v3h-42z" />
        </>
      )}
    </svg>
  );
}

function Landscape({
  theme,
  className,
  mobileHost,
}: {
  theme?: ThemePreference;
  className: string;
  mobileHost?: boolean;
}) {
  const [ready, setReady] = React.useState(false);
  const studio = theme === undefined;
  // WebKit may request src before inserting the image into its picture.
  const variant = studio ? "studio" : resolveTheme(theme) === "dark" ? "night" : "day";
  return (
    <div className={className} data-ready={ready} aria-hidden="true">
      {!ready && <RidgeOutline studio={studio} />}
      <picture>
        {theme === "system" && (
          <>
            <source media="(prefers-color-scheme: dark)" srcSet="/assets/ridge-night.webp" />
            <source media="(prefers-color-scheme: light)" srcSet="/assets/ridge-day.webp" />
          </>
        )}
        <img
          src={`${mobileHost ? "/mobile" : ""}/assets/ridge-${variant}.webp`}
          alt=""
          width={studio ? 330 : 1881}
          height={studio ? 110 : 836}
          loading={studio ? "lazy" : "eager"}
          fetchPriority={studio ? "auto" : "high"}
          onLoad={() => setReady(true)}
          onError={() => setReady(false)}
        />
      </picture>
    </div>
  );
}

/** Load just the visible illustration, including when the OS theme changes. */
export function SiteLandscape() {
  const [theme] = useThemePreference();
  return <Landscape className="site-scenery" theme={theme} />;
}

export function StudioLandscape({
  className = "",
  mobileHost,
}: {
  className?: string;
  mobileHost?: boolean;
}) {
  return <Landscape mobileHost={mobileHost} className={`studio-landscape ${className}`.trim()} />;
}
