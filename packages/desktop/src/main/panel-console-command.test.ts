import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasPanelConsole, panelConsoleEntry } from "@cjhyy/code-shell-server/panels";
import { panelConsoleCommand } from "./panel-console-command";

test("console discovery rejects missing entries and symlinks in the fixed package path", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-panel-console-"));
  try {
    expect(panelConsoleEntry(root)).toBeUndefined();
    expect(await hasPanelConsole(root)).toBe(false);
    const tools = join(root, "app/tools");
    await mkdir(tools, { recursive: true });
    await writeFile(join(root, "other.mjs"), "");
    await symlink(join(root, "other.mjs"), join(tools, "console.mjs"));
    expect(await hasPanelConsole(root)).toBe(false);
    expect(panelConsoleEntry(root)).toBeUndefined();
    expect(() => panelConsoleCommand(root, root)).toThrow("PANEL_CONSOLE_UNAVAILABLE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a copied command quotes paths as exactly two literal arguments and refuses line breaks", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-panel-console-"));
  try {
    const app = join(root, "a' package $HOME");
    const project = join(root, "用户's $(echo demo) & project");
    const entry = join(app, "app/tools/console.mjs");
    await mkdir(join(app, "app/tools"), { recursive: true });
    await writeFile(entry, "");
    expect(await hasPanelConsole(app)).toBe(true);
    expect(() => panelConsoleCommand(app, project + "\nops")).toThrow();
    expect(() => panelConsoleCommand(app, project + "\u2019", "win32")).toThrow();
    expect(panelConsoleCommand(app, project, "win32")).toEqual({
      command:
        "node -- '" +
        entry.replaceAll("'", "''") +
        "' --project '" +
        project.replaceAll("'", "''") +
        "'",
      shell: "powershell",
    });
    if (process.platform !== "win32") {
      const { command } = panelConsoleCommand(app, project);
      // Exercise the shell parser without launching Node or any package code.
      const args = execFileSync(
        "/bin/sh",
        ["-c", "set -- " + command + "\nprintf '%s\\n' \"$@\""],
        { encoding: "utf8" },
      );
      expect(args.split("\n")).toEqual(["node", "--", entry, "--project", project, ""]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
