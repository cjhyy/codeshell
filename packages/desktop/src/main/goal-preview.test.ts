import { it, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
function line(type: string, data: Record<string, unknown>, id = "x"): string {
  return JSON.stringify({ id, type, timestamp: 1, turnNumber: 0, data });
}

it("cold Goal history and both previews require an admission for the exact attempt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-cold-view-"));
  try {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { readTranscriptLastMessage, withoutContextEvents } =
      await import("@cjhyy/code-shell-core/internal");
    const sid = "goal-attempts";
    const manager = new SessionManager(root);
    const { transcript } = manager.create(root, "fixture", "fixture", sid);
    const ordinary = transcript.appendMessage("user", "same");
    const admitted = transcript.appendMessage("user", "same", {
      clientMessageId: "accepted",
      pendingRunInput: true,
      displayText: "visible",
    });
    transcript.admitRunInput(admitted.id);
    transcript.appendMessage("user", "same", {
      injected: true,
      pendingRunInput: true,
      clientMessageId: "held",
    });
    const pending = transcript.appendMessage("user", "same", {
      pendingRunInput: true,
      clientMessageId: "conflict",
      displayText: "refused",
    });
    transcript.sync();
    const file = transcript.getFilePath();
    const bytes = fs.readFileSync(file);
    const check = async () => {
      const disk = new SessionManager(root);
      const events = disk.resume(sid).transcript.getEvents();
      return {
        detail: withoutContextEvents(events)
          .filter((e) => e.type === "message")
          .map((e) => e.id),
        preview: disk.list()[0]?.preview,
        last: (await readTranscriptLastMessage(file))?.text,
      };
    };
    const visible = [ordinary.id, admitted.id];
    expect(await check()).toEqual({
      detail: visible,
      preview: "visible",
      last: "visible",
    });
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    transcript.admitRunInput(pending.id);
    transcript.sync();
    expect(await check()).toEqual({
      detail: [...visible, pending.id],
      preview: "refused",
      last: "refused",
    });
    expect(fs.readFileSync(file).subarray(0, bytes.length).equals(bytes)).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("Goal admission stays tied to the same input across a hot tail, truncation and rebuild", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-cache-tail-"));
  try {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { readTranscriptLastMessage, withoutContextEvents } =
      await import("@cjhyy/code-shell-core/internal");
    const manager = new SessionManager(root);
    const id = "goal-tail";
    const { transcript } = manager.create(root, "fixture", "fixture", id);
    const file = transcript.getFilePath();
    transcript.appendMessage("user", "same", { clientMessageId: "ordinary" });
    transcript.appendMessage("user", "same", {
      clientMessageId: "rejected",
      pendingRunInput: true,
    });
    const accepted = transcript.appendMessage("user", "same", {
      pendingRunInput: true,
      displayText: "accepted",
      clientMessageId: "late",
    });
    transcript.sync();
    const pending = fs.readFileSync(file);
    const check = async (keys: string[]) => {
      for (const reader of [manager, new SessionManager(root)]) {
        const audit = reader.resume(id).transcript;
        const view = reader.resumeForRun(id).transcript.toMessagesWithIndex();
        expect([...view.liveIndexByClientMessageId.keys()]).toEqual(keys);
        expect(view.messages.map((m) => m.content)).toEqual(keys.map(() => "same"));
        expect(
          withoutContextEvents(audit.getEvents())
            .filter((e) => e.type === "message")
            .map((e) => e.data.clientMessageId),
        ).toEqual(keys);
      }
    };
    await check(["ordinary"]);
    manager.prepareNextRun(id);
    await Bun.sleep(2100);
    await check(["ordinary"]);
    expect(manager.resume(id).transcript.hasClientMessageId("rejected")).toBe(true);
    expect(manager.resume(id).transcript.hasClientMessageId("late")).toBe(true);
    new SessionManager(root).resume(id).transcript.admitRunInput(accepted.id);
    const complete = fs.readFileSync(file);
    expect(complete.subarray(0, pending.length).equals(pending)).toBe(true);
    await check(["ordinary", "late"]);
    expect((await readTranscriptLastMessage(file))?.text).toBe("accepted");
    // Only damage a disposable copy. Keep the complete audit and the old directory intact.
    const copy = path.join(root, "truncated");
    fs.writeFileSync(copy, complete.subarray(0, complete.length - 4));
    fs.renameSync(file, path.join(root, "complete"));
    fs.renameSync(copy, file);
    await check(["ordinary"]);
    expect((await readTranscriptLastMessage(file))?.text).toBe("same");
    fs.appendFileSync(file, complete.subarray(-4));
    await check(["ordinary", "late"]);
    const other = manager.create(root, "fixture", "fixture", "other").transcript;
    other.appendMessage("user", "other", { clientMessageId: "late" });
    expect(manager.resumeForRun("other").transcript.toMessages()[0]?.content).toBe("other");
    fs.renameSync(path.join(root, id), path.join(root, "original"));
    const replacement = new SessionManager(root).create(root, "fixture", "fixture", id).transcript;
    replacement.appendMessage("user", "same", { clientMessageId: "new" });
    replacement.appendMessage("user", "same", { clientMessageId: "late", pendingRunInput: true });
    await check(["new"]);
    expect(fs.readFileSync(path.join(root, "original", "transcript.jsonl")).equals(complete)).toBe(
      true,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("an admitted Goal exactly at the first byte of a bounded tail survives expansion", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-aligned-"));
  try {
    const { readTranscriptLastMessage } = await import("@cjhyy/code-shell-core/internal");
    const input = line(
      "message",
      { role: "user", pendingRunInput: true, content: "visible" },
      "run",
    );
    const marker = line("run_input_admitted", { inputEventId: "run" }, "commit");
    const suffix = input + "\n" + marker + "\n";
    const head = line("message", { role: "user", content: "x".repeat(300_000) }, "prior");
    const file = path.join(root, "page.jsonl");
    fs.writeFileSync(file, head + "\n" + suffix);
    const maxBytes = Buffer.byteLength(suffix);
    expect({
      last: (await readTranscriptLastMessage(file, { maxScanBytes: maxBytes }))?.text,
    }).toEqual({ last: "visible" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("both Goal previews decode a complete user line across the UTF-8 chunk boundary", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-utf8-"));
  try {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { readTranscriptLastMessage } = await import("@cjhyy/code-shell-core/internal");
    const manager = new SessionManager(root);
    const { transcript } = manager.create(root, "fixture", "fixture", "preview");
    const input = transcript.appendMessage("user", "任务", { pendingRunInput: true });
    transcript.admitRunInput(input.id);
    const file = transcript.getFilePath();
    const bytes = fs.readFileSync(file);
    const tailSize = bytes.length - bytes.indexOf("任务") - 1;
    const padding = line("tool_result", { output: "" }) + "\n";
    fs.appendFileSync(
      file,
      padding.replace('""', '"' + "x".repeat(65536 - tailSize - padding.length) + '"'),
    );
    expect([manager.list()[0]?.preview, (await readTranscriptLastMessage(file))?.text]).toEqual([
      "任务",
      "任务",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
