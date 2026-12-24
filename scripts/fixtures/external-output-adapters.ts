// Native fixture bundles the real Main adapters; public compiled packages stay external.
export { ExternalRuntimeService } from "../../packages/desktop/src/main/external-runtime-service.js";
export { ExternalRuntimeMirror } from "../../packages/coding/src/external-runtimes/host/external-runtime-control.js";
export { SessionSnapshotStore } from "../../packages/desktop/src/main/SessionSnapshotStore.js";
export { publishOwnedExternalStream } from "../../packages/desktop/src/main/owned-external-stream.js";
export { createTaskInboxSources } from "../../packages/desktop/src/main/task-inbox/task-inbox-sources.js";
export { ExternalRuntimeSessionRecorder } from "../../packages/coding/src/external-runtimes/host/external-runtime-state.js";
