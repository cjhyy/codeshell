import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SettingsPage,
  matchesSettingsModule,
  moduleUsesPageScope,
  preferredModuleForScope,
  type SettingsScope,
} from "./SettingsPage";
import { translate } from "../i18n";
import { DialogProvider } from "../ui/DialogProvider";
import { ToastProvider } from "../ui/ToastProvider";

describe("SettingsPage", () => {
  // The page restores its last-opened module from localStorage. This file has
  // no DOM of its own, so it inherits whatever `window` a previously-loaded
  // test file installed on globalThis — bun shares one process across files.
  // Whichever suite ran first therefore decided which section rendered here,
  // which is why the project-overview assertion passed locally and failed in
  // CI purely on file order.
  beforeEach(() => {
    (globalThis as { window?: { localStorage?: Storage } }).window?.localStorage?.clear();
  });

  test("matches modules by localized label or group title", () => {
    expect(matchesSettingsModule("MCP", "MCP 服务器", "扩展能力")).toBe(true);
    expect(matchesSettingsModule("扩展", "子代理", "扩展能力")).toBe(true);
    expect(matchesSettingsModule("主题", "外观", "")).toBe(false);
  });

  test("finds the Mimi entry by what its page holds, not only by its name", () => {
    for (const lang of ["zh", "en"] as const) {
      const label = translate(lang, "mimiSettings.entry.label");
      const keywords = translate(lang, "mimiSettings.entry.keywords");
      for (const query of lang === "zh" ? ["微信", "免打扰", "记忆"] : ["wechat", "quiet hours"])
        expect(matchesSettingsModule(query, label, "", keywords)).toBe(true);
      expect(matchesSettingsModule(lang === "zh" ? "微信" : "wechat", label, "")).toBe(false);
    }
  });

  test("lists a Mimi entry that jumps to each Mimi settings section", () => {
    const html = renderToStaticMarkup(
      <ToastProvider>
        <DialogProvider>
          <SettingsPage
            activeProjectPath={null}
            initialModule="mimi"
            projects={[]}
            sessionIndices={{}}
            onRestoreArchivedSession={() => undefined}
            onDeleteArchivedSession={() => undefined}
            isMac={false}
            isFullscreen={false}
            onBack={() => undefined}
            onOpenMimiSettings={() => undefined}
          />
        </DialogProvider>
      </ToastProvider>,
    );
    expect(html).toContain('data-settings-module="mimi"');
    expect(html).toContain("data-mimi-settings-entry");
    expect(html).toContain("data-open-mimi-settings");
    for (const section of [
      "appearance",
      "conversation",
      "notifications",
      "rules",
      "memory",
      "connections",
    ])
      expect(html).toContain(`data-open-mimi-section="${section}"`);
    expect(html).toContain("消息连接");
  });

  test("renders ordinary settings without a project scope control", () => {
    const html = renderToStaticMarkup(
      <SettingsPage
        activeProjectPath={null}
        projects={[]}
        sessionIndices={{}}
        onRestoreArchivedSession={() => undefined}
        onDeleteArchivedSession={() => undefined}
        isMac={false}
        isFullscreen={false}
        onBack={() => undefined}
      />,
    );

    expect(html).toContain("搜索设置");
    expect(html).toContain('aria-label="设置导航"');
    expect(html).not.toContain("配置范围");
    expect(html).not.toContain("项目级覆盖");
  });

  test("opens project settings only when entered with a concrete project", () => {
    const html = renderToStaticMarkup(
      <SettingsPage
        activeProjectPath={null}
        initialProjectPath="/repo"
        projects={[{ id: "repo", path: "/repo", name: "repo", addedAt: 1, pinned: false }]}
        sessionIndices={{}}
        onRestoreArchivedSession={() => undefined}
        onDeleteArchivedSession={() => undefined}
        isMac={false}
        isFullscreen={false}
        onBack={() => undefined}
      />,
    );

    expect(html).not.toContain("配置范围");
    expect(html).toContain(">项目概览</h1>");
    expect(html).toContain("以下设置仅作用于所选项目");
    expect(html).toContain("/repo");
  });

  test("honors an explicit deep-link module instead of the last visited setting", () => {
    const html = renderToStaticMarkup(
      <DialogProvider>
        <SettingsPage
          activeProjectPath={null}
          initialModule="digital-humans"
          projects={[]}
          sessionIndices={{}}
          onRestoreArchivedSession={() => undefined}
          onDeleteArchivedSession={() => undefined}
          isMac={false}
          isFullscreen={false}
          onBack={() => undefined}
        />
      </DialogProvider>,
    );

    expect(html).toContain(">数字人</h1>");
    expect(html).toContain("数字人库");
  });

  test("opens account management as a global Settings module", () => {
    const html = renderToStaticMarkup(
      <ToastProvider>
        <SettingsPage
          activeProjectPath="/repo"
          initialModule="account"
          projects={[]}
          sessionIndices={{}}
          onRestoreArchivedSession={() => undefined}
          onDeleteArchivedSession={() => undefined}
          isMac={false}
          isFullscreen={false}
          onBack={() => undefined}
        />
      </ToastProvider>,
    );

    expect(html).toContain(">账号管理</h1>");
    // Before the saved account is read, the module neither claims "signed out"
    // nor offers the sign-in form.
    expect(html).toContain("正在读取本机账号…");
    expect(html).not.toContain("云服务地址");
    expect(html).not.toContain('role="dialog"');
  });

  test("excludes account management from project settings", () => {
    const html = renderToStaticMarkup(
      <SettingsPage
        activeProjectPath="/repo"
        initialProjectPath="/repo"
        initialModule="account"
        projects={[{ id: "repo", path: "/repo", name: "repo", addedAt: 1, pinned: false }]}
        sessionIndices={{}}
        onRestoreArchivedSession={() => undefined}
        onDeleteArchivedSession={() => undefined}
        isMac={false}
        isFullscreen={false}
        onBack={() => undefined}
      />,
    );

    expect(html).toContain(">项目概览</h1>");
    expect(html).not.toContain('data-settings-module="account"');
    expect(html).not.toContain("账号管理");
  });

  test("keeps the current module when it supports the next scope", () => {
    const modules = [
      { id: "general", scopes: ["user", "project"] as const },
      { id: "project-overview", scopes: ["project"] as const },
    ];
    const scope: SettingsScope = { kind: "project", path: "/repo" };

    expect(preferredModuleForScope(modules, "general", scope)).toBe("general");
  });

  test("falls back to the remembered module for the next scope", () => {
    const modules = [
      { id: "appearance", scopes: ["user"] as const },
      { id: "project-overview", scopes: ["project"] as const },
      { id: "mcp", scopes: ["user", "project"] as const },
    ];
    const scope: SettingsScope = { kind: "project", path: "/repo" };

    expect(preferredModuleForScope(modules, "appearance", scope, "mcp")).toBe("mcp");
    expect(preferredModuleForScope(modules, "appearance", scope, "appearance")).toBe(
      "project-overview",
    );
  });

  test("distinguishes page-scoped modules from editors with their own safe scope picker", () => {
    expect(moduleUsesPageScope({})).toBe(true);
    expect(moduleUsesPageScope({ scopeControl: "internal" })).toBe(false);
  });

  test("keys section content by the concrete scope target to isolate local drafts", () => {
    const source = readFileSync(new URL("./SettingsPage.tsx", import.meta.url), "utf8");
    expect(source).toContain("contentTargetKey");
    expect(source).toContain("key={contentTargetKey}");
  });
});

test("external runtime review is a machine-local Settings module", () => {
  const html = renderToStaticMarkup(
    <SettingsPage
      activeProjectPath={null}
      initialModule="external-runtimes"
      projects={[]}
      sessionIndices={{}}
      onRestoreArchivedSession={() => undefined}
      onDeleteArchivedSession={() => undefined}
      isMac={false}
      isFullscreen={false}
      onBack={() => undefined}
    />,
  );
  expect(html).toContain('data-settings-module="external-runtimes"');
  expect(html).toContain("external-runtime-settings");
});
