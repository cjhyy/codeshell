export { LINK_PROVIDER_MANIFESTS, getLinkProviderManifest, localizeLinkText } from "./catalog.js";
export { resolveLinkFileSelection } from "./file-selection.js";
export { LINK_OPERATION_CONTRACTS, getLinkOperationContract } from "./operations.js";
export {
  LINK_CONNECTION_RECIPES,
  getLinkConnectionRecipe,
  resolveLinkRecipeId,
  linkConnectionMetadata,
} from "./recipes.js";
export {
  LinkOperationError,
  type LinkValueSchema,
  type LinkResourcePolicy,
  type LinkOperationContract,
  type LinkConnectionRecipe,
  type LinkRecipeId,
  type LinkOperationRequest,
  type LinkOperationAuthorization,
} from "./operation-types.js";
export {
  validateLinkOperationValue,
  validateLinkOperationInput,
  snapshotLinkOperationInput,
  assertLinkOperationResult,
  filterLinkOperationResult,
  assertLinkOperationAuthorized,
} from "./operation-validation.js";
export {
  FIGMA_MCP_SERVER_URL,
  FIGMA_MCP_SCOPE,
  FIGMA_MCP_REGISTRATION_CLIENT_NAME,
  FIGMA_MCP_TOOL_IDS,
  FIGMA_MCP_ACTION_IDS,
  isFigmaMcpAction,
  type FigmaMcpActionId,
} from "./figma.js";
export type { LinkFileSelectionInput } from "./file-selection.js";
export type {
  LinkAuthGuide,
  LinkAuthKind,
  LinkConnectionMethodManifest,
  LinkCliSessionAuth,
  LinkExecutionRuntime,
  LinkLocalizedText,
  LinkMethodAvailability,
  LinkPermissionGuide,
  LinkPermissionLevel,
  LinkProviderAccent,
  LinkProviderCategory,
  LinkProviderIcon,
  LinkProviderManifest,
  LinkSecretLocation,
} from "./types.js";

export type {
  LinkProviderView,
  LinkAuthMode,
  LinkAuthorization,
  LinkAuthorizationFailure,
  LinkAuthorizationInput,
  LinkAuthorizationResponse,
  LinkAuthorizationStep,
  LinkCredentialFieldView,
  LinkResourceGroupView,
  LinkConnectionInput,
  LinkErrorCode,
  LinkSnapshot,
  MaskedLinkConnection,
  LinkConnectionState,
  TokenConnectionInput,
} from "./management-types.js";

export {
  FIGMA_RESPONSE_BYTES,
  FIGMA_RESPONSE_TOO_LARGE,
  FIGMA_ACTIONS,
  FIGMA_NEW_ACTIONS,
  UnsupportedFigmaFileTypeError,
  FigmaContentUnavailableError,
  parseFigmaFileInput,
  normalizeNodeId,
  figmaActionParameters,
  figmaActionEndpoint,
  normalizeFigmaActionResult,
} from "./providers/figma-http.js";

export {
  type FigmaMcpTarget,
  figmaMcpTarget,
  figmaMcpParameters,
  assertFigmaMakeResourceUri,
} from "./providers/figma-mcp.js";

export {
  githubStarActionIds,
  githubRepositoryParameters,
  githubSetStarredParameters,
} from "./providers/github-star.js";

export {
  githubCreateIssueParameters,
  githubCreatedIssueObservation,
} from "./providers/github-create-issue.js";

export {
  githubIssueStateActionIds,
  githubIssueStateParameters,
  githubIssueIdentity,
} from "./providers/github-issue-state.js";

export {
  LinkProviderResponseTooLargeError,
  asRecord,
  asArray,
  firstString,
  stringParam,
  assertPathSegment,
  pathSegmentParam,
  pathParam,
  intParam,
  pick,
} from "./providers/parameters.js";
export {
  GITHUB_SOURCE_ACTIONS,
  githubSourceParams,
  githubSourceEndpoint,
  normalizeGithubSourceResult,
  parseSlackPermalink,
  slackSourceParams,
  normalizeSlackSourceResult,
} from "./providers/source-reads.js";
export {
  CLI_LINK_PROVIDERS,
  createCliLinkProviderRuntime,
  type CliLinkProviderId,
  type CliLinkStatus,
  type CliLinkCommandResult,
  type CliLinkRunOptions,
  type CliLinkCommandRunner,
} from "./providers/cli.js";
export {
  isFigmaMcpCredential,
  McpLinkActionError,
  type McpLinkActionRequest,
} from "./providers/figma-mcp-contract.js";
export {
  FEISHU_SHEET_ACTIONS,
  feishuCell,
  feishuReadCell,
  feishuSheetRange,
  feishuSpreadsheetToken,
  feishuWriteRange,
  type FeishuCell,
} from "./feishu-sheets.js";
