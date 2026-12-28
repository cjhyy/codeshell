import { expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertRoomProcessAvailable,
  roomProcessLauncher,
  RoomWriterOccupiedError,
} from "./room-process-owner.js";

test.skipIf(process.platform === "win32")(
  "a room its CLI was lost from is free although a later process has the same number",
  async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-room-owner-")));
    const children: ChildProcess[] = [];
    const launch = () => {
      const child = roomProcessLauncher(directory, ["room"])(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        {},
      );
      children.push(child);
      return child;
    };
    const stop = async (child: ChildProcess) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const ended = once(child, "exit");
      child.kill();
      await ended;
    };
    const available = () => assertRoomProcessAvailable(directory, ["room"]);
    try {
      const first = launch();
      const scope = join(directory, readdirSync(directory)[0]!);
      const claim = join(scope, readdirSync(scope).find((name) => name.endsWith(".owner"))!);
      await stop(first);

      // What a Host that crashed leaves behind, naming this process.
      const left = [claim, claim + ".child"];
      for (const file of left) writeFileSync(file, String(process.pid));
      expect(available).toThrow(RoomWriterOccupiedError);
      const dayAgo = new Date(Date.now() - 86_400_000);
      for (const file of left) utimesSync(file, dayAgo, dayAgo);
      expect(available).not.toThrow();

      launch();
      expect(left.some(existsSync)).toBe(false);
      expect(available).toThrow(RoomWriterOccupiedError);
    } finally {
      for (const child of children) await stop(child);
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
