import React from "react";
import { WebsiteDialog } from "./WebsiteDialog.js";
import { WorkbenchIcon } from "./workbench-icons.js";

type ExampleFile = { title: string; intro: string } & (
  | { rows: [label: string, title: string, note: string][] }
  | { code: string }
);

// These samples are bundled with the public page. Previewing one never opens a project.
const samples = {
  "四周练习计划.md": {
    title: "四周人像练习",
    intro: "每天 30 分钟。用同一台相机练习，每次只改变一个条件。",
    rows: [
      ["第一周", "找一扇窗", "让人物面向、侧向、背向窗户各拍一张，比较脸部阴影。"],
      ["第二周", "把背景变简单", "换三个拍摄位置，观察人物轮廓和背景里的线条有没有重叠。"],
      ["第三周", "捕捉自然表情", "让朋友边走边聊，留意说话前后放松的瞬间。"],
      ["第四周", "完成一组作品", "用远景、半身和特写讲一个故事，挑出三张照片并写下选择理由。"],
    ],
  },
  "每日练习.ics": {
    title: "第一周的拍摄日历",
    intro: "每天 16:00 至 16:30，趁窗边还有自然光。",
    rows: [
      ["周一", "选定场地", "标记相机和人物的位置。"],
      ["周二", "顺光", "面向窗户，观察眼神光。"],
      ["周三", "侧光", "转过 90 度，观察鼻影方向。"],
      ["周四", "逆光", "背对窗户，按脸部亮度曝光。"],
      ["周五", "补光", "用白纸反光，比较暗部细节。"],
      ["周六", "选片", "每种光线各挑一张。"],
      ["周日", "复盘", "写下哪种光线最适合这个人。"],
    ],
  },
  "访谈摘要.md": {
    title: "注册后，用户在找什么？",
    intro: "几位新用户都有现成文件。他们来到空白页，第一件事是找导入入口。",
    rows: [
      ["访谈 A", "“我先点了新建。”", "用户以为要建一个空项目，才能导入原来的文件。"],
      ["访谈 B", "“我去设置里找了两遍。”", "用户把导入理解为一次性的账号配置。"],
      ["待验证", "入口放在哪里最容易发现？", "在下一轮访谈中，让用户从空白页独立完成首次导入。"],
    ],
  },
  "首次导入需求.md": {
    title: "让已有项目的用户直接开始",
    intro: "目标是让第一次来到工作区的人能顺利导入文件。",
    rows: [
      ["入口", "和「新建项目」并排", "在空白页显示「导入已有项目」，并说明支持的文件类型。"],
      ["反馈", "保留失败时的选择", "导入失败时展示原因和重试按钮，避免用户重新选择文件。"],
      ["验收", "完成一次真实导入", "从空白页选取文件，导入成功后直接打开该项目。"],
      ["观察", "首次导入完成率", "比较改版前后，从首次选择导入到成功打开项目的用户比例。"],
    ],
  },
  "search.ts": {
    title: "只展示最后一次搜索的结果",
    intro: "每次查询都记下自己的序号。请求返回时，如果有更新的查询，就跳过这次显示。",
    code: `export function latestSearch<T>(
  find: (text: string) => Promise<T>,
  show: (result: T) => void,
) {
  let version = 0;

  return async (text: string) => {
    const mine = ++version;
    const result = await find(text);
    if (mine === version) show(result);
  };
}`,
  },
  "search.test.ts": {
    title: "旧请求最后返回，也不会覆盖结果",
    intro: "先发出两次查询，再让第一条查询最后完成。页面应该只显示第二次的结果。",
    code: `import { test, expect } from "bun:test";
import { latestSearch } from "./search";

test("忽略迟到的旧结果", async () => {
  const slow = Promise.withResolvers<string>();
  const shown: string[] = [];
  const search = latestSearch(
    async q => q === "a" ? slow.promise : q,
    result => shown.push(result),
  );

  const first = search("a");
  await search("ab");
  slow.resolve("a");
  await first;
  expect(shown).toEqual(["ab"]);
});`,
  },
} satisfies Record<string, ExampleFile>;

type Sample = keyof typeof samples;

export function WebsiteExampleFiles({ files }: { files: readonly Sample[] }) {
  const [selected, setSelected] = React.useState<Sample | null>(null);
  const sample = selected && samples[selected];
  return (
    <div className="public-demo-files">
      {files.map((file) => (
        <button key={file} aria-haspopup="dialog" onClick={() => setSelected(file)}>
          <WorkbenchIcon
            name={file.endsWith(".ics") ? "calendar" : file.endsWith(".ts") ? "code" : "detail"}
          />
          {file}
        </button>
      ))}
      {sample && (
        <WebsiteDialog
          title="示例文件"
          onDismiss={() => setSelected(null)}
          navigation={
            <nav aria-label="切换示例文件">
              {files.map((file) => (
                <button
                  key={file}
                  aria-pressed={file === selected}
                  onClick={() => setSelected(file)}
                >
                  {file}
                </button>
              ))}
            </nav>
          }
        >
          <article className="public-file-preview" key={selected} tabIndex={0}>
            <h3 aria-live="polite">{sample.title}</h3>
            <p>{sample.intro}</p>
            {"code" in sample ? (
              <pre>
                <code>{sample.code}</code>
              </pre>
            ) : (
              <ol className={selected?.endsWith(".ics") ? "daily-schedule" : undefined}>
                {sample.rows.map(([label, title, note]) => (
                  <li key={label}>
                    <span>{label}</span>
                    <div>
                      <strong>{title}</strong>
                      <p>{note}</p>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </article>
        </WebsiteDialog>
      )}
    </div>
  );
}
