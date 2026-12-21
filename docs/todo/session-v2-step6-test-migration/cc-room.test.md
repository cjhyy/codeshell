# CLI room view on v3: changed tests → mapping

The CLI-room batch moved `renderer/cc-room/CCConversationView.tsx` to the shared Session client: a room is the
Session `room-<roomId>` (step 8 writes the room agent's stream events and the transcript follower's CLI records
into its journal), read through `client.watch` in `app/useWatchedSession.ts` (generalized from
`useQuickChatFeed`, which now uses it too) while the tab is active, rendered by SessionMessages, and released with
`client.close` unless it is the main chat's selected Session. The renderer keeps only drafts, dropped paths,
pending approval cards and settings. Removed: the `chatReducer` fold over `ccHistoryToEvents` / `roomMsgToEvent`,
the `onRoomMessage` live fold, `roomHistoryPage` catch-up, the seq-gap / recovery / resume handling, and the
custom `MessageRow`, tool card and subagent detail page. Bound rooms still call `subscribeTranscript` while active,
only to start the follower and restore `snapshot.approvals`; `snapshot.messages` is not rendered. Running state
(settings lock) follows the watched Session's last turn.

New test: `packages/desktop/src/renderer/messages/session/migrated/ccRoomFeed.items.test.tsx`
(real CCConversationView, desktop Session connection, SessionMessages; only the Host transport from
`test-utils/v3Host.fixture.tsx` via `test-utils/desktopSessions.fixture.ts` and the `ccRoom` bridge are stand-ins).

Summary: MIGRATED 6 · COVERED 0 · MECHANISM REMOVED 6 · DIFFERS 5.

| old test / assertion | class | new / cited test | note |
|---|---|---|---|
| CCConversationView.test "opens an asynchronous recent snapshot at the end and follows only while reading latest": follows appends, pauses after scrolling earlier, the jump button returns, one subscription | MIGRATED | CCConversationView.test "follows appended room turns only while reading latest; the jump button returns" | Appends are room Session turns pushed by the Host; the scroller is SessionMessages' feed (`data-session-feed`), jump label `sessionItems.bottom`. |
| same test: the asynchronously arriving snapshot opens at the end (scrollTop 1500 right after it resolves) | DIFFERS | — | The feed mounts only after the watch returns the history, so there is no pre-existing scroller to measure in MiniDOM; positioning on mount is SessionMessages' own `useStickToBottom` (jumpKey) behaviour. |
| CCConversationView.test "a repeated progress click jumps without reloading and reopening follows the latest" | MIGRATED | CCConversationView.test "a repeated progress click jumps without re-reading and reopening shows the latest" | `latestRequest` is SessionMessages' `sendEpoch`; also asserts no extra `sessions/open`. The reopened text is a turn the Host appended while the tab was hidden. |
| CCConversationView.test "a real normalized history Agent tool opens its captured request without native-store fallback" | DIFFERS | ccRoomFeed.items "a room tool and a child agent render through SessionMessages" | No separate subagent page and no "内部对话尚未收录" notice (i18n key `msg.agent.externalTraceUnavailable` deleted): a child agent is a `subAgent` item disclosed in place. The view reads only the room Session through the client, never `getSessionTranscript` / `listDiskSessions`. |
| CCConversationView.test "real room tool events create an entry and its open detail receives the matching result" | MIGRATED | ccRoomFeed.items "a room tool and a child agent render through SessionMessages", "live turns appended to the room Session render and running follows the last turn" | Tool results and child text are journal items; the parent reply stays top-level, the child text stays on its card. |
| CCConversationView.test "room status renders once after the reply across snapshot, live replay and resume" | DIFFERS | — | Room `status` / `error` messages and `roomActivity` notices are not written into the room journal (room-journal.ts journals stream events only), so the view no longer shows them. Open gap, reported to the user. |
| CCConversationView.test "a resumed transcript reads persisted messages even when no live event arrived" | MECHANISM REMOVED | session-client `src/recovery.test.ts` | Reconnect catch-up is the Session client's (`sessions/changes` from its watermark); the view no longer listens to `onTranscriptResumed`. |
| CCConversationView.test "typing in the composer does not re-measure the history scroll" | MIGRATED | CCConversationView.test same name | Measures SessionMessages' feed; its scroll trigger is the Session state, not the composer render. |
| CCConversationView.test "re-entering a plain room replaces its full history instead of duplicating messages" | MIGRATED | ccRoomFeed.items "unmounting or hiding the room releases its watch but never the main chat's Session" | Hiding and showing the tab again renders the answer exactly once. |
| CCConversationView.test "a failed subscription exposes retry…": retry button "重新读取" recovers the history | MIGRATED | ccRoomFeed.items "a rejected watch blocks sending and its retry reads the room Session again" | Retry re-runs `client.watch`; send and settings stay blocked while it fails ("恢复会话记录后可调整。"). Failures after the watch use SessionMessages' own retry. |
| same test: a `subscribeTranscript` rejection is shown as the history error | DIFFERS | — | The follower subscription no longer carries history; its failure is ignored by the view (the journal is the history). Whether/when the follower should run is an open question reported to the user. |
| same test: a live room message is not rendered over the failed boundary; "disk unavailable" not shown | MECHANISM REMOVED | — | No renderer live fold or disk read. |
| CCConversationView.test "a late missing live message resumes a gap left after a frozen recovery finishes" | MECHANISM REMOVED | — | No seq ordering or gap handling in the renderer; ordering is the journal's. |
| CCConversationView.test "leaving a view during a page response stops continuation requests" | MECHANISM REMOVED | ccRoomFeed.items "unmounting or hiding the room releases its watch…" | `roomHistoryPage` is no longer read by the desktop view; hiding releases the Session watch. |
| CCConversationView.test "a transcript recovery barrier cancels an in-flight frozen page commit" | MECHANISM REMOVED | — | No frozen page commits; the view no longer listens to `onTranscriptRecovery`, so its message is not displayed in the room view. |
| CCConversationView.test (top level) "the room row shows an admission outcome and a separate expandable diagnostic" (`MessageRow` `system_error`) | DIFFERS | room-journal.test "an input the provider never took leaves no turn in the journal"; CCConversationView.test "keeps the draft when RoomManager rejects a send" | `MessageRow` is deleted. A refused input leaves no journal turn; the send toast and kept draft remain. The "CLI 诊断" detail is no longer shown in the room. |
| SubagentSessionDetail.test "CC subagent pills are keyboard-accessible buttons carrying the selected agent" | MECHANISM REMOVED | ccRoomFeed.items "a room tool and a child agent render through SessionMessages"; migrated/types.items sub-agent tests | `MessageRow` / `CcSubagentButton` are deleted; child agents use SessionMessages' disclosure buttons. |

Setup-only changes (no case removed, assertions unchanged): CCConversationView.test transcript ownership (4 tests) and
composer/approval tests (7 tests, `describe` renamed from "asynchronous recovery" to "composer and approvals") now run
on the desktop Session connection with room Sessions on the Host stand-in, because sending waits for the room
Session to be read; the unused `roomHistory` / `roomHistoryPage` / `readHistory` / `onRoomMessage` stubs are gone. The
IME test also asserts that a plain Enter then sends. New: "sending waits until the room Session is read".
`CCConversationView.settings.browser.fixture.mjs`: `holdHistory` now holds the Host's v3 reads of the room Session
instead of `subscribeTranscript`; same 27 checks. `CCRoomView.test.tsx` and `DriveAgentTaskView.test.tsx` stub the
view and are unchanged.
