import type { StreamEvent } from "../../../packages/core/src/types.js";
import { createRedactor, scopeKey, type Row } from "./redact.js";
import { scenes, type Gap, type Runtime, type Sample, type Scene } from "./validate.js";

const limit = 128;
const agent = (e: StreamEvent) => ("agentId" in e ? e.agentId : undefined);
const scope = (e: StreamEvent) => scopeKey(agent(e), e.runId);
function sameDelta(p: StreamEvent, e: StreamEvent) {
  return (
    p.type === e.type &&
    scope(p) === scope(e) &&
    p.runId === e.runId &&
    p.itemSource?.itemId === e.itemSource?.itemId &&
    p.itemSource?.channel === e.itemSource?.channel &&
    p.clientMessageId === e.clientMessageId &&
    (p.type !== "tool_use_args_delta" ||
      (e.type === "tool_use_args_delta" && p.toolCallId === e.toolCallId))
  );
}
type Hit = { scene: Scene; anchors: number[] };
type Call = { index: number; name: string; args: Record<string, unknown>; settled?: boolean };

// One or two adjacent runs. Track references, not text or timestamp proximity.
// A long window may drop whole unrelated groups only; keep the transitive
// dependencies of each witness, the admissions and the terminal replies.
function inspect(rows: Row[], runtime: Runtime, split: number) {
  const hits = new Map<Scene, Hit>();
  const fixed: number[] = [];
  const edges = rows.map(() => new Set<number>());
  const gaps = new Set<Gap>();
  const clients = new Map<string, number>();
  const agents = new Map<string, number>();
  const pendingAgents = new Set<string>();
  const requests = new Map<string, number>();
  const asked = new Map<string, number>();
  const calls = new Map<string, Call>();
  const blocks = new Map<string, number>();
  const results = new Map<string, { start: number; end: number }>();
  const replies = new Map<string, number>();
  const streamed = new Set<string>();
  const revoked = new Map<string, number>();
  const ended = new Set<string>();
  const at = (index: number) => rows[index].event;
  function link(i: number, j?: number) {
    if (j === undefined) return;
    edges[i].add(j);
    edges[j].add(i);
  }
  function hit(scene: Scene, ...anchors: number[]) {
    if (split && !(anchors.some((i) => i < split) && anchors.some((i) => i >= split))) return;
    if (!hits.has(scene)) hits.set(scene, { scene, anchors });
  }
  function later(origin: number | undefined, i: number): origin is number {
    return (
      !!split &&
      origin !== undefined &&
      origin < split &&
      i >= split &&
      ended.has(at(origin).runId ?? at(0).runId ?? "")
    );
  }

  let admission: number | undefined;
  let output: number | undefined;
  for (const [i, row] of rows.entries()) {
    const e = row.event;
    const key = scope(e);
    const child = agent(e);
    const parentRun = at(i < split ? 0 : split).runId;
    const req = requests.get(key);
    const reply = replies.get(key);
    for (const gap of row.gaps) gaps.add(gap);
    if (
      child &&
      e.type !== "agent_start" &&
      (e.type !== "background_agent_completed" || (e.workKind ?? "agent") === "agent")
    ) {
      const start = agents.get(child);
      if (start !== undefined) {
        if (e.type === "agent_end" || e.type === "background_agent_completed")
          pendingAgents.delete(child);
        if (
          e.type === "agent_end" ||
          e.type === "agent_backgrounded" ||
          e.type === "background_agent_completed" ||
          e.type === "turn_complete"
        )
          link(i, start);
        else edges[i].add(start);
        hit("agent", start, i);
        if (later(start, i)) hit("agent-cross-turn", start, i);
      } else gaps.add("missing-start");
    }
    switch (e.type) {
      case "session_started":
      case "session_user_message":
      case "steer_injected": {
        replies.delete(key);
        if (e.type !== "steer_injected" && e.runId) admission ??= i;
        fixed.push(i);
        if (e.type !== "session_started") {
          if (e.clientMessageId) {
            clients.set(e.clientMessageId, i);
            if (e.type === "session_user_message") hit("input", i);
          }
          const id = e.clientMessageId?.startsWith("ask-user-")
            ? e.clientMessageId.slice(9)
            : e.asyncAnswer?.requestId;
          if (id) {
            const origin = asked.get(id);
            if (origin === undefined) gaps.add("no-request");
            else {
              link(i, origin);
              if (later(origin, i)) hit("async-next-turn", origin, i);
            }
          }
        }
        break;
      }
      case "stream_request_start":
        if (!child && e.runId) admission ??= i;
        requests.set(key, i);
        streamed.delete(key);
        replies.delete(key);
        break;
      case "thinking_delta":
      case "text_delta":
      case "assistant_message":
        link(i, req);
        if (e.type === "text_delta" || e.type === "thinking_delta") streamed.add(key);
        if (e.type === "assistant_message" && Array.isArray(e.message.content)) {
          for (const block of e.message.content) {
            if (block.type !== "tool_use" || !block.id) continue;
            const ref = key + ":" + block.id;
            blocks.set(ref, i);
            link(i, calls.get(ref)?.index);
          }
        }
        if (e.type !== "thinking_delta") {
          if (!child) output ??= i;
          if (reply !== undefined) {
            link(i, reply);
            if (e.type === "text_delta" && sameDelta(at(reply), e)) hit("stream", reply, i);
          }
          replies.set(key, i);
        }
        break;
      case "tombstone": {
        const start = req === undefined ? undefined : at(req);
        if (
          req !== undefined &&
          start?.type === "stream_request_start" &&
          start.messageId === e.messageId
        ) {
          link(i, req);
          if (streamed.has(key)) revoked.set(key, i);
          replies.delete(key);
        } else {
          const call = calls.get(key + ":" + e.messageId);
          if (call) {
            link(i, call.index);
            link(i, req);
            call.settled = true;
          } else gaps.add("missing-start");
        }
        break;
      }
      case "agent_start":
        agents.set(e.agentId, i);
        pendingAgents.add(e.agentId);
        if (e.parentAgentId) {
          const parent = agents.get(e.parentAgentId);
          if (parent === undefined) gaps.add("missing-start");
          link(i, parent);
        }
        if (e.toolCallId) {
          const call = calls.get(
            scopeKey(e.parentAgentId, e.runId ?? parentRun) + ":" + e.toolCallId,
          );
          if (!call) gaps.add("missing-start");
          link(i, call?.index);
        }
        hit("agent", i);
        break;
      case "agent_backgrounded": {
        const start = agents.get(e.agentId);
        if (start !== undefined) hit("agent-background", start, i);
        break;
      }
      case "tool_use_start": {
        const call = e.toolCall;
        replies.delete(key);
        link(i, blocks.get(key + ":" + call.id));
        calls.set(key + ":" + call.id, { index: i, name: call.toolName, args: call.args });
        if (req !== undefined) edges[i].add(req);
        if (!child) output ??= i;
        break;
      }
      case "tool_use_args_delta": {
        const call = calls.get(key + ":" + e.toolCallId);
        if (call) {
          call.args = e.args;
          link(i, call.index);
        } else gaps.add("missing-start");
        break;
      }
      case "tool_result": {
        const call = calls.get(key + ":" + e.result.id);
        if (!call || call.settled) {
          gaps.add("missing-start");
          break;
        }
        call.settled = true;
        link(i, call.index);
        if (row.large) hit("large-result", call.index, i);
        if (e.result.withheld) hit("withheld", call.index, i);
        const prior = results.get(key);
        if (prior && prior.start > call.index)
          hit("parallel", call.index, prior.start, prior.end, i);
        results.set(key, { start: call.index, end: i });
        const q = e.result.question;
        if (call.name === "AskUserQuestionAsync") {
          if (q?.status === "asked") {
            asked.set(q.requestId, i);
            hit("async-asked", call.index, i);
          } else gaps.add("no-request");
        }
        break;
      }
      case "background_agent_completed": {
        if (e.workKind !== "cc" && e.workKind !== "shell") break;
        gaps.add("no-work-link");
        const origin = e.originClientMessageId ? clients.get(e.originClientMessageId) : undefined;
        if (origin === undefined) gaps.add("origin-missing");
        link(i, origin);
        hit(e.workKind === "cc" ? "cc-receipt" : "shell-receipt", i);
        if (e.workKind === "cc" && e.status === "cancelled") hit("cc-cancelled", i);
        if (origin !== undefined && ended.has(at(origin).runId ?? ""))
          hit(e.workKind === "cc" ? "cc-after-turn" : "shell-after-turn", origin, i);
        if (later(origin, i))
          hit(e.workKind === "cc" ? "cc-origin-later" : "shell-origin-later", origin, i);
        break;
      }
      case "turn_diff":
        for (const id of e.toolCallIds) {
          const call = calls.get(scopeKey(child, e.turnId) + ":" + id) ?? calls.get(key + ":" + id);
          if (call) link(i, call.index);
          else gaps.add("missing-start");
        }
        if (e.files.length) hit("turn-diff", i);
        break;
      case "context_compact":
        replies.delete(key);
        hit("compact", i);
        break;
      case "turn_complete": {
        if (child) break;
        fixed.push(i);
        if (reply !== undefined) link(i, reply);
        if (e.text) output ??= i;
        if (e.runId) ended.add(e.runId);
        if (e.reason === "aborted_streaming" || e.reason === "aborted_tools") hit("interrupted", i);
        const failure = revoked.get(key);
        if (
          failure !== undefined &&
          req !== undefined &&
          failure < req &&
          reply !== undefined &&
          reply > req &&
          e.reason === "completed"
        )
          hit("retry", failure, req, reply, i);
        break;
      }
    }
  }
  for (const { index, name, args, settled } of calls.values()) {
    if (!settled) gaps.add("open-tool");
    if (name === "AskUserQuestion") hit("question", index);
    if (name === "AskUserQuestionAsync") hit("async-call", index);
    if (name === "Bash" && args.run_in_background === true) {
      gaps.add("no-work-link");
      hit("shell-launch", index);
    }
    if (name === "DriveAgentJobs" && args.action === "cancel") hit("drive-cancel-call", index);
    if (name === "DriveAgent") {
      gaps.add("no-work-link");
      hit("drive", index);
      if (args.background === true) hit("drive-background", index);
      if (args.background === false) hit("drive-foreground", index);
      if (args.isolation === "worktree") hit("drive-worktree", index);
    }
  }
  if (admission === undefined || rows.length < 2) hits.clear();
  else if (output !== undefined) hit(runtime, admission, output);
  else hits.delete("input");
  if (!ended.has(at(split).runId ?? "")) gaps.add("open-turn");
  if (pendingAgents.size) gaps.add("open-agent");
  if (runtime !== "native" && rows.some((row) => !row.event.itemSource)) gaps.add("no-item-source");
  function window(anchors: number[]) {
    if (rows.length <= limit) return rows;
    const keep = new Set([...fixed, ...anchors]);
    for (const i of keep) {
      if (keep.size > limit) break;
      for (const j of edges[i]) keep.add(j);
    }
    return keep.size <= limit ? rows.filter((_, i) => keep.has(i)) : undefined;
  }
  return { hits, gaps, window };
}

