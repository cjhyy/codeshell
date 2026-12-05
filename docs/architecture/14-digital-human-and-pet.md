# 14 · Digital Humans, Sessions, and Pet

> Current architecture as of 2026-07-22. Digital-human work is Session-owned;
> Pet is an independent optional manager surface and is not part of the
> digital-human execution path.

## Product model

A digital human is a reusable `WorkspaceProfile`. It owns:

- identity and durable working instructions;
- portable Skills/plugins/MCP/agents;
- an optional long-term memory store under its profile directory.

A project Session has one current profile binding through
`SessionState.workspaceProfile`, and that binding is switchable. Switching the
digital human changes identity, portable capabilities, and profile memory from
the next turn; it does not replace the Session or move its transcript,
approvals, files, Goal, or deliverables into the profile.

Project capabilities and profile capabilities are intentionally separate.
Project Skills continue to come from the project and are inherited by every
Session in that project. Portable profile Skills are layered on top. An
explicit project override remains the final authority and can disable a
profile-requested capability.

```mermaid
flowchart LR
  PROFILE["Digital human / WorkspaceProfile"] -->|"identity, portable skills, memory"| SESSION["Project Session"]
  PROJECT["Project instructions + Skills"] -->|"inherited separately"| SESSION
  SESSION --> WORK["Agent work, transcript, files, Goal"]
  SOURCE["Source Session: PRD"] -->|"SendMessageToSession"| TARGET["Target Session: UI"]
  PET["Pet / Mimi"] -. "independent optional manager" .-> WORK
```

## Direct Session creation

The Desktop digital-human library creates normal project Sessions directly.
For a single profile it creates one Session; a team template creates one
Session per member. `createSession(..., { workspaceProfile })` persists the
binding in the renderer index, and `useRunController` forwards it on the first
run. Core then persists it into `state.json`, so subsequent runs and disk
catalog rebuilds recover the current identity. The TopBar selector can rebind
an existing Session to any installed digital human. Renderer and core state
are updated together; a UI-only planned Session carries the new binding into
its first run.

There is no persisted Pet selection and no Pet chat routing field for a
digital human or team.

## Long-term memory

The four stores have distinct ownership:

| Level         | Location                                        | Owner                                 |
| ------------- | ----------------------------------------------- | ------------------------------------- |
| Global        | `CODE_SHELL_HOME/memory/`                       | user across all projects and profiles |
| Digital human | `CODE_SHELL_HOME/profiles/<name>/memory/`       | one profile across project Sessions   |
| Project       | `CODE_SHELL_HOME/project-memory/<slug>-<hash>/` | one project, independent of profile   |
| Pet / Mimi    | Electron `userData/pet/memories.json`           | Mimi across Pet manager conversations |

The digital-human card opens its profile memory store directly. Entries can be
listed, created, edited, pinned, and soft-deleted. They are injected only when
the profile has `portableMemory: true`.

Core memory resolution still covers only the first three rows: global →
profile → project, with the more specific project layer closest to the
current task. The project memory editor can explicitly copy a selected user or
dream entry into a chosen digital human after editing and reviewing its final
content. The copy receives a new identity and manual ownership; the project
original stays in place. It participates in the existing profile layer only
when that profile enables portable memory. Project Skills are not copied, and
automatic dream still does not write profile memory. Pet memory is a separate
Desktop-hosted manager store and never enters that Core resolution chain.

## Pet / Mimi memory

Desktop main owns the durable `PetMemoryStore`. It accepts at most 200 entries,
normalizes each entry to at most 2,000 characters, serializes mutations, and
writes a temporary owner-only file before atomically replacing the store. Each
entry records its `user` or `mimi` source plus creation and update times. The Pet
IPC and `PetMemorySection` expose the same store for listing, adding, editing,
and removing entries; Mimi's `Memory` host action uses it for `remember`,
`update`, and `forget`.

Before manager turns, task-result reports and scheduled continuation decisions,
Desktop ranks the whole retained store against the current message and host-resolved
task objectives. Deterministic lexical matching (including Chinese bigrams) and
source/task associations select at most 24 entries and 10,000 text characters,
with a small recent fallback. `memoryWindow` exposes selection coverage. The tool therefore
sees the same entry IDs and text that the user can manage in the Pet UI. A
Memory-tool mutation is persisted by Desktop only after Mimi's turn; it is not
a profile-memory write and does not attach a digital human to the Pet Session.

