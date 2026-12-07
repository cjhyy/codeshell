import { expect, test } from "bun:test";
import { directComputerList, type CurrentComputer } from "../apps/mobile/src/direct-computer-list";

const name = "Studio.local";
const address = (port: number, environmentId?: string) => ({
  name,
  origin: "http://10.0.0.1:" + port,
  environmentId,
});
const current: CurrentComputer = { ...address(3000, "studio"), relay: false, status: "online" };

test("the current computer stays first and its old ports remain individually inspectable", () => {
  const old = [address(3001), address(3002), address(3003, "studio")];
  const other = { name: "Other", origin: "http://other.local:4000", environmentId: "other" };
  const rows = directComputerList(
    [current, ...old, other],
    {
      [old[0].origin]: "unreachable",
      [old[1].origin]: "reachable",
      [old[2].origin]: "protected",
      [other.origin]: "reachable",
    },
    { ...current, name: new URL(current.origin).host },
  );
  expect(rows.current?.name).toBe(name);
  expect(rows.visible).toEqual([other]);
  expect(rows.others).toEqual(old);
});
test("an older working port is offered when the current port goes offline", () => {
  const old = address(3001, "studio");
  const rows = directComputerList(
    [current, old],
    { [old.origin]: "reachable" },
    { ...current, status: "offline" },
  );
  expect(rows.visible).toEqual([old]);
});
test("distinct authenticated hosts with the same IP and name stay independently selectable", () => {
  const other = address(3001, "other");
  const unknown = address(3002);
  const rows = directComputerList(
    [other, unknown],
    { [other.origin]: "reachable", [unknown.origin]: "unknown" },
    current,
  );
  expect(rows.visible).toEqual([other]);
  expect(rows.others).toEqual([unknown]);
});
test("legacy addresses group by name and hostname and prefer a reachable port over a challenge", () => {
  const entries = [address(3000), address(3001), { name, origin: "http://10.0.0.2:3000" }];
  const rows = directComputerList(entries, {
    [entries[0].origin]: "protected",
    [entries[1].origin]: "reachable",
    [entries[2].origin]: "protected",
  });
  expect(rows.visible).toEqual(entries.slice(1));
  expect(rows.others).toEqual(entries.slice(0, 1));
});
