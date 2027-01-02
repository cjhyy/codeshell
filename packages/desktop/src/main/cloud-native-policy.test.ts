import { describe, expect, test } from "bun:test";
import { normalizeCloudNativeOrigin, validateCloudRequest } from "./cloud-native-policy";

describe("native cloud authority", () => {
  test("accepts only a canonical HTTPS or loopback origin", () => {
    expect(normalizeCloudNativeOrigin(" HTTPS://Example.com:443/ ")).toBe("https://example.com");
    expect(normalizeCloudNativeOrigin("http://127.0.0.1:8790/")).toBe("http://127.0.0.1:8790");
    for (const value of [
      "http://example.com",
      "https://user@example.com",
      "https://@example.com",
      "https://example.com/?project=x",
      "https://example.com/#",
      "https://example.com/../",
      "https://example.com/path",
      "https://example.com\\x",
      "file:///tmp",
    ]) {
      expect(() => normalizeCloudNativeOrigin(value)).toThrow();
    }
  });
  test("sending and stopping exist only in the session protocol, without local authority", () => {
    const key = {
      hostId: "host",
      projectId: "project",
      sessionId: "remote-session",
      inputId: "input-1",
      operationId: "operation-1",
    };
    const submit = { ...key, channel: "work", input: { task: "hello", uploadIds: ["upload-1"] } };
    expect(validateCloudRequest("session-v2/sessions/submitInput", submit).params).toEqual(submit);
    for (const field of ["cwd", "rootId", "workspaceContext", "sandboxMode", "browserPartition"])
      expect(() =>
        validateCloudRequest("session-v2/sessions/submitInput", { ...submit, [field]: "/local" }),
      ).toThrow();
    for (const method of [
      "agent/run",
      "agent/cancel",
      "agent/configure",
      "agent/steer",
      "agent/compact",
      "system/shutdown",
    ])
      expect(() =>
        validateCloudRequest(method, { sessionId: "remote-session", requestId: "r" }),
      ).toThrow("云端不支持这个操作");
  });
  test("bounds history, approval, attachment IDs and explicit request shapes", () => {
    expect(() => validateCloudRequest("agent/query", { type: "sessions" })).toThrow();
    expect(
      validateCloudRequest("agent/approve", {
        sessionId: "s",
        requestId: "approval",
        decision: { approved: true, answer: "yes" },
      }).method,
    ).toBe("agent/approve");
    for (const [method, params] of [
      ["agent/query", { type: "settings" }],
      ["agent/query", { type: "sessions", cwd: "/tmp" }],
      ["agent/query", { type: "output_journal", sessionId: "s", maxBytes: 99_999_999 }],
      [
        "agent/approve",
        { sessionId: "s", requestId: "r", connectionId: "spoof", decision: { approved: true } },
      ],
    ])
      expect(() => validateCloudRequest(method, params)).toThrow();
  });
  test("keeps existing dotted session IDs usable and rejects traversal in every session operation", () => {
    for (const sessionId of ["session.v1", "legacy-session.2026", "_old.1"]) {
      expect(
        validateCloudRequest("session-v2/sessions/open", { hostId: "h", sessionId }).params
          .sessionId,
      ).toBe(sessionId);
      expect(
        validateCloudRequest("agent/approvalKeepWaiting", { sessionId, requestId: "q" }).params
          .sessionId,
      ).toBe(sessionId);
    }
    for (const sessionId of [
      ".session",
      ".",
      "..",
      "session..v1",
      "../session",
      "session/../other",
      "session\\other",
    ]) {
      expect(() =>
        validateCloudRequest("session-v2/sessions/open", { hostId: "h", sessionId }),
      ).toThrow();
      expect(() =>
        validateCloudRequest("agent/approvalKeepWaiting", { sessionId, requestId: "q" }),
      ).toThrow();
    }
  });

  test("keep-waiting carries only the session and question", () => {
    const params = { sessionId: "session-1", requestId: "question-1" };
    expect(validateCloudRequest("agent/approvalKeepWaiting", params)).toEqual({
      method: "agent/approvalKeepWaiting",
      params,
    });
    expect(() =>
      validateCloudRequest("agent/approvalKeepWaiting", { ...params, connectionId: "x" }),
    ).toThrow();
    expect(() =>
      validateCloudRequest("agent/approvalKeepWaiting", { sessionId: "session-1" }),
    ).toThrow();
  });

  test("session protocol requests use the core v3 schemas and only version 3", () => {
    const hello = { sessionVersions: [3], inputReceipts: true, ordinaryInput: true } as const;
    expect(validateCloudRequest("initialize", hello)).toEqual({
      method: "initialize",
      params: hello,
    });
    const open = { hostId: "host-1", sessionId: "session-1" };
    expect(validateCloudRequest("session-v2/sessions/open", open).params).toEqual(open);
    expect(
      validateCloudRequest("session-v2/items/list", { ...open, turnId: "turn-1", limit: 10 })
        .method,
    ).toBe("session-v2/items/list");
    for (const [method, params] of [
      ["initialize", { sessionVersions: [2, 3] }],
      ["initialize", { sessionVersions: [3], cwd: "/local" }],
      ["session-v2/sessions/open", { ...open, projectRoot: "/local" }],
      ["session-v2/sessions/open", { hostId: "host-1" }],
      ["session-v2/items/list", { ...open, limit: 99_999 }],
    ] as const)
      expect(() => validateCloudRequest(method, params)).toThrow();
  });
});
