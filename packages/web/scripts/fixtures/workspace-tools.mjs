/* global window, document */
import assert from "node:assert/strict";

// Exercise both website hosts with the same directory, skill list and panel.
export function workspaceToolSnapshot(path, workspace) {
  if (path === "/api/v1/files")
    return {
      path: "",
      files: [
        { name: "资料", path: "资料", kind: "directory", size: 0, modifiedAt: Date.now() },
        { name: "notes.md", path: "notes.md", kind: "file", size: 123, modifiedAt: Date.now() },
        {
          name: "需求清单.csv",
          path: "需求清单.csv",
          kind: "file",
          size: 8096,
          modifiedAt: Date.now(),
        },
      ],
      truncated: false,
    };
  if (path === "/api/v1/skills")
    return {
      skills: [
        {
          name: "release-notes",
          description: "根据本周改动整理发布记录，标注需要用户留意的变化。",
          source: "project",
          enabled: true,
          editable: true,
          removable: true,
          revision: "revision-1",
        },
        {
          name: "reading-list",
          description: "将资料按主题归类，生成带摘要的阅读清单。",
          source: "user",
          enabled: false,
          editable: true,
          removable: true,
          revision: "revision-2",
        },
      ],
      directories: [workspace + "/.code-shell/skills"],
    };
  if (path === "/api/v1/panels")
    return {
      workspace,
      hasProject: !!workspace,
      panels: [
        {
          id: "notes",
          title: { default: "笔记本", en: "Notes" },
          description: "整理项目笔记和待办事项。",
          version: "1.2.0",
          revision: "fixture",
          source: { label: "GitHub", ref: "main" },
          bound: !!workspace,
          enabled: !!workspace,
          compatibility: { supported: true, reasons: [] },
        },
      ],
      issues: [],
    };
}

// On phones switching tools must not require reopening the drawer.
export async function exerciseWorkspaceTools(page, width, capture, selectProject) {
  const nav = page.locator(
    width < 760 ? ".workspace-tool-switcher:visible" : ".workbench-nav:visible",
  );
  const button = (name) => nav.getByRole("button", { name, exact: true });
  const check = async (name, label) => {
    assert.equal(await button(name).getAttribute("aria-current"), "page");
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );
    await capture(label);
  };
  await page.locator(".rail:visible").getByRole("button", { name: "文件", exact: true }).click();
  await page.getByText("notes.md", { exact: true }).waitFor();
  if (selectProject) await selectProject();
  await page.getByText("notes.md", { exact: true }).waitFor();
  await check("文件", "files");
  await button("Skills").click();
  await page.getByText("release-notes", { exact: true }).waitFor();
  assert.equal(
    await page.locator(".workbench-back:not(.cloud-conversation-back):visible").count(),
    0,
  );
  await check("Skills", "skills");
  await button("面板").click();
  await page.getByText("笔记本", { exact: true }).waitFor();
  await check("面板", "panels");
  assert.equal(
    await page.getByRole("button", { name: "打开面板", exact: true }).isDisabled(),
    width === 320,
  );
  await page.getByRole("button", { name: "从 GitHub 安装", exact: true }).click();
  const field = page.locator('.panels-import:visible input[type="url"]');
  assert.equal(await field.evaluate((el) => document.activeElement === el), true);
  const url = "https://github.com/owned/test";
  await field.fill(url);
  if (selectProject) {
    const picker = page.locator(".desktop-project-trigger:visible select");
    await picker.selectOption("project-a");
    await page.locator(".navigation-prompt:visible .primary").click();
    assert.equal(await picker.inputValue(), "project-b");
    assert.equal(await field.inputValue(), url);
  }
  await button("对话").click();
  await page.locator(".navigation-prompt:visible .primary").click();
  assert.equal(await field.inputValue(), url);
  await field.fill("");
  await button("对话").click();
}
