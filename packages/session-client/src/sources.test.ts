import { expect, test } from "bun:test";
import type { SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { History } from "./history.js";
import { sourceRows } from "./sources.js";

test("a page without a title is named by its site", () => {
  expect(
    sourceRows([
      { url: "https://www.example.com/a", title: "A page" },
      { url: "http://docs.example.org:8080/b?c=d" },
    ]),
  ).toEqual([
    { url: "https://www.example.com/a", title: "A page", site: "example.com", letter: "E" },
    {
      url: "http://docs.example.org:8080/b?c=d",
      title: "docs.example.org",
      site: "docs.example.org",
      letter: "D",
    },
  ]);
  expect(sourceRows(undefined)).toEqual([]);
});

test("a turn keeps its pages when a change of its own does not repeat them", () => {
  const history = new History({ turns: [], items: [], removed: [] } as never, {} as never);
  const turn = (updatedOrdinal: number, sources?: SessionTurn["sources"]): SessionTurn => ({
    turnId: "t",
    ordinal: 1,
    updatedOrdinal,
    status: "inProgress",
    stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
    ...(sources && { sources }),
  });
  const [one, two] = [{ url: "https://1.example.com/" }, { url: "https://2.example.com/" }];
  const held = () => history.turns.get("t")!.sources;
  history.putTurn(turn(2, [one]));
  history.putTurn(turn(3));
  expect(held()).toEqual([one]);
  history.putTurn(turn(4, [one, two]));
  // An older copy read late does not take a page away.
  history.putTurn(turn(2, [one]));
  expect(held()).toEqual([one, two]);
});
