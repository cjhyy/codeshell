import type { WorkspaceVersionRequest, WorkspaceVersionResult } from "./workspace-runtime-version.js";
import type { RendererConfigurationTarget } from "./renderer-configuration.js";
import type { WorkbenchRoomReads } from "./workbench-rooms.js";
import type { MarketplaceReads } from "./plugin-library.js";
import type { ProfileLibraryReads } from "./profile-library.js";
import type { ActivityReads } from "./activity-history-contracts.js";
import type { WindowCcRoomReads } from "./cc-room-reads.js";
import type { MemoryReads } from "./memory-contracts.js";
import type { WorkspaceReadContracts } from "./workspace-read-contracts.js";
import type { ConfigurationReadContracts } from "./configuration-read-contracts.js";
import type { ApprovalLogReads } from "./approval-log.js";

/** The workbench port advertises each supported read separately. Add a fixed
 * business method here and register its parser/implementation in the Host. */
export interface DesktopBusinessReads
  extends
    WorkbenchRoomReads,
    MarketplaceReads,
    ProfileLibraryReads,
    ActivityReads,
    WindowCcRoomReads,
    MemoryReads,
    ConfigurationReadContracts,
    WorkspaceReadContracts,
    ApprovalLogReads {
  "external/workspaceVersion": { params: WorkspaceVersionRequest; result: WorkspaceVersionResult };
  "external/available": {
    params: Record<string, never>;
    result: import("./shell-business-contracts.js").ShellBusinessOperations["external-runtime/available"]["result"];
  };
  "external/models": {
    params: {
      refresh?: boolean;
      modelKey?: string;
      target?: RendererConfigurationTarget;
      presentationOnly?: boolean;
    };
    result: import("./shell-business-contracts.js").ShellBusinessOperations["external-runtime/models"]["result"];
  };
  "mimi/projection": {params:Record<string,never>;result:import("../preload/pet-api.js").PetProjectionSnapshot};
  "mimi/longTasks": {params:Record<string,never>;result:import("@cjhyy/code-shell-pet").PetLongTaskSnapshot};
  "mimi/workInbox": {params: Record<string, never>;result: ReturnType<import("./mimi-records.js").MimiRecords["inboxSnapshot"]>};
  "mimi/recentSessions": {
    params: { sinceDays: import("./mimi-recent-sessions.js").MimiRecentRange };
    result: import("./mimi-recent-sessions.js").MimiRecentSessionsSnapshot;
  };
  "mimi/segmentMessages": { params:{start:number;end:number};result: import("../preload/pet-api.js").PetSegmentMessage[] };
  "mimi/workMemory": {
    params: Record<string, never>;
    result: ReturnType<typeof import("./mimi-work-memory.js").mimiWorkView>;
  };
  "mimi/memories": {
    params: Record<string, never>;
    result: import("../main/pet/pet-memory-store.js").PetMemoryEntry[];
  };
  "mimi/journal": {
    params: Record<string, never>;
    result: import("../main/pet/pet-journal-store.js").PetJournalEntry[];
  };
  "sessions/history": { params: Record<string,never>; result: import("@cjhyy/code-shell-server/storage").DesktopSessionSummary[] };
  "catalog/load": {
    params: Record<string, never>;
    result: import("./session-catalog.js").SessionCatalogSnapshot;
  };
  "models/catalog": {
    params: Record<string, never>;
    result: ReturnType<typeof import("@cjhyy/code-shell-core/internal").getMergedCatalog>;
  };
  "models/catalogOrigins": {
    params: Record<string, never>;
    result: ReturnType<typeof import("@cjhyy/code-shell-core/internal").catalogEntryOrigins>;
  };
}
