# 终端子标签 + 重启恢复终端内容 Implementation Plan

> [#474](https://github.com/cjhyy/codeshell/pull/474) 已合入。已勾项对应主线实现与通过的检查。2026-12-03 复跑了 PTY 归属、终端面板、子标签和快照等 6 个测试文件，114 项通过。旧方案里的首次红灯步骤只保留为历史操作说明。正式候选包的操作验收见[路线图第 7.2 节](../../todo/roadmap-0.12.0-20261203.md)。

**Goal:** 右侧面板只保留一个"终端"标签，里面像浏览器一样有多个子终端；应用退出再打开后，每个子终端的输出内容恢复显示，并在原工作区起一个新 shell。

**Architecture:** 学 cmux：进程不保活，只保存"屏幕上的字"。终端宿主（Host utility 进程里的 `pty-service`）已有每个终端 256KB 的滚动缓冲，新增一个按终端 id 落盘的 gzip 存储，节流写、退出时同步写、关闭子终端时删除；重开时 `pty/start` 带上 `historyKey`，先把存下的内容作为 `replay` 发给 xterm（现有 replay 机制已经会丢弃 xterm 的查询应答），再追加复位序列和一条时间分隔线。渲染端把终端列表存进面板快照的 `restore` 字段（每个面板标签一份"怎么重建"的描述，和 Codex 的 `thread-tab-routes` 同一思路），旧数据里多个终端标签在读取时合并成一个。

**Tech Stack:** Electron（Host utility 进程）、node-pty、xterm.js、React、bun test、node:zlib。

**已定的产品决定（2026-12-02 用户确认）：**

- 关闭"终端"面板标签 = 关闭里面所有子终端；有子终端在跑命令（前台进程不是 shell 本身）时先弹确认。
- 关闭单个子终端同样规则；关掉最后一个子终端等于关掉整个终端面板标签。

**本计划采用的默认值（用户未明确反对，已在对话中说明）：**

- 单终端上限 256KB（沿用 `MAX_BUFFER`），gzip 落盘，总量上限 30MB，30 天未写入的文件删除。
- 不做"是否保存终端内容"的设置开关（对话中提过，用户未回答）——第一版不做，见文末"未做"。
- 不做 Claude/Codex 续接（cmux 的 `resumeBinding`）。

**约束（来自仓库记忆，执行者必须遵守）：**

- 测试分片已顶到上限：**不要新建测试文件**，新测试追加到本计划指定的现有测试文件里。
- 不要跑 `bun run format`（会重排全仓），只对改过的文件跑 prettier。
- 不要新增 IPC 通道（IPC 上限在收缩）：本计划只扩展现有 `pty:start` / `pty:kill` 的参数和返回值。
- 开 PR 前跑全仓契约/预算测试（`index.exports` / `ipc-contract` / `architecture-budgets` / `contracts`）。
- 文件行数上限 1500（`usePanelBuckets.ts` 1084、`PanelArea.tsx` 需先 `wc -l` 确认余量）。
- 仓库是公开的：提交信息与文档里不写本机用量数据。
- 共享工作区：提交前 `git reset`，再逐路径 `git add`，核对文件数。

---

## File Structure

| 文件                                                                                    | 动作   | 职责                                                                                            |
| --------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------- |
| `packages/desktop/src/main/terminal-history-store.ts`                                   | Create | 终端输出落盘：裁剪、gzip、原子写、删除、TTL/总量清理、恢复分隔线                                |
| `packages/desktop/src/main/pty-service.ts`                                              | Modify | 会话带 `historyKey`；启动时恢复；节流/同步刷盘；`ptyKill` 支持 `probe` 与删除历史；前台进程检测 |
| `packages/desktop/src/shared/pty.ts`                                                    | Modify | `PtyStartRequest.historyKey`；`pty/kill` 的新入参与返回值                                       |
| `packages/desktop/src/host/composition/terminals.ts`                                    | Modify | 参数白名单与校验；注入存储目录；返回 kill 结果                                                  |
| `packages/desktop/src/main/desktop-host/utility.ts`                                     | Modify | 传入 `join(codeShellHome(), "desktop", "terminal-history")`                                     |
| `packages/desktop/src/main/workspace-files-ipc.ts`                                      | Modify | `pty:kill` 透传第二个参数                                                                       |
| `packages/desktop/src/preload/index.ts`、`preload/types.d.ts`                           | Modify | `ptyKill(sessionId, opts?)` 返回 `{ busy }`                                                     |
| `packages/desktop/src/renderer/panels/terminalTabsState.ts`                             | Create | 纯函数：子终端列表状态、解析、旧终端标签合并、id/历史键                                         |
| `packages/desktop/src/renderer/panels/terminalLifecycle.ts`                             | Create | 渲染端调用：探测忙碌→确认→关闭并删除历史；删会话时清理                                          |
| `packages/desktop/src/renderer/panels/TerminalPanel.tsx`                                | Modify | 拆成 `TerminalView`（单个 xterm）+ `TerminalPanel`（子标签条）                                  |
| `packages/desktop/src/renderer/transcripts.ts`                                          | Modify | 面板快照保留每个标签的 `restore`                                                                |
| `packages/desktop/src/renderer/app/appUtils.ts`                                         | Modify | 读取快照时调用旧终端标签合并                                                                    |
| `packages/desktop/src/renderer/panels/PanelRegistry.ts`                                 | Modify | 终端条目改 `singleton`；渲染上下文加 `restore`/`onRestoreChange`/`onCloseTab`                   |
| `packages/desktop/src/renderer/panels/PanelArea.tsx`                                    | Modify | 删终端专用逻辑；关闭终端标签走确认流程；接 `restore` 回写                                       |
| `packages/desktop/src/renderer/app/useSessionNavigation.ts`、`useSessionHistorySync.ts` | Modify | 删会话/重置草稿时清理其终端                                                                     |
| `packages/desktop/src/renderer/i18n/ns/panels.ts`                                       | Modify | 新文案（中英）                                                                                  |

测试追加位置（不新建文件）：

- 存储与 pty-service：`packages/desktop/src/main/pty-ownership.test.ts`
- 纯函数状态与合并：`packages/desktop/src/renderer/panels/panelTabIds.test.ts`
- 快照 `restore` 持久化：`packages/desktop/src/renderer/transcripts.test.ts`
- 子标签 UI：`packages/desktop/src/renderer/panels/TerminalPanel.workspace.test.tsx`

---

### Task 1: 终端历史存储

**Files:**

- Create: `packages/desktop/src/main/terminal-history-store.ts`
- Test: `packages/desktop/src/main/pty-ownership.test.ts`（文件末尾追加 `describe`）

- [x] **Step 1: 写失败测试**（追加到 `pty-ownership.test.ts` 末尾；文件头已有 `mkdtempSync/rmSync/tmpdir/join` 导入，补上下面新增的导入）

```ts
import { readdirSync, utimesSync, writeFileSync as writeRaw } from "node:fs";
import {
  HISTORY_MAX_CHARS,
  TerminalHistoryStore,
  restoreBanner,
  trimHistory,
} from "./terminal-history-store.js";

describe("terminal history store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "term-hist-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("trimHistory keeps the tail and starts on a line boundary", () => {
    const text = "a".repeat(10) + "\n" + "b".repeat(HISTORY_MAX_CHARS);
    const out = trimHistory(text);
    expect(out.length).toBeLessThanOrEqual(HISTORY_MAX_CHARS);
    expect(out.startsWith("b") || out === "").toBe(true);
    expect(trimHistory("short")).toBe("short");
    const cut = trimHistory("x".repeat(20) + "\nkeep", 10);
    expect(cut).toBe("keep");
  });

  test("saves, loads and forgets by key", async () => {
    const store = new TerminalHistoryStore(dir);
    store.saveSync("term:terminal-1", "hello\r\n");
    expect(store.load("term:terminal-1")?.text).toBe("hello\r\n");
    await store.save("term:terminal-2", "world");
    expect(store.load("term:terminal-2")?.text).toBe("world");
    store.forget("term:terminal-1");
    expect(store.load("term:terminal-1")).toBeNull();
    // A forgotten key never comes back, even from a late async save.
    await store.save("term:terminal-1", "late");
    expect(store.load("term:terminal-1")).toBeNull();
  });

  test("empty text removes the file instead of writing an empty one", () => {
    const store = new TerminalHistoryStore(dir);
    store.saveSync("term:a", "x");
    store.saveSync("term:a", "");
    expect(store.load("term:a")).toBeNull();
  });

  test("sweep drops files past the TTL and the oldest files past the total cap", () => {
    let now = 100 * 24 * 3600 * 1000;
    const store = new TerminalHistoryStore(dir, { now: () => now, ttlMs: 1000, totalMaxBytes: 60 });
    store.saveSync("term:old", "o");
    store.saveSync("term:mid", "m".repeat(200));
    store.saveSync("term:new", "n".repeat(200));
    const files = readdirSync(dir).filter((f) => f.endsWith(".gz"));
    expect(files).toHaveLength(3);
    const at = (s: number) => new Date(s);
    utimesSync(join(dir, files.find((f) => f === store.fileName("term:old"))!), at(0), at(0));
    utimesSync(join(dir, store.fileName("term:mid")), at(now / 1000 - 0.5), at(now / 1000 - 0.5));
    writeRaw(join(dir, "stale.gz.123.tmp"), "junk");
    store.sweep();
    expect(store.load("term:old")).toBeNull(); // past TTL
    expect(store.load("term:new")).not.toBeNull(); // newest survives the cap
    expect(readdirSync(dir).some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  test("restoreBanner resets terminal modes before the separator", () => {
    const banner = restoreBanner(Date.UTC(2026, 11, 2, 7, 5));
    expect(banner).toContain("\x1b[?1049l"); // leave alternate screen
    expect(banner).toContain("\x1b[0m");
    expect(banner).toMatch(/2026-12-0\d \d\d:\d\d/);
  });
});
```

- **Step 2: 运行，确认失败**（当时的 TDD 步骤）

Run: `cd packages/desktop && bun test ./src/main/pty-ownership.test.ts`
Expected: FAIL，`Cannot find module './terminal-history-store.js'`

- [x] **Step 3: 实现**

```ts
// packages/desktop/src/main/terminal-history-store.ts
// Saved terminal output, modeled on cmux: the shell does not survive a
// restart, only the text it printed. One gzip file per terminal, named by a
// hash of its history key so renderer-chosen keys never become paths.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/** Same cap as the live replay buffer in pty-service. */
export const HISTORY_MAX_CHARS = 256 * 1024;
export const HISTORY_TOTAL_MAX_BYTES = 30 * 1024 * 1024;
export const HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Keep the tail; when cut, start at the next line so no escape sequence is split. */
export function trimHistory(text: string, max = HISTORY_MAX_CHARS): string {
  if (text.length <= max) return text;
  const tail = text.slice(text.length - max);
  const nl = tail.indexOf("\n");
  return nl >= 0 ? tail.slice(nl + 1) : tail;
}

// Leave alt screen, show cursor, reset colors, stop mouse reporting and
// bracketed paste: a TUI that was running at quit must not leave the new shell
// in its modes.
const RESET = "\x1b[0m\x1b[?25h\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Language-neutral separator between restored text and the new shell. */
export function restoreBanner(savedAt: number): string {
  const d = new Date(savedAt);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${RESET}\r\n\x1b[2m──── ${stamp} ────\x1b[0m\r\n`;
}