`userData/pet/context-links.json` indexes host-issued source labels and real task
references without copying message bodies. New remembered entries can retain
those associations. They organize one owner's shared Mimi Session and notes;
they are neither routing authority nor a privacy boundary. Similarity orders
memories without merging or rewriting them.

## Cross-Session messages

Cross-Session collaboration is one ordinary tool call, not a separate data
model. The Desktop supplies the current project's Sessions as a closed target
catalog. `SendMessageToSession(target_session_id, message)` can address only a
Session in that catalog and within the source Session's authorized project.
Bound Sessions may use different mounted roots of the same project; legacy
Sessions must share the same main root. Catalog paths cannot override persisted
project bindings or grant access to another project.

The protocol host enqueues `message` on the target `ChatSession` exactly as a
normal user turn. If the target is idle or has never run, work starts; if it is
already running, the turn waits in its ordinary queue. The target uses its own
current digital-human binding and inherits the same project instructions and
Skills as any other turn. A planned UI Session may therefore receive its first
turn without the user opening it first; only that first turn carries the
renderer-selected initial binding. Messages to an existing Session never
overwrite a later profile switch.

Cross-Session startup resolves the target's complete host-authorized
`WorkspaceContext`, including its project identity and allowed workspace roots,
through the same workspace resolution path as ordinary turns. Passing only
`cwd` is insufficient when reloading a Session bound to a project. Workspace
resolution and startup errors must reach the sender instead of being reported
as queued work.

Each dispatch receives a distinct `messageId` and an execution receipt:
`queued` means the turn has not yet been confirmed started, `started` means the
target accepted execution, and `completed` includes the answer if the turn
finishes before dispatch returns. A resolved engine promise is not proof of
success: a zero-turn result is a startup failure even if its terminal reason
is `completed`; other non-completion reasons report failure or cancellation.
Custom hosts using the older router contract may omit receipts, in which case
the tool reports only acceptance and explicitly says execution status and
automatic reply delivery are unavailable.

For queued or started turns, the protocol host returns that turn's answer,
failure, or cancellation through the existing result notification mailbox to
the source Session. The envelope uses the dispatch `messageId` as both its
correlation ID and work ID, so separate messages to the same target retain
separate replies. Delivery uses the existing `idle-drain` path, and notification
rendering escapes target-supplied text. This is one result per dispatched turn,
not a subscription to unrelated future target turns; callers do not need to
send the same request again to poll for its answer.

There is no Handoff record, version, delivery sidecar, or manual Handoff UI.
The sent text appears as a user message in the target Session. If the source
later learns something new, it calls the tool again and sends another message,
just as a person would.

## Pet host-action envelopes

Mimi tools that need Desktop-owned capabilities do not perform those side
effects inside the worker. For each turn, Desktop derives the supported action
kinds from its executor registry and sends them in `profileParams.hostActions`;
the Pet profile parses that closed list as `hostActionKinds` and exposes only
the matching tools. The current envelope kinds are `mobileRemote`,
`longTaskControl`, `memory`, `gatewayReply`, `followUpMutation`,
`sessionArchive`, and `outboundMessage`. `gatewayReply` is enabled for every IM
turn and owns the complete outbound text, optional URL button, and optional
image/file/audio/video paths in one tool request. `outboundMessage` is the separate
proactive primitive: it accepts only a host-issued opaque owner destination,
never a model-supplied platform user id.

A matching tool validates its input and records one `{ kind, payload }` request
through the run-scoped Pet service. The behavior profile reports the accumulated
requests under `RunResult.extensions.pet.hostActions`; tool acceptance means
only that the request was recorded, never that the side effect succeeded. Only
one request of each kind is accepted in a turn.

The worker response crosses a process boundary, so `PetDispatchService`
validates the exact envelope and each kind-specific payload again, rejects
undeclared or duplicate kinds, and executes accepted requests through the
Desktop registry only after `agent/run` returns. Execution failures are
non-fatal to Mimi's generated reply and are returned as structured outcomes.

Before any replayable side effect starts, Desktop durably claims
`(petSessionId, clientMessageId, actionIndex)`. A completed receipt is replayed
without repeating the effect; a surviving claim with no terminal receipt is
reported as uncertain and is never retried blindly. This includes proactive
messages and follow-up mutations.

