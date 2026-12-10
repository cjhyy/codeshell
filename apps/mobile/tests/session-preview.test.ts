import { expect, test } from "bun:test";
import { RecentTranscripts, transcriptPreview } from "../src/session-preview";

test("a reopened Session shows its last rows only while its fresh history loads", () => {
  const recent = new RecentTranscripts<string>();
  recent.remember("a", ["a2", "a1"]);
  const remembered = recent.recall("a");
  expect(transcriptPreview(true, [], remembered)).toEqual({ rows: ["a2", "a1"], stale: true });
  // Fresh rows (or a finished/failed load) always win over the remembered ones.
  expect(transcriptPreview(true, ["live"], remembered)).toEqual({ rows: ["live"], stale: false });
  expect(transcriptPreview(false, [], remembered)).toEqual({ rows: [], stale: false });
  // A Session never opened before keeps the plain loading state.
  expect(transcriptPreview(true, [], recent.recall("b"))).toEqual({ rows: [], stale: false });
});

test("remembered transcripts are bounded and an empty transcript forgets the Session", () => {
  const recent = new RecentTranscripts<string>(2);
  recent.remember("a", ["a"]);
  recent.remember("b", ["b"]);
  recent.remember("a", ["a2"]);
  recent.remember("c", ["c"]);
  expect(recent.recall("b")).toBeUndefined();
  expect(recent.recall("a")).toEqual(["a2"]);
  recent.remember("a", []);
  expect(recent.recall("a")).toBeUndefined();
});
