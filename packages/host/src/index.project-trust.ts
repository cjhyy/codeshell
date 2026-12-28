/** The user's decisions about projects, shared by the desktop app and the terminal. */
export {
  __setTrustFileForTest,
  getPersistedTrustSync,
  getTrust,
  getTrustCachedSync,
  holdProjectTrust,
  readProjectTrustSnapshot,
  readTrustSync,
  setTrust,
  warmTrustCache,
  type TrustLevel,
} from "./services/trust-store.js";
export {
  projectFolderTrusted,
  readProjectTrust,
  registerProjectSettingsTrust,
  trustProjectForThisProcess,
  type ProjectTrust,
} from "./services/project-settings-trust.js";
export { linkedWorktree, type LinkedWorktree } from "./services/linked-worktree.js";
