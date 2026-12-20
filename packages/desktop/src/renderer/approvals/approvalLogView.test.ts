import { describe, expect, test } from "bun:test";
import type { ApprovalLogRecord } from "../../shared/approval-log";
import type { SessionIndex } from "../../shared/workbench-session";
import type { TrackedProject } from "../projects";
import {
  approvalLogMatches,
  approvalLogSession,
  folderName,
  imChannelName,
  shortSessionId,
} from "./approvalLogView";

function record(patch: Partial<ApprovalLogRecord> = {}): ApprovalLogRecord {
  return {
    id: "record-1",
    at: 1_800_000_000_000,
    result: "approved",
    via: { kind: "desktop" },
    sessionId: "engine-session-1",
    toolName: "Bash",
    summary: "git status",
    ...patch,
  };
}
const project: TrackedProject = {
  id: "project-1",
  name: "repo",
  displayName: "Release work",
  path: "/work/repo",
  roots: [{ id: "root-1", path: "/work/repo", name: "repo", addedAt: 1 }],
  primaryRootId: "root-1",
  addedAt: 1,
};
const indices: Record<string, SessionIndex> = {
  "project-1": {
    activeSessionId: null,
    sessions: [
      {
        id: "ui-session-1",
        engineSessionId: "engine-session-1",
        title: "Fix the build",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ui-archived",
        engineSessionId: "engine-archived",
        title: "Old work",
        createdAt: 1,
        updatedAt: 1,
        archived: true,
      },
    ],
  },
  __no_repo__: {
    activeSessionId: null,
    sessions: [
      { id: "chat-1", engineSessionId: "engine-chat", title: "", createdAt: 1, updatedAt: 1 },
    ],
  },
  "gone-project": {
    activeSessionId: null,
    deletedProjectLabel: "Removed repo",
    sessions: [
      { id: "ui-gone", engineSessionId: "engine-gone", title: "Kept", createdAt: 1, updatedAt: 1 },
    ],
  },
};

describe("where a decision was made, as the window knows it", () => {
  test("a session in the catalog is named by its title and project", () => {
    expect(approvalLogSession(record(), indices, [project])).toEqual({
      kind: "found",
      sessionId: "engine-session-1",
      title: "Fix the build",
      projectId: "project-1",
      projectLabel: "Release work",
      archived: false,
    });
    expect(approvalLogSession(record({ sessionId: "engine-chat" }), indices, [project])).toEqual({
      kind: "found",
      sessionId: "engine-chat",
      title: "",
      projectId: null,
      archived: false,
    });
    expect(
      approvalLogSession(record({ sessionId: "engine-archived" }), indices, [project]),
    ).toMatchObject({ kind: "found", archived: true });
    // A project removed from the sidebar keeps the label captured when it went.
    expect(approvalLogSession(record({ sessionId: "engine-gone" }), indices, [])).toMatchObject({
      kind: "found",
      projectId: "gone-project",
      projectLabel: "Removed repo",
    });
  });

  test("a catalog row without an engine id is found by its own id, as external sessions are", () => {
    const external: Record<string, SessionIndex> = {
      "project-1": {
        activeSessionId: null,
        sessions: [{ id: "codex-session-1", title: "Codex review", createdAt: 1, updatedAt: 1 }],
      },
    };
    expect(
      approvalLogSession(
        record({ sessionId: "codex-session-1", runtime: "codex", cwd: "/work/repo" }),
        external,
        [project],
      ),
    ).toMatchObject({ kind: "found", title: "Codex review", projectLabel: "Release work" });
  });

  test("a session the window does not have is reported missing with a short id", () => {
    expect(
      approvalLogSession(record({ sessionId: "0123456789abcdef" }), indices, [project]),
    ).toEqual({ kind: "missing", sessionId: "0123456789abcdef", shortId: "01234567" });
  });

  test("an external session the window does not have is named by its folder", () => {
    expect(
      approvalLogSession(
        record({ sessionId: "external-0123456789", runtime: "codex", cwd: "/work/other-app/" }),
        indices,
        [project],
      ),
    ).toEqual({
      kind: "folder",
      sessionId: "external-0123456789",
      shortId: "external",
      name: "other-app",
      path: "/work/other-app/",
    });
    // An external session that is in the catalog is still named by its title.
    expect(
      approvalLogSession(record({ runtime: "claude", cwd: "/work/repo" }), indices, [project]),
    ).toMatchObject({ kind: "found", title: "Fix the build" });
    expect(approvalLogSession(record({ sessionId: undefined }), indices, [project])).toBe(
      undefined,
    );
  });

  test("short ids and folder names", () => {
    expect(shortSessionId("abc")).toBe("abc");
    expect(shortSessionId("0123456789")).toBe("01234567");
    expect(folderName("/a/b/c")).toBe("c");
    expect(folderName("C:\\Users\\me\\proj\\")).toBe("proj");
    expect(folderName("/")).toBe("/");
  });

  test("an IM channel id reads as the channel's name; an unknown one as it is", () => {
    expect(imChannelName("wechat")).toBe("个人微信");
    expect(imChannelName("lark")).toBe("飞书 / Lark");
    expect(imChannelName("custom-bot")).toBe("custom-bot");
    expect(imChannelName(undefined)).toBe(undefined);
  });
});

describe("searching what is loaded", () => {
  test("matches the tool, summary, reason, answer, session, request and names shown", () => {
    const denied = record({
      result: "denied",
      reason: "Wrong Target",
      requestId: "request-42",
      via: { kind: "phone", device: "Kitchen iPad" },
    });
    for (const query of [
      "bash",
      "git st",
      "wrong target",
      "request-42",
      "engine-session",
      "kitchen",
    ])
      expect(approvalLogMatches(denied, query)).toBe(true);
    expect(approvalLogMatches(denied, "fix the", ["Fix the build"])).toBe(true);
    expect(approvalLogMatches(denied, "missing")).toBe(false);
    expect(approvalLogMatches(record({ result: "answered", answer: "Ship it" }), "ship")).toBe(
      true,
    );
    expect(approvalLogMatches(record({ via: { kind: "im", channel: "wechat" } }), "个人微信")).toBe(
      true,
    );
    expect(approvalLogMatches(record(), "")).toBe(true);
  });
});
