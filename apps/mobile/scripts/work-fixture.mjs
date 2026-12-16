// Minimal loopback fixture for the work-session read and input protocol.
import assert from "node:assert/strict";
const hostId = "00000000-0000-4000-8000-000000000001";
export const identity = {
  device: { id: "phone", name: "Phone" },
  sessionReadHostId: hostId,
  host: { name: "Studio Mac", environmentId: hostId },
};
export function workRead(
  ws,
  frame,
  {
    hostId = identity.sessionReadHostId,
    projectId = "atlas",
    cwd = "/fixture",
    projectName = "Fixture",
    fresh = false,
    legacy = false,
    content = [],
    active = false,
    stateVersion = 1,
    gap = false,
  } = {},
) {
  if (frame.type !== "session.v2.read") return false;
  const { method, params, requestId } = frame;
  const send = (result, activity) => {
    ws.send(JSON.stringify({ type: "session.v2.reply", requestId, result, activity }));
    return true;
  };
  const scope = { hostId, projectId, sessionId: params.sessionId };
  switch (method) {
    case "initialize":
      return send({
        sessionVersion: 2,
        hostId,
        capabilities: {
          methods: [
            "projects/list",
            "sessions/list",
            "sessions/readOutput",
            "sessions/readItem",
          ].map((k) => "session-v2/" + k),
          maxPageFrames: 64,
          ordinaryInput: true,
          inputReceipts: true,
        },
      });
    case "session-v2/projects/list":
      return send({ hostId, projects: [{ projectId, name: projectName }] });
    case "session-v2/sessions/list":
      return send({ hostId, projectId, directoryVersion: 1, sessions: [] });
    case "session-v2/resolve":
      return send(
        fresh
          ? { kind: "fresh", projectId }
          : legacy
            ? { kind: "legacy" }
            : { kind: "v2", projectId, cwd },
      );
    case "session-v2/sessions/readOutput": {
      assert.equal(params.projectId, projectId);
      const source = { runtime: "native", producer: "protocol" };
      const status = active ? { kind: "active" } : { kind: "terminal", reason: "completed" };
      const items = content.map(([kind, preview, extra], index) => {
        const itemId = "i" + index;
        return {
          itemId,
          kind,
          preview,
          source,
          sequence: index + 1,
          turnId: "turn",
          detail: { ...scope, itemId, after: "c" + index },
          ...extra,
        };
      });
      const end = Number(params.history?.before?.slice(1) ?? items.length);
      const start = params.history ? Math.max(0, end - 64) : Number(params.after?.slice(1) ?? 0);
      const steps = content.flatMap(([, , , step], i) =>
        step && i >= start && i < end ? [{ ...step, itemId: "i" + i }] : [],
      );
      const cursor = "c" + end;
      return send(
        {
          ...scope,
          state: { stateVersion, status },
          journal: {
            status: "ok",
            from: "c" + start,
            next: cursor,
            through: cursor,
            complete: true,
            ...(params.history && { earlier: start > 0 }),
            historicalGap: gap,
          },
          turns: end > start && (start === 0 || (!active && end === items.length))
            ? [{ turnId: "turn", sequence: end, status, source }]
            : [],
          items: items.slice(start, end),
        },
        { steps, live: active },
      );
    }
    case "session-v2/sessions/readItem":
      return send({
        ...scope,
        itemId: params.itemId,
        status: "ok",
        text: content[Number(params.itemId.slice(1))][1],
      });
    default:
      return false;
  }
}
