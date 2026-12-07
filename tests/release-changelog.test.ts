import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectReleaseChangelogErrors } from "../scripts/verify-release-versions";
import { renderReleaseNotes } from "../scripts/release-changelog";
import { renderReleasePanelSources } from "../scripts/release-panel-sources";
test("release notes require an exact version heading rather than a mention or prefix", () => {
  const root = mkdtempSync(join(tmpdir(), "release-notes-"));
  try {
    expect(collectReleaseChangelogErrors("0.9.52", root)).toEqual(["CHANGELOG.md is missing"]);
    for (const text of [
      "## [Unreleased]\n0.9.52 is coming",
      "## [0.9.520]",
      "### [0.9.52]",
      "## [0x9x52]",
    ]) {
      writeFileSync(join(root, "CHANGELOG.md"), text);
      expect(collectReleaseChangelogErrors("0.9.52", root)).toHaveLength(1);
    }
    for (const text of ["## [0.9.52]", "## [0.9.52] - 2026-11-02\n\n### Fixed\n- Details"]) {
      writeFileSync(join(root, "CHANGELOG.md"), text);
      expect(collectReleaseChangelogErrors("0.9.52", root)).toEqual([]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("published notes include the exact release and the installation guidance from its source", () => {
  const root = mkdtempSync(join(tmpdir(), "release-notes-"));
  try {
    mkdirSync(join(root, "docs"));
    writeFileSync(
      join(root, "docs/release-install-notes.md"),
      "## Installation\n\nExisting instructions.\n",
    );
    writeFileSync(
      join(root, "CHANGELOG.md"),
      [
        "## [Unreleased]",
        "- Work in progress",
        "## [0.12.0] - 2026-12-05",
        "",
        "### Added",
        "- Stable features",
        "",
        "## [0.12.0-rc.6]",
        "- Earlier changes",
      ].join("\r\n"),
    );
    expect(renderReleaseNotes("0.12.0", root)).toBe(
      "## Changes\n\n### Added\r\n- Stable features\n\n## Installation\n\nExisting instructions.\n",
    );
    expect(() => renderReleaseNotes("0.12.1", root)).toThrow("## [0.12.1]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Panel release notes describe the committed distribution snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "release-panel-source-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    const panels = ["design-studio", "job-hunt-hq", "quant-lab", "video-download"];
    for (const id of panels) {
      const directory = join(root, "apps", id, ".codeshell-panel");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "panel.json"), JSON.stringify({ id, version: "1.0.0" }));
    }
    git("add", "apps");
    git(
      "-c",
      "user.name=Release Test",
      "-c",
      "user.email=release@example.test",
      "commit",
      "-qm",
      "fixtures",
    );
    const commit = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", commit);
    writeFileSync(
      join(root, "apps/design-studio/.codeshell-panel/panel.json"),
      JSON.stringify({ id: "design-studio", version: "2.0.0" }),
    );

    const table = renderReleasePanelSources(root);
    expect(table).toBe(renderReleasePanelSources(root, commit));
    for (const id of panels) {
      expect(table).toContain(`| \`${id}\` | \`1.0.0\` |`);
      expect(table).toContain(`/tree/${commit}/apps/${id})`);
    }
    expect(table.split("\n").filter((line) => line.startsWith("| `"))).toHaveLength(4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
