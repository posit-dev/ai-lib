/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Provider entry point
 *
 * Re-exports all provider registration functions and client implementations.
 */

// Provider registration functions
export {
	registerAnthropicProvider,
	registerCustomAnthropicProvider,
} from "./providers/anthropic-provider.js";
export {
	fetchConnectIntegrations,
	registerConnectProvider,
	resolveConnectGatewayRouting,
	shapeConnectIntegrations,
} from "./providers/connect-provider.js";
export type {
	ConnectAwsCredentialResult,
	ConnectDiscoveryResult,
	ConnectIntegration,
	ConnectProviderCallbacks,
} from "./providers/connect-provider.js";
export type {
	ConnectClaudeTemplate,
	ConnectGatewayDiscovery,
	LitellmDiscoveryInfo,
} from "./types.js";
export { registerDatabricksProvider } from "./providers/databricks-provider.js";
export {
	registerCustomDeepSeekProvider,
	registerDeepSeekProvider,
} from "./providers/deepseek-provider.js";
export {
	checkAwsSignIn,
	registerBedrockProvider,
	registerCustomBedrockProvider,
} from "./providers/bedrock-provider.js";
export type {
	AwsSignInCheck,
	BedrockProviderCallbacks,
	BedrockProviderStatusUpdate,
} from "./providers/bedrock-provider.js";
export {
	registerCustomFoundryProvider,
	registerFoundryProvider,
} from "./providers/foundry-provider.js";
export {
	registerCustomGeminiProvider,
	registerGeminiProvider,
} from "./providers/gemini-provider.js";
export {
	checkGoogleVertexSignIn,
	registerCustomGoogleVertexProvider,
	registerGoogleVertexProvider,
} from "./providers/google-vertex-provider.js";
export {
	resolveGoogleVertexAccessToken,
	resolveGoogleVertexCredentialSource,
} from "./google-vertex-credentials.js";
export type { GoogleVertexCredentialSource } from "./google-vertex-credentials.js";
export type {
	GoogleVertexProviderCallbacks,
	GoogleVertexProviderStatusUpdate,
	GoogleVertexSignInCheck,
} from "./providers/google-vertex-provider.js";
export {
	litellmV1BaseUrl,
	registerCustomLitellmProvider,
	registerLitellmProvider,
} from "./providers/litellm-provider.js";
export {
	registerCustomLMStudioProvider,
	registerLMStudioProvider,
} from "./providers/lmstudio-provider.js";
export {
	registerCustomOllamaProvider,
	registerOllamaProvider,
} from "./providers/ollama-provider.js";
export { registerOpencodeProvider } from "./providers/opencode-provider.js";
export {
	registerCustomOpenAICompatibleProvider,
	registerOpenAICompatibleProvider,
} from "./providers/openai-compatible-provider.js";
export {
	registerCustomOpenAIProvider,
	registerOpenAIProvider,
} from "./providers/openai-provider.js";
export {
	registerCustomOpenRouterProvider,
	registerOpenRouterProvider,
} from "./providers/openrouter-provider.js";
export {
	registerCustomPortkeyProvider,
	registerPortkeyProvider,
	resolvePortkeyConnection,
} from "./providers/portkey-provider.js";
export type { PortkeyConnection } from "./providers/portkey-provider.js";
export { registerPositAiProvider } from "./providers/positai-provider.js";
export {
	registerCustomSnowflakeProvider,
	registerSnowflakeCortexProvider,
} from "./providers/snowflake-cortex-provider.js";
export type { SnowflakeProviderCallbacks } from "./providers/snowflake-cortex-provider.js";

// Provider registration orchestrator
export { registerAllProviders } from "./register-all-providers.js";
export type { ProviderRegistrationConfig } from "./register-all-providers.js";

// AWS credential provider
export { createAwsCredentialProvider, hasManualAwsKeys } from "./aws-credentials.js";
export type { AwsCredentialSource, ResolvedAwsCredentials } from "./aws-credentials.js";

// Bedrock SSO utilities
export { isAwsSsoProfileConfigured, parseAwsConfig } from "./providers/bedrock-sso.js";

// Bedrock transport policy (FIPS/Mantle availability) and runtime endpoint
// resolution, shared by discovery, inference, and host preparation
export {
	resolveBedrockRuntimeBaseUrl,
	resolveBedrockTransport,
} from "./providers/bedrock-transport.js";
export type {
	BedrockTransport,
	ResolveBedrockTransportOptions,
} from "./providers/bedrock-transport.js";

// Google Vertex display-name and model-classification helpers
export {
	claudeDisplayName,
	geminiDisplayName,
	stripResourcePrefix,
} from "./providers/google-vertex-provider.js";

// Ollama thinking-level helpers
export { getOllamaThinkingLevels } from "./providers/ollama-provider.js";

// OpenAI model-name mapping
export { getOpenAIModelName } from "./providers/openai-model-names.js";

// Provider endpoint testing
export {
	testLMStudioProvider,
	testLocalProvider,
	testOllamaProvider,
	testOpenAICompatibleProvider,
} from "./providers/provider-test.js";

// Client implementations
export { AnthropicClient } from "./model-clients/AnthropicClient.js";
export type { AnthropicClientAuth } from "./model-clients/AnthropicClient.js";
export { DeepSeekClient } from "./model-clients/DeepSeekClient.js";
export { BedrockClient, bedrockProtocol, isAnthropicModel } from "./model-clients/BedrockClient.js";
export type { BedrockClientConfig } from "./model-clients/BedrockClient.js";
export { GeminiClient } from "./model-clients/GeminiClient.js";
export {
	buildInteractionsOptions,
	extractPreviousInteractionId,
	filterUnsignedReasoning,
} from "./model-clients/GeminiClient.js";
export { GeminiGenerateContentClient } from "./model-clients/GeminiGenerateContentClient.js";
export type { GeminiGenerateContentAuth } from "./model-clients/GeminiGenerateContentClient.js";
export {
	getEffectiveLocation,
	GoogleVertexClient,
	isVertexAnthropicModel,
} from "./model-clients/GoogleVertexClient.js";
export type { GoogleVertexClientConfig } from "./model-clients/GoogleVertexClient.js";
export { LMStudioClient } from "./model-clients/LMStudioClient.js";
export { OllamaClient, ollamaThinkParam } from "./model-clients/OllamaClient.js";
export { OpenAIClient } from "./model-clients/OpenAIClient.js";
export type { OpenAIApiMode, OpenAIClientConfig } from "./model-clients/OpenAIClient.js";
export { OpenRouterClient } from "./model-clients/OpenRouterClient.js";
export { PositAiClient, positAiProtocol } from "./model-clients/PositAiClient.js";
export { SnowflakeClient, type SnowflakeAuthScheme } from "./model-clients/SnowflakeClient.js";
export { isClaudeModel } from "./utils.js";

// AI SDK helpers
export * from "./model-clients/ai-sdk-helpers.js";

// OpenAI-compatible fetch wrapper
export { createOpenAICompatibleFetch } from "./model-clients/openai-compat-fetch.js";
