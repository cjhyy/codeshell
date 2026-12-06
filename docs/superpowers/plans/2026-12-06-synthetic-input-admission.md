# TG-6 Synthetic input admission

Keep the original transcript row and physical run ID for each attempt. A synthetic input that passes through the Goal startup check starts pending. Append an admission event naming its input event ID only after the current run passes the check, before starting the model loop. Existing input rows without a pending flag keep their original meaning.

Replay, explicit context selection, and the output journal use the committed input only. An attempt held at startup keeps its lifecycle and terminal result for audit. Its input stays out of cold replay and the next attempt's cache prefix. Each retry keeps its own run ID. Duplicate client IDs still replay their original receipt when available. A restart without an admission event leaves the pending input unconsumed.

Update the real startup control regression to exercise both a Goal edit and pause while the initialization hook waits. Verify the original audit rows and run IDs remain distinct, the replacement uses only one input, and pause leaves no model input or published input frame. Check transcript forks and frozen context ranges carry the same admission rule.
