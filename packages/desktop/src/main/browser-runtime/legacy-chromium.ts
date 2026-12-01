import { existsSync } from "node:fs";
import * as path from "node:path";
import { chromium } from "playwright-core";

export interface PlaywrightLaunchCandidate {
  label: string;
  executablePath?: string;
  channel?: "chrome" | "msedge";
}

export function defaultLaunchCandidates(): PlaywrightLaunchCandidate[] {
  const candidates: PlaywrightLaunchCandidate[] = [];
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) {
      candidates.push({ label: "Playwright Chromium", executablePath: bundled });
    }
  } catch {
    // The runtime dependency can be present while its version-pinned browser is not installed.
  }

  const paths = systemBrowserPaths();
  if (paths.chrome.some(existsSync))
    candidates.push({ label: "system Google Chrome", channel: "chrome" });
  if (paths.edge.some(existsSync))
    candidates.push({ label: "system Microsoft Edge", channel: "msedge" });
  return candidates;
}

function systemBrowserPaths(): { chrome: string[]; edge: string[] } {
  if (process.platform === "darwin") {
    return {
      chrome: [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        path.join(
          process.env.USERPROFILE || "",
          "Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ),
      ],
      edge: ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
    };
  }
  if (process.platform === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter((value): value is string => Boolean(value));
    return {
      chrome: roots.map((root) => path.join(root, "Google", "Chrome", "Application", "chrome.exe")),
      edge: roots.map((root) => path.join(root, "Microsoft", "Edge", "Application", "msedge.exe")),
    };
  }
  return {
    chrome: [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ],
    edge: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"],
  };
}
