# app/useRunController.launch.test.tsx (changed assertions) → v3 migration

No case was removed from the 18-case `test.each` "run promise settlement preserves the current launch (%s)"; four cases changed what they assert because the renderer no longer writes local terminals.

Summary: MIGRATED 0 · COVERED 14 · MECHANISM REMOVED 0 · DIFFERS 4.

| case | class | new / cited test | note |
|---|---|---|---|
| stream-error, remote-abort, next-reject | DIFFERS | same test, same cases | Old: when the stream already carried this run's error/abort terminal, the later RPC rejection added no toast. Observed: one error toast for the rejection, although the Host turn already ended (the user can see the failure twice: in the chat and as a toast). next-reject: the next launch's failure is a toast, not a local error `turn_end`. |
| current-reject | DIFFERS | same case | Old: a local error `turn_end` with the detail and an elapsed time ≥ the busy span. Observed: toast only; if the worker disconnected before the Host wrote a terminal, the chat shows the turn without a terminal until the Host repairs it. |
| failed-stop | COVERED | same case | Local `turn_end` replaced by a toast with the same text (counted with the toast cases; no other change). |
| feed-goal | COVERED | same case | The Goal question is never cleared locally; after an unsent reply it is still shown. |
| the other 12 cases | COVERED | same cases | Only the transcript plumbing changed. |