export interface TerminalHistoryStoreOptions {
  now?: () => number;
  ttlMs?: number;
  totalMaxBytes?: number;
}

export class TerminalHistoryStore {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly totalMaxBytes: number;
  private readonly forgotten = new Set<string>();
  private swept = false;

  constructor(
    private readonly dir: string,
    options: TerminalHistoryStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? HISTORY_TTL_MS;
    this.totalMaxBytes = options.totalMaxBytes ?? HISTORY_TOTAL_MAX_BYTES;
  }

  fileName(key: string): string {
    return `${createHash("sha256").update(key).digest("hex")}.gz`;
  }

  private path(key: string): string {
    return join(this.dir, this.fileName(key));
  }

  load(key: string): { text: string; savedAt: number } | null {
    if (!this.swept) {
      this.swept = true;
      this.sweep();
    }
    try {
      const p = this.path(key);
      const savedAt = statSync(p).mtimeMs;
      return { text: gunzipSync(readFileSync(p)).toString("utf8"), savedAt };
    } catch {
      return null;
    }
  }

  saveSync(key: string, text: string): void {
    if (this.forgotten.has(key)) return;
    if (!text) return this.removeFile(key);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const p = this.path(key);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, gzipSync(trimHistory(text)), { mode: 0o600 });
    renameSync(tmp, p);
  }

  async save(key: string, text: string): Promise<void> {
    if (this.forgotten.has(key)) return;
    if (!text) return this.removeFile(key);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const p = this.path(key);
    const tmp = `${p}.${process.pid}.tmp`;
    await writeFile(tmp, gzipSync(trimHistory(text)), { mode: 0o600 });
    await rename(tmp, p);
    // forget() may have run while this write was in flight.
    if (this.forgotten.has(key)) await rm(p, { force: true });
  }

  /** The user closed this terminal: delete its text and refuse later writes. */
  forget(key: string): void {
    this.forgotten.add(key);
    this.removeFile(key);
  }

  private removeFile(key: string): void {
    try {
      rmSync(this.path(key), { force: true });
    } catch {
      /* best effort */
    }
  }

  /** Drop stale temp files, files past the TTL, then the oldest past the total cap. */
  sweep(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    const now = this.now();
    const kept: Array<{ name: string; size: number; mtime: number }> = [];
    for (const name of names) {
      const p = join(this.dir, name);
      try {
        if (name.endsWith(".tmp")) {
          rmSync(p, { force: true });
          continue;
        }
        if (!name.endsWith(".gz")) continue;
        const st = statSync(p);
        if (now - st.mtimeMs > this.ttlMs) {
          rmSync(p, { force: true });
          continue;
        }
        kept.push({ name, size: st.size, mtime: st.mtimeMs });
      } catch {
        /* raced with another writer */
      }
    }
    kept.sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    for (const f of kept) {
      total += f.size;
      if (total > this.totalMaxBytes) rmSync(join(this.dir, f.name), { force: true });
    }
  }
}
```

注意：sweep 测试里 `term:new` 是最新且单个文件远小于 60 字节上限之外的 gzip 头开销——如果 gzip 后单个文件就超过 60 字节导致最新文件也被删，把测试的 `totalMaxBytes` 调到"恰好容纳一个文件"（先在测试里 `statSync` 取 `term:new` 的大小，再构造 store）。实现语义不变：按修改时间从新到旧累加，超出上限的旧文件删除。

- [x] **Step 4: 运行，确认通过**

Run: `cd packages/desktop && bun test ./src/main/pty-ownership.test.ts`
Expected: PASS（含原有用例）

- [x] **Step 5: 提交**

```bash
git reset
git add packages/desktop/src/main/terminal-history-store.ts packages/desktop/src/main/pty-ownership.test.ts
git diff --cached --stat   # 应为 2 个文件
git commit -m "feat(desktop): add on-disk terminal history store"
```

---

### Task 2: pty-service 接入历史、关闭时探测与删除

**Files:**

- Modify: `packages/desktop/src/main/pty-service.ts`
- Test: `packages/desktop/src/main/pty-ownership.test.ts`

- [x] **Step 1: 写失败测试**（追加；复用文件里已有的 `makePty`、`makeWebContents`、`_setPtyForTest`。先读文件里 `_setPtyForTest` 的用法与现有 `beforeEach/afterEach`，沿用同样的设置方式）

```ts
import { configureTerminalHistory } from "./pty-service.js";

