/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025-2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Provider-Bridge Types
 *
 * Provider-domain type definitions owned by ai-provider-bridge.
 *
 * DISK FORMAT WARNING: Consuming packages (core, node) persist data derived
 * from these types to disk (conversations, settings, auth store). While only
 * string values (ProviderId, model IDs) currently flow into persisted formats,
 * interface shape changes here could silently alter on-disk formats if a
 * consuming package starts storing a provider-bridge type directly. Before
 * modifying type shapes, consider whether the change could affect serialized
 * data. See StoredProviderCredentials in NodeAuthService.ts for the correct
 * pattern: define the disk format independently, convert at the boundary.
 */

import type * as ai from "ai";
import type { ResolvedProviderId } from "ai-config";

export type { ResolvedProviderId };

// Credential types re-exported from ai-credentials/types (single source of truth)
export type {
	ApiKeyCredentials,
	AwsCredentials,
	AzureEntraCredentials,
	GoogleCloudCredentials,
	LocalCredentials,
	OAuthCredentials,
	ProviderCredentials,
} from "ai-credentials/types";

// ============================================================================
// Provider IDs
// ============================================================================

/**
 * Provider IDs - Single source of truth for all provider identifiers.
 * Used for type-safe configuration and filtering.
 */
export const PROVIDER_IDS = [
	"positai",
	"anthropic",
	"copilot",
	"openai",
	"bedrock",
	"gemini",
	"openrouter",
	"google-vertex",
	"ollama",
	"lmstudio",
	"openai-compatible",
	"snowflake-cortex",
	"ms-foundry",
	"deepseek",
	"databricks",
	"litellm",
	"portkey",
	"posit-connect",
	"opencode",
] as const;

/**
 * Type for provider IDs - derived from PROVIDER_IDS tuple for type safety.
 */
export type ProviderId = (typeof PROVIDER_IDS)[number];

// ============================================================================
// Wire Protocol
// ============================================================================

/**
 * API wire-protocol values. Each selects the message/request format the
 * runtime speaks to a model.
 *
 * - `"anthropic-messages"` — Anthropic Messages API format
 * - `"openai-chat"` — OpenAI Chat Completions API format
 * - `"openai-responses"` — OpenAI Responses API format
 * - `"mlflow-responses"` — Databricks unified MLflow Responses API format
 * - `"bedrock-converse"` — AWS Bedrock Converse API format
 * - `"google-generative"` — Google Generative AI (Gemini) API format
 */
export type Protocol =
	| "anthropic-messages"
	| "openai-chat"
	| "openai-responses"
	| "mlflow-responses"
	| "bedrock-converse"
	| "google-generative";

/**
 * Legacy protocol values. Accepted on `ModelInfo.protocol` for backward
 * compatibility — existing consumer code (Positron model overrides, core
 * tests, TUI inspect bridge, Snowflake static catalog) still produces these.
 *
 * Use {@link normalizeProtocol} to convert to the canonical `Protocol` form
 * at the routing boundary. Consumers should migrate to the new values in
 * Phase 5/6.
 *
 * @deprecated Prefer the richer `Protocol` values instead.
 */
export type LegacyProtocol = "anthropic" | "openai";

/**
 * Normalize a protocol value, mapping legacy bridge values to the canonical
 * `Protocol` enum. Returns `undefined` when `protocol` is `undefined`.
 *
 * Multi-protocol clients should call this on the incoming `params.protocol`
 * (or fallback-inferred value) before routing, so both legacy and new values
 * resolve to the same codepath.
 */
export function normalizeProtocol(protocol: string | undefined): Protocol | undefined {
	if (protocol === undefined) return undefined;
	if (protocol === "anthropic") return "anthropic-messages";
	if (protocol === "openai") return "openai-chat";
	return protocol as Protocol;
}

// ============================================================================
// Model Info
// ============================================================================

/**
 * Discovery evidence stamped on models listed from a LiteLLM gateway's
 * `/v1/model/info` endpoint. Runtime-only; never persisted.
 */
export interface LitellmDiscoveryInfo {
	/** Normalized `/v1` gateway base URL the `/v1/model/info` listing came from. */
	readonly discoveryEndpoint: string;
	/**
	 * True only when every deployment for this alias in `/v1/model/info` uses a
	 * pass-through Claude backend (`anthropic/`, `bedrock/`, or
	 * `bedrock/invoke/`).
	 */
	readonly passthrough: boolean;
}

