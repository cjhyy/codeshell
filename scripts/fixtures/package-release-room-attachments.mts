import {
  RoomManager,
  roomTurnText,
  CodexRoomAgent,
  ResidentAgentProcess,
  RoomHistoryReader,
  type CodexRoomAgentOptions,
  type ResidentAgentOptions,
} from "@cjhyy/code-shell-server/mobile-remote";
import { RoomHistoryReader as StorageReader } from "@cjhyy/code-shell-server/storage";
import { spawn } from "node:child_process";

declare const room: RoomManager;
const file = {
  id: "file",
  sessionId: "room",
  kind: "file",
  origin: "mobile",
  path: "attachments/document.pdf",
  absPath: "/fixture/attachments/document.pdf",
  size: 10,
  sha256: "a".repeat(64),
  createdAt: 1,
} as const;

roomTurnText("see", [{ ...file, id: "inline", sourcePath: "/fixture/private/document.pdf" }]);
room.send("room", "see", [{ ...file, id: "inline", mime: "application/pdf" }]);
room.send("room", "see", [file]);
roomTurnText("see", [{ path: "attachments/minimal", size: 1 }]);
room.send("room", "see", [{ path: "attachments/minimal", size: 1 }]);

roomTurnText("see", [
  {
    ...file,
    kind: "image",
    relPath: "attachments/image.png",
    originalName: "image.png",
    mime: "image/png",
    width: 20,
    height: 10,
    vision: { include: true, mediaPath: "private/image.png", detail: "standard" },
  },
  {
    ...file,
    kind: "directory",
    origin: "os-drop",
    directory: { treePath: "private/tree.md", truncated: false, entryCount: 2 },
  },
]);

const options: ResidentAgentOptions & CodexRoomAgentOptions = {
  cwd: ".",
  command: "synthetic",
  permissionMode: "default",
  onEvent: () => {},
};
new CodexRoomAgent(options);
new CodexRoomAgent({ ...options, launch: spawn });
new ResidentAgentProcess(options);
new ResidentAgentProcess({ ...options, launch: spawn });
const reader: typeof StorageReader = RoomHistoryReader;
const compatibleReader: typeof RoomHistoryReader = reader;

type TurnAttachment = Parameters<typeof roomTurnText>[1][number];
type SendAttachment = NonNullable<Parameters<RoomManager["send"]>[2]>[number];
type NeitherAccepts<Input> = Input extends TurnAttachment | SendAttachment ? false : true;
type Expect<T extends true> = T;

export type RejectedRoomAttachments = [
  Expect<NeitherAccepts<{ size: number }>>,
  Expect<NeitherAccepts<{ path: string }>>,
  Expect<NeitherAccepts<{ path: boolean; size: number }>>,
  Expect<NeitherAccepts<{ path: string; size: string }>>,
  Expect<NeitherAccepts<{ path: string; size: number; kind: "video" }>>,
  Expect<NeitherAccepts<{ path: string; size: number; vision: { include: string } }>>,
  Expect<string extends keyof TurnAttachment | keyof SendAttachment ? false : true>,
];
