/**
 * What a Panel confirmation shows before a person decides. Each fact of the
 * operation is its own section, word for word and first; what the AI wrote
 * about it comes last and is marked; a shortened section says so.
 */

export interface PanelConfirmationSection {
  label: string;
  text: string;
  /** Says how much is missing when `text` is only the beginning. */
  truncated?: string;
  /** The AI's own words, not something the host knows. */
  ai?: true;
}
/** Payload of `agent.task.approvalRequested`: one tool call of a Panel's AI task. */
export interface PanelTaskApproval {
  taskId: string;
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Core's description of the call. */
  description: string;
}
export interface PanelConfirmation {
  title: string;
  /** The same sections as one text, for a page that does not know them. */
  body: string;
  sections: PanelConfirmationSection[];
}

/** For the facts of one confirmation together. */
const MAX_FACT_CHARS = 12_000;
/** For the host's reason and for the AI's words, each. */
const MAX_NOTE_CHARS = 2_000;
/** Core appends its own reason to a description that may start with the AI's words. */
const REASON = "\n\nReason:\n";
/**
 * Characters that draw nothing or reorder the text around them. Joiners and
 * variation selectors stay: emoji and some scripts are written with them.
 */
const HIDDEN =
  /(?!\r\n|[\t\n]|\p{Join_Control}|[\ufe00-\ufe0f])[\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** [Chinese, English] */
const TEXT = {
  approveTool: ["批准 {name}", "Approve {name}"],
  approveTask: ["允许面板 AI 任务执行此操作？", "Allow this Panel's AI task to do this?"],
  command: ["要运行的命令", "Command to run"],
  file: ["目标文件", "Target file"],
  content: ["写入的内容", "Content to write"],
  before: ["替换前", "Text to replace"],
  after: ["替换后", "Replacement"],
  parameters: ["参数", "Parameters"],
  otherParameters: ["其他参数", "Other parameters"],
  reason: ["需要确认的原因", "Why this needs approval"],
  ai: ["AI 写的说明，未经核实", "Written by the AI, not verified"],
  empty: ["（空）", "(empty)"],
  truncated: [
    "已截断：共 {total} 字，只能显示前 {shown} 字",
    "Truncated: only the first {shown} of {total} characters can be shown",
  ],
  startTool: ["启动 {name} 的后台工具？", "Start a background tool of {name}?"],
  retryTool: ["重试 {name} 的后台工具？", "Retry a background tool of {name}?"],
  tool: ["后台工具", "Background tool"],
  toolInput: ["交给工具的内容", "Input for the tool"],
  savedLogin: ["使用的已保存登录", "Saved login it will use"],
  savedLoginForTool: [
    "账号：{account}\n站点：{site}\n所选登录信息仅交付给已审查的后台程序，任务可在关闭页面后继续。",
    "Account: {account}\nSite: {site}\nOnly the reviewed background program receives this login. The task may continue after you close the page.",
  ],
  setQueue: ["调整 {name} 的后台队列？", "Change the background queue of {name}?"],
  queue: ["调整为", "Change to"],
  queueSettings: [
    "暂停等待中的任务：{paused}\n同时运行的任务数：{maxConcurrent}\n暂停只影响等待任务，正在执行的任务继续运行。",
    "Pause waiting tasks: {paused}\nTasks running at once: {maxConcurrent}\nPausing only affects waiting tasks. Tasks already running continue.",
  ],
  yes: ["是", "yes"],
  no: ["否", "no"],
  panelTool: ["允许面板工具 {name} 修改内容？", "Allow the Panel tool {name} to make changes?"],
  programLogin: ["允许程序使用这个已保存账号？", "Allow this program to use the saved account?"],
  program: ["程序", "Program"],
  savedLoginForProgram: [
    "账号：{account}\n站点：{site}\n登录信息仅通过私密文件交给所选程序；关闭页面或撤销授权会停止使用。",
    "Account: {account}\nSite: {site}\nThe login reaches this program only through a private file. Closing the page or revoking access stops its use.",
  ],
  programConnections: [
    "允许面板工具使用这些连接？",
    "Allow this program to use these model connections?",
  ],
  connections: ["连接（含密钥）", "Connections, including their keys"],
} satisfies Record<string, readonly [string, string]>;

type Fact = readonly [label: string, text: string];

/** Share the limit so that one long fact cannot push out the others. */
function shares(lengths: number[], limit: number): number[] {
  const result = lengths.map(() => 0);
  let left = limit;
  const shortestFirst = [...lengths.keys()].sort((a, b) => lengths[a]! - lengths[b]!);
  shortestFirst.forEach((index, done) => {
    result[index] = Math.min(lengths[index]!, Math.floor(left / (lengths.length - done)));
    left -= result[index]!;
  });
  return result;
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? "";
}

/** `locale` is the language the Panel page asked for when it was opened. */
export function panelConfirmationText(locale: unknown) {
  const column = typeof locale === "string" && !/^zh/iu.test(locale) ? 1 : 0;
  const say = (key: keyof typeof TEXT, values: Record<string, unknown> = {}): string =>
    TEXT[key][column].replace(/\{(\w+)\}/gu, (_match, name: string) => String(values[name]));

  function section([label, value]: Fact, limit: number): PanelConfirmationSection {
    return value.length <= limit
      ? { label, text: value || say("empty") }
      : {
          label,
          text: value.slice(0, limit),
          truncated: say("truncated", { total: value.length, shown: limit }),
        };
  }
  function build(
    title: string,
    facts: Fact[],
    notes: { reason?: string; ai?: string } = {},
  ): PanelConfirmation {
    const visible = (text: string) =>
      text.replace(HIDDEN, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
    const texts = facts.map(([label, text]): Fact => [label, visible(text)]);
    const limits = shares(
      texts.map(([, text]) => text.length),
      MAX_FACT_CHARS,
    );
    const sections = texts.map((fact, index) => section(fact, limits[index]!));
    if (notes.reason)
      sections.push(section([say("reason"), visible(notes.reason)], MAX_NOTE_CHARS));
    if (notes.ai)
      sections.push({ ...section([say("ai"), visible(notes.ai)], MAX_NOTE_CHARS), ai: true });
    const body = sections
      .map(({ label, text, truncated }) => [label, text, truncated].filter(Boolean).join("\n"))
      .join("\n\n");
    return { title: visible(title), body, sections };
  }

  return {
    /** A tool call a Panel's AI task wants to make. */
    taskTool(request: PanelTaskApproval): PanelConfirmation {
      // An embedder's own task host may send something else: show all of it.
      if (typeof request.toolName !== "string" || typeof request.args !== "object")
        return build(say("approveTask"), [[say("parameters"), json(request)]]);
      const args = { ...request.args };
      const facts: Fact[] = [];
      for (const [name, label] of [
        ["command", "command"],
        ["file_path", "file"],
        ["content", "content"],
        ["old_string", "before"],
        ["new_string", "after"],
      ] as const) {
        const value = args[name];
        if (typeof value !== "string") continue;
        facts.push([say(label), value]);
        delete args[name];
      }
      let ai = "";
      if (typeof args.description === "string") {
        ai = args.description;
        delete args.description;
      }
      let reason = "";
      const description = String(request.description ?? "");
      const end = description.indexOf(REASON);
      if (end >= 0) {
        // With the same separator in the AI's own text, nothing after it is
        // certain to be the host's: show all of it, as the AI's.
        if (json(request.args).includes(json(REASON).slice(1, -1))) ai = description;
        else reason = description.slice(end + REASON.length);
      }
      if (!facts.length || Object.keys(args).length)
        facts.push([say(facts.length ? "otherParameters" : "parameters"), json(args)]);
      return build(say("approveTool", { name: request.toolName }), facts, { reason, ai });
    },
    /** A reviewed background tool the Panel page wants to run. */
    backgroundTool(input: {
      app: string;
      entry: string;
      input: unknown;
      login?: { account: string; site: string };
      retry?: boolean;
    }): PanelConfirmation {
      return build(say(input.retry ? "retryTool" : "startTool", { name: input.app }), [
        [say("tool"), input.entry],
        [say("toolInput"), json(input.input)],
        ...(input.login
          ? [[say("savedLogin"), say("savedLoginForTool", input.login)] as Fact]
          : []),
      ]);
    },
    queue(app: string, update: { paused?: unknown; maxConcurrent?: unknown }): PanelConfirmation {
      return build(say("setQueue", { name: app }), [
        [
          say("queue"),
          say("queueSettings", {
            paused: say(update.paused ? "yes" : "no"),
            maxConcurrent: json(update.maxConcurrent) || say("empty"),
          }),
        ],
      ]);
    },
    /** A tool the Panel page registered, called by an AI. */
    panelTool(name: string, args: unknown): PanelConfirmation {
      return build(say("panelTool", { name }), [[say("parameters"), json(args)]]);
    },
    programLogin(program: string, login: { account: string; site: string }): PanelConfirmation {
      return build(say("programLogin"), [
        [say("program"), program],
        [say("savedLogin"), say("savedLoginForProgram", login)],
      ]);
    },
    programConnections(program: string, ids: string[]): PanelConfirmation {
      return build(say("programConnections"), [
        [say("program"), program],
        [say("connections"), ids.join("\n")],
      ]);
    },
  };
}