describe("pty history", () => {
  let dir: string;
  let store: TerminalHistoryStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pty-hist-"));
    store = new TerminalHistoryStore(dir);
    configureTerminalHistory(store);
  });
  afterEach(() => {
    ptyKillAll();
    configureTerminalHistory(null);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a new shell replays saved text first, followed by the reset banner", () => {
    store.saveSync("term:terminal-9", "old output\r\n");
    const pty = makePty();
    _setPtyForTest(() => pty);
    const sent: Array<[string, unknown]> = [];
    const wc = makeWebContents(1, sent);
    ptyStart(wc, { sessionId: "term:b::s:terminal-9@w", historyKey: "term:terminal-9" });
    const first = sent[0]![1] as { data: string; replay?: boolean };
    expect(first.replay).toBe(true);
    expect(first.data.startsWith("old output\r\n")).toBe(true);
    expect(first.data).toContain("\x1b[?1049l");
  });

  test("quitting flushes the live buffer synchronously", () => {
    const pty = makePty();
    _setPtyForTest(() => pty);
    ptyStart(makeWebContents(1), { sessionId: "term:b::s:t1@w", historyKey: "term:t1" });
    pty.emit("$ ls\r\nfile\r\n");
    ptyKillAll();
    expect(store.load("term:t1")?.text).toContain("file");
  });

  test("closing a terminal deletes its saved text", () => {
    const pty = makePty();
    _setPtyForTest(() => pty);
    const wc = makeWebContents(1);
    ptyStart(wc, { sessionId: "term:b::s:t2@w", historyKey: "term:t2" });
    pty.emit("secret\r\n");
    expect(ptyKill(wc, "term:b::s:t2@w", { historyKey: "term:t2" })).toEqual({ busy: null });
    ptyKillAll();
    expect(store.load("term:t2")).toBeNull();
    expect(pty.kills).toBe(1);
  });

  test("probe reports a foreground program and leaves the shell running", () => {
    const pty = Object.assign(makePty(), { process: "vim" });
    _setPtyForTest(() => pty);
    const wc = makeWebContents(1);
    ptyStart(wc, { sessionId: "term:b::s:t3@w", historyKey: "term:t3" });
    expect(ptyKill(wc, "term:b::s:t3@w", { probe: true })).toEqual({ busy: "vim" });
    expect(pty.kills).toBe(0);
  });

  test("probe treats the login shell itself as idle", () => {
    const pty = Object.assign(makePty(), { process: "-zsh" });
    _setPtyForTest(() => pty);
    const wc = makeWebContents(1);
    ptyStart(wc, { sessionId: "term:b::s:t4@w" });
    expect(ptyKill(wc, "term:b::s:t4@w", { probe: true })).toEqual({ busy: null });
  });

  test("forgetting history works even when the shell is already gone", () => {
    store.saveSync("term:t5", "x");
    expect(ptyKill(makeWebContents(1), "term:b::s:t5@w", { historyKey: "term:t5" })).toEqual({
      busy: null,
    });
    expect(store.load("term:t5")).toBeNull();
  });
});
```

`process: "-zsh"` 这条只有在 `resolveShell()` 解析出 zsh 时才成立。先读 `resolveShell()`；若测试环境 shell 不确定，在测试里用 `Object.assign(makePty(), { process: <resolveShell() 的 basename> })` 计算期望值，或给 `_setPtyForTest` 旁边加一个 `_setShellForTest`（仅测试用导出）。

- **Step 2: 运行，确认失败**（当时的 TDD 步骤）

Run: `cd packages/desktop && bun test ./src/main/pty-ownership.test.ts`
Expected: FAIL，`configureTerminalHistory` 未导出

- [x] **Step 3: 实现**（`pty-service.ts`）

1. `IPty` 接口加 `readonly process?: string;`（node-pty 在 macOS/Linux 提供前台进程名）。
2. 顶部导入：`import { basename } from "node:path";`（已有 `dirname, join`，并入同一行）与
   `import { restoreBanner, trimHistory, type TerminalHistoryStore } from "./terminal-history-store.js";`
3. 模块级状态与配置：

```ts
let historyStore: TerminalHistoryStore | null = null;
/** Host composition injects the store; tests pass null to disable. */
export function configureTerminalHistory(store: TerminalHistoryStore | null): void {
  historyStore = store;
}
const FLUSH_DELAY_MS = 5_000;
```

4. `Session` 接口加字段：

```ts
  /** Bucket-free key of the saved text; absent for remote-only shells. */
  historyKey?: string;
  shellName: string;
  dirty: boolean;
  flushTimer?: ReturnType<typeof setTimeout>;
```

5. 刷盘函数：

```ts
function scheduleFlush(s: Session): void {
  if (!historyStore || !s.historyKey) return;
  s.dirty = true;
  if (s.flushTimer) return;
  s.flushTimer = setTimeout(() => {
    s.flushTimer = undefined;
    if (!s.dirty || !historyStore || !s.historyKey) return;
    s.dirty = false;
    historyStore.save(s.historyKey, s.buffer).catch((e) => {
      dlog("main", "pty.history.save.error", { error: String(e) });
    });
  }, FLUSH_DELAY_MS);
  (s.flushTimer as { unref?: () => void }).unref?.();
}

function flushSync(s: Session): void {
  if (s.flushTimer) clearTimeout(s.flushTimer);
  s.flushTimer = undefined;
  if (!s.dirty || !historyStore || !s.historyKey) return;
  s.dirty = false;
  try {
    historyStore.saveSync(s.historyKey, s.buffer);
  } catch (e) {
    dlog("main", "pty.history.flush.error", { error: String(e) });
  }
}
```

6. `killSession(sessionId)` 改为 `killSession(sessionId: string, history: "keep" | "forget" = "keep")`：在 `s.pty.kill()` 之前

```ts
if (history === "keep") flushSync(s);
else {
  if (s.flushTimer) clearTimeout(s.flushTimer);
  s.flushTimer = undefined;
  if (s.historyKey) historyStore?.forget(s.historyKey);
}
```

`ptyReapDestroyed`、`ptyKillAll`、`ptyRevokeRemoteAccess`、`ptyRemoteKill` 继续用默认 `"keep"`。

7. `appendBuffer` 之后调度刷盘：在 `pty.onData` 回调里 `appendBuffer(s, data);` 下一行加 `scheduleFlush(s);`。`pty.onExit` 回调里 `sessions.delete(sessionId)` 之前加 `flushSync(s);`。

8. `PtyStartOpts` 加 `historyKey?: string;`；`spawnSession` 的 `opts` 类型同样加 `historyKey?: string`。创建 `session` 时补 `shellName: basename(shell).replace(/^-/, ""), dirty: false,`。在 `sessions.set(sessionId, session);` 之后、`pty.onData` 注册之前插入：

```ts
if (opts.historyKey && historyStore) {
  session.historyKey = opts.historyKey;
  const saved = historyStore.load(opts.historyKey);
  if (saved?.text) {
    session.buffer = trimHistory(saved.text + restoreBanner(saved.savedAt));
    if (owner && !owner.isDestroyed())
      owner.send("pty:data", { sessionId, data: session.buffer, replay: true });
  }
}
```

9. 前台进程检测与新的 `ptyKill`：

```ts
function foregroundProgram(s: Session): string | null {
  let name: string | undefined;
  try {
    name = s.pty.process;
  } catch {
    return null;
  }
  if (!name) return null;
  const base = basename(name).replace(/^-/, "");
  return base && base !== s.shellName ? base : null;
}

export interface PtyKillOptions {
  /** Delete this terminal's saved text (the user closed it). */
  historyKey?: string;
  /** Only report whether a program is running; do not kill. */
  probe?: boolean;
}

export function ptyKill(
  wc: PtyOwner,
  sessionId: string,
  opts: PtyKillOptions = {},
): { busy: string | null } {
  const s = sessions.get(sessionId);
  if (s && !sessionForOwner(wc, sessionId, "kill")) return { busy: null };
  if (opts.probe) return { busy: s ? foregroundProgram(s) : null };
  if (s) killSession(sessionId, "forget");
  if (opts.historyKey) historyStore?.forget(opts.historyKey);
  return { busy: null };
}
```

（`ptyKill` 没有 `historyKey` 时也走 `"forget"`：`s.historyKey` 存在就删；这符合"用户关闭终端"的语义。）

- [x] **Step 4: 运行，确认通过**

Run: `cd packages/desktop && bun test ./src/main/pty-ownership.test.ts ./src/main/pty-resize-clamp.test.ts`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git reset
git add packages/desktop/src/main/pty-service.ts packages/desktop/src/main/pty-ownership.test.ts
git diff --cached --stat   # 2 个文件
git commit -m "feat(desktop): restore and persist terminal scrollback in the pty host"
```

---

### Task 3: 宿主组合层、IPC、preload 透传

**Files:**

- Modify: `packages/desktop/src/shared/pty.ts`
- Modify: `packages/desktop/src/host/composition/terminals.ts`
- Modify: `packages/desktop/src/main/desktop-host/utility.ts:364`
- Modify: `packages/desktop/src/main/workspace-files-ipc.ts:94`
- Modify: `packages/desktop/src/preload/index.ts:1441-1442`、`packages/desktop/src/preload/types.d.ts:1346`

- [x] **Step 1: 改共享类型**（`shared/pty.ts`）

```ts
export interface PtyStartRequest {
  sessionId: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  /** Session whose current workspace (e.g. its managed worktree) authorizes `cwd`. */
  engineSessionId?: string;
  /** Bucket-free key under which this terminal's text is saved and restored. */
  historyKey?: string;
}

export interface PtyKillRequest {
  sessionId: string;
  historyKey?: string;
  probe?: boolean;
}
```

`TerminalCommands["pty/kill"]` 改为 `{ input: PtyKillRequest; result: { busy: string | null } }`。

- [x] **Step 2: 组合层**（`host/composition/terminals.ts`）

- `hostedTerminals(host, list)` 加第三个参数 `historyDir?: string`，函数体开头：
  ```ts
  if (historyDir) configureTerminalHistory(new TerminalHistoryStore(historyDir));
  ```
  导入 `configureTerminalHistory`（自 `pty-service.js`）与 `TerminalHistoryStore`（自 `../../main/terminal-history-store.js`）。
