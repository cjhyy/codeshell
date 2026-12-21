import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import * as host from "../index.session-v2.js";
import { SessionHistoryIndex } from "./session-history-index.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "history-owner-"));
  homes.push(home);
  const directory = join(home, "index");
  const sessions = join(home, "sessions");
  const manager = new SessionManager(sessions);
  const { state } = manager.create(home, "fixture", "fixture", "sample");
  manager.startSessionRun(state, "run");
  const journal = new SessionOutputJournal(sessions, "sample", "run");
  journal.append({ type: "text_delta", runId: "run", text: "合成数据" });
  return {
    worker: host.createSessionHistoryWorker(directory, sessions),
    file: join(directory, "history-2.sqlite"),
  };
}

test("按需打开并跨会话复用同一历史实例，只返回状态，关闭后不能重开", () => {
  const { worker, file } = fixture();
  const project = spyOn(SessionHistoryIndex.prototype, "project");
  const close = spyOn(SessionHistoryIndex.prototype, "close");
  try {
    expect(existsSync(file)).toBe(false);
    expect(worker.project("sample")).toEqual({ status: "ok" });
    expect(existsSync(file)).toBe(true);
    expect(worker.project("absent")).toEqual({ status: "unavailable" });
    expect(project.mock.contexts[0]).toBe(project.mock.contexts[1]);
    worker.close();
    worker.close();
    expect(worker.project("sample")).toEqual({ status: "unavailable" });
    expect(project).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.contexts[0]).toBe(project.mock.contexts[0]);
  } finally {
    worker.close();
    project.mockRestore();
    close.mockRestore();
  }
});

test("读写和关闭错误不泄漏，失败实例释放后可以重试", () => {
  const { worker } = fixture();
  const release = SessionHistoryIndex.prototype.close;
  const fault = () => {
    throw Object.assign(new Error("内部路径与诊断"), { errcode: 26 });
  };
  const project = spyOn(SessionHistoryIndex.prototype, "project").mockImplementationOnce(fault);
  const close = spyOn(SessionHistoryIndex.prototype, "close").mockImplementation(function (
    this: SessionHistoryIndex,
  ) {
    release.call(this);
    fault();
  });
  try {
    expect(worker.project("sample")).toEqual({ status: "unavailable" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(worker.project("sample")).toEqual({ status: "ok" });
    expect(project.mock.contexts[0]).not.toBe(project.mock.contexts[1]);
    worker.close();
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    worker.close();
    project.mockRestore();
    close.mockRestore();
  }
});
