/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * ai-config — Pure Entry
 *
 * Platform-agnostic schema, types, validation, and resolution helpers for
 * ~/.posit/ai/providers.json. No filesystem imports — runs in any JS
 * environment (browser, Node, test).
 *
 * The ./node entry (ai-config/node) adds filesystem I/O: load, watch, write.
 */

// --- On-disk config version ------------------------------------------------
/** On-disk config file version. */
export const PROVIDERS_CONFIG_VERSION = 1;

// --- Vocabulary ------------------------------------------------------------
export {
	BUILTIN_PROVIDER_IDS,
	CLIENT_KIND_VALUES,
	CUSTOM_KIND_API_KEY_OPTIONAL_DEFAULT,
	isBuiltinProviderId,
	isSupportedCustomClientKind,
	PROTOCOL_VALUES,
	RESERVED_PROVIDER_KEYS,
	SUPPORTED_CUSTOM_CLIENT_KIND_VALUES,
} from "./vocabulary.js";
export type {
	BuiltinProviderId,
	ClientKind,
	Protocol,
	ReservedProviderKey,
	SupportedCustomClientKind,
} from "./vocabulary.js";

// --- Schema ----------------------------------------------------------------
export {
	azureAuthModeSchema,
	azureConfigSchema,
	customModelSchema,
	customProviderEntrySchema,
	opencodeProductSchema,
	providersConfigFragmentSchema,
	providersConfigSchema,
} from "./schema.js";

// --- Types (inferred + catalog) --------------------------------------------
export {
	mintCustomProviderId,
	MODEL_METADATA_FIELD_NAMES,
	MODEL_ROUTING_FIELD_NAMES,
} from "./types.js";
export type {
	AgentEnginesConfig,
	ApiKeyHelperConfig,
	AzureAuthMode,
	BuiltinProviderBlock,
	CustomModel,
	CustomProviderId,
	CustomProviderEntry,
	DefaultBlock,
	ProvidersConfigFragment,
	ProvidersMapFragment,
	LoggerLike,
	ModelInfoLike,
	ModelOverride,
	ModelsBlock,
	ProvidersConfig,
	ProvidersMap,
	ResolvedAgentEngineFlagSource,
	ResolvedAgentEnginesProvenance,
	ResolvedAuthPolicySource,
	ResolvedConnection,
	ResolvedConnectionFieldSource,
	ResolvedConnectionProvenance,
	ResolvedConnectionValueProvenance,
	ResolvedCustomAuthPolicy,
	OpencodeProductState,
	ResolvedModelInfo,
	ResolvedOpencodeProduct,
	ResolvedProvider,
	ResolvedProviderId,
	InferredModelCapabilities,
	ModelCapabilityFacts,
	CompleteInferredModelCapabilities,
	InferredModelCapabilityResolution,
	ResolvedModelCapabilities,
} from "./types.js";

// --- Model capability inference ---------------------------------------------
export { getAnthropicModelCapabilities } from "./model-capabilities/anthropic-helpers.js";
export {
	BEDROCK_FALLBACK_CONTEXT_LENGTH,
	supportsBedrockConverseTools,
} from "./model-capabilities/bedrock-defaults.js";
export { getBedrockMantleModelCapabilities } from "./model-capabilities/bedrock-mantle-helpers.js";
export { getBedrockRuntimeModelCapabilities } from "./model-capabilities/bedrock-runtime-helpers.js";
export { getConnectBedrockModelCapabilities } from "./model-capabilities/connect-helpers.js";
export type { ConnectBedrockModelCapabilities } from "./model-capabilities/connect-helpers.js";
export { getDeepSeekModelCapabilities } from "./model-capabilities/deepseek-helpers.js";
export { inferDatabricksModelProfile } from "./model-capabilities/databricks-helpers.js";
export type {
	DatabricksExternalModelInput,
	DatabricksFoundationModelInput,
	DatabricksModelProfile,
	DatabricksModelProfileInput,
	DatabricksNativeProtocol,
	DatabricksServedEntityInput,
	DatabricksSurface,
} from "./model-capabilities/databricks-helpers.js";
export { getGeminiGenerateContentProfile } from "./model-capabilities/gemini-generate-content.js";
export type {
	GeminiGenerateContentProfile,
	GeminiGenerateContentThinking,
} from "./model-capabilities/gemini-generate-content.js";
export { getGeminiModelCapabilities } from "./model-capabilities/gemini-helpers.js";
export { findGeminiVariantDonor } from "./model-capabilities/gemini-variant.js";
export type { GeminiVariantDonor } from "./model-capabilities/gemini-variant.js";
export { isGeminiWebSearchEligible } from "./model-capabilities/gemini-api-helpers.js";
export { getGemmaModelCapabilities } from "./model-capabilities/gemma-helpers.js";
export {
	classifyLitellmModel,
	getLitellmModelCapabilities,
} from "./model-capabilities/litellm-helpers.js";
export type {
	LitellmModelClassification,
	LitellmModelClassificationInput,
	LitellmModelFamily,
} from "./model-capabilities/litellm-helpers.js";
export { getOpencodeModelCapabilities } from "./model-capabilities/opencode-helpers.js";
export type { OpencodeModelCapabilities } from "./model-capabilities/opencode-helpers.js";
export {
	inferOpencodeProtocol,
	opencodeProductForBaseUrl,
} from "./model-capabilities/opencode-routing.js";
export {
	getOpenAIModelCapabilities,
	openaiMaxInputTokens,
} from "./model-capabilities/openai-helpers.js";
export {
	classifyPortkeyModel,
	getPortkeyModelCapabilities,
	stripCatalogSlug,
} from "./model-capabilities/portkey-helpers.js";
export type {
	PortkeyModelClassification,
	PortkeyModelClassificationInput,
	PortkeyModelFamily,
} from "./model-capabilities/portkey-helpers.js";
export { getModelApisModelCapabilities } from "./model-capabilities/model-apis-helpers.js";
export { getPositAiModelCapabilities } from "./model-capabilities/positai-helpers.js";
export {
	getSnowflakeCortexModelCapabilities,
	isRecognizedSnowflakeCortexModel,
	SNOWFLAKE_CORTEX_CATALOG,
	snowflakeCortexModelName,
} from "./model-capabilities/snowflake-cortex-helpers.js";
export type { SnowflakeCortexModelCapabilities } from "./model-capabilities/snowflake-cortex-helpers.js";
export { inferLitellmModelProfile, inferModelCapabilities } from "./model-capabilities/infer.js";
export { completeCapabilities } from "./model-capabilities/infer.js";
export type { LitellmModelProfile, LitellmModelProfileInput } from "./model-capabilities/infer.js";

