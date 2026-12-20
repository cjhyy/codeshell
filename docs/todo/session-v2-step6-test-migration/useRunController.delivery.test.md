# app/useRunController.delivery.test.tsx (removed cases and changed assertions) → v3 migration

The main chat no longer has a local transcript, so `reconcileRunDelivery` lost `previousRunIds`, `streamedTerminal()` and the `system_notice` it wrote into the conversation. Removed: 1 test and 1 parametrized case; the other tests kept their scenario with changed assertions (system notice → toast only, no local `turn_end`).
New: `packages/desktop/src/renderer/messages/session/migrated/useRunController.delivery.items.test.tsx` (D, 2 tests).

Summary: MIGRATED 0 · COVERED 1 · MECHANISM REMOVED 0 · DIFFERS 9.

| old test / assertion | class | new / cited test | note |
|---|---|---|---|
| the terminal already streamed for this turn settles an unknown outcome without a read | DIFFERS | kept "an unknown outcome is released when the session shows this turn already ended" | Old: the terminal seen on the stream settled the check with no read, no notice, no toast. Observed: there is no stream terminal to consult; every unknown outcome reads the session once ("checking" toast), then releases. |
| without proof for this turn the outcome stays unknown (a run id from before this send) | DIFFERS | D: DIFFERS: a run id from before this send now counts as this send's finished turn | Old: "unknown" + error toast. Observed: `runDeliveryEvidence` returns "finished" (no toast). |
| without proof … (another turn is now running / this turn started but the session is idle) | COVERED | kept test (2 cases) and D: only events carrying this send's identity count | Assertion changed: no conversation notice, no user-bubble check; error toast kept. |
| a command that was never sent is reported as unsent, without a check or a resend | DIFFERS | kept test | Old: a `system_notice` in the conversation + toast, user bubble kept. Observed: toast only; the conversation (and the unsent input) is the shared client's (useRunController.launch "unsent" path). |
| an unknown outcome keeps the run when the session shows this very turn running | DIFFERS | kept test | Old: notice "running" in the conversation. Observed: no notice; the Host turn shows running. |
| an unknown outcome is released when the session shows this turn already ended | DIFFERS | kept test | Old: notice "finished". Observed: none. |
| a check that cannot read stops after its bounded attempts and says unknown | DIFFERS | kept test | Old: notice + toast. Observed: toast only. |
| a read that never answers is abandoned at the deadline | DIFFERS | kept test | Same. |
| a check answered after the next turn began changes nothing | DIFFERS | kept test | Assertion now on error toasts instead of notices; behaviour unchanged except notices no longer exist. |
| ordinary command errors keep their error terminal | DIFFERS | renamed "ordinary command errors are reported without a delivery check" | Old: a local error `turn_end` with the detail + toast. Observed: toast only; the chat shows whatever terminal the Host wrote. |