- `pty/start`：白名单加 `"historyKey"`；取到后
  ```ts
  const historyKey = p.historyKey === undefined ? undefined : p.historyKey;
  if (historyKey !== undefined) assertValidPtySessionId(historyKey);
  ```
  调用改为 `ptyStart(owner(ctx), { sessionId: id, cwd, cols, rows, ...(historyKey ? { historyKey } : {}) })`。
- `pty/kill`：

  ```ts
  run(ctx, params) {
    const { sessionId, historyKey, probe } = businessArguments(params, ["sessionId", "historyKey", "probe"]);
    assertValidPtySessionId(sessionId);
    if (historyKey !== undefined) assertValidPtySessionId(historyKey);
    if (probe !== undefined && typeof probe !== "boolean") throw new InvalidParams("Invalid terminal probe flag");
    return ptyKill(owner(ctx), sessionId, {
      ...(typeof historyKey === "string" ? { historyKey } : {}),
      ...(probe === true ? { probe: true } : {}),
    });
  },
  ```

  （`historyKey` 复用 `assertValidPtySessionId`：必须以 `term:` 开头且只含路径安全字符。）

- [x] **Step 3: utility 注入目录**（`main/desktop-host/utility.ts:364`）

```ts
const terminals = hostedTerminals(
  () => server!,
  (options) => catalog.list(options),
  join(codeShellHome(), "desktop", "terminal-history"),
);
```

（`join` 与 `codeShellHome` 在该文件已导入，执行前 `grep -n "from \"node:path\"" utility.ts` 确认。）

- [x] **Step 4: 旧 IPC 路径与 preload**

`workspace-files-ipc.ts:94`：

```ts
ipcMain.handle("pty:kill", (event, sessionId, opts) =>
  deps.terminal(event, "pty/kill", {
    sessionId,
    ...(opts && typeof opts === "object" && !Array.isArray(opts)
      ? {
          ...(typeof opts.historyKey === "string" ? { historyKey: opts.historyKey } : {}),
          ...(opts.probe === true ? { probe: true } : {}),
        }
      : {}),
  }),
);
```

`preload/index.ts`：

```ts
  ptyKill: (sessionId, opts) =>
    routeTerminal("pty/kill", { sessionId, ...(opts ?? {}) }, () =>
      ipcRenderer.invoke("pty:kill", sessionId, opts),
    ),
```

`preload/types.d.ts:1346`：

```ts
  /** Terminate the shell (and delete its saved text when `historyKey` is given), or with `probe` only report a running foreground program. */
  ptyKill(
    sessionId: string,
    opts?: { historyKey?: string; probe?: boolean },
  ): Promise<{ busy: string | null }>;
```

- [x] **Step 5: 类型检查 + 相关测试 + 契约测试**

Run:

```bash
cd packages/desktop && bun run typecheck 2>&1 | tail -20
cd ../.. && bun test ./packages/desktop/src/main/pty-ownership.test.ts
bun test ./tests 2>&1 | grep -E -i "ipc-contract|index.exports|architecture-budgets|contracts" | tail -20
```

Expected: 类型检查无新错误；pty 测试 PASS。契约测试若报 IPC 签名快照不一致，按测试提示更新快照（这是有意的签名变化），**不要抬高 IPC 通道数量上限**——本任务没有新增通道。
（`typecheck` 脚本名以 `packages/desktop/package.json` 为准，先 `grep -n typecheck package.json`。）

- [x] **Step 6: 提交**

```bash
git reset
git add packages/desktop/src/shared/pty.ts packages/desktop/src/host/composition/terminals.ts packages/desktop/src/main/desktop-host/utility.ts packages/desktop/src/main/workspace-files-ipc.ts packages/desktop/src/preload/index.ts packages/desktop/src/preload/types.d.ts
git diff --cached --stat   # 6 个文件（若更新了契约快照，逐个 add 并核对数量）
git commit -m "feat(desktop): pass terminal history keys and close probes through the host"
```

---

### Task 4: 渲染端子终端状态（纯函数）

**Files:**

- Create: `packages/desktop/src/renderer/panels/terminalTabsState.ts`
- Test: `packages/desktop/src/renderer/panels/panelTabIds.test.ts`（追加）

- [x] **Step 1: 写失败测试**

```ts
import {
  addTerminal,
  closeTerminal,
  cycleTerminal,
  mergeLegacyTerminalTabs,
  parseTerminalTabsState,
  renameTerminal,
  terminalHistoryKey,
  terminalPtyBase,
  type TerminalTabsState,
} from "./terminalTabsState";

describe("terminal tabs state", () => {
  const two: TerminalTabsState = {
    v: 1,
    terminals: [{ id: "terminal-1" }, { id: "terminal-2", name: "server" }],
    activeId: "terminal-2",
  };

  test("parse accepts the v1 shape and rejects junk", () => {
    expect(parseTerminalTabsState(two)).toEqual(two);
    expect(parseTerminalTabsState(null)).toBeNull();
    expect(parseTerminalTabsState({ v: 2, terminals: [] })).toBeNull();
    // Bad entries are dropped, not fatal.
    expect(
      parseTerminalTabsState({ v: 1, terminals: [{ id: 3 }, { id: "terminal-5" }], activeId: "x" }),
    ).toEqual({ v: 1, terminals: [{ id: "terminal-5" }], activeId: "terminal-5" });
    expect(parseTerminalTabsState({ v: 1, terminals: [], activeId: null })).toBeNull();
  });

  test("add activates the new terminal; close activates the left neighbour", () => {
    const three = addTerminal(two, "terminal-3");
    expect(three.activeId).toBe("terminal-3");
    expect(closeTerminal(three, "terminal-3").activeId).toBe("terminal-2");
    expect(closeTerminal(two, "terminal-1").activeId).toBe("terminal-2");
    expect(closeTerminal({ ...two, activeId: "terminal-1" }, "terminal-1").activeId).toBe(
      "terminal-2",
    );
    expect(closeTerminal(closeTerminal(two, "terminal-1"), "terminal-2").terminals).toEqual([]);
  });

  test("rename trims, caps at 64 chars and clears on empty", () => {
    expect(renameTerminal(two, "terminal-1", "  api  ").terminals[0]).toEqual({
      id: "terminal-1",
      name: "api",
    });
    expect(renameTerminal(two, "terminal-2", "").terminals[1]).toEqual({ id: "terminal-2" });
    expect(renameTerminal(two, "terminal-1", "x".repeat(80)).terminals[0]!.name).toHaveLength(64);
  });

  test("cycle wraps both ways", () => {
    expect(cycleTerminal(two, 1).activeId).toBe("terminal-1");
    expect(cycleTerminal(two, -1).activeId).toBe("terminal-1");
  });

  test("keys: history key is bucket-free, pty base keeps the legacy shape", () => {
    expect(terminalHistoryKey("terminal-1")).toBe("term:terminal-1");
    expect(terminalPtyBase("p::s", "terminal-1")).toBe("term:p::s:terminal-1");
  });

  test("legacy terminal tabs merge into the first one, keeping ids and names", () => {
    const tabs = [
      { id: "files-1", kind: "files" },
      { id: "terminal-1", kind: "terminal" },
      { id: "terminal-2", kind: "terminal", terminalName: "server" },
    ];
    const merged = mergeLegacyTerminalTabs(tabs, "terminal-2");
    expect(merged.tabs).toEqual([
      { id: "files-1", kind: "files" },
      {
        id: "terminal-1",
        kind: "terminal",
        restore: {
          v: 1,
          terminals: [{ id: "terminal-1" }, { id: "terminal-2", name: "server" }],
          activeId: "terminal-2",
        },
      },
    ]);
    expect(merged.activeId).toBe("terminal-1");
  });

  test("an already-migrated tab passes through unchanged", () => {
    const tabs = [{ id: "terminal-1", kind: "terminal", restore: two }];
    expect(mergeLegacyTerminalTabs(tabs, "terminal-1")).toEqual({ tabs, activeId: "terminal-1" });
  });
});
```

- **Step 2: 运行，确认失败**（当时的 TDD 步骤）

Run: `cd packages/desktop && bun test ./src/renderer/panels/panelTabIds.test.ts`
Expected: FAIL，模块不存在

- [x] **Step 3: 实现**

