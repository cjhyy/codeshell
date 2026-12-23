import { expect, test } from "bun:test";
import {
  afterRecoveryStatus,
  openAfterRecoveryStatus,
  readWorkbenchRecoveryStatus,
  workbenchRecoveryStatusRead,
  type WorkbenchRecoveryFlags,
} from "./workbenchRecoveryStatus";

const flags: WorkbenchRecoveryFlags = {
  projectId: null,
  incomplete: false,
  blocked: false,
  historicalGap: true,
};

/** A status IPC whose replies the test releases, in any order. */
function statusIpc() {
  const calls: { sessionId: string; reply(value?: WorkbenchRecoveryFlags): void; fail(): void }[] =
    [];
  const read = (sessionId: string) =>
    new Promise<WorkbenchRecoveryFlags>((resolve, reject) =>
      calls.push({
        sessionId,
        reply: (value = flags) => resolve(value),
        fail: () => reject(Object.assign(Error("revoked"), { code: -32010 })),
      }),
    );
  return { read, calls };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the first open of a Session waits until its recovery status read has returned", async () => {
  const connection = {};
  const ipc = statusIpc();
  const events: string[] = [];
  expect(
    openAfterRecoveryStatus(
      connection,
      "s",
      () => true,
      () => events.push("open"),
      ipc.read,
    ),
  ).toBe(true);
  // The recovery controls share the read in flight instead of asking again.
  const shared = readWorkbenchRecoveryStatus(connection, "s", false, ipc.read);
  await settle();
  expect(events).toEqual([]);
  expect(ipc.calls.map((call) => call.sessionId)).toEqual(["s"]);
  // Main finished the confirmed registration change, then answered.
  events.push("status");
  ipc.calls[0]!.reply();
  expect(await shared).toEqual(flags);
  await settle();
  expect(events).toEqual(["status", "open"]);
  expect(workbenchRecoveryStatusRead(connection, "s")).toBe(true);
  // Switching back on the same connection opens at once from the cache.
  expect(
    openAfterRecoveryStatus(
      connection,
      "s",
      () => true,
      () => events.push("again"),
      ipc.read,
    ),
  ).toBe(false);
  expect(events.at(-1)).toBe("again");
  expect(ipc.calls).toHaveLength(1);
});

test("a StrictMode re-run shares one read and only the current effect opens", async () => {
  const connection = {};
  const ipc = statusIpc();
  const opened: string[] = [];
  let firstAlive = true;
  openAfterRecoveryStatus(
    connection,
    "s",
    () => firstAlive,
    () => opened.push("first"),
    ipc.read,
  );
  firstAlive = false; // cleanup of the first effect run
  openAfterRecoveryStatus(
    connection,
    "s",
    () => true,
    () => opened.push("second"),
    ipc.read,
  );
  expect(ipc.calls).toHaveLength(1);
  ipc.calls[0]!.reply();
  await settle();
  expect(opened).toEqual(["second"]);
});

test("a late status reply after switching away opens nothing", async () => {
  const connection = {};
  const ipc = statusIpc();
  let selected = "a";
  const opened: string[] = [];
  openAfterRecoveryStatus(
    connection,
    "a",
    () => selected === "a",
    () => opened.push("a"),
    ipc.read,
  );
  selected = "b";
  openAfterRecoveryStatus(
    connection,
    "b",
    () => selected === "b",
    () => opened.push("b"),
    ipc.read,
  );
  ipc.calls[1]!.reply();
  await settle();
  ipc.calls[0]!.reply();
  await settle();
  expect(opened).toEqual(["b"]);
});

test("a refused status read still lets the Host decide the open", async () => {
  const connection = {};
  const ipc = statusIpc();
  const opened: string[] = [];
  openAfterRecoveryStatus(
    connection,
    "s",
    () => true,
    () => opened.push("s"),
    ipc.read,
  );
  const shared = readWorkbenchRecoveryStatus(connection, "s", false, ipc.read);
  ipc.calls[0]!.fail();
  // No flags are invented from a failed read.
  expect(await shared).toBeUndefined();
  await settle();
  expect(opened).toEqual(["s"]);
  expect(ipc.calls).toHaveLength(1);
});

test("a new connection or a fresh request reads again", async () => {
  const ipc = statusIpc();
  const first = {};
  openAfterRecoveryStatus(
    first,
    "s",
    () => true,
    () => {},
    ipc.read,
  );
  ipc.calls[0]!.reply();
  await settle();
  // A reconnect has another identity: nothing from the old port is reused.
  const second = {};
  expect(workbenchRecoveryStatusRead(second, "s")).toBe(false);
  expect(
    openAfterRecoveryStatus(
      second,
      "s",
      () => true,
      () => {},
      ipc.read,
    ),
  ).toBe(true);
  expect(ipc.calls).toHaveLength(2);
  // A reset notice asks again even while another read is in flight.
  void readWorkbenchRecoveryStatus(second, "s", true, ipc.read);
  expect(ipc.calls).toHaveLength(3);
});

test("a background reader of the Session waits for the same single status read", async () => {
  const connection = {};
  const ipc = statusIpc();
  const events: string[] = [];
  openAfterRecoveryStatus(
    connection,
    "s",
    () => true,
    () => events.push("open"),
    ipc.read,
  );
  const reader = afterRecoveryStatus(connection, "s", ipc.read).then(() => events.push("inspect"));
  await settle();
  expect(events).toEqual([]);
  ipc.calls[0]!.reply();
  await reader;
  await settle();
  expect(events.sort()).toEqual(["inspect", "open"]);
  expect(ipc.calls).toHaveLength(1);
  // Once read on this connection, later reads start at once.
  await afterRecoveryStatus(connection, "s", ipc.read);
  expect(ipc.calls).toHaveLength(1);
});
