import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunTestEnvironment } from "../../../../scripts/bun-test-completion.mjs";

for (const mode of ["direct", "relay"]) {
  const label = mode === "direct" ? "直连 Cookie" : "本地中继请求上下文";
  test(`桌面 HTTP 按条目读取附件和缩略图，撤权中止读取（${label}）`, () => {
    const root = mkdtempSync(join(tmpdir(), "desktop-web-attachment-"));
    try {
      const child = spawnSync(
        process.execPath,
        [join(import.meta.dir, "__fixtures__/desktop-web-session-attachment.mjs"), mode],
        {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            ...createBunTestEnvironment(process.env, root),
            ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
            ELECTRON_OVERRIDE_DIST_PATH: root,
          },
        },
      );
      if (child.error) throw child.error;
      expect(child.status, child.stderr).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);
}
