import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_REPO_ROOT = resolve(import.meta.dir, "..");

function releaseSection(version: string, notes: string): string | undefined {
  const headings = Array.from(notes.matchAll(/^## \[([^\]\r\n]+)\](?: - [^\r\n]+)?[ \t]*\r?$/gm));
  const index = headings.findIndex((heading) => heading[1] === version);
  if (index === -1) return;
  const heading = headings[index]!;
  return notes.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim();
}

export function collectReleaseChangelogErrors(
  version: string,
  repoRoot = DEFAULT_REPO_ROOT,
): string[] {
  const path = join(repoRoot, "CHANGELOG.md");
  if (!existsSync(path)) return ["CHANGELOG.md is missing"];
  return releaseSection(version, readFileSync(path, "utf8")) === undefined
    ? [`CHANGELOG.md must contain a ## [${version}] release heading`]
    : [];
}

export function renderReleaseNotes(version: string, repoRoot = DEFAULT_REPO_ROOT): string {
  const changelog = releaseSection(version, readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8"));
  if (changelog === undefined)
    throw new Error(`CHANGELOG.md must contain a ## [${version}] release heading`);
  const installation = readFileSync(join(repoRoot, "docs/release-install-notes.md"), "utf8").trim();
  return (
    [changelog && `## Changes\n\n${changelog}`, installation].filter(Boolean).join("\n\n") + "\n"
  );
}

if (import.meta.main) {
  const version = process.argv[2];
  if (!version) throw new Error("usage: bun run scripts/release-changelog.ts <version>");
  process.stdout.write(renderReleaseNotes(version));
}
