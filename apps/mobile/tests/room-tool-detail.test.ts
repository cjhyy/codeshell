import { expect, test } from "bun:test";
import { commandTerminal, fileDiffLines, itemText } from "../src/work-turns";

test("v3 room items preserve whole files, per-file diffs, deferred results and full command output", () => {
  const files = [
    {path:"a",status:"added",diffFormat:"content",diff:{text:"a\nb"}},
    {path:"b",status:"deleted",diffFormat:"content",diff:{text:"old"}},
    {path:"c",status:"modified",diffFormat:"unified",diff:{text:"@@\n-x\n+y"}},
  ] as const;
  expect(fileDiffLines(files[0])?.map(line=>line.kind)).toEqual(["add","add"]);
  expect(fileDiffLines(files[1])?.[0]?.kind).toBe("del");
  expect(fileDiffLines(files[2])?.map(line=>line.kind)).toEqual(["hunk","del","add"]);
  const text = "输出".repeat(40000);
  expect(commandTerminal({type:"commandExecution",result:{text}} as never).output).toBe(text);
  expect(itemText({ type:"commandExecution",result:{text:"结果已隐藏"}} as never)).toBe("结果已隐藏");
  expect(fileDiffLines({path:"d",diffDeferred:true})).toBeUndefined();
});