// Rebuild display text from the selected deltas. No comparison with original
// prose. Ambiguous aggregate messages are flagged instead of claiming a match.
function align(events: StreamEvent[], gaps: Set<Gap>) {
  const streams = new Map<string, { body: string; messageId?: string; item?: string }>();
  for (const e of events) {
    const key = scope(e);
    const state = streams.get(key) ?? { body: "" };
    streams.set(key, state);
    const item = e.itemSource?.itemId;
    switch (e.type) {
      case "stream_request_start":
        streams.set(key, { body: "", messageId: e.messageId });
        break;
      case "text_delta":
        if (item !== state.item && state.body) state.body = "";
        state.item = item;
        state.body += e.text;
        break;
      case "assistant_message": {
        const content = e.message.content;
        const blocks =
          typeof content === "string" ? undefined : content.filter((b) => b.type === "text");
        if (
          (e.messageId && state.messageId && e.messageId !== state.messageId) ||
          (state.body && item !== state.item) ||
          (blocks && blocks.length !== 1)
        ) {
          gaps.add("text-unverified");
          state.body = "";
          break;
        }
        state.body ||= "x";
        if (blocks) blocks[0].text = state.body;
        else e.message.content = state.body;
        break;
      }
      case "turn_complete":
        if (e.text && state.body) e.text = state.body;
        else if (e.text) gaps.add("text-unverified");
        break;
      case "tombstone":
        if (e.messageId !== state.messageId) break;
        state.body = "";
        break;
      case "tool_use_start":
      case "steer_injected":
      case "context_compact":
      case "session_user_message":
        state.body = "";
        break;
    }
  }
}