```ts
// packages/desktop/src/renderer/panels/terminalTabsState.ts
/**
 * The terminal dock tab holds several shells, like the browser holds pages.
 * This is the tab's `restore` payload: how to rebuild it after a restart.
 * Pure functions only; IO lives in terminalLifecycle.ts.
 */
export interface TerminalEntry {
  id: string;
  name?: string;
}

export interface TerminalTabsState {
  v: 1;
  terminals: TerminalEntry[];
  activeId: string | null;
}

export const MAX_TERMINALS = 20;
const NAME_MAX = 64;

/** Saved text is keyed without the bucket so a draft→session move keeps it. */
export function terminalHistoryKey(terminalId: string): string {
  return `term:${terminalId}`;
}

/** Same shape the single-terminal tab used, so a reload reattaches legacy shells. */
export function terminalPtyBase(bucket: string, terminalId: string): string {
  return `term:${bucket}:${terminalId}`;
}

function cleanName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const trimmed = name.trim().slice(0, NAME_MAX);
  return trimmed || undefined;
}

function entry(id: string, name?: string): TerminalEntry {
  return name ? { id, name } : { id };
}

export function parseTerminalTabsState(raw: unknown): TerminalTabsState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { v?: unknown; terminals?: unknown; activeId?: unknown };
  if (r.v !== 1 || !Array.isArray(r.terminals)) return null;
  const seen = new Set<string>();
  const terminals: TerminalEntry[] = [];
  for (const t of r.terminals) {
    if (!t || typeof t !== "object") continue;
    const id = (t as { id?: unknown }).id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    terminals.push(entry(id, cleanName((t as { name?: unknown }).name)));
    if (terminals.length >= MAX_TERMINALS) break;
  }
  if (terminals.length === 0) return null;
  const activeId =
    typeof r.activeId === "string" && seen.has(r.activeId) ? r.activeId : terminals[0]!.id;
  return { v: 1, terminals, activeId };
}

export function addTerminal(state: TerminalTabsState, id: string): TerminalTabsState {
  if (state.terminals.length >= MAX_TERMINALS) return state;
  return { v: 1, terminals: [...state.terminals, { id }], activeId: id };
}

export function closeTerminal(state: TerminalTabsState, id: string): TerminalTabsState {
  const idx = state.terminals.findIndex((t) => t.id === id);
  if (idx === -1) return state;
  const terminals = state.terminals.filter((t) => t.id !== id);
  const activeId =
    state.activeId !== id ? state.activeId : (terminals[Math.max(0, idx - 1)]?.id ?? null);
  return { v: 1, terminals, activeId };
}

export function renameTerminal(
  state: TerminalTabsState,
  id: string,
  name: string,
): TerminalTabsState {
  return {
    ...state,
    terminals: state.terminals.map((t) => (t.id === id ? entry(t.id, cleanName(name)) : t)),
  };
}

export function cycleTerminal(state: TerminalTabsState, dir: 1 | -1): TerminalTabsState {
  const n = state.terminals.length;
  if (n < 2) return state;
  const idx = Math.max(
    0,
    state.terminals.findIndex((t) => t.id === state.activeId),
  );
  return { ...state, activeId: state.terminals[(idx + dir + n) % n]!.id };
}

type LegacyTab = { id: string; kind: string; terminalName?: string; restore?: unknown };

/**
 * Before sub-tabs, each shell was its own dock tab. Fold them into the first
 * terminal tab; each old tab id becomes a terminal id, so its pty base (and a
 * live shell after a renderer reload) is unchanged.
 */
export function mergeLegacyTerminalTabs<T extends LegacyTab>(
  tabs: T[],
  activeId: string | null,
): { tabs: T[]; activeId: string | null } {
  const terms = tabs.filter((t) => t.kind === "terminal");
  if (terms.length === 0) return { tabs, activeId };
  if (terms.length === 1 && parseTerminalTabsState(terms[0]!.restore) && !terms[0]!.terminalName)
    return { tabs, activeId };
  const first = terms[0]!;
  const terminals: TerminalEntry[] = [];
  for (const t of terms) {
    const nested = parseTerminalTabsState(t.restore);
    if (nested) terminals.push(...nested.terminals);
    else terminals.push(entry(t.id, cleanName(t.terminalName)));
  }
  const wasActive = terms.some((t) => t.id === activeId);
  const state = parseTerminalTabsState({
    v: 1,
    terminals,
    activeId: wasActive ? activeId : null,
  })!;
  const { terminalName: _drop, ...rest } = first;
  const merged = { ...rest, restore: state } as T;
  return {
    tabs: tabs
      .filter((t) => t.kind !== "terminal" || t === first)
      .map((t) => (t === first ? merged : t)),
    activeId: wasActive ? first.id : activeId,
  };
}
```

- [x] **Step 4: 运行，确认通过**

Run: `cd packages/desktop && bun test ./src/renderer/panels/panelTabIds.test.ts`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git reset
git add packages/desktop/src/renderer/panels/terminalTabsState.ts packages/desktop/src/renderer/panels/panelTabIds.test.ts
git diff --cached --stat   # 2
git commit -m "feat(desktop): model terminal sub-tabs as a restorable panel state"
```

---

### Task 5: 面板快照保留 `restore`，读取时合并旧终端标签

**Files:**

- Modify: `packages/desktop/src/renderer/transcripts.ts:300-340`
- Modify: `packages/desktop/src/renderer/app/appUtils.ts:94-97`
- Test: `packages/desktop/src/renderer/transcripts.test.ts`（追加）

- [x] **Step 1: 写失败测试**（`transcripts.test.ts` 已有 localStorage 假实现；沿用其 `beforeEach` 设置。读文件开头确认假 localStorage 的写法后再追加）

```ts
import { loadPanelState, savePanelState } from "./transcripts";
import { hydratePanelBucketState } from "./app/appUtils";

describe("panel state restore payload", () => {
  it("round-trips a JSON restore payload per tab", () => {
    const restore = { v: 1, terminals: [{ id: "terminal-1" }], activeId: "terminal-1" };
    savePanelState("p::s", {
      open: true,
      tabs: [{ id: "terminal-1", kind: "terminal", restore }],
      activeId: "terminal-1",
    });
    expect(loadPanelState("p::s").tabs[0]).toEqual({ id: "terminal-1", kind: "terminal", restore });
  });

  it("drops an oversized restore payload but keeps the tab", () => {
    const restore = { blob: "x".repeat(20_000) };
    savePanelState("p::s2", {
      open: true,
      tabs: [{ id: "browser-1", kind: "browser", restore }],
      activeId: null,
    });
    expect(loadPanelState("p::s2").tabs[0]).toEqual({ id: "browser-1", kind: "browser" });
  });

  it("hydration merges legacy terminal tabs", () => {
    savePanelState("p::s3", {
      open: true,
      tabs: [
        { id: "terminal-1", kind: "terminal" },
        { id: "terminal-2", kind: "terminal", terminalName: "srv" },
      ],
      activeId: "terminal-2",
    });
    const state = hydratePanelBucketState("p::s3");
    expect(state.tabs).toHaveLength(1);
    expect(state.activeId).toBe("terminal-1");
    expect((state.tabs[0] as { restore?: unknown }).restore).toEqual({
      v: 1,
      terminals: [{ id: "terminal-1" }, { id: "terminal-2", name: "srv" }],
      activeId: "terminal-2",
    });
  });
});
```

- **Step 2: 运行，确认失败**（当时的 TDD 步骤）

Run: `cd packages/desktop && bun test ./src/renderer/transcripts.test.ts`
Expected: FAIL（`restore` 被丢弃）

- [x] **Step 3: 实现**

`transcripts.ts`：

```ts
export interface PanelStateSnapshot<K extends string = string> {
  open: boolean;
  tabs: { id: string; kind: K; terminalName?: string; restore?: unknown }[];
  activeId: string | null;
}

/** A tab's rebuild recipe; anything bigger is not a recipe, so drop it. */
const RESTORE_MAX_CHARS = 16 * 1024;

function readRestore(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return text && text.length <= RESTORE_MAX_CHARS ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  }
}
```

`loadPanelState` 里 `.map(({ id, kind, terminalName }) => …)` 改为：

```ts
          .map((t) => {
            const { id, kind, terminalName } = t;
            const restore = readRestore((t as { restore?: unknown }).restore);
            const base =
              kind === "terminal" && typeof terminalName === "string" && terminalName.trim()
                ? { id, kind, terminalName: terminalName.trim().slice(0, 64) }
                : { id, kind };
            return restore === undefined ? base : { ...base, restore };
          }),
```

（`terminalName` 只为迁移保留读取；新代码不再写它。）

`appUtils.ts`：

```ts
import { mergeLegacyTerminalTabs } from "../panels/terminalTabsState";

