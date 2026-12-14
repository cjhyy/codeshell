import { expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { SessionV2Directory } from "./session-v2-directory.js";

const MiB = 1024 * 1024;
// Matches the directory's bounded scan after a reservation offset.
const INPUT_CONFIRM_WINDOW_BYTES = 16 * MiB;

/** A registered Session whose transcript is grown with synthetic rows. */
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "codeshell-input-confirm-"));
  const sessions = join(cwd, "sessions");
  const v2 = join(cwd, "v2");
  const projectId = "project";
  const rootId = "root";
  const sessionId = "registered-chat";
  const manager = new SessionManager(sessions);
  const chat = manager.create(cwd, "fixture", "openai", sessionId);
  manager.saveStateOrUpdateFields(chat.state, {
    project: { projectId, mainRootId: rootId },
    sessionV2CreatedAt: chat.state.startedAt,
  });
  let directory = new SessionV2Directory(v2, sessions);
  if (!directory.recover({ sessionId, projectId })) throw new Error("Expected registration");
  const transcript = join(sessions, sessionId, "transcript.jsonl");
  writeFileSync(transcript, "");
  let serial = 0;
  const key = (name: string) => ({
    hostId: directory.hostId,
    projectId,
    sessionId,
    operationId: `op-${name}`,
    inputId: `in-${name}`,
  });
  const reserve = (name: string) => {
    const row = directory.inputReservation(
      key(name),
      [rootId],
      "hub:synthetic",
      `digest-${name}`,
      true,
    );
    if (row?.kind !== "reserved") throw new Error("Expected a reservation");
    return row.token;
  };
  /** Pads with complete assistant rows until the record has exactly `bytes`. */
  const padTo = (bytes: number) => {
    let size = statSync(transcript).size;
    const prefix = (id: string) =>
      `{"id":"${id}","type":"message","data":{"role":"assistant","content":"`;
    const suffix = '"}}\n';
    const lines: string[] = [];
    while (size < bytes) {
      const id = `pad-${serial++}`;
      const fixed = prefix(id).length + suffix.length;
      if (bytes - size < fixed) throw new Error("Padding cannot reach the exact size");
      const rest = bytes - size - fixed;
      // Leave room for one more complete row unless this row reaches the end.
      const body = rest <= 64 * 1024 ? rest : Math.min(64 * 1024, rest - 128);
      const line = prefix(id) + "x".repeat(body) + suffix;
      lines.push(line);
      size += line.length;
    }
    appendFileSync(transcript, lines.join(""));
    expect(statSync(transcript).size).toBe(bytes);
  };
  const userRow = (name: string, token: string, turnId = `turn-${name}`) =>
    JSON.stringify({
      id: turnId,
      type: "message",
      data: {
        role: "user",
        content: name,
        clientMessageId: `in-${name}`,
        sessionInputToken: token,
      },
    }) + "\n";
  const confirm = (name: string, token: string) =>
    directory.confirmInputFromTranscript(key(name), token, cwd);
  return {
    cwd,
    transcript,
    v2,
    sessions,
    reserve,
    padTo,
    userRow,
    confirm,
    key,
    rootId,
    get directory() {
      return directory;
    },
    reopen() {
      directory.close();
      directory = new SessionV2Directory(v2, sessions);
    },
    close() {
      directory.close();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

test("a later input is confirmed after its reservation offset in a 17 MiB transcript", () => {
  const f = fixture();
  try {
    f.padTo(17 * MiB);
    const token = f.reserve("b");
    appendFileSync(f.transcript, f.userRow("b", token));
    expect(f.confirm("b", token)).toBe("turn-b");
    // The stored receipt survives a restart without rereading the record.
    f.reopen();
    expect(
      f.directory.inputReservation(f.key("b"), [f.rootId], "hub:synthetic", "digest-b"),
    ).toMatchObject({ kind: "existing", turnId: "turn-b" });
  } finally {
    f.close();
  }
});

test("offset confirmation holds on both sides of the 16 MiB and 32 MiB record sizes", () => {
  for (const before of [16 * MiB - 1, 16 * MiB + 1, 32 * MiB - 1, 32 * MiB + 1]) {
    const f = fixture();
    try {
      f.padTo(before);
      const token = f.reserve("cross");
      appendFileSync(f.transcript, f.userRow("cross", token));
      // Output after the row may push the record over any whole-file bound.
      f.padTo(before + 2 * MiB);
      expect(f.confirm("cross", token)).toBe("turn-cross");
    } finally {
      f.close();
    }
  }
});

test("a small record that crosses 16 MiB between submission and confirmation is confirmed", () => {
  const f = fixture();
  try {
    f.padTo(1 * MiB);
    const token = f.reserve("grow");
    appendFileSync(f.transcript, f.userRow("grow", token));
    f.padTo(16 * MiB + 1);
    expect(f.confirm("grow", token)).toBe("turn-grow");
  } finally {
    f.close();
  }
});

test("offset confirmation fails closed on wrong tokens, duplicates and rows beyond its window", () => {
  const f = fixture();
  try {
    f.padTo(17 * MiB);
    const wrong = f.reserve("wrong");
    appendFileSync(f.transcript, f.userRow("wrong", "another-token"));
    expect(f.confirm("wrong", wrong)).toBeNull();
    // Another reservation's valid token cannot prove this input.
    expect(f.confirm("wrong", "unreserved-token")).toBeNull();

    const twice = f.reserve("twice");
    appendFileSync(f.transcript, f.userRow("twice", twice) + f.userRow("twice", twice, "turn-dup"));
    expect(f.confirm("twice", twice)).toBeNull();

    const far = f.reserve("far");
    f.padTo(statSync(f.transcript).size + INPUT_CONFIRM_WINDOW_BYTES);
    appendFileSync(f.transcript, f.userRow("far", far));
    expect(f.confirm("far", far)).toBeNull();
    // Unknown is never a rejection: the reservation remains unresolved.
    expect(
      f.directory.inputReservation(f.key("far"), [f.rootId], "hub:synthetic", "digest-far"),
    ).toMatchObject({ kind: "existing", turnId: null, rejection: null });
  } finally {
    f.close();
  }
});

test("a reservation without an offset keeps the original whole-record bound", () => {
  const f = fixture();
  try {
    const open = sqliteDriver();
    if (!open) throw new Error("SQLite is required for Session v2");
    const forget = (token: string) => {
      const db = open(join(f.v2, "directory.sqlite"));
      try {
        db.run("DELETE FROM session_input_offsets WHERE token = ?", [token]);
      } finally {
        db.close();
      }
    };
    f.padTo(1 * MiB);
    const small = f.reserve("legacy-small");
    forget(small);
    appendFileSync(f.transcript, f.userRow("legacy-small", small));
    expect(f.confirm("legacy-small", small)).toBe("turn-legacy-small");

    const large = f.reserve("legacy-large");
    forget(large);
    appendFileSync(f.transcript, f.userRow("legacy-large", large));
    f.padTo(16 * MiB + 1);
    expect(f.confirm("legacy-large", large)).toBeNull();
  } finally {
    f.close();
  }
});

test("a shrunk record cannot reuse the stale offset and falls back to the bounded whole record", () => {
  const f = fixture();
  try {
    f.padTo(2 * MiB);
    const token = f.reserve("shrunk");
    truncateSync(f.transcript, 0);
    appendFileSync(f.transcript, f.userRow("shrunk", token));
    expect(f.confirm("shrunk", token)).toBe("turn-shrunk");
  } finally {
    f.close();
  }
});