function materialize(rows: Row[], runtime: Runtime, gaps: Set<Gap>): Sample {
  const ids = new Map<string, string>();
  function local(value: string) {
    if (!ids.has(value)) ids.set(value, "id" + (ids.size + 1));
    return ids.get(value)!;
  }
  // Only sanitized tokens enter this pass. Number in output encounter order,
  // independent of which sessions or turns were discarded before this window.
  const events: StreamEvent[] = JSON.parse(
    JSON.stringify(
      rows.map((row) => row.event),
      (_key, v) => {
        if (typeof v !== "string") return v;
        if (v.startsWith("@")) return local(v);
        if (v.startsWith("ask-user-@")) return "ask-user-" + local(v.slice(9));
        if (v.startsWith("file-@")) return "sample/" + local(v) + ".ts";
        return v;
      },
    ),
  );
  align(events, gaps);
  return { source: "recorded", runtime, scenes: [], gaps: [...gaps].sort(), events };
}

export class Pool {
  private best = new Map<Scene, { sample: Sample; score: number; key: string }>();
  oversized = 0;
  offer(scene: Scene, sample: Sample) {
    const { events, gaps } = sample;
    const key = JSON.stringify(sample);
    const score =
      events.length +
      (gaps.includes("open-turn") ? 1024 : 0) +
      (gaps.includes("trimmed") ? 256 : 0) +
      (gaps.includes("missing-start") ? 512 : 0) +
      (gaps.includes("open-tool") ? 256 : 0) +
      (gaps.includes("open-agent") ? 256 : 0) +
      (gaps.includes("frame-run-conflict") ? 512 : 0) +
      (gaps.includes("text-unverified") ? 128 : 0) +
      (gaps.includes("no-request") ? 256 : 0) +
      (gaps.includes("origin-missing") ? 256 : 0);
    const prior = this.best.get(scene);
    if (!prior || score < prior.score || (score === prior.score && key < prior.key))
      this.best.set(scene, { sample, score, key });
  }
  merge(other: Pool) {
    for (const [scene, entry] of other.best) this.offer(scene, entry.sample);
    this.oversized += other.oversized;
  }
  samples(): Sample[] {
    const byKey = new Map<string, Sample>();
    for (const scene of scenes) {
      const entry = this.best.get(scene);
      if (!entry) continue;
      if (!byKey.has(entry.key)) byKey.set(entry.key, { ...entry.sample, scenes: [] });
      byKey.get(entry.key)!.scenes.push(scene);
    }
    return [...byKey.values()];
  }
}