export function hydratePanelBucketState(bucket: string): PanelBucketState {
  const snap = loadPanelState<PanelTab>(bucket);
  const { tabs, activeId } = mergeLegacyTerminalTabs(snap.tabs, snap.activeId);
  return { ...snap, tabs, activeId, requestNonce: 0, requestKind: null };
}
```

`PanelBucketState.tabs` 的元素类型若不含 `restore`，在其定义处加 `restore?: unknown`（`grep -n "interface PanelBucketState" -A8 app/appUtils.ts`）。

- [x] **Step 4: 运行，确认通过**

Run: `cd packages/desktop && bun test ./src/renderer/transcripts.test.ts ./src/renderer/transcripts.quota.test.ts`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git reset
git add packages/desktop/src/renderer/transcripts.ts packages/desktop/src/renderer/app/appUtils.ts packages/desktop/src/renderer/transcripts.test.ts
git diff --cached --stat   # 3
git commit -m "feat(desktop): persist per-tab restore payloads and fold legacy terminal tabs"
```

---

### Task 6: 关闭/清理终端的渲染端流程

**Files:**

- Create: `packages/desktop/src/renderer/panels/terminalLifecycle.ts`
- Modify: `packages/desktop/src/renderer/i18n/ns/panels.ts`（中英各加 3 条）
- Test: `packages/desktop/src/renderer/panels/TerminalPanel.workspace.test.tsx`（追加；该文件已有 `window.codeshell` 假实现，给它补 `ptyKill`）

- [x] **Step 1: 写失败测试**

在 `beforeEach` 的 `codeshell` 假对象里加：

```ts
      ptyKill: async (sessionId: string, opts?: { historyKey?: string; probe?: boolean }) => {
        kills.push({ sessionId, ...(opts ?? {}) });
        return { busy: opts?.probe ? (busyMap.get(sessionId) ?? null) : null };
      },
```

并在文件顶部声明：

```ts
const kills: Array<{ sessionId: string; historyKey?: string; probe?: boolean }> = [];
const busyMap = new Map<string, string>();
```

`beforeEach` 里清空：`kills.length = 0; busyMap.clear();`

```ts
import { closeTerminals, forgetSessionTerminals } from "./terminalLifecycle";

describe("terminal lifecycle", () => {
  test("idle terminals close without asking and their text is forgotten", async () => {
    let asked = false;
    const ok = await closeTerminals("p::s", ["terminal-1"], async () => {
      asked = true;
      return true;
    });
    expect(ok).toBe(true);
    expect(asked).toBe(false);
    expect(kills).toEqual([
      { sessionId: "term:p::s:terminal-1@window-7", probe: true },
      { sessionId: "term:p::s:terminal-1@window-7", historyKey: "term:terminal-1" },
    ]);
  });

  test("a busy terminal asks first; cancelling kills nothing", async () => {
    busyMap.set("term:p::s:terminal-2@window-7", "vim");
    let shown: string[] = [];
    const ok = await closeTerminals("p::s", ["terminal-1", "terminal-2"], async (busy) => {
      shown = busy;
      return false;
    });
    expect(ok).toBe(false);
    expect(shown).toEqual(["vim"]);
    expect(kills.every((k) => k.probe)).toBe(true);
  });

  test("deleting a session forgets every terminal saved in its panel state", async () => {
    localStorage.getItem = () =>
      JSON.stringify({
        open: true,
        tabs: [
          {
            id: "terminal-1",
            kind: "terminal",
            restore: {
              v: 1,
              terminals: [{ id: "terminal-1" }, { id: "terminal-4" }],
              activeId: "terminal-1",
            },
          },
        ],
        activeId: "terminal-1",
      });
    await forgetSessionTerminals("p::s");
    expect(kills.map((k) => k.historyKey)).toEqual(["term:terminal-1", "term:terminal-4"]);
    expect(kills.some((k) => k.probe)).toBe(false);
  });
});
```

（该文件 `beforeEach` 把 `localStorage` 定义成 `configurable` 的对象，所以测试里可以直接改 `localStorage.getItem`。）

- **Step 2: 运行，确认失败**（当时的 TDD 步骤）

Run: `cd packages/desktop && bun test ./src/renderer/panels/TerminalPanel.workspace.test.tsx`
Expected: FAIL，模块不存在

- [x] **Step 3: 实现**

```ts
// packages/desktop/src/renderer/panels/terminalLifecycle.ts
import { loadPanelState } from "../transcripts";
import {
  mergeLegacyTerminalTabs,
  parseTerminalTabsState,
  terminalHistoryKey,
  terminalPtyBase,
} from "./terminalTabsState";

function ptyId(bucket: string, terminalId: string): string {
  return `${terminalPtyBase(bucket, terminalId)}@${window.codeshell.windowToken}`;
}

/**
 * Close shells the user chose to close. Probe first so cancelling the
 * confirmation leaves every shell running; then kill and forget saved text.
 */
export async function closeTerminals(
  bucket: string,
  terminalIds: readonly string[],
  confirmBusy: (programs: string[]) => Promise<boolean>,
): Promise<boolean> {
  const probes = await Promise.all(
    terminalIds.map((id) =>
      window.codeshell
        .ptyKill(ptyId(bucket, id), { probe: true })
        .catch(() => ({ busy: null as string | null })),
    ),
  );
  const busy = probes.flatMap((p) => (p.busy ? [p.busy] : []));
  if (busy.length > 0 && !(await confirmBusy(busy))) return false;
  await Promise.all(
    terminalIds.map((id) =>
      window.codeshell
        .ptyKill(ptyId(bucket, id), { historyKey: terminalHistoryKey(id) })
        .catch(() => undefined),
    ),
  );
  return true;
}

/** A deleted session or discarded draft: end its shells and delete their text. Call before clearPanelState. */
export async function forgetSessionTerminals(bucket: string): Promise<void> {
  const snap = loadPanelState(bucket);
  const { tabs } = mergeLegacyTerminalTabs(snap.tabs, snap.activeId);
  const ids = tabs.flatMap((t) =>
    t.kind === "terminal"
      ? (parseTerminalTabsState(t.restore)?.terminals.map((e) => e.id) ?? [])
      : [],
  );
  await Promise.all(
    ids.map((id) =>
      window.codeshell
        .ptyKill(ptyId(bucket, id), { historyKey: terminalHistoryKey(id) })
        .catch(() => undefined),
    ),
  );
}
```

i18n（`panels.ts`，`terminal:` 对象内；中文段在第 ~154 行附近，英文段在 ~603 行附近）：

```ts
        closeBusyTitle: "关闭终端？",
        closeBusyMessage: "还有命令在运行：{programs}。关闭会结束这些命令。",
        closeBusyConfirm: "关闭",
```

```ts
        closeBusyTitle: "Close terminal?",
        closeBusyMessage: "Still running: {programs}. Closing will end them.",
        closeBusyConfirm: "Close",
```

若 i18n 有键一致性测试（`grep -rln "panels.ts" src/renderer/i18n/*.test.ts`），一并运行。

- [x] **Step 4: 运行，确认通过**

Run: `cd packages/desktop && bun test ./src/renderer/panels/TerminalPanel.workspace.test.tsx`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git reset
git add packages/desktop/src/renderer/panels/terminalLifecycle.ts packages/desktop/src/renderer/i18n/ns/panels.ts packages/desktop/src/renderer/panels/TerminalPanel.workspace.test.tsx
git diff --cached --stat   # 3
git commit -m "feat(desktop): confirm before closing busy terminals and forget their text"
```

---

### Task 7: TerminalPanel 拆成子标签容器 + 单终端视图

**Files:**

- Modify: `packages/desktop/src/renderer/panels/TerminalPanel.tsx`
- Modify: `packages/desktop/src/renderer/panels/PanelRegistry.ts:52-79, 183-200`
- Test: `packages/desktop/src/renderer/panels/TerminalPanel.workspace.test.tsx`

- [x] **Step 1: 改写/新增测试**

现有两个用例用 `<TerminalPanel cwd=… sessionId="term:bucket:1" />`。新接口是 `bucket` + `tabId`：把它们改成
`<TerminalPanel cwd="/repo/.worktrees/feature" bucket="bucket" tabId="1" />`，期望的 `sessionId` 仍为 `"term:bucket:1@window-7"`，并在期望对象里加 `historyKey: "term:1"`。

新增：

```ts
describe("TerminalPanel sub-tabs", () => {
  test("restores every saved terminal and starts each with its history key", async () => {
    await act(async () => {
      root?.render(
        <TerminalPanel
          cwd="/repo"
          bucket="p::s"
          tabId="terminal-1"
          restore={{ v: 1, terminals: [{ id: "terminal-1" }, { id: "terminal-9", name: "srv" }], activeId: "terminal-9" }}
        />,
      );
      await flushMicrotasks();
    });
    expect(starts.map((s) => [s.sessionId, (s as { historyKey?: string }).historyKey])).toEqual([
      ["term:p::s:terminal-1@window-7", "term:terminal-1"],
      ["term:p::s:terminal-9@window-7", "term:terminal-9"],
    ]);
  });

  test("reports its state so the dock can persist it", async () => {
    const seen: unknown[] = [];
    await act(async () => {
      root?.render(
        <TerminalPanel cwd="/repo" bucket="p::s" tabId="terminal-1" onRestoreChange={(v) => seen.push(v)} />,
      );
      await flushMicrotasks();
    });
    expect(seen.at(-1)).toEqual({ v: 1, terminals: [{ id: "terminal-1" }], activeId: "terminal-1" });
  });
});
```

`starts` 的类型加 `historyKey?: string`。

- **Step 2: 运行，确认失败**（当时的 TDD 步骤）

Run: `cd packages/desktop && bun test ./src/renderer/panels/TerminalPanel.workspace.test.tsx`
Expected: FAIL

- [x] **Step 3: 实现 TerminalPanel.tsx**

1. 把现有 `export function TerminalPanel(...)` 改名为内部 `function TerminalView(...)`，Props 改为：

```ts
interface ViewProps {
  cwd: string | null;
  /** Pty base without the window suffix: `term:<bucket>:<terminalId>`. */
  ptyBase: string;
  historyKey: string;
  engineSessionId?: string | null;
  active: boolean;
}
```

- `const sessionId = \`${ptyBase}@${window.codeshell.windowToken}\`;`
- `ptyStart({...})` 参数加 `historyKey`（放在 `sessionId` 后）。effect 依赖仍只用 `[sessionId]`，`historyKey` 存进 ref（与 `spawnCwdRef` 同法）。
- ResizeObserver 回调开头加 `if (host.clientWidth === 0 || host.clientHeight === 0) return;`（隐藏的子终端不要把 pty 缩成 1 列）。
- 删除 `term.focus();` 的无条件调用，改为单独 effect：`useEffect(() => { if (active) termRef.current?.focus(); }, [active]);`
- 外层 `div` 加 `hidden={!active}`（并保持 `flex` 类在 `active` 时生效：`className={active ? "flex min-h-0 flex-1 flex-col bg-background" : "hidden"}`）。
- 原头部栏（标题 + cwd + 远程查看 + 复制按钮）保留在 `TerminalView` 里不变。

