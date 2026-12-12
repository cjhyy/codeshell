import { WorkspaceLandscape } from "./WorkspaceLandscape.js";
import { WebsiteWordmark } from "./WebsiteWordmark.js";
import React from "react";
import { WorkbenchIcon } from "./workbench-icons.js";
import { ThemeToggle } from "./ThemeToggle.js";
import { parseAccountSession } from "./account-api.js";
import "./website-home.css";

const repository = "https://github.com/cjhyy/codeshell";
const examples = [
  {
    label: "学习与研究",
    name: "新的学习计划",
    task: "帮我把这个学习目标拆成可执行的计划，并整理成文档。",
    reply:
      "先明确目标和现有基础，再把学习过程拆成阶段。我们可以在同一个工作区逐步补充资料、记录问题、更新计划。",
    files: ["学习目标.md", "阶段计划.md", "资料与笔记/"],
    title: "把大目标，拆成下一步。",
    detail: "在对话里梳理问题，在文件中留下成果。下次回来时，继续同一份计划。",
  },
  {
    label: "产品与内容",
    name: "一个产品想法",
    task: "把我的产品想法整理成需求文档，列出还需要确认的问题。",
    reply:
      "先梳理使用场景与用户需求，再整理功能边界和待确认问题。文档与讨论保留在当前工作区，方便继续修改。",
    files: ["需求草案.md", "待确认问题.md", "参考资料/"],
    title: "让讨论，有可以接着做的成果。",
    detail: "从模糊想法到需求草案，结合对话、项目文件和工具，把思路逐步写清楚。",
  },
  {
    label: "编程与开发",
    name: "我的开发项目",
    task: "先阅读这个项目，说明结构，再为我要做的功能提出实现方案。",
    reply:
      "从项目文件和现有实现开始，理解模块之间的关系，再整理修改步骤。涉及工具执行时，按当前工作区权限处理。",
    files: ["实现方案.md", "src/", "tests/"],
    title: "在项目里理解，也在项目里推进。",
    detail: "桌面端与终端提供代码、文件和工具上下文，让分析、修改与检查围绕同一个项目展开。",
  },
];