/** Connect integration template whose gateway routes Anthropic Messages traffic. */
export type ConnectClaudeTemplate = "anthropic" | "aws";

/**
 * Discovery-time routing facts stamped by the Posit Connect provider on
 * discovered Anthropic Messages gateway models. Hosts and core pass this to
 * `resolveConnectGatewayRouting` rather than parsing gateway URLs themselves.
 * Runtime-only; never persisted.
 */
export interface ConnectGatewayDiscovery {
	/** Normalized gateway base URL stamped at discovery (no trailing slash). */
	readonly gatewayBaseUrl: string;
	/** The Connect integration template (`"anthropic"` or `"aws"`). */
	readonly template: ConnectClaudeTemplate;
	/** The transport's rendering revision for the discovered wire model ID. */
	readonly renderingRevision: string;
}

/**
 * Information about a language model
 */
export interface ModelInfo {
	/**
	 * Provider-specific model ID
	 * This is the string sent to the provider's API, except where a provider's
	 * client translates it (Databricks sends `databricks-<model>` to the Unity AI
	 * Gateway as `system.ai.<model>`), so always chat through the client.
	 *
	 * Examples:
	 *   - Anthropic: "claude-sonnet-4.5-20250929"
	 *   - OpenRouter: "anthropic/claude-sonnet-4.5"
	 *   - Ollama: "llama3:70b"
	 *
	 * Used for: API calls, preferences, everything
	 */
	id: string;

	/** Model name for display (without provider prefix) */
	name: string;

	/**
	 * The model's own name, when `name` adds a label to it (the Connect
	 * integration, as in "GPT-5.6 Luna (Bedrock (Entra))"). Lets a client match
	 * the model against a list of known names. Absent when `name` is already bare.
	 */
	baseName?: string;

	/** Which provider offers this model */
	providerId: ResolvedProviderId;

	/** Who created the model (may differ from provider) */
	vendor: string;

	/**
	 * Optional model-line metadata, used to group exact IDs into a stable family.
	 *
	 * Examples:
	 *   - vendor: "openai", family: "gpt-5.4"
	 *   - vendor: "anthropic", family: "claude-4.6"
	 *   - vendor: "google", family: "gemini-2.5"
	 *
	 * Unlike `vendor`, which identifies who made the model, `family` identifies
	 * which model line/version bucket it belongs to. This may come from upstream
	 * model metadata when available or be inferred locally from the model ID.
	 */
	family?: string;

	maxInputTokens?: number;
	maxOutputTokens?: number;
	/** Provider facts before generic operational defaults are filled in. */
	capabilityFacts?: {
		maxContextLength?: number;
		maxInputTokens?: number;
		maxOutputTokens?: number;
	};

	/**
	 * API protocol used to communicate with this model, for this specific provider.
	 * For providers that support multiple protocols, like Posit AI Pass or Bedrock.
	 *
	 * Canonical values (prefer these):
	 * - `"anthropic-messages"` — Anthropic Messages API format
	 * - `"openai-chat"` — OpenAI Chat Completions API format
	 * - `"openai-responses"` — OpenAI Responses API format
	 * - `"mlflow-responses"` — Databricks gateway's unified MLflow Responses API format
	 * - `"bedrock-converse"` — AWS Bedrock Converse API format
	 * - `"google-generative"` — Google Generative AI (Gemini) API format
	 *
	 * Legacy values (deprecated, accepted for backward compatibility):
	 * - `"anthropic"` — equivalent to `"anthropic-messages"`
	 * - `"openai"` — equivalent to `"openai-chat"`
	 *
	 * Use {@link normalizeProtocol} to convert to canonical form at the
	 * routing boundary. If not specified, the provider determines the protocol.
	 */
	protocol?: Protocol | LegacyProtocol;

	/**
	 * Provider-discovered default endpoint for this model.
	 *
	 * Providers whose models live on different endpoints can supply this value
	 * during discovery. It is not a user override: `providers.json` model
	 * overrides and protocol endpoints take precedence during routing.
	 */
	baseUrl?: string;