2. 新的导出容器：

```tsx
import { Plus, SquareTerminal } from "lucide-react";
import { PanelTabStrip } from "./PanelTabStrip";
import { nextPanelTabId } from "./panelTabIds";
import { useOptionalConfirm } from "../ui/DialogProvider";
import { closeTerminals } from "./terminalLifecycle";
import {
  addTerminal,
  closeTerminal,
  cycleTerminal,
  parseTerminalTabsState,
  renameTerminal,
  terminalHistoryKey,
  terminalPtyBase,
  type TerminalTabsState,
} from "./terminalTabsState";

interface Props {
  cwd: string | null;
  bucket: string;
  /** The dock tab id; a fresh panel's first shell reuses it (legacy pty id). */
  tabId: string;
  engineSessionId?: string | null;
  restore?: unknown;
  onRestoreChange?: (state: TerminalTabsState) => void;
  /** The last shell was closed: remove the dock tab (shells are already gone). */
  onCloseTab?: () => void;
}

export function TerminalPanel({
  cwd,
  bucket,
  tabId,
  engineSessionId,
  restore,
  onRestoreChange,
  onCloseTab,
}: Props) {
  const { t } = useT();
  const confirm = useOptionalConfirm();
  const [state, setState] = useState<TerminalTabsState>(
    () => parseTerminalTabsState(restore) ?? { v: 1, terminals: [{ id: tabId }], activeId: tabId },
  );
  const reportRef = useRef(onRestoreChange);
  reportRef.current = onRestoreChange;
  useEffect(() => {
    if (state.terminals.length > 0) reportRef.current?.(state);
  }, [state]);

  const confirmBusy = (programs: string[]) =>
    confirm({
      title: t("panels.terminal.closeBusyTitle"),
      message: t("panels.terminal.closeBusyMessage", { programs: programs.join(", ") }),
      confirmLabel: t("panels.terminal.closeBusyConfirm"),
      destructive: true,
    });

  const close = async (id: string) => {
    if (!(await closeTerminals(bucket, [id], confirmBusy))) return;
    setState((s) => {
      const next = closeTerminal(s, id);
      if (next.terminals.length === 0) queueMicrotask(() => onCloseTab?.());
      return next;
    });
  };
  const add = () =>
    setState((s) =>
      addTerminal(
        s,
        nextPanelTabId(
          "terminal",
          s.terminals.map((e) => ({ id: e.id, kind: "terminal" })),
        ),
      ),
    );

  const title = t("panels.terminal.title");
  const many = state.terminals.length > 1;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDownCapture={(event) => {
        if (!event.ctrlKey || event.altKey || event.metaKey || event.key !== "Tab" || !many) return;
        if (!(event.target instanceof HTMLElement) || !event.target.closest(".xterm")) return;
        event.preventDefault();
        event.stopPropagation();
        setState((s) => cycleTerminal(s, event.shiftKey ? -1 : 1));
      }}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border/70 px-1.5">
        <PanelTabStrip
          tabs={state.terminals.map((e, i) => ({
            id: e.id,
            label: e.name || (many ? `${title} ${i + 1}` : title),
            renameLabel: t("panels.terminal.rename"),
            icon: SquareTerminal,
          }))}
          activeId={state.activeId}
          idPrefix={`terminal-sub-${tabId}`}
          hidden={false}
          label={title}
          closeLabel={t("panels.common.closeTab")}
          onActivate={(id) => setState((s) => ({ ...s, activeId: id }))}
          onRename={(id, name) => setState((s) => renameTerminal(s, id, name))}
          onClose={(id) => void close(id)}
        />
        <button
          type="button"
          aria-label={t("panels.terminal.newTab")}
          title={t("panels.terminal.newTab")}
          onClick={add}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
        >
          <Plus size={14} />
        </button>
      </div>
      {state.terminals.map((e) => (
        <TerminalView
          key={e.id}
          cwd={cwd}
          ptyBase={terminalPtyBase(bucket, e.id)}
          historyKey={terminalHistoryKey(e.id)}
          engineSessionId={engineSessionId}
          active={e.id === state.activeId}
        />
      ))}
    </div>
  );
}
```

（`ConfirmDialogOptions` 的字段名以 `renderer/ui/ConfirmDialog.tsx` 为准——先 `grep -n "interface ConfirmDialogOptions" -A12` 核对 `title/message/confirmLabel/destructive` 是否同名，不同就照实际字段改。`useOptionalConfirm` 在没有 `DialogProvider` 的测试里也能用。）

- [x] **Step 4: PanelRegistry**

`PanelRenderContext` 加：

```ts
  /** This tab's saved rebuild recipe (see transcripts PanelStateSnapshot). */
  restore?: unknown;
  onRestoreChange?: (value: unknown) => void;
  /** Remove this tab without running the dock's close flow again. */
  onCloseTab?: () => void;
```

终端条目（`:183-200`）：在 `builtin({...})` 外层像 `subagent` 那样包一层 `{ ...builtin({...}), singleton: true }`，`render` 改为：

```ts
    render: ({ cwd, bucket, tabId, engineSessionId, restore, onRestoreChange, onCloseTab }) =>
      createElement(
        Suspense,
        { fallback: null },
        createElement(TerminalPanel, {
          cwd,
          bucket,
          tabId,
          engineSessionId,
          restore,
          onRestoreChange,
          onCloseTab,
        }),
      ),
```

- [x] **Step 5: 运行，确认通过**

Run: `cd packages/desktop && bun test ./src/renderer/panels/TerminalPanel.workspace.test.tsx ./src/renderer/panels/PanelRegistry.test.ts`
Expected: PASS（`PanelRegistry.test.ts` 若断言终端非 singleton，按新语义更新该断言）

- [x] **Step 6: 提交**

```bash
git reset
git add packages/desktop/src/renderer/panels/TerminalPanel.tsx packages/desktop/src/renderer/panels/PanelRegistry.ts packages/desktop/src/renderer/panels/TerminalPanel.workspace.test.tsx
# 若改了 PanelRegistry.test.ts 也逐个 add
git diff --cached --stat
git commit -m "feat(desktop): host several shells inside one terminal panel tab"
```

---

### Task 8: PanelArea 接线，删除旧的终端专用逻辑

**Files:**

- Modify: `packages/desktop/src/renderer/panels/PanelArea.tsx`
- Test: 现有 `PanelArea.keyboard.test.tsx`、`PanelArea.launcher.test.tsx`、`PanelTabStrip.test.tsx`（按新语义改断言）

先 `wc -l PanelArea.tsx`，确认改后不超过 1500 行（本任务净删除，应该更短）。

- [x] **Step 1: OpenTab 类型**（`:55-61`）

