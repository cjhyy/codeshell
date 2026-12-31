import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  installReviewedLocalPlugin,
  LocalPluginReviewChangedError,
  previewLocalPlugin,
} from "./preview.js";
import { approvePlugin } from "../native/approval.js";
import { reviewPluginHooks } from "../pluginHookApproval.js";
import { readPluginMeta } from "./list.js";
import { updatePluginByName } from "./update.js";
import { growPastLimitAfterStat } from "../../../../../tests/helpers/grow-open-file.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function zipDirectory(source: string, target: string): void {
  execFileSync("zip", ["-r", "-q", target, "."], { cwd: source });
}

/**
 * Preview runs the real extract + hook-validation pipeline (and shells out to
 * `zip`), which routinely exceeds bun's 5s default on a loaded machine. A timeout
 * surfaces as a FAILURE, indistinguishable from a real regression.
 */
const PREVIEW_TEST_TIMEOUT_MS = 60_000;

describe("previewLocalPlugin", () => {
  let home: string;
  let scratch: string;
  let source: string;
  let previewTmp: string;
  let previousHome: string | undefined;
  let previousTmp: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousTmp = process.env.TMPDIR;
    home = mkdtempSync(join(tmpdir(), "plugin-preview-home-"));
    scratch = mkdtempSync(join(tmpdir(), "plugin-preview-work-"));
    source = join(scratch, "source");
    previewTmp = join(scratch, "preview-tmp");
    mkdirSync(source, { recursive: true });
    mkdirSync(previewTmp, { recursive: true });
    process.env.HOME = home;
    process.env.TMPDIR = previewTmp;
  });

  afterEach(() => {
    process.env.HOME = previousHome;
    // Assigning undefined stores the string "undefined" (Node, Bun >= 1.4),
    // which would make every later tmpdir() in this process "undefined".
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    rmSync(home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });

  function writeCodexPlugin(): void {
    mkdirSync(join(source, ".codex-plugin"), { recursive: true });
    mkdirSync(join(source, ".codeshell-plugin"), { recursive: true });
    mkdirSync(join(source, "skills", "review-skill"), { recursive: true });
    mkdirSync(join(source, "prompts"), { recursive: true });
    mkdirSync(join(source, "agents"), { recursive: true });
    mkdirSync(join(source, "assets"), { recursive: true });
    writeFileSync(
      join(source, "skills", "review-skill", "SKILL.md"),
      "---\nname: review-skill\ndescription: Reviews releases\n---\nBody\n",
    );
    writeFileSync(join(source, "prompts", "review.md"), "Review $ARGUMENTS\n");
    writeFileSync(
      join(source, "agents", "reviewer.toml"),
      'name = "reviewer"\ndescription = "Reviews changes"\ndeveloper_instructions = "Be careful."\n',
    );
    writeFileSync(join(source, "assets", "logo.png"), PNG_1X1);
    writeFileSync(
      join(source, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "Review Plugin",
        version: "1.2.3",
        description: "Review plugin",
        interface: {
          displayName: "Review Plugin",
          websiteURL: "https://example.com/plugin",
          privacyPolicyURL: "https://example.com/privacy",
          logo: "./assets/logo.png",
        },
        hooks: {
          SessionStart: [
            {
              matcher: "startup",
              hooks: [{ type: "command", command: "node scripts/start.js" }],
            },
          ],
        },
        mcpServers: {
          local: { command: "node", args: ["server.js"] },
          remote: {
            transport: "streamable-http",
            url: "https://example.com/mcp",
          },
        },
      }),
    );
    writeFileSync(
      join(source, ".codeshell-plugin", "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        automations: {
          version: 1,
          templates: [
            {
              id: "weekday-review",
              title: { default: "Weekday review" },
              schedule: "0 9 * * 1-5",
              prompt: "Inspect pending work without changing files.",
            },
          ],
        },
      }),
    );
  }

  test.each(["dir", "zip"] as const)(
    "installs an unnamed %s plugin with its reviewed name",
    async (kind) => {
      const folder = join(scratch, "local-skills");
      mkdirSync(join(folder, "skills", "greet"), { recursive: true });
      writeFileSync(
        join(folder, "skills", "greet", "SKILL.md"),
        "---\nname: greet\ndescription: Greeting\n---\nHello\n",
      );
      const path = kind === "dir" ? folder : join(scratch, "skill-bundle.zip");
      if (kind === "zip") zipDirectory(folder, path);
      const input = { kind, path };
      const review = await previewLocalPlugin(input);
      const result = await installReviewedLocalPlugin(
        input,
        review.reviewToken,
        "2026-12-29T00:00:00Z",
      );
      expect(result.name).toBe(review.name);
      expect(result.name).toBe(kind === "dir" ? "local-skills" : "skill-bundle");
    },
    PREVIEW_TEST_TIMEOUT_MS,
  );

  test("returns missing scripts and ignored definitions in the preview and installed result", async () => {
    writeCodexPlugin();
    const manifest = join(source, ".codex-plugin", "plugin.json");
    const data = JSON.parse(readFileSync(manifest, "utf8"));
    data.hooks.SessionStart[0].hooks = [
      { type: "command", command: 'tool "$PLUGIN_ROOT/unavailable.js"' },
      { type: "prompt" },
    ];
    data.hooks.FutureEvent = [];
    writeFileSync(manifest, JSON.stringify(data));
    const input = { kind: "dir" as const, path: source };
    const preview = await previewLocalPlugin(input);
    expect(preview.hookDiagnostics).toEqual([
      { rawEvent: "SessionStart", reason: "missing-file", path: "unavailable.js" },
      { rawEvent: "SessionStart", reason: "unsupported-type", hookType: "prompt" },
      { rawEvent: "FutureEvent", reason: "unsupported-event" },
    ]);
    const installed = await installReviewedLocalPlugin(
      input,
      preview.reviewToken,
      "2026-12-03T00:00:00Z",
    );
    expect(installed.hookDiagnostics).toEqual(preview.hookDiagnostics);
  });

  test("projects authoritative contents and trust warnings without installed-state mutation", async () => {
    writeCodexPlugin();

    const preview = await previewLocalPlugin({ kind: "dir", path: source });

    expect(preview.name).toBe("review-plugin");
    expect(preview.format).toBe("codex");
    expect(preview.version).toBe("1.2.3");
    expect(preview.skills).toEqual([{ name: "review-skill", description: "Reviews releases" }]);
    expect(preview.commands).toEqual(["review"]);
    expect(preview.agents).toEqual(["reviewer"]);
    expect(preview.hooks).toEqual([
      {
        event: "SessionStart",
        matcher: "startup",
        matcherTruncated: false,
        command: "node scripts/start.js",
        commandTruncated: false,
      },
    ]);
    expect(preview.mcpServers.map(({ name, transport }) => ({ name, transport }))).toEqual([
      { name: "local", transport: "stdio" },
      { name: "remote", transport: "streamable-http" },
    ]);
    expect(preview.automationTemplates).toEqual([
      expect.objectContaining({
        id: "weekday-review",
        schedule: "0 9 * * 1-5",
        permissionLevel: "read-only",
        workspace: "current",
      }),
    ]);
    expect(preview.interface.externalLinks).toEqual([
      { kind: "website", url: "https://example.com/plugin" },
      { kind: "privacy", url: "https://example.com/privacy" },
    ]);
    expect(preview.interface.media.logo).toMatch(/logo\.png$/);
    expect(preview.warnings.map((warning) => warning.kind)).toEqual([
      "executable-hooks",
      "stdio-mcp",
      "network-mcp",
      "automation-templates",
      "external-links",
      "media",
    ]);
    expect(preview.reviewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.alreadyInstalled).toBe(false);
    expect(existsSync(join(home, ".code-shell", "plugins"))).toBe(false);
    expect(readdirSync(previewTmp)).toEqual([]);
  });

  test(
    "uses the same safe zip extraction and cleans every temporary directory",
    async () => {
      writeCodexPlugin();
      const archive = join(scratch, "review.zip");
      zipDirectory(source, archive);

      const preview = await previewLocalPlugin({ kind: "zip", path: archive });

      expect(preview.name).toBe("review-plugin");
      expect(preview.source.kind).toBe("zip");
      expect(readdirSync(previewTmp)).toEqual([]);
      expect(existsSync(join(home, ".code-shell", "plugins"))).toBe(false);
    },
    PREVIEW_TEST_TIMEOUT_MS,
  );

  test("source changes produce a new review token", async () => {
    writeCodexPlugin();
    const before = await previewLocalPlugin({ kind: "dir", path: source });
    writeFileSync(join(source, "server.js"), "console.log('changed')\n");
    const after = await previewLocalPlugin({ kind: "dir", path: source });
    expect(after.reviewToken).not.toBe(before.reviewToken);
  });

  test("composer SVG bytes participate in stable previews and the reviewed private snapshot", async () => {
    mkdirSync(join(source, ".codex-plugin"), { recursive: true });
    mkdirSync(join(source, "assets"), { recursive: true });
    writeFileSync(
      join(source, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "svg-review",
        version: "1.0.0",
        interface: { composerIcon: "./assets/icon.svg" },
      }),
    );
    const vector =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0L1 1"/></svg>';
    writeFileSync(join(source, "assets", "icon.svg"), vector);
    const before = await previewLocalPlugin({ kind: "dir", path: source });
    const again = await previewLocalPlugin({ kind: "dir", path: source });
    expect(before.interface.media.composerIcon).toBe(".cs-plugin-assets/composer-icon.svg");
    expect(again.reviewToken).toBe(before.reviewToken);
    const changed = vector.replace("L1 1", "L0 1");
    writeFileSync(join(source, "assets", "icon.svg"), changed);
    const after = await previewLocalPlugin({ kind: "dir", path: source });
    expect(after.reviewToken).not.toBe(before.reviewToken);
    await expect(
      installReviewedLocalPlugin(
        { kind: "dir", path: source },
        before.reviewToken,
        "2026-10-14T00:00:00Z",
      ),
    ).rejects.toBeInstanceOf(LocalPluginReviewChangedError);
    expect(existsSync(join(home, ".code-shell", "plugins", "svg-review"))).toBe(false);
    const installed = await installReviewedLocalPlugin(
      { kind: "dir", path: source },
      after.reviewToken,
      "2026-10-14T00:00:00Z",
    );
    expect(
      readFileSync(join(installed.dir, ".cs-plugin-assets", "composer-icon.svg"), "utf8"),
    ).toBe(changed);
    expect(readdirSync(previewTmp)).toEqual([]);
  });

  test("revoked local install and overwrite preserve the published plugin", async () => {
    writeCodexPlugin();
    const input = { kind: "dir" as const, path: source };
    const initial = await previewLocalPlugin(input);
    const at = "2026-07-17T00:00:00.000Z";
    const revoked = () => {
      throw Error("withdrawn");
    };
    await expect(
      installReviewedLocalPlugin(input, initial.reviewToken, at, { beforeCommit: revoked }),
    ).rejects.toThrow("withdrawn");
    const installed = await installReviewedLocalPlugin(input, initial.reviewToken, at);
    const output = join(installed.dir, "commands", "review.md");
    const before = readFileSync(output, "utf8");
    await expect(
      installReviewedLocalPlugin(input, initial.reviewToken, at, {
        overwrite: true,
        beforeCommit: revoked,
      }),
    ).rejects.toThrow("withdrawn");
    expect(readFileSync(output, "utf8")).toBe(before);
  });

  test(
    "a reviewed overwrite keeps the approval for a directory source, not for a zip",
    async () => {
      writeCodexPlugin();
      const at = "2026-07-17T00:00:00.000Z";
      const install = async (input: { kind: "dir" | "zip"; path: string }, overwrite = false) =>
        installReviewedLocalPlugin(
          input,
          (await previewLocalPlugin(input)).reviewToken,
          at,
          overwrite ? { overwrite } : undefined,
        );
      const dir = { kind: "dir" as const, path: source };
      const { name } = await install(dir);
      approvePlugin(name);
      const status = () => reviewPluginHooks(name)[0]?.status;
      expect(status()).toBe("approved");

      // New bytes from the user's own directory keep the approval...
      writeFileSync(join(source, "prompts", "review.md"), "Review v2 $ARGUMENTS\n");
      await install(dir, true);
      expect(status()).toBe("approved");

      // ...while an archive is treated like a download and reviewed again.
      writeFileSync(join(source, "prompts", "review.md"), "Review v3 $ARGUMENTS\n");
      const archive = join(scratch, "v3.zip");
      zipDirectory(source, archive);
      await install({ kind: "zip", path: archive }, true);
      expect(status()).toBe("pending");
    },
    PREVIEW_TEST_TIMEOUT_MS,
  );

  test("installs only the private snapshot that matches the review token", async () => {
    writeCodexPlugin();
    const preview = await previewLocalPlugin({ kind: "dir", path: source });

    const installed = await installReviewedLocalPlugin(
      { kind: "dir", path: source },
      preview.reviewToken,
      "2026-07-17T00:00:00.000Z",
    );

    expect(installed.name).toBe("review-plugin");
    expect(existsSync(join(installed.dir, "commands", "review.md"))).toBe(true);
    expect(readdirSync(previewTmp)).toEqual([]);
  });

  test(
    "records the reviewed directory, not its deleted snapshot, as the update source",
    async () => {
      writeCodexPlugin();
      const preview = await previewLocalPlugin({ kind: "dir", path: source });
      const installed = await installReviewedLocalPlugin(
        { kind: "dir", path: source },
        preview.reviewToken,
        "2026-07-17T00:00:00.000Z",
      );
      expect(readPluginMeta(installed.name).source).toBe(source);

      const manifestPath = join(source, ".codex-plugin", "plugin.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: "2.0.0" }));
      const update = await updatePluginByName(installed.name, "2026-07-18T00:00:00.000Z", false);

      expect(update.updated).toBe(true);
      expect(readPluginMeta(installed.name)).toMatchObject({ source, version: "2.0.0" });
    },
    PREVIEW_TEST_TIMEOUT_MS,
  );

  test("rejects changed sources and symbolic links before installed-state mutation", async () => {
    writeCodexPlugin();
    const preview = await previewLocalPlugin({ kind: "dir", path: source });
    writeFileSync(join(source, "server.js"), "changed after review\n");
    await expect(
      installReviewedLocalPlugin(
        { kind: "dir", path: source },
        preview.reviewToken,
        "2026-07-17T00:00:00.000Z",
      ),
    ).rejects.toBeInstanceOf(LocalPluginReviewChangedError);
    expect(existsSync(join(home, ".code-shell", "plugins", "review-plugin"))).toBe(false);

    rmSync(source, { recursive: true, force: true });
    mkdirSync(join(source, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(source, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "linked-plugin" }),
    );
    const outside = join(scratch, "outside.md");
    writeFileSync(outside, "outside\n");
    symlinkSync(outside, join(source, "linked.md"));
    await expect(previewLocalPlugin({ kind: "dir", path: source })).rejects.toThrow(
      /must not contain symbolic links/,
    );
    expect(existsSync(join(home, ".code-shell", "plugins", "linked-plugin"))).toBe(false);
  });

  test(
    "projected skill and MCP files that grow past their limits after the size check are refused",
    async () => {
      mkdirSync(join(source, ".claude-plugin"), { recursive: true });
      mkdirSync(join(source, "skills", "growing"), { recursive: true });
      writeFileSync(
        join(source, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "growing-files" }),
      );
      writeFileSync(
        join(source, "skills", "growing", "SKILL.md"),
        "---\nname: growing\ndescription: Grows\n---\nBody\n",
      );
      writeFileSync(
        join(source, ".mcp.json"),
        JSON.stringify({ mcpServers: { local: { command: "node", args: ["server.js"] } } }),
      );
      const preview = await previewLocalPlugin({ kind: "dir", path: source });
      expect(preview.skills.map((skill) => skill.name)).toEqual(["growing"]);
      expect(preview.mcpServers).toHaveLength(1);

      const projected = (suffix: string) => (path: string) =>
        path.includes("cs-plugin-preview-") && path.endsWith(suffix);
      await expect(
        growPastLimitAfterStat(
          projected("/skills/growing/SKILL.md"),
          512 * 1024 + 1,
          2,
          () => previewLocalPlugin({ kind: "dir", path: source }),
          ["stat", "handle"],
        ),
      ).rejects.toThrow(/skills\/growing\/SKILL\.md exceeds 524288 bytes/);
      await expect(
        growPastLimitAfterStat(
          projected("/.mcp.json"),
          1024 * 1024 + 1,
          1,
          () => previewLocalPlugin({ kind: "dir", path: source }),
          ["lstat", "handle"],
        ),
      ).rejects.toThrow(/plugin \.mcp\.json is not a bounded regular file/);
      expect(existsSync(join(home, ".code-shell", "plugins"))).toBe(false);
    },
    PREVIEW_TEST_TIMEOUT_MS,
  );

  test(
    "invalid hooks and oversized preview output fail before installation",
    async () => {
      mkdirSync(join(source, ".claude-plugin"), { recursive: true });
      mkdirSync(join(source, "hooks"), { recursive: true });
      writeFileSync(
        join(source, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "invalid-hooks" }),
      );
      writeFileSync(
        join(source, "hooks", "hooks.json"),
        JSON.stringify({ hooks: { SessionStart: "not-an-array" } }),
      );
      await expect(previewLocalPlugin({ kind: "dir", path: source })).rejects.toThrow(
        /invalid plugin hooks/,
      );
      expect(existsSync(join(home, ".code-shell", "plugins"))).toBe(false);

      rmSync(join(source, "hooks"), { recursive: true, force: true });
      mkdirSync(join(source, "commands"), { recursive: true });
      for (let index = 0; index < 257; index += 1) {
        writeFileSync(join(source, "commands", `command-${index}.md`), "body\n");
      }
      await expect(previewLocalPlugin({ kind: "dir", path: source })).rejects.toThrow(
        /more than 256/,
      );
      expect(existsSync(join(home, ".code-shell", "plugins"))).toBe(false);
    },
    PREVIEW_TEST_TIMEOUT_MS,
  );
});