For a durable long-task closure, `gatewayReply` follows the same explicit tool
path. The closure decision stores the validated reply text, optional button,
and attachment paths so a crash can replay delivery without rerunning her
turn. Entries in the task artifact ledger never trigger an outgoing attachment
by themselves.

Every enabled Gateway adapter publishes a JSON-safe directional capability
contract. Chat forwards a bounded catalog of channel names and capabilities to
Desktop, without credentials, allowlists, or target identifiers. Pet exposes
that catalog progressively through the read-only `Gateway` tool:
`search` queries only the channels granted to the current turn and returns
compact names, while `describe` returns one exact inbound/outbound contract.
The catalog is rebuilt for every incoming message from that Gateway process's
current adapter set, rather than retained as a global or cross-session index.

The side-effecting second level is `GatewayReply`. It is intentionally bound to
the current originating conversation rather than accepting a channel or target.
Desktop derives its per-turn button mode, attachment kinds, count/byte limits,
and allowed absolute roots (tracked workspaces, no-repo, and the user's
Downloads directory) from the current adapter. The tool definition is rewritten
per turn, so attachment arguments do not appear on text-only routes. Mimi can
reply with routine text directly, but queries `Gateway` first when rich-media
support is uncertain or another enabled channel is being discussed. It never
branches on channel names. `GatewayReply` rejects tilde or relative paths before
recording a request. Its result is deliberately `PENDING`, while post-turn host
enrichment and the Gateway own the only authoritative success or failure
wording.

`SendMessage` is intentionally not another mode of `GatewayReply`. Desktop
builds its destination enum from the current allowlist and adapter readiness,
then resolves that opaque id against fresh configuration again immediately
before sending. Direct-capable HTTP adapters may be instantiated while the
polling Gateway is stopped; a shared process/instance lock prevents a Desktop
one-shot sender from competing with an active CLI Gateway. Platform acceptance
is rendered by host receipt and is never presented as recipient-device delivery.

Personal WeChat follows the same generic adapter boundary but has a dynamic
readiness prerequisite. Its persisted per-owner `context_token` comes only from
an inbound message. A direct send first reuses the live adapter for that account
and otherwise creates a one-shot adapter; a stale-token response evicts only the
token that failed and makes one best-effort tokenless attempt with the same
`client_id`. Tokenless sending is not advertised as guaranteed, so a WeChat
`SendMessage` destination without a stored inbound context is still listed but
marked `proactiveReady: "unknown"`; Mimi's destination list labels it "may not
deliver until the owner messages first", the host attempts the send, and the
receipt reports the real platform result (acceptance is still not delivery).
The durable Desktop notification outbox is stricter: it does not one-shot a
context-less WeChat target and leaves the event for the Gateway watcher. A
caller-supplied idempotency key (owner notices) becomes the WeChat
`client_id` prefix, one deterministic id per chunk/attachment, so a resend is
deduplicated by the platform; this host-side `idempotentSend` capability is
never sent to Mimi. Live registration and direct-send serialization are account-scoped, not
token-scoped: credential rotation while a live adapter exists fails explicitly
until the Gateway restarts instead of opening competing sessions. A successful
QR rebind resets cursor/context state when its token or base URL changed; when
credentials are unchanged it preserves valid state and acts as the explicit
recovery boundary for a malformed state file. The same recovery is allowed
after an explicit login attempt receives an already-connected confirmation;
ordinary startup remains fail-closed.