	// Capability fields (all optional for backward compatibility)
	supportsTools: boolean;
	supportsImages: boolean; // Images in user messages
	supportsToolResultImages: boolean; // Images in tool call results
	/**
	 * MIME types this model accepts as native content parts (ImagePart, FilePart).
	 * `undefined` means no native file support. Text-file injection is always available.
	 */
	supportedInputMediaTypes?: string[];
	/** Whether Posit Assistant may expose and invoke provider-native web search
	 * for this model. */
	supportsWebSearch: boolean;
	thinkingEffortLevels?: string[];
	/** Whether the model requires vLLM-style `chat_template_kwargs` to enable thinking. */
	requiresChatTemplateKwargs?: boolean;
	maxContextLength: number;

	/**
	 * LiteLLM discovery evidence stamped by the LiteLLM model fetcher.
	 * Absent on configured models and models from other providers.
	 */
	litellmDiscovery?: LitellmDiscoveryInfo;

	/**
	 * Posit Connect gateway routing facts stamped at discovery on Anthropic
	 * Messages models. Absent on unstamped/configured models, non-Anthropic-Messages
	 * Connect routes (Bedrock Converse, Mantle), and other providers.
	 */
	connectGateway?: ConnectGatewayDiscovery;
}

// ============================================================================
// AI SDK Types
// ============================================================================

/**
 * AI SDK tool with inputSchema that has a jsonSchema property
 *
 * A regular ai.Tool has inputSchema:FlexibleSchema, but FlexibleSchema does not necessarily have a
 * jsonSchema property. All the tools we use do have a jsonSchema property, and that makes some
 * things simpler down the road.
 */
export type AiToolWithJsonSchema = ai.Tool & {
	inputSchema: ai.Schema;
};

/**
 * Stream parts returned by language model requests
 *
 * Just use the AI SDK type directly. Note that not all platforms (ahem, vscode/positron) emit
 * all the types of stream parts that the AI SDK defines.
 */
export type LMStreamPart = ai.TextStreamPart<Record<string, ai.Tool>>;

// ============================================================================
// Cancellation
// ============================================================================

/**
 * Represents a callback function that handles events.
 */
export type Event<T> = (listener: (e: T) => void) => { dispose(): void };

export interface CancellationToken {
	/**
	 * Is `true` when the token has been cancelled, `false` otherwise.
	 */
	readonly isCancellationRequested: boolean;

	/**
	 * An event which fires upon cancellation.
	 */
	onCancellationRequested: Event<unknown>;
}

// ============================================================================
// Posit AI Pass Auth Metadata
// ============================================================================

export type PositAiModelFetchState = "ok" | "agreement_pending" | "error";

export interface PositAiAuthMetadata extends Record<string, unknown> {
	accountUrl?: string;
	modelFetchState?: PositAiModelFetchState;
	modelFetchStatusCode?: number;
	/**
	 * Email of the signed-in account, set only with `agreement_pending` and
	 * only when the lookup succeeded. Runtime auth-status data, never persisted.
	 */
	accountEmail?: string;
}

// ============================================================================
// Notification Actions
// ============================================================================

export const NOTIFICATION_ACTIONS = {
	/**
	 * Refresh available models - typically triggered when auth errors are cleared
	 * Handler should refetch the availableModels query
	 */
	REFRESH_MODELS: "refresh-models",

	/**
	 * Manage Posit AI Pass account - typically triggered when token balance is low or depleted
	 * Handler should open the Posit AI Pass account management page
	 */
	POSIT_AI_MANAGE_ACCOUNT: "posit-ai-manage-account",

	/**
	 * Complete Posit AI Pass account setup - triggered when user has authenticated but
	 * hasn't signed the user agreement (403 from gateway)
	 * Handler should open the Posit AI Pass setup page
	 */
	POSIT_AI_COMPLETE_SETUP: "posit-ai-complete-setup",

	/**
	 * Reconnect a provider whose credentials expired - triggered instead of
	 * REFRESH_MODELS on hosts with a graphical configuration overlay.
	 * Handler should open the configuration overlay and start an in-app
	 * credential refresh for the notification's providerId.
	 */
	RECONNECT_PROVIDER: "reconnect-provider",
} as const;

/**
 * Type-safe union of all valid notification action IDs
 * Use this type to ensure action IDs are from the valid set
 */
export type NotificationActionId = (typeof NOTIFICATION_ACTIONS)[keyof typeof NOTIFICATION_ACTIONS];

// ============================================================================
// Logger
// ============================================================================

// Re-exported from ai-credentials/types (single source of truth)
export type { Logger } from "ai-credentials/types";
