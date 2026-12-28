import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, extname, join } from "node:path";

export const EXECUTABLE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/;

export function panelExecutableDirectories(
  managedBin: string,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    home?: string;
  } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const directories = [managedBin];
  if (platform === "darwin") {
    if (options.home) directories.push(join(options.home, ".local", "bin"));
    directories.push("/opt/homebrew/bin", "/usr/local/bin");
  } else if (platform === "linux") {
    if (options.home) directories.push(join(options.home, ".local", "bin"));
    directories.push("/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin");
  } else if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA || (options.home ? join(options.home, "AppData", "Local") : "");
    if (localAppData) {
      directories.push(
        join(localAppData, "Microsoft", "WinGet", "Links"),
        join(localAppData, "Microsoft", "WindowsApps"),
      );
    }
  }
  return [...new Set(directories.filter(Boolean))];
}

export function panelProcessEnvironment(
  source: NodeJS.ProcessEnv,
  extraPathDirectories: readonly string[] = [],
): NodeJS.ProcessEnv {
  const allowed = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "SystemRoot",
    "NoDefaultCurrentDirectoryInExePath",
    "WINDIR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ];
  const safe = Object.fromEntries(
    allowed.flatMap((key) => (source[key] === undefined ? [] : [[key, source[key]]])),
  );
  const currentPath = safe.PATH ?? "";
  safe.PATH = [
    ...new Set([
      ...extraPathDirectories.filter(Boolean),
      ...currentPath.split(delimiter).filter(Boolean),
    ]),
  ].join(delimiter);
  return safe;
}

function executableCandidates(name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  if (platform !== "win32" || extname(name)) return [name];
  const pathExt = env.PATHEXT || ".EXE;.CMD;.BAT;.COM";
  return pathExt
    .split(";")
    .filter(Boolean)
    .map((extension) => `${name}${extension.toLowerCase()}`);
}

export async function resolvePanelExecutable(
  name: string,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    extraPathDirectories?: readonly string[];
  } = {},
): Promise<string | null> {
  if (!EXECUTABLE_NAME.test(name)) throw new Error("invalid executable name");
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathValue = env.PATH || "";
  const directories = [
    ...(options.extraPathDirectories ?? []),
    ...pathValue.split(delimiter).filter(Boolean),
  ];
  for (const directory of [...new Set(directories)]) {
    for (const candidateName of executableCandidates(name, platform, env)) {
      const candidate = join(directory, candidateName);
      try {
        await access(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
        const info = await stat(candidate);
        if (info.isFile()) return await realpath(candidate);
      } catch {
        // Keep searching the remaining PATH entries.
      }
    }
  }
  return null;
}