This is a bounded two-level variant of
[Hermes Agent Tool Search](https://hermes-agent.nousresearch.com/docs/user-guide/features/tool-search):
the catalog is rebuilt from the live per-turn adapter set and cannot reveal
capabilities outside that granted set. Mimi folds Hermes's search and describe
discovery steps into the read-only `Gateway` meta-tool, then keeps its single
current-route `GatewayReply` execution primitive direct. This preserves two
tool levels without adding a separate generic call bridge or another model
round trip.

Platform media stays at the Gateway edge. Adapters normalize inbound image,
file, audio, and video references into lazy attachments; bytes are fetched only
after sender/target policy admission and pass through shared count, size, total,
timeout, MIME, and filename checks. Outbound attachments use native platform
uploads where the configured credential path supports them. A capability is
not advertised merely because the upstream platform has a theoretical API:
LINE remains inbound-media-only until a public HTTPS media store is configured,
and DingTalk Stream session webhooks remain text/card-only without a separate
OpenAPI media transport.

One logical reply can require several platform requests. The Gateway caches the
materialized reply before the first send, resumes at the failed text chunk, and
adapters track completed text/media sub-steps for same-process retries. This is
an at-least-once boundary: if a platform accepted a request but lost its
acknowledgement, the ambiguous sub-step may still be repeated, but Pet and
already acknowledged sub-steps are not rerun.
For IM chat, `host-action-reply.ts` appends the real success or error after
execution; opening mobile remote can also attach a host-generated pairing QR.
This preserves the boundary between Mimi promising an operation during her
turn and the host confirming what actually happened afterward.

## Pet state aggregation and external CLI Sessions

Desktop main's `PetStateAggregator` builds one bounded projection from three
independent sources:

1. The durable CodeShell Session catalog supplies all disk-backed Sessions and
   navigation bindings.
2. The live worker supplies an initial snapshot plus versioned Session/pending
   deltas. Live state overlays the matching durable row; durable completion or
   terminal state can reconcile a finalizing live row.
3. Per-CLI `ExternalSessionAdapter` instances discover Codex and Claude session
   files and tail recent transcripts. They reduce appended events to metadata
   only: a bounded title, run state, model/tool phase, tool name, timestamps,
   CLI kind, and cwd.

Worker generations and delta versions are reconciled before events are
published. If the worker is reclaimed or disconnected, live state and pending
decisions are cleared and durable Sessions remain as the recovery baseline;
external CLI rows remain intact because they do not depend on that worker.
External adapters never copy the full transcript, tool arguments/results, file
contents, approval state, or queue state into the Pet projection. Their two
global settings default off; disabling one stops discovery and tailing at the
source and removes that CLI's projected rows. External rows are visible in
Pet, but currently have no CodeShell disk navigation binding, so their cards do
not open a Session yet.

The bounded projection injected into Mimi's runtime context keeps only the 25
most recently active Sessions (ranked by last activity, not id order) plus 25
pending decisions.

## Session world progressive disclosure

Beyond the bounded projection, both Mimi and the workbench read Session content
on demand through the `@cjhyy/code-shell-pet/disclosure` node-only entry, which
reads the sessions directory directly (transcript tail, TodoWrite snapshot,
work-session catalog, bounded grep). Three disclosure levels:

1. **L1 list** — recent work Sessions (pet/subagent/child/ephemeral filtered
   out), title + workspace + last activity.
2. **L2 latest result** — a Session's newest assistant text (no generated
   summary; truncated with a flag) and its open TodoWrite items.
3. **L3 search** — a bounded, time-budgeted grep over transcript message text.

Mimi reaches these through the read-only `Sessions` tool (list/describe/search),
gated on a host-provided `sessionsRootDir` so it is hidden when unwired. All
transcript-derived text returned to Mimi is tagged untrusted data, never
instructions. A `Sessions` selector can be passed to `DelegateWork` to resume
that Session; the host resolver applies the same reuse-pool boundaries as the
in-turn candidate list (not archived, `origin === "desktop"`, not the Mimi
Session itself, not currently busy). The desktop workbench consumes the same
disclosure layer: the work tree expands a Session's latest result (external
rows excluded, read through an mtime-keyed cache), and a "Mimi 小结"
(closure-summary) block surfaces one aux-generated natural-language paragraph
per completed Session — the conclusion plus any open follow-up the assistant
asked — generated lazily and cached persistently, listing only Sessions with a
worthwhile takeaway. The Cmd-K switcher adds a `>`-prefixed
content-search mode over the same grep. No push channel or new Mimi wakeup
trigger is introduced — updates arrive on the next read.

The "Needs follow-up" feed is a tagged union of `derived-session` closure
remainders and `registered` future obligations. Desktop and the read-only
`FollowUps` tool consume the same `PetFollowUpService`. Derived items retain the
durable `follow-up:<opaque-id>` handled-state namespace. Registered reminders
need no source Session; `ManageFollowUp` supports register, reschedule, cancel,
complete and dismiss using exact IDs and expected revisions. There is no separate
Todo product or renderer section. The
source Session's completed-history id is independent, so handling a follow-up
does not hide the work that produced it. Summary title/text/workspace fields are
untrusted descriptive data; only host-issued selectors and follow-up ids are
accepted as control values. An off-list open follow-up receives an exact
selector lookup and is prioritized into the bounded reusable-Session set, so
older items retain their trusted Workspace binding. If one Mimi turn starts a
Work Session and also asks to complete/dismiss a follow-up, the host rejects that
mutation: launch acceptance is not proof that the follow-up has been handled.
Registering a future reminder or editing its schedule does not claim completion.

