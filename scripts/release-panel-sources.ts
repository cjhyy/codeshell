import { execFileSync } from "node:child_process";

const PANEL_REPOSITORY = "https://github.com/cjhyy/codeshell-panel-apps";
const RELEASE_PANELS = ["design-studio", "job-hunt-hq", "quant-lab", "video-download"];
const PANEL_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function renderReleasePanelSources(panelCheckout: string, ref = "origin/main"): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: panelCheckout, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error(`Invalid Panel source commit: ${commit}`);

  const rows = RELEASE_PANELS.map((id) => {
    const directory = `apps/${id}`;
    const manifest: unknown = JSON.parse(
      git("show", `${commit}:${directory}/.codeshell-panel/panel.json`),
    );
    if (
      !manifest ||
      typeof manifest !== "object" ||
      !("id" in manifest) ||
      manifest.id !== id ||
      !("version" in manifest) ||
      typeof manifest.version !== "string" ||
      !PANEL_VERSION.test(manifest.version)
    ) {
      throw new Error(`Invalid Panel manifest at ${commit}:${directory}`);
    }
    const source = `${PANEL_REPOSITORY}/tree/${commit}/${directory}`;
    return `| \`${id}\` | \`${manifest.version}\` | [\`${commit}\`](${source}) |`;
  });

  return [
    "### Panel source revisions",
    "",
    "| Panel | Version | Source commit |",
    "| --- | --- | --- |",
    ...rows,
  ].join("\n");
}

if (import.meta.main) {
  const [checkout, commit] = process.argv.slice(2);
  if (!checkout || (commit && !/^[a-f0-9]{40}$/.test(commit))) {
    throw new Error("usage: bun run scripts/release-panel-sources.ts <panel checkout> [commit]");
  }
  process.stdout.write(`${renderReleasePanelSources(checkout, commit)}\n`);
}