```ts
export interface OpenTab {
  id: string;
  kind: PanelTab;
  /** Set on the one CC Room tab that shows a DriveAgent task page (see cliTaskTabs). */
  cliTask?: string;
  /** Legacy only: read once by mergeLegacyTerminalTabs, never written. */
  terminalName?: string;
  /** This tab's rebuild recipe; persisted with the bucket's panel state. */
  restore?: unknown;
}
```

- [x] **Step 2: 删除终端专用 UI**
  - `:271` `const terminalTabs = …` 删除。
  - `:594-616` 外层 `onKeyDownCapture` 的 Ctrl+Tab 终端轮换整段删除（已移进 TerminalPanel）。
  - `:646-656` Tab 条 `if (tab.kind === "terminal") {…}` 分支删除（终端标签用注册表标题）。
  - `:678-686` `onRename` 删除（PanelTabStrip 的 `onRename` 不传）。
  - `:699-710` 工具栏"新建终端"按钮删除。
  - `addTab` 里 `if (kind === "terminal") pendingShellFocus.current = tab.id;` 保留（新建终端标签后聚焦 xterm 的逻辑仍然适用）。

- [x] **Step 3: 关闭终端标签走确认流程**

把现有 `closeTab` 函数体改名为 `removeTab(id: string): void`（内容不变），新 `closeTab`：

```ts
const confirmDialog = useOptionalConfirm();
const closeTab = (id: string): void => {
  const tab = activeTabs.find((candidate) => candidate.id === id);
  if (tab?.kind !== "terminal") return removeTab(id);
  const ids = parseTerminalTabsState(tab.restore)?.terminals.map((e) => e.id) ?? [tab.id];
  void closeTerminals(bucket, ids, (programs) =>
    confirmDialog({
      title: t("panels.terminal.closeBusyTitle"),
      message: t("panels.terminal.closeBusyMessage", { programs: programs.join(", ") }),
      confirmLabel: t("panels.terminal.closeBusyConfirm"),
      destructive: true,
    }),
  ).then((closed) => {
    if (closed) removeTab(id);
  });
};
```

`bucket` 在 PanelArea 作用域里的变量名以实际为准（`entry.render({ bucket, … })` 处用的就是它）。导入 `useOptionalConfirm`、`closeTerminals`、`parseTerminalTabsState`。

- [x] **Step 4: 渲染上下文回写**

`entry.render({...})`（`:955`）所在的子组件需要能更新 tabs。给它加两个 prop：`onTabRestoreChange: (tabId: string, value: unknown) => void` 与 `onRemoveTab: (tabId: string) => void`，由 PanelArea 传入：

```ts
const onTabRestoreChange = useCallback(
  (tabId: string, value: unknown) =>
    setTabs((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, restore: value } : tab))),
  [setTabs],
);
```

`onRemoveTab={removeTab}`。在 `entry.render({...})` 里加：

```ts
    restore: tab.restore,
    onRestoreChange: (value: unknown) => onTabRestoreChange(tab.id, value),
    onCloseTab: () => onRemoveTab(tab.id),
```

注意 `entry.render` 所在组件若是 `React.memo`，新回调要稳定：`onRestoreChange` 内联箭头会让每次渲染都换引用，因此在子组件里用 `useCallback(…, [tab.id, onTabRestoreChange])` 包一层再传。

确认 `usePanelBuckets.ts:631-646` 的保存逻辑是把整个 tab 对象交给 `savePanelState`（读 `:631-646`）；若它挑字段，就把 `restore` 也挑上。

- [x] **Step 5: 跑面板相关测试**

Run:

```bash
cd packages/desktop && bun test ./src/renderer/panels/ ./src/renderer/app/
```

Expected: PASS。原先断言"多个终端标签 / Ctrl+Tab 在 dock 层轮换 / 工具栏新建终端按钮"的用例，按新语义改成在 TerminalPanel 内部断言或删除；每改一个断言写清原因。

- [x] **Step 6: 提交**

```bash
git reset
git add packages/desktop/src/renderer/panels/PanelArea.tsx <逐个列出改过的测试文件>
git diff --cached --stat
git commit -m "feat(desktop): one terminal tab per dock; close asks when shells are busy"
```

---

### Task 9: 删除会话 / 丢弃草稿时清理终端

**Files:**

- Modify: `packages/desktop/src/renderer/app/useSessionNavigation.ts:293, :402`
- Modify: `packages/desktop/src/renderer/app/useSessionHistorySync.ts:77`

- [x] **Step 1: 改调用点**

三处 `clearPanelState(X)` 之前各加一行（`X` 为该处的 bucket 变量）：

```ts
void forgetSessionTerminals(X);
```

`forgetSessionTerminals` 内部先同步读 `loadPanelState`，再异步 kill，所以紧随其后的同步 `clearPanelState` 不会让它读空。导入 `import { forgetSessionTerminals } from "../panels/terminalLifecycle";`。

**不要**改 `usePanelBuckets.ts:679` 的 `clearPanelState(sourceBucket)`：那里是草稿转正式会话时把面板状态搬走，不是丢弃。

- [x] **Step 2: 跑相关测试**

Run: `cd packages/desktop && bun test ./src/renderer/app/`
Expected: PASS。若某个测试的 `window.codeshell` 假对象没有 `ptyKill` 而报错，给该假对象补 `ptyKill: async () => ({ busy: null })`。

- [x] **Step 3: 提交**

```bash
git reset
git add packages/desktop/src/renderer/app/useSessionNavigation.ts packages/desktop/src/renderer/app/useSessionHistorySync.ts
git diff --cached --stat   # 2（加上补过假对象的测试文件）
git commit -m "fix(desktop): end and forget a session's terminals when it is deleted"
```

---

### Task 10: 全量验证与真机验收

- **Step 1: 构建与全量测试**（#474 的必需 CI 已通过，正式版在最终候选上再跑）

```bash
cd "$(git rev-parse --show-toplevel)"
bun run build:server 2>&1 | tail -5          # desktop 测试吃 core/coding 的 dist
cd packages/desktop && bun run typecheck 2>&1 | tail -20
cd ../.. && bun test packages tests 2>&1 | tail -30   # 不要裸 bun test（会扫进 archify）
```

Expected: 无新增失败。中文路径导致的 `URL.pathname` 两个已知失败（docker-candidate）不算回归。

- **Step 2: 只格式化改过的文件**（当时的操作说明）

```bash
git diff --name-only main... | grep -E '\.(ts|tsx)$' | xargs bunx prettier --write
git diff --stat
```

- [ ] **Step 3: 真机验收**（用 `run` 技能或 `bun run dev` 起桌面端）

逐条记录结果：

1. 打开终端面板 → 点"+"开第 2、3 个子终端 → 子标签显示"终端 1/2/3"；重命名一个；`Ctrl+Tab` 在子终端间切换。
2. 每个子终端里跑 `ls`、`echo hello-<n>`；切到别的会话再切回，内容都在。
3. 在一个子终端里开 `vim`，点 dock 上终端标签的 ×，弹确认并列出 `vim`；取消 → 三个 shell 都还在；确认 → 面板标签消失。
4. 重新开终端，跑几条命令，**完全退出应用（⌘Q）再打开** → 进入该会话：终端面板、子标签、名字都在；每个子终端先显示上次的输出，然后一条 `──── 时间 ────` 分隔线，再是新提示符；没有多出来的奇怪字符被打进 shell。
5. 退出前在一个子终端里开着 `vim`，重开后屏幕不残留 vim 界面、颜色正常、鼠标滚动正常。
6. 关掉一个子终端 → `ls ~/.code-shell/desktop/terminal-history/` 文件少一个；删除整个会话 → 该会话的终端文件全部消失。
7. 旧版本留下的"多个终端标签"会话（若本机有）：打开后合并为一个终端标签 + 多个子终端。

- **Step 4: 开 PR 前**（当时的操作说明）

```bash
bun test ./tests 2>&1 | grep -E -i "fail" | head
```

契约/预算测试全绿后再推分支、开 PR。PR 描述写清：存了什么、上限、关闭语义、未做项。

---

## 未做（第一版刻意不做）

- "保存终端内容"设置开关（对话中提出，用户未答复）——若要做，加一个设置项，关闭时 `configureTerminalHistory(null)` 并清空目录。
- 恢复正在运行的 Claude/Codex 会话（cmux 的 `resumeBinding`）。
- 记录 shell 里 `cd` 之后的目录（需要 OSC 7 或进程 cwd 探测）；重开总是用面板当前工作区。
- 手机/网页远程终端列表的变化：远程侧仍按 pty id 列出正在运行的 shell，不展示已保存的历史。
- 同一会话在两个窗口同时打开时，两个窗口共用同一个历史文件，后写者覆盖。