// --- Defaults --------------------------------------------------------------
export {
	BEDROCK_DEFAULTS,
	GOOGLE_VERTEX_DEFAULTS,
	LMSTUDIO_DEFAULTS,
	MS_FOUNDRY_DEFAULT_SCOPE,
	MS_FOUNDRY_DEFAULTS,
	OLLAMA_DEFAULTS,
	OPENCODE_DEFAULTS,
	POSIT_AI_DEFAULTS,
	PROVIDER_CONNECTION_DEFAULTS,
} from "./defaults.js";

// --- Resolution helpers (public) -------------------------------------------
export { resolveModels } from "./resolve-models.js";
export {
	finalizeWebSearchCapability,
	resolveWebSearchServing,
} from "./model-capabilities/web-search.js";
export type { WebSearchServing, WebSearchServingFacts } from "./model-capabilities/web-search.js";
export type { ModelResolutionContext } from "./resolve-models.js";

// --- Bare-host base URL correction ------------------------------------------
export {
	ANTHROPIC_API_VERSION,
	ANTHROPIC_HOST,
	GEMINI_API_VERSION,
	GEMINI_HOST,
	LMSTUDIO_API_VERSION,
	LMSTUDIO_HOST,
	normalizeBaseUrlForProvider,
	normalizeFoundryBaseUrl,
	normalizeOpenRouterBaseUrl,
	OPENCODE_DEFAULT_PRODUCT,
	OPENCODE_GO_BASE_URL,
	OPENCODE_HOST,
	OPENCODE_PRODUCT_BASE_URLS,
	OPENCODE_PRODUCTS,
	OPENCODE_ZEN_BASE_URL,
	OPENAI_API_VERSION,
	OPENAI_HOST,
	OPENROUTER_DEFAULT_BASE_URL,
	PORTKEY_API_VERSION,
	PORTKEY_HOST,
	PORTKEY_HOSTED_BASE_URL,
} from "./base-url.js";
export type { OpencodeProduct } from "./base-url.js";

// --- Connection field provenance ---------------------------------------------
export { isPinnedConnectionFieldSource } from "./connection-field-source.js";

// --- Portkey key type and connection rules ---------------------------------
export {
	checkPortkeyConnection,
	inferredPortkeyKeyType,
	isPortkeyKeyType,
	PORTKEY_KEY_TYPES,
} from "./portkey-connection.js";
export type {
	PortkeyConnectionCheck,
	PortkeyConnectionField,
	PortkeyConnectionInput,
	PortkeyKeyType,
} from "./portkey-connection.js";

// --- Google Vertex location validation -------------------------------------
export { isVertexLocation } from "./vertex-location.js";

// --- Deep resolver seam (owns the precedence stack) ------------------------
export { resolveProviderCatalog, resolveProviderCatalogReport } from "./resolve-catalog.js";
export type {
	ProviderConfigSource,
	ProviderConfigSourceKind,
	ProviderCatalogReport,
	ResolveProviderCatalogOptions,
} from "./resolve-catalog.js";
export { formatConfigIssue } from "./config-issue.js";
export type { ConfigIssue, SourcedConfigIssue } from "./config-issue.js";
export type { ExplainedConfigIssue, ProviderCatalogExplanation } from "./config-trace.js";
export type {
	ProvidersConfigInvalidDetail,
	ProvidersConfigInvalidPhase,
	ProvidersConfigSchemaIssue,
} from "./providers-config-invalid.js";

// --- Tolerant providers.json validation ------------------------------------
export { salvageProvidersConfig } from "./salvage-config.js";

// --- Disposable (returned by LegacySettingsReader.watch) --------------------
export type { Disposable, ProviderConfigSourceReadReport } from "./config-source.js";

// --- Settings-report value helpers ---------------------------------------------
export { isScalarOrScalarList, stripUrlSecrets } from "./providers-config-safe-fields.js";

// --- Enforcement merge -----------------------------------------------------
export { mergeConfigFragments, mergeEnforced } from "./enforce.js";

// --- PROVIDER-SETTINGS-MIGRATION(legacy-positron) BEGIN ----------------------
// The legacy Positron settings map + translator, shared by the loader's
// legacy layers and Positron's one-shot settings migration. The internal
// source builders are NOT exported — the `legacyPositronSettings` and
// `legacyPositronEnforcedSettings` loader options are the only public
// runtime surface.
export {
	LEGACY_CONNECTION_ROWS,
	legacySettingKeys,
	translateLegacyPositronSettings,
} from "./legacy-positron-settings/index.js";
export type {
	LegacyConnectionRow,
	LegacySettingsReader,
	SettingMigration,
	TranslatedLegacySettings,
} from "./legacy-positron-settings/index.js";
// --- PROVIDER-SETTINGS-MIGRATION(legacy-positron) END ------------------------
