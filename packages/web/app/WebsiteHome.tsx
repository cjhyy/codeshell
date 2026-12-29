import { SiteLandscape } from "./SiteLandscape.js";
import React from "react";
import { WebsiteWordmark } from "./WebsiteWordmark.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { ThemeToggle } from "./ThemeToggle.js";
import { parseAccountSession } from "./account-api.js";
import "./website-home.css";

const repository = "https://github.com/cjhyy/codeshell";
const examples = [
  {
    label: "学习与研究",
    icon: "layers",
    name: "摄影入门",
    task: "每天有半小时，想用四周学会拍人像。帮我把练习排进日历。",
    reply:
      "第一周先练自然光。找一扇窗，在同一位置分别拍顺光、侧光和逆光。周末挑三张照片，记录光线对肤色的影响。",
    files: ["四周练习计划.md", "每日练习.ics"],
    title: "把学习目标排进每一天",
    detail: "先告诉 AI 你有多少时间，再一起调整计划。下次打开项目，带上练习结果，接着聊。",
  },
  {
    label: "产品与内容",
    icon: "chat",
    name: "用户访谈",
    task: "从这批访谈里找出最影响新用户的问题，整理成一份需求草案。",
    reply:
      "多位受访者在完成注册后找不到导入入口。建议先在空白页加入「导入已有项目」，再观察首次导入的完成率。",
    files: ["访谈摘要.md", "首次导入需求.md"],
    title: "从访谈记录到需求草案",
    detail: "把分散的反馈按场景分类，核对原话，再把优先级和待确认的问题写进项目文档。",
  },
  {
    label: "编程与开发",
    icon: "terminal",
    name: "搜索体验",
    task: "输入关键词后，旧的搜索结果偶尔会覆盖新结果。帮我定位原因并补一个测试。",
    reply:
      "两次请求可能按相反的顺序返回。给每次搜索标记序号，只展示最新的一次。测试里让旧请求最后返回，验证页面仍显示新结果。",
    files: ["search.ts", "search.test.ts"],
    title: "沿着代码找到问题",
    detail: "让 AI 先读项目，再定位问题、修改代码和运行测试。需要授权的操作由你确认。",
  },
] as const;

