import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { mobileInputContentStamp } from "../../main/mobile-remote/native-submissions.js";
import { readMobileInputEvidence } from "./mobile-input-evidence.js";

test("only a completed Session can settle an uncertain phone input, and only an intact one as absent", () => {
  const root = mkdtempSync(join(tmpdir(), "mobile-input-proof-"));
  try {
    const sessionId = "phone-chat";
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", sessionId);
    const sentAt = Date.now();
    const clientMessageId = "phone-input";
    const user = session.transcript.appendMessage("user", "original", { clientMessageId });
    manager.startSessionRun(session.state, user.id, clientMessageId);
    const input = {
      sessionId,
      clientMessageId,
      sentAt,
      contentStamp: mobileInputContentStamp("original", []),
    };
    expect(readMobileInputEvidence(root, input)).toBe("unknown");
    session.transcript.appendMessage("assistant", "finished");
    session.transcript.sync();
    manager.updateSessionState(sessionId, { status: "completed" }, user.id);
    expect(readMobileInputEvidence(root, input)).toBe("delivered");
    expect(readMobileInputEvidence(root, { ...input, clientMessageId: "not-submitted" })).toBe(
      "absent",
    );
    expect(
      readMobileInputEvidence(root, {
        ...input,
        contentStamp: mobileInputContentStamp("edited", []),
      }),
    ).toBe("unknown");
    expect(readMobileInputEvidence(root, { ...input, sentAt: Date.now() + 10000 })).toBe("unknown");
    // A state receipt with no matching user event is incomplete evidence.
    manager.updateSessionState(sessionId, { clientMessageId: "missing-user" }, user.id);
    expect(readMobileInputEvidence(root, { ...input, clientMessageId: "missing-user" })).toBe(
      "unknown",
    );
    appendFileSync(join(root, sessionId, "transcript.jsonl"), '{"type":');
    expect(readMobileInputEvidence(root, input)).toBe("delivered");
    expect(readMobileInputEvidence(root, { ...input, clientMessageId: "missing" })).toBe("unknown");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