export function WebsiteHome() {
  const [signedIn, setSignedIn] = React.useState(false);
  const [example, setExample] = React.useState(0);
  const demo = examples[example]!;
  // A read-only enhancement: public content renders immediately even if Account
  // is offline. Visiting the homepage never creates Cloud authority or projects.
  React.useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/v1/account/web/session", {
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    })
      .then(async (response) => {
        if (!response.ok) return;
        const session = parseAccountSession(await response.json());
        if (!controller.signal.aborted) setSignedIn(session.authenticated);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return (
    <div className="public-site">
      <a className="public-skip" href="#main">
        跳到内容
      </a>
      <header className="public-header">
        <a className="public-brand" href="/" aria-label="CodeShell 官网">
          <WebsiteWordmark />
        </a>
        <nav aria-label="官网导航">
          <a href="#workspace">工作区示例</a>
          <a href="#mobile">手机连接</a>
          <a href="#start">开始使用</a>
          <a href={`${repository}#readme`} target="_blank" rel="noreferrer">
            文档 <span aria-hidden="true">↗</span>
          </a>
        </nav>
        <div className="public-tools">
          <ThemeToggle />
          <a className="public-nav-action" href={signedIn ? "/app" : "/login"}>
            {signedIn ? "进入聊天" : "登录"}
            <span aria-hidden="true">↗</span>
          </a>
        </div>
      </header>
      <main id="main">
        <section className="public-hero" aria-labelledby="public-title">
          <div className="public-hero-copy">
            <p className="public-eyebrow">
              <span /> 开源 AI 工作台
            </p>
            <h1 id="public-title">
              云端与桌面，
              <br />
              <em>一个工作台。</em>
            </h1>
            <p className="public-lead">
              在浏览器里和 AI
              聊天、运行云端任务，或连接自己的电脑，查看项目进度、处理审批、继续上次的对话。
            </p>
            <div className="public-actions">
              <a className="public-button primary" href="/app">
                {signedIn ? "进入工作台" : "打开工作台"}
                <span aria-hidden="true">→</span>
              </a>
              <a
                className="public-button"
                href={`${repository}/releases`}
                target="_blank"
                rel="noreferrer"
              >
                下载桌面端 <span aria-hidden="true">↗</span>
              </a>
            </div>
          </div>
          <WorkspacePreview />
        </section>

        <section className="public-surfaces" aria-label="选择工作区">
          <a href="/app">
            <WorkbenchIcon name="cloud" />
            <div>
              <h2>云端工作区</h2>
              <p>用自己的模型聊天，查看历史任务</p>
            </div>
            <WorkbenchIcon name="chevron" />
          </a>
          <a href="/app?target=choose">
            <WorkbenchIcon name="computer" />
            <div>
              <h2>桌面控制</h2>
              <p>选择在线电脑，继续会话和处理审批</p>
            </div>
            <WorkbenchIcon name="chevron" />
          </a>
          <a href="/app?target=projects">
            <WorkbenchIcon name="folder" />
            <div>
              <h2>云端项目</h2>
              <p>管理项目文件、模型和技能</p>
            </div>
            <WorkbenchIcon name="chevron" />
          </a>
        </section>

        <section id="workspace" className="public-workspace" aria-labelledby="workspace-title">
          <div className="public-section-heading">
            <div>
              <p className="public-eyebrow">工作区示例</p>
              <h2 id="workspace-title">
                打开项目，
                <br />
                接着上次的对话。
              </h2>
            </div>
            <p>
              一个项目保存自己的对话、文件和模型配置。
              <br />
              选择一个示例，看看对话怎样变成项目文件。
            </p>
          </div>
          <div className="public-demo-tabs" role="group" aria-label="选择工作区示例">
            {examples.map((item, index) => (
              <button
                key={item.label}
                aria-pressed={example === index}
                onClick={() => setExample(index)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="public-demo" aria-label={`${demo.label}工作区示意`}>
            <div className="public-demo-bar">
              <div>
                <span />
                <span />
                <span />
              </div>
              <span>CodeShell / {demo.name}</span>
              <span>界面示意</span>
            </div>
            <div className="public-demo-body">
              <aside className="public-demo-sidebar">
                <span className="public-demo-logo">
                  ›_ <strong>CodeShell</strong>
                </span>
                <span className="public-demo-new">＋ 新对话</span>
                <span className="selected">◌ 对话</span>
                <span>▤ 历史对话</span>
                <span>▱ 文件</span>
                <span>✧ Skills</span>
                <span>◈ 面板</span>
                <span>⚙ 设置</span>
                <small>当前工作区</small>
                <strong>{demo.name}</strong>
              </aside>
              <div className="public-demo-chat">
                <div className="public-demo-workspace-name">
                  {demo.name}
                  <span>示意对话</span>
                </div>
                <p className="public-demo-question">{demo.task}</p>
                <div className="public-demo-answer">
                  <b>›_</b>
                  <p>{demo.reply}</p>
                </div>
                <div className="public-demo-outline">
                  <span>任务思路</span>
                  <p>理解目标与上下文</p>
                  <p>整理计划与项目文件</p>
                  <p>根据反馈继续推进</p>
                </div>
                <div className="public-demo-composer">
                  <span>继续描述你的想法…</span>
                  <div>
                    <span>
                      ＋ <small>你选择的模型</small>
                    </span>
                    <b>↑</b>
                  </div>
                </div>
              </div>
              <aside className="public-demo-files">
                <span>工作区文件</span>
                {demo.files.map((file) => (
                  <p key={file}>
                    ▱ <span>{file}</span>
                  </p>
                ))}
                <div>
                  <small>留在工作区里的成果</small>
                  <p>
                    文件与对话一起，
                    <br />
                    成为下次工作的起点。
                  </p>
                </div>
              </aside>
            </div>
          </div>
          <div className="public-demo-caption">
            <div aria-live="polite">
              <h3>{demo.title}</h3>
              <p>{demo.detail}</p>
            </div>
            <small>
              以上为功能与内容示意，非实际运行结果。
              <br />
              可用工具取决于运行环境、已安装能力与授权。
            </small>
          </div>
        </section>

        <section id="mobile" className="public-capabilities" aria-labelledby="mobile-title">
          <div className="public-capabilities-intro">
            <p className="public-eyebrow">手机连接</p>
            <h2 id="mobile-title">
              离开电脑，
              <br />
              也能接着做。
            </h2>
            <p>电脑上的文件和会话仍留在原来的工作区。需要远程使用时，请让电脑保持在线。</p>
            <a className="public-text-link" href="/app?target=choose">
              打开电脑列表 →
            </a>
          </div>
          <dl className="public-capability-list">
            <div>
              <dt>
                <span>01</span>同一 Wi-Fi 下扫码配对
              </dt>
              <dd>
                在桌面端打开「手机遥控」，生成配对码。用 CodeShell 手机 App
                扫码，即可进入这台电脑的工作台。
              </dd>
            </div>
            <div>
              <dt>
                <span>02</span>外出时用账号连接
              </dt>
              <dd>
                在桌面端登录同一账号并开启远程访问。在网页点「切换工作区」，选择在线电脑，用 Passkey
                验证身份。也可以生成一次性链接，粘贴到手机 App。
              </dd>
            </div>
            <div>
              <dt>
                <span>03</span>从工作台继续会话
              </dt>
              <dd>
                先看「待我处理」里的审批，再打开上次的会话。想开始新任务时，点最近项目旁的加号。
              </dd>
            </div>
          </dl>
        </section>

        <section id="start" className="public-start" aria-labelledby="start-title">
          <div>
            <p className="public-eyebrow">从这里开始</p>
            <h2 id="start-title">
              第一次使用
              <br />
              CodeShell
            </h2>
            <p>
              请向管理员领取邀请码。模型服务与 API Key 由你自行提供，使用费用按所选服务商规则计算。
            </p>
            <a className="public-button primary" href={signedIn ? "/app" : "/signup"}>
              {signedIn ? "进入聊天" : "使用邀请码注册"} <span aria-hidden="true">→</span>
            </a>
          </div>
          <ol>
            <li>
              <span>1</span>
              <div>
                <h3>用邀请码创建账号</h3>
                <p>输入邀请码，设置用户名和密码，也可选择 GitHub。已有账号可以直接登录。</p>
              </div>
            </li>
            <li>
              <span>2</span>
              <div>
                <h3>连接个人模型</h3>
                <p>在聊天输入框旁点「连接模型」，填写服务商、模型名称和 API Key。</p>
              </div>
            </li>
            <li>
              <span>3</span>
              <div>
                <h3>发送第一条消息</h3>
                <p>直接描述你的问题，需要计算时可切换到「云端任务」。</p>
              </div>
            </li>
          </ol>
        </section>

        <section className="public-faq" aria-labelledby="faq-title">
          <h2 id="faq-title">开始之前，你可能想知道</h2>
          <div>
            <details>
              <summary>谁需要邀请码？</summary>
              <p>
                官网目前采用邀请注册。首次用密码或 GitHub 创建账号都需要管理员发放的邀请码。
                每个码可创建一个账号，有效期七天。已经注册的用户按原方式登录。
              </p>
            </details>
            <details>
              <summary>需要自己准备模型吗？</summary>
              <p>
                需要。在聊天输入框旁点「连接模型」，填写服务商、模型名称和 API
                Key。配置保存在你的账号下，费用由所选服务商收取。
              </p>
            </details>
            <details>
              <summary>网页版和桌面端有什么区别？</summary>
              <p>
                网页版项目在云端运行。桌面端围绕你的本地项目工作，并提供桌面面板、扩展与自动化入口。文件和配置属于对应的工作环境，不会因为登录同一账号就自动迁移。
              </p>
            </details>
            <details id="mac-upgrade">
              <summary>Mac 上的旧版怎么升级到 0.12？</summary>
              <p>
                0.12 需要 macOS 13.5 或更高版本。从 0.10.1 或自签名候选版首次升级到 Apple
                公证版时，请先保存草稿并退出旧版。在
                <a href={`${repository}/releases`} target="_blank" rel="noreferrer">
                  发布页
                </a>
                下载 DMG（Apple 芯片选 arm64，Intel 选不带 arm64
                的文件），将应用拖入「应用程序」并替换旧版。 用原 macOS
                账户打开即可读取会话和设置。使用电脑操控时，按系统提示重新授予辅助功能和录屏权限。
              </p>
            </details>
            <details>
              <summary>能给项目添加哪些工具？</summary>
              <p>
                可以在项目里配置 Skills、MCP
                和插件，或用面板查看和编辑文件。可用工具取决于工作区和授权。
                <a
                  className="public-text-link"
                  href={`${repository}#features`}
                  target="_blank"
                  rel="noreferrer"
                >
                  查看能力说明 ↗
                </a>
              </p>
            </details>
            <details>
              <summary>如何从终端或 SDK 使用 CodeShell？</summary>
              <p>
                在终端运行 <code>npx @cjhyy/code-shell</code>，或阅读{" "}
                <a
                  className="public-text-link"
                  href={`${repository}#quick-start`}
                  target="_blank"
                  rel="noreferrer"
                >
                  快速开始 ↗
                </a>
                ，了解如何在自己的项目里接入 Agent 引擎。
              </p>
            </details>
            <details>
              <summary>可以阅读源码或自行运行吗？</summary>
              <p>
                可以。CodeShell 采用 MIT 许可证，源码、快速开始和发布版本均在
                GitHub。自托管及开发方式请阅读仓库文档。
              </p>
            </details>
          </div>
        </section>
      </main>
      <footer className="public-footer">
        <div>
          <a className="public-brand" href="/">
            <WebsiteWordmark />
          </a>
          <p>网页聊天、云端任务与个人电脑远程连接。</p>
          <ThemeToggle className="public-footer-theme" />
        </div>
        <nav aria-label="页脚导航">
          <a href={signedIn ? "/app" : "/login"}>{signedIn ? "进入聊天" : "登录"}</a>
          <a href={`${repository}/releases`} target="_blank" rel="noreferrer">
            下载
          </a>
          <a href={`${repository}#readme`} target="_blank" rel="noreferrer">
            文档
          </a>
          <a href={repository} target="_blank" rel="noreferrer">
            GitHub
          </a>
          <a href={`${repository}/issues`} target="_blank" rel="noreferrer">
            反馈问题
          </a>
        </nav>
        <div className="public-footer-bottom">
          <span>CodeShell · MIT License</span>
          <div className="public-footer-filings">
            <a href="https://beian.miit.gov.cn/" target="_blank" rel="noreferrer">
              沪ICP备2026060456号-1
            </a>
            <a
              href="https://beian.mps.gov.cn/#/query/webSearch?code=31011502408442"
              target="_blank"
              rel="noreferrer"
            >
              <img src="/assets/beian.png" alt="" width="18" height="20" />
              沪公网安备31011502408442号
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}

function WorkspacePreview() {
  const [desktop, setDesktop] = React.useState(true);
  const rows = desktop
    ? [
        ["检查订单导出权限", "等待确认"],
        ["调整结算页布局", "可继续"],
        ["汇总本周用户反馈", "可继续"],
        ["梳理组件使用规范", "可继续"],
      ]
    : [
        ["整理季度产品计划", "12 分钟前"],
        ["对比两份研究报告", "1 小时前"],
        ["起草新版本说明", "昨天"],
      ];
  return (
    <figure className="public-studio" aria-label="网页工作台预览">
      <WorkspaceLandscape />
      <div className="studio-window">
        <div className="studio-dock" aria-hidden="true">
          {(["brand", "home", "search", "chat", "folder", "settings"] as const).map((icon) => (
            <WorkbenchIcon key={icon} name={icon} />
          ))}
        </div>
        <div className="studio-main">
          <div className="studio-controls">
            <strong>CodeShell</strong>
            <button aria-pressed={!desktop} onClick={() => setDesktop(false)}>
              云端对话
            </button>
            <button aria-pressed={desktop} onClick={() => setDesktop(true)}>
              桌面控制
            </button>
          </div>
          <div className="studio-content" aria-live="polite">
            <strong>{desktop ? "会话总览" : "今天想做点什么？"}</strong>
            {desktop ? (
              <div className="studio-filter">
                <WorkbenchIcon name="search" />
                搜索会话或项目
              </div>
            ) : (
              <div className="studio-draft">
                把这份访谈记录整理成产品需求
                <WorkbenchIcon name="send" />
              </div>
            )}
            {rows.map(([title, detail], index) => (
              <div key={title} className="studio-row" data-pending={desktop && !index}>
                <WorkbenchIcon name={desktop && !index ? "shield" : "chat"} />
                {title}
                <small>{detail}</small>
              </div>
            ))}
          </div>
        </div>
      </div>
    </figure>
  );
}