export function WebsiteHome() {
  const [signedIn, setSignedIn] = React.useState(false);
  const [example, setExample] = React.useState(0);
  const demo = examples[example]!;
  const [menuOpen, setMenuOpen] = React.useState(false);
  const menuButton = React.useRef<HTMLButtonElement>(null);
  const navigation = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: Event) => {
      if (!navigation.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      menuButton.current?.focus();
    };
    // Keep the backdrop through pointerup so a tap cannot reach a link behind it.
    document.addEventListener("click", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [menuOpen]);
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
        <nav ref={navigation} aria-label="官网导航">
          <button
            className="public-menu"
            ref={menuButton}
            aria-expanded={menuOpen}
            aria-controls="site-navigation"
            aria-label={menuOpen ? "收起导航" : "展开导航"}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
              <path
                d={menuOpen ? "M5 5l14 14M19 5 5 19" : "M3 7h18M3 16h18"}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
            </svg>
          </button>
          <div id="site-navigation" data-open={menuOpen} onClick={() => setMenuOpen(false)}>
            <a href="#workspace">工作区示例</a>
            <a href="#mobile">手机连接</a>
            <a href="#start">开始使用</a>
            <a href={`${repository}#readme`} target="_blank" rel="noreferrer">
              文档 <WorkbenchIcon name="arrow" />
            </a>
            <a href={repository} target="_blank" rel="noreferrer">
              GitHub <WorkbenchIcon name="arrow" />
            </a>
          </div>
        </nav>
        <div className="public-tools">
          <ThemeToggle />
          <a
            className="public-nav-action"
            href={signedIn ? "/app" : "/login"}
            aria-label={signedIn ? "进入聊天" : undefined}
          >
            {signedIn ? (
              <span>
                <span className="public-nav-verb">进入</span>聊天
              </span>
            ) : (
              "登录"
            )}
            <WorkbenchIcon name="arrow" />
          </a>
        </div>
      </header>
      <main id="main">
        <section className="public-hero" aria-labelledby="public-title">
          <SiteLandscape />
          <div className="public-hero-copy">
            <p className="public-eyebrow">开源 AI 工作台</p>
            <h1 id="public-title">
              云端与桌面，
              <br />
              一个<em>工作台</em>。
            </h1>
            <p className="public-lead">
              在浏览器里用自己的模型对话、运行任务。
              <br />
              连接电脑，用手机查看进度、处理审批。
            </p>
            <div className="public-actions">
              <a className="public-button primary" href="/app">
                {signedIn ? "进入工作台" : "打开工作台"}
                <WorkbenchIcon name="arrow" />
              </a>
              <a
                className="public-button"
                href={`${repository}/releases`}
                target="_blank"
                rel="noreferrer"
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
                </svg>
                下载桌面端
              </a>
            </div>
          </div>
        </section>
        <section className="public-surfaces" aria-label="选择工作区">
          {(
            [
              ["cloud", "云端工作区", "连接模型，开始对话或运行任务", "/app"],
              ["computer", "桌面控制", "连接在线电脑，继续会话和审批", "/app?target=choose"],
              ["folder", "云端项目", "管理项目文件、模型和技能", "/app?target=projects"],
            ] as const
          ).map(([icon, title, detail, href]) => (
            <a key={href} href={href}>
              <WorkbenchIcon name={icon} />
              <div>
                <h2>{title}</h2>
                <p>{detail}</p>
              </div>
              <WorkbenchIcon name="arrow" />
            </a>
          ))}
        </section>
        <section id="workspace" className="public-workspace" aria-labelledby="workspace-title">
          <div>
            <p className="public-eyebrow">工作区示例</p>
            <h2 id="workspace-title">
              从一句话开始，
              <br />
              在项目里接着做。
            </h2>
            <div className="public-demo-tabs" role="group" aria-label="选择工作区示例">
              {examples.map((item, index) => (
                <button
                  key={item.label}
                  aria-pressed={example === index}
                  onClick={() => setExample(index)}
                >
                  <WorkbenchIcon name={item.icon} />
                  {item.label}
                </button>
              ))}
            </div>
            <div className="public-demo-caption" aria-live="polite">
              <h3>{demo.title}</h3>
              <p>{demo.detail}</p>
            </div>
            <a className="public-text-link" href="/app?target=projects">
              打开云端项目 <WorkbenchIcon name="arrow" />
            </a>
          </div>
          <figure className="public-demo" aria-label={`${demo.label}工作区示意`}>
            <div className="public-demo-workspace-name">
              <WorkbenchIcon name="folder" />
              {demo.name}
              <span>示例对话</span>
            </div>
            <div key={example} className="public-demo-chat">
              <p className="public-demo-question">{demo.task}</p>
              <div className="public-demo-author">
                <span className="site-terminal-mark" />
                CodeShell
              </div>
              <p>{demo.reply}</p>
              <div className="public-demo-files">
                {demo.files.map((file) => (
                  <span key={file}>
                    <WorkbenchIcon name="detail" />
                    {file}
                  </span>
                ))}
              </div>
            </div>
            <figcaption>内容为示例。可用工具取决于工作区配置与授权。</figcaption>
          </figure>
        </section>
        <section id="mobile" className="public-capabilities" aria-labelledby="mobile-title">
          <div className="public-capabilities-intro">
            <p className="public-eyebrow">手机连接</p>
            <h2 id="mobile-title">
              离开电脑，
              <br />
              也能接着做。
            </h2>
            <dl className="public-capability-list">
              <div>
                <dt>
                  <WorkbenchIcon name="phone" />
                  在同一 Wi-Fi 下配对
                </dt>
                <dd>打开桌面端的「手机遥控」，用 CodeShell 手机 App 扫描配对码。</dd>
              </div>
              <div>
                <dt>
                  <WorkbenchIcon name="computer" />
                  出门后远程连接
                </dt>
                <dd>
                  在桌面端登录账号并开启远程访问。用网页选择在线电脑，通过 Passkey
                  验证，或把一次性链接粘贴到手机 App。
                </dd>
              </div>
              <div>
                <dt>
                  <WorkbenchIcon name="shield" />
                  查看进度，处理审批
                </dt>
                <dd>请保持电脑在线。文件和会话留在原工作区，打开「待我处理」即可查看授权请求。</dd>
              </div>
            </dl>
            <a className="public-text-link" href="/app?target=choose">
              打开电脑列表 <WorkbenchIcon name="arrow" />
            </a>
          </div>
          <WorkspacePreview />
        </section>
        <section id="start" className="public-start" aria-labelledby="start-title">
          <div>
            <p className="public-eyebrow">从这里开始</p>
            <h2 id="start-title">开始使用 CodeShell</h2>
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
          <h2 id="faq-title">常见问题</h2>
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
              <summary>Mac 上如何从旧版升级到公证版？</summary>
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
      <div className="studio-window">
        <div className="studio-head">
          <WebsiteWordmark />
          <small>功能预览</small>
        </div>
        <div className="studio-controls">
          <button aria-pressed={!desktop} onClick={() => setDesktop(false)}>
            云端对话
          </button>
          <button aria-pressed={desktop} onClick={() => setDesktop(true)}>
            桌面控制
          </button>
        </div>
        <div className="studio-content" aria-live="polite">
          <strong>{desktop ? "会话总览" : "最近对话"}</strong>
          {rows.map(([title, detail], index) => (
            <div key={title} className="studio-row" data-pending={desktop && !index}>
              <WorkbenchIcon name={desktop && !index ? "shield" : "chat"} />
              {title}
              <small>{detail}</small>
            </div>
          ))}
        </div>
        <a href={desktop ? "/app?target=choose" : "/app"}>
          {desktop ? "连接我的电脑" : "开始对话"} <WorkbenchIcon name="arrow" />
        </a>
      </div>
    </figure>
  );
}