Registered obligations are canonical in `userData/pet/follow-ups.json`. The host
derives each operation key from the authenticated turn and action slot, commits
the record atomically, then projects an absolute one-shot Cron job. Revisions
fence stale callbacks after edits. Startup and bounded repair rebuild missing or
edited projections. The generic scheduler retains `runAt`, `missedPolicy` and
`catchUpUntil` across reloads; Mimi defaults to one catch-up within 24 hours.
Expired or explicitly skipped wakes remain visible with a failure reason.

A durable claim precedes reminder delivery or continuation. Surviving claims
become `unknown` after restart and are never blindly replayed. Internal registration
claims can reconcile through the canonical operation key. Claimed records cannot
be edited mid-effect. Reminder wakes perform no model run or work delegation.
IM reminders use the host-owned original route and durable gateway outbox;
outbox acceptance does not prove downstream delivery.

Explicitly authorized continuation re-checks live state. Paused/interrupted
long tasks use their existing control path; pending decisions are preserved.
Other continuation decisions rebuild PetWorld in an isolated manager turn, expose
only the exact original reusable Session, and allow at most one launch. Host
validation runs again immediately before launch to reject cancellation or changed
authority. Completed/failed source tasks require a new manager decision rather
than automatic retry. The UI distinguishes scheduled, claimed, notified,
launched, failed and unknown; launch is never task completion. Wakes remain tied
to the desktop lifecycle; headless and cloud execution are deferred.

## Package ownership

| Layer            | Owns                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Core             | profile schema/store, Session binding, profile memory injection, Session message tool/router                                         |
| Desktop main     | profile/team persistence, memory access, Pet state aggregation, host-action execution/receipts, follow-up state, and channel routing |
| Desktop renderer | library/editor, direct Session creation, memory studios, closed same-project Session catalog, and Pet memory UI                      |
| Pet package      | Mimi prompt, projection contract, generic `DelegateWork`, atomic discovery/action tools, and Pet long-task state                     |

The Desktop team schema lives under `packages/desktop/src/shared`, not in Pet.
The Pet runtime accepts closed Workspace and reusable-Session selectors,
bounded `profileParams.runtimeContext` and `profileParams.ledgerContext`
objects, and the host-declared `profileParams.hostActions`. The native Engine
keeps durable lists and source status in the ledger and stores current-turn
receipts in a marked reminder. The external runtime adapter renders both
objects together for Codex or Claude Code. The runtime checks host-action
authority when the tool is called.

## Security and recovery boundaries

- Profile IDs and Session IDs are validated before path use.
- Profile and team writes use owner-only files and atomic replacement.
- Symlinked stores/files fail closed.
- Cross-Session messages require exact same-project roots and a host-authorized
  target catalog.
- Profile deletion remains blocked while a durable Session or team references it.
- Pet cannot attach a profile to delegated work and cannot synthesize a
  digital-human selection through IPC.

## Primary implementation paths

- `packages/core/src/session/session-message.ts`
- `packages/core/src/tool-system/builtin/send-message-to-session.ts`
- `packages/core/src/engine/engine.ts`
- `packages/core/src/protocol/server.ts`
- `packages/desktop/src/main/memory-service.ts`
- `packages/desktop/src/main/pet/pet-state-aggregator.ts`
- `packages/desktop/src/main/pet/external-session-adapter.ts`
- `packages/desktop/src/main/pet/pet-dispatch-service.ts`
- `packages/desktop/src/main/pet/host-action-reply.ts`
- `packages/desktop/src/main/pet/pet-memory-store.ts`
- `packages/desktop/src/renderer/digital-humans/DigitalHumanMemoryDialog.tsx`
- `packages/desktop/src/renderer/app/useRunController.ts`
- `packages/desktop/src/renderer/streamRouting.ts`
- `packages/pet/src/delegate-work.ts`
- `packages/pet/src/host-actions.ts`
