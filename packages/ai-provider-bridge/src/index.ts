/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// ai-provider-bridge - Platform-neutral provider infrastructure

// Provider-domain types (owned by this package)
export { NOTIFICATION_ACTIONS, normalizeProtocol, PROVIDER_IDS } from "./types.js";
export type {
	AiToolWithJsonSchema,
	ApiKeyCredentials,
	AwsCredentials,
	CancellationToken,
	Event,
	GoogleCloudCredentials,
	LegacyProtocol,
	LMStreamPart,
	LocalCredentials,
	Logger,
	ModelInfo,
	NotificationActionId,
	OAuthCredentials,
	PositAiAuthMetadata,
	PositAiModelFetchState,
	Protocol,
	ProviderId,
	ProviderCredentials,
	ResolvedProviderId,
} from "./types.js";

// AWS credential-provider failure classification (pure; no AWS SDK)
export { classifyAwsCredentialFailure } from "./aws-credential-failure.js";

// Core provider infrastructure
export { NON_IDENTITY_MAPPING, ProviderRegistry } from "./providers/ProviderRegistry.js";
export type {
	ClientFactory,
	CredentialCheck,
	ModelDiscoveryResult,
	ModelFetcher,
	NonIdentityClientKind,
	NonIdentityFactoryId,
} from "./providers/ProviderRegistry.js";

// ModelClient interface and shared params type
export type {
	ChatRequestMetadata,
	DeferredToolDefinition,
	ModelClient,
	ModelClientChatParams,
	ToolLedger,
	ToolLedgerChange,
	ToolLedgerDeclaration,
	ToolLedgerDefinition,
} from "./model-clients/ModelClient.js";

// Claude rendering of tool-set changes: where a change may go, and the
// per-transport revision of the request bodies
export { canPlaceToolChanges } from "./model-clients/anthropic-tool-projection.js";
export { renderingRevision } from "./model-clients/rendering-revision.js";
export type { ClaudeTransport } from "./model-clients/rendering-revision.js";

// AI SDK types surfaced through the bridge so consumers can use the public API
// without importing `ai` directly: `ModelMessage` appears in ModelClient.chat's
// `messages`, and `LanguageModelUsage` appears on StepLogData.usage. Other `ai`
// types in the public surface are already re-exported as LMStreamPart and
// AiToolWithJsonSchema.
export type { LanguageModelUsage, ModelMessage } from "ai";

// StepLogger interface
export type { StepLogData, StepLogger } from "./StepLogger.js";

// Raw HTTP request/response logging configuration (opt-in dev feature).
// The fetch wrapper itself is internal because it intentionally supports only
// the response operations used by the AI SDK, not the full fetch contract.
export { configureRawHttpLogging } from "./model-clients/raw-http-logging.js";

// CredentialProvider interface
export type { CredentialProvider, Disposable } from "./CredentialProvider.js";

// Cached model fetcher utility
export {
	createCachedModelFetcher,
	DEFAULT_DISCOVERY_DEADLINE_MS,
} from "./providers/cached-model-fetcher.js";
export type {
	CachedModelFetcherConfig,
	ClearableModelFetcher,
} from "./providers/cached-model-fetcher.js";

// In-flight model-discovery request coalescing (registry-owned)
export { InFlightRequestCoalescer } from "./providers/request-coalescer.js";
export type {
	ModelRequestCoalescer,
	ModelRequestExecutor,
	ModelRequestIdentity,
} from "./providers/request-coalescer.js";

// Positron auth-provider mapping (no vscode dependency — pure data)
export { MAPPED_PROVIDER_IDS, PROVIDER_MAP } from "./provider-map.js";
export type { AuthProviderMapping } from "./provider-map.js";

// Config-key overrides (authProviderId → VS Code `authentication.<key>` section).
// Re-exported from the pure `credential-shaping` shim (originates in
// ai-credentials/types) so consumers can import it from the bridge ROOT without
// the vscode-coupled `ai-provider-bridge/positron` module.
export { CONFIG_KEY_OVERRIDES } from "./credential-shaping.js";

// Model capability inference (tables live in ai-config — ai-lib#9; the
// Gemini Interactions API allowlist is bridge routing logic and stays here)
export {
	getAnthropicModelCapabilities,
	getBedrockMantleModelCapabilities,
	getGeminiModelCapabilities,
	getOpenAIModelCapabilities,
	getPositAiModelCapabilities,
	openaiMaxInputTokens,
} from "ai-config";
export {
	getGeminiInteractionsProfile,
	hasGeminiInteractionsProfile,
} from "./model-capabilities/gemini-interactions.js";
export type { GeminiInteractionsProfile } from "./model-capabilities/gemini-interactions.js";

// Tool result image transformation for Chat Completions API compatibility
export {
	hasImagesInToolResults,
	transformToolResultImagesForCompletions,
} from "./tool-result-images.js";

// Local provider management
export { isLocalProviderId, LOCAL_PROVIDER_IDS, LocalProviderManager } from "./local-providers.js";
export type { LocalProviderId, LocalProviderManagerOptions } from "./local-providers.js";

// Small utilities
export { isThinkingEnabled } from "./utils.js";
export type { ThinkingBlockBinding } from "./utils.js";
export { buildSnowflakeCortexUrl } from "./utils.js";
export { normalizeDatabricksHost } from "./utils.js";
export { isAgreementRequiredBody } from "./utils.js";
export { joinPath } from "./utils.js";

// Provider defaults (single source of truth for gateway URLs)
export { POSIT_AI_DEFAULTS } from "./provider-defaults.js";
