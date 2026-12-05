# TG-7 Cold Worker Goal control

Keep the existing Goal handlers and their revision checks. The authenticated Desktop Host owns a one-use admission for each paired mobile and native Workbench Goal mutation. It binds the opaque token to the request ID, Session, operation, deadline, and the Worker generation that received it. The Worker claims that admission over its private Host channel before dispatching the existing control handler. A separate opt-in RPC envelope fences older Workers that do not support the claim protocol.

The Host rechecks the caller's authority at claim time. A timeout before claim or revoked caller cannot execute a buffered command. A lost reply after claim is still uncertain and triggers the existing refresh flow. The Worker also checks its deadline after the claim round trip. No command is replayed automatically. Cold disk fallbacks use the same claim before mutation and reads keep their existing path.

Verify expiry with buffered stdin in the real bridge and Core fixture. Verify a later explicit action can resume exactly once. Cover revocation, the boundary after claim, stale CAS, generation changes, and the cold disk clear path with focused regressions.
