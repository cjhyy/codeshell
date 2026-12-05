import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectReleaseChangelogErrors } from "../scripts/verify-release-versions";
import { renderReleaseNotes } from "../scripts/release-changelog";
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