export function candidates(runtime: Runtime) {
  const redact = createRedactor();
  const pool = new Pool();
  let previous: Row[] = [];
  let current: Row[] = [];
  function consider(rows: Row[], split = 0) {
    const { hits, gaps, window } = inspect(rows, runtime, split);
    const groups = new Map<Row[], Sample>();
    for (const { scene, anchors } of hits.values()) {
      const slice = window(anchors);
      if (!slice) {
        pool.oversized++;
        continue;
      }
      if (!groups.has(slice)) {
        const notes = new Set(gaps);
        if (slice.length < rows.length) notes.add("trimmed");
        groups.set(slice, materialize(slice, runtime, notes));
      }
      pool.offer(scene, groups.get(slice)!);
    }
  }
  function flush() {
    if (!current.length) return;
    consider(current);
    if (previous.length) consider(previous.concat(current), previous.length);
    previous = current;
    current = [];
  }
  function receive(event: StreamEvent, owner?: string) {
    const row = redact(event, owner);
    if (!row) {
      if (current.length && !current[0].gaps.includes("filtered")) current[0].gaps.push("filtered");
      return;
    }
    const e = row.event;
    const opener =
      !agent(e) &&
      e.runId &&
      (e.type === "session_started" ||
        e.type === "session_user_message" ||
        e.type === "stream_request_start");
    if (opener && e.runId !== current[0]?.event.runId) flush();
    if (!current.length && !opener) return;
    if (
      e.type === "text_delta" ||
      e.type === "thinking_delta" ||
      e.type === "tool_use_args_delta"
    ) {
      if (current.length >= 4 && current.slice(-4).every((p) => sameDelta(p.event, e))) {
        row.gaps.push("trimmed");
        current.pop();
      }
    }
    if (current.length >= 4096) throw new Error("capacity");
    current.push(row);
  }
  return {
    receive,
    finish() {
      flush();
      return pool;
    },
  };
}
