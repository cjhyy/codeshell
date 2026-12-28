import { describe, expect, test } from "bun:test";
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

test("a reserved Goal row needs a later admission marker for the same event", () => {
  const f = fixture();
  try {
    const token = f.reserve("goal");
    const row = JSON.parse(f.userRow("goal", token));
    row.data.pendingRunInput = true;
    const admit = (inputEventId: string) => JSON.stringify({
      type: "run_input_admitted", id: "admit", data: { inputEventId },
    }) + "\n";
    appendFileSync(f.transcript, admit(row.id) + JSON.stringify(row) + "\n" + admit("other"));
    expect(f.confirm("goal", token)).toBeNull();
    f.reopen();
    appendFileSync(f.transcript, admit(row.id));
    expect(f.confirm("goal", token)).toBe(row.id);
  } finally {
    f.close();
  }
});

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

test("a line cut short by a crash cannot hide the row that proves an input", () => {
  const cut = '{"id":"cut","type":"message","data":{"role":"assistant","content":"half a rec';
  for (const size of [1 * MiB, 17 * MiB]) {
    const f = fixture();
    try {
      f.padTo(size);
      appendFileSync(f.transcript, cut);
      const token = f.reserve("after-cut");
      // The next append ends the unfinished line before it writes its own.
      appendFileSync(f.transcript, "\n" + f.userRow("after-cut", token) + cut + "\n");
      expect(f.confirm("after-cut", token)).toBe("turn-after-cut");

      const lost = f.reserve("lost");
      appendFileSync(f.transcript, f.userRow("lost", lost).slice(0, -20) + "\n");
      expect(f.confirm("lost", lost)).toBeNull();
    } finally {
      f.close();
    }
  }
});

describe("uniqueness requires the whole suffix after the reservation offset", () => {
  const unresolved = (f: ReturnType<typeof fixture>, name: string) =>
    expect(
      f.directory.inputReservation(f.key(name), [f.rootId], "hub:synthetic", `digest-${name}`),
    ).toMatchObject({ kind: "existing", turnId: null, rejection: null });

  test("a duplicate beyond the scan window keeps the receipt unknown", () => {
    const f = fixture();
    try {
      f.padTo(1 * MiB);
      const token = f.reserve("split");
      appendFileSync(f.transcript, f.userRow("split", token));
      f.padTo(17 * MiB);
      appendFileSync(f.transcript, f.userRow("split", token, "duplicate-turn"));
      expect(f.confirm("split", token)).toBeNull();
      unresolved(f, "split");
    } finally {
      f.close();
    }
  });

  test("a suffix exactly as long as the window is read completely and confirmed", () => {
    const f = fixture();
    try {
      f.padTo(17 * MiB);
      const offset = statSync(f.transcript).size;
      const token = f.reserve("edge");
      appendFileSync(f.transcript, f.userRow("edge", token));
      f.padTo(offset + INPUT_CONFIRM_WINDOW_BYTES);
      expect(f.confirm("edge", token)).toBe("turn-edge");
    } finally {
      f.close();
    }
  });

  test("one byte past the window is incomplete: unknown, not a prefix inference", () => {
    const f = fixture();
    try {
      f.padTo(17 * MiB);
      const offset = statSync(f.transcript).size;
      const token = f.reserve("over");
      appendFileSync(f.transcript, f.userRow("over", token));
      f.padTo(offset + INPUT_CONFIRM_WINDOW_BYTES + 1);
      expect(f.confirm("over", token)).toBeNull();
      unresolved(f, "over");
      // Requerying stays unknown and never turns into a new reservation.
      expect(f.confirm("over", token)).toBeNull();
      expect(
        f.directory.inputReservation(
          f.key("over"),
          [f.rootId],
          "hub:synthetic",
          "digest-over",
          true,
        ),
      ).toMatchObject({ kind: "existing", turnId: null });
    } finally {
      f.close();
    }
  });

  test("a duplicate that straddles the window edge keeps the receipt unknown", () => {
    const f = fixture();
    try {
      f.padTo(2 * MiB);
      const offset = statSync(f.transcript).size;
      const token = f.reserve("straddle");
      appendFileSync(f.transcript, f.userRow("straddle", token));
      const duplicate = f.userRow("straddle", token, "duplicate-turn");
      // The duplicate row starts inside the window and ends beyond it.
      f.padTo(offset + INPUT_CONFIRM_WINDOW_BYTES - Math.floor(duplicate.length / 2));
      appendFileSync(f.transcript, duplicate);
      expect(statSync(f.transcript).size).toBeGreaterThan(offset + INPUT_CONFIRM_WINDOW_BYTES);
      expect(f.confirm("straddle", token)).toBeNull();
      unresolved(f, "straddle");
    } finally {
      f.close();
    }
  });

  test("an accepted receipt stays accepted after the record outgrows the window", () => {
    const f = fixture();
    try {
      f.padTo(17 * MiB);
      const token = f.reserve("kept");
      appendFileSync(f.transcript, f.userRow("kept", token));
      expect(f.confirm("kept", token)).toBe("turn-kept");
      f.padTo(statSync(f.transcript).size + INPUT_CONFIRM_WINDOW_BYTES + 1);
      // A rescan can no longer decide uniqueness, but it never clears the
      // stored receipt the Hub answers from first.
      expect(f.confirm("kept", token)).toBeNull();
      expect(
        f.directory.inputReservation(f.key("kept"), [f.rootId], "hub:synthetic", "digest-kept"),
      ).toMatchObject({ kind: "existing", turnId: "turn-kept" });
      // Same identifiers with different content conflict instead of resending.
      expect(
        f.directory.inputReservation(f.key("kept"), [f.rootId], "hub:synthetic", "changed", true),
      ).toEqual({ kind: "conflict" });
    } finally {
      f.close();
    }
  });
});
