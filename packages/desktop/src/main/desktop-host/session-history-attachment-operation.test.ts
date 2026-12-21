import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyAttachmentInput } from "@cjhyy/code-shell-core/internal";
import { stageFileBytes } from "@cjhyy/code-shell-server/storage";
import { HostBusinessCalls } from "../../host/composition/business-calls.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { sessionHistoryAttachmentOperation } from "./session-history-attachment-operation.js";
import { sessionV2Methods } from "./session-v2-methods.js";

const method = "mobile/sessionAttachmentV3";
const deviceId = "phone";
const hostId = "host";
const sessionId = "session";
const expectedCoverageIdentity = "c".repeat(64);
type ReadHistory = Parameters<typeof sessionHistoryAttachmentOperation>[2];
const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "private-attachment-"));
  directories.push(cwd);
  const bytes = Buffer.from("合成附件");
  const name = "样本.txt";
  const mime = "text/plain";
  const staged = await stageFileBytes({ cwd, sessionId, bytes, name, mime, origin: "picker" });
  const file = historyAttachmentInput([staged], sessionId, "")?.files[0];
  if (!file) throw new Error("缺少合成附件");
  const params = { hostId, sessionId, turnId: "turn", itemId: "item", attachmentId: staged.id };
  const forbidden = mock(async (): Promise<never> => {
    throw new Error("不应调用旧读口、恢复或输入");
  });
  const reads = sessionV2Methods(
    {
      hostId: async () => hostId,
      registeredProject: async () => "project",
      historyIdentity: async () => expectedCoverageIdentity,
      attachment: forbidden,
      item: forbidden,
      output: forbidden,
      list: forbidden,
      recoverMobileProject: forbidden,
      inputReservation: forbidden,
      inputEvidence: forbidden,
    },
    forbidden,
    () => false,
    new OutputHistoryFence(),
    () => 0,
  );
  const root = { id: "root", path: cwd, identity: "mount" };
  const project = { id: "project", revision: 1, name: "项目", roots: [root] };
  const mobileAttachmentV3 = mock(reads.mobileAttachmentV3);
  const authority = (id: string, assertCurrent: () => void) => ({
    key: id,
    principal: id,
    assertCurrent,
    visible: () => true,
    projects: async () => [project],
    capture: async () => ({ cwd, mainRoot: cwd, rootId: root.id, stamp: "v1", assertCurrent }),
  });
  const business = (readHistory: ReadHistory) =>
    new HostBusinessCalls(
      sessionHistoryAttachmentOperation({ mobileAttachmentV3 }, authority, readHistory),
    );
  return { business, mobileAttachmentV3, forbidden, params, file, bytes, name, mime };
}

test("私有附件操作按设备授权和登记上下文定位，只返回校验后的附件", async () => {
  const { business, mobileAttachmentV3, params, file, bytes, name, mime, forbidden } =
    await fixture();
  const commands: Parameters<ReadHistory>[0][] = [];
  const calls = business(async (command) => {
    commands.push(command);
    return { status: "ok", file };
  });
  expect(commands).toHaveLength(0);
  expect(await calls.run("read", method, { deviceId, params })).toEqual({
    status: "ok",
    name,
    mime,
    bytes,
  });
  const [input, authority] = mobileAttachmentV3.mock.calls[0];
  expect(input).toBe(params);
  expect(authority.principal).toBe(deviceId);
  expect(commands).toEqual([
    {
      read: "attachment",
      params,
      context: { hostId, sessionId, access: expect.any(String), expectedCoverageIdentity },
    },
  ]);
  const wrong = {
    ...params,
    attachmentId: "att_0000000000000000_00000000-0000-0000-0000-000000000000",
  };
  expect(await calls.run("wrong", method, { deviceId, params: wrong })).toEqual({
    status: "denied",
  });
  expect(commands[1]?.params).toEqual(wrong);
  expect(forbidden).not.toHaveBeenCalled();
});

test("定位失败和内部异常不泄露原因、文件或路径，缺失不回退到旧读口", async () => {
  const { business, params, file, forbidden } = await fixture();
  const run = (read: ReadHistory) => business(read).run("read", method, { deviceId, params });
  expect(await run(async () => ({ status: "missing" }))).toEqual({ status: "missing" });
  expect(await run(async () => ({ status: "invalid", reason: "context" }))).toEqual({
    status: "denied",
  });
  expect(await run(async () => ({ status: "sourceFailed", cause: "damaged" }))).toEqual({
    status: "unavailable",
  });
  expect(
    await run(async () => {
      throw new Error("/private/" + file.leaf);
    }),
  ).toEqual({ status: "unavailable" });
  expect(forbidden).not.toHaveBeenCalled();
});

test("定位在途撤销业务授权，手机授权和读取信号同时失效，晚到的文件不交付", async () => {
  const { business, mobileAttachmentV3, params, file } = await fixture();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const calls = business(async () => {
    started.resolve();
    await resume.promise;
    return { status: "ok", file };
  });
  const pending = calls.run("read", method, { deviceId, params });
  await started.promise;
  const [, authority, signal] = mobileAttachmentV3.mock.calls[0];
  expect(signal.aborted).toBe(false);
  calls.revoke("read");
  resume.resolve();
  expect(signal.aborted).toBe(true);
  expect(authority.assertCurrent).toThrow();
  await expect(pending).rejects.toThrow("Document no longer owns the operation");
});
