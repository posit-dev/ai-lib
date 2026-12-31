/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Amazon Bedrock API Client
 *
 * Implements ModelClient interface for Amazon Bedrock models
 * Supports both AWS credential provider chain (SSO, profiles, env vars, IAM roles)
 * and manual AWS Access Keys
 */

import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createBedrockAnthropic } from "@ai-sdk/amazon-bedrock/anthropic";
import { createBedrockMantle } from "@ai-sdk/amazon-bedrock/mantle";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { streamText } from "ai";

import { createAwsCredentialProvider, hasManualAwsKeys } from "../aws-credentials.js";
import { safeSdkCustomHeaders } from "../custom-headers.js";
import {
	resolveBedrockTransport,
	resolveConfiguredBedrockEndpoints,
	selectBedrockRuntimeBaseUrl,
	type BedrockTransport,
} from "../providers/bedrock-transport.js";
import { sanitizeToolCallIdsForAnthropic } from "../tool-call-ids.js";
import {
	hasImagesInToolResults,
	transformToolResultImagesForCompletions,
} from "../tool-result-images.js";
import type { LMStreamPart, Logger, Protocol } from "../types.js";
import { normalizeProtocol } from "../types.js";
import {
	anthropicRequestOptions,
	isThinkingEnabled,
	rejectsEagerInputStreaming,
} from "../utils.js";
import {
	convertAiSdkStreamToPlatform,
	createAbortControllerFromToken,
	stepLoggingOptions,
} from "./ai-sdk-helpers.js";
import { projectAnthropicTools } from "./anthropic-tool-projection.js";
import { withPrefixMismatchBehavior } from "./bedrock-block-binding-fetch.js";
import type { ModelClient, ModelClientChatParams } from "./ModelClient.js";
import { prepareExplicitOpenAIRequest } from "./openai-prompt-caching.js";
import { mergeOpenAIWebSearchTool, withStrictTools } from "./provider-tools.js";
import { withRawHttpLogging } from "./raw-http-logging.js";

const EXPLICIT_PROMPT_CACHE_OPTIONS: { mode: "explicit"; ttl: "30m" } = {
	mode: "explicit",
	ttl: "30m",
};

/**
 * Check if a Bedrock model ID refers to an Anthropic model.
 * Matches standard IDs (`anthropic.claude-*`, `us.anthropic.claude-*`)
 * and ARN-style IDs (`arn:aws:bedrock:…/anthropic.claude-*`).
 */
export function isAnthropicModel(modelId: string): boolean {
	return /(?:^|[./])anthropic\./.test(modelId);
}

/** Mantle (OpenAI models on Bedrock) protocols, which never use the Runtime endpoint. */
function isMantleProtocol(
	protocol: Protocol | undefined,
): protocol is "openai-chat" | "openai-responses" {
	return protocol === "openai-chat" || protocol === "openai-responses";
}

type BedrockRoute = Extract<
	Protocol,
	"anthropic-messages" | "bedrock-converse" | "openai-chat" | "openai-responses"
>;

/**
 * The wire route a Bedrock request takes: the explicit protocol when set,
 * otherwise Anthropic Messages for Claude ids and Converse for everything
 * else. Throws for a protocol Bedrock can't send. The client resolves it once
 * per request, so model creation and request preparation cannot pick
 * different routes; hosts that describe a route before sending it use it to
 * name the same protocol.
 */
export function bedrockProtocol(protocol: string | undefined, modelId: string): BedrockRoute {
	const normalized =
		(protocol && normalizeProtocol(protocol)) ||
		(isAnthropicModel(modelId) ? "anthropic-messages" : "bedrock-converse");
	switch (normalized) {
		case "anthropic-messages":
		case "bedrock-converse":
		case "openai-chat":
		case "openai-responses":
			return normalized;
		default:
			throw new Error(`Unsupported protocol for Bedrock: ${normalized}`);
	}
}

export interface BedrockClientConfig {
	region: string;
	profile?: string;
	accessKeyId?: string;
	secretAccessKey?: string;
	sessionToken?: string;
	/** Extra request headers (e.g. for a header-gated proxy in front of a gateway). */
	customHeaders?: Record<string, string>;
	/**
	 * Allow an explicit `baseUrl` (see {@link ModelClientChatParams.baseUrl}) to
	 * override the resolved FIPS runtime endpoint. Defaults to false: an
	 * unrecognized override under FIPS is rejected rather than silently sent to
	 * an endpoint with no FIPS guarantee. Callers that route through a trusted,
	 * admin-configured gateway (e.g. the Posit Connect provider) opt in
	 * explicitly, since that redirect is deliberate rather than accidental
	 * misconfiguration.
	 */
	allowBaseUrlUnderFips?: boolean;
}

export class BedrockClient implements ModelClient {
	private readonly config: BedrockClientConfig;
	private readonly logger?: Logger;

	constructor(config: BedrockClientConfig, logger?: Logger) {
		this.config = config;
		this.logger = logger;
	}

	async chat(params: ModelClientChatParams): Promise<AsyncIterable<LMStreamPart>> {
		const route = bedrockProtocol(params.protocol, params.model);

		// Hosted web search exists only on the Mantle Responses route (which
		// speaks the OpenAI Responses wire shape). Reject an explicit request on
		// any other route before any network call rather than silently dropping
		// the requested capability.
		if (params.webSearchEnabled && route !== "openai-responses") {
			throw new Error(
				`webSearchEnabled is only supported on the Bedrock Mantle Responses route, but this ` +
					`request routes to ${route} (model: ${params.model})`,
			);
		}

		// Attach the hosted web_search tool when requested. The guard above
		// guarantees this only happens on the Mantle Responses route. Mantle
		// requires an explicit `external_web_access` boolean: AWS defaults it to
		// `true`, so omission would widen the egress boundary — default the
		// omitted policy to `false`. The merged record is the single source for
		// both `tools` and `toolChoice`. Compute it before any cancellation
		// registration below: a rejected merge (provider-tool name collision)
		// throws synchronously and must not leak the abort subscription.
		// The Anthropic route renders the tool ledger (the guard above keeps
		// hosted search off it).
		const projection =
			route === "anthropic-messages" ? projectAnthropicTools(params, {}) : undefined;
		const tools = projection
			? projection.tools
			: mergeOpenAIWebSearchTool(
					// Mantle Responses enforces strict function tools; its Chat route
					// isn't verified to, so it ignores `strictTools`.
					route === "openai-responses"
						? withStrictTools(params.tools, params.strictTools)
						: params.tools,
					params.webSearchEnabled === true,
					{ externalWebAccess: params.bedrockExternalWebAccess ?? false },
				);

		const transport = await resolveBedrockTransport({
			region: this.config.region,
			profile: this.config.profile,
			logger: this.logger,
		});
		const model = this.createModel(
			params.model,
			transport,
			route,
			params.baseUrl,
			params.metadata?.sessionId,
			// A model's own base URL (Connect gateway, custom provider) wins, as an
			// endpoint set in code does in the AWS SDK; Mantle has no configured
			// endpoint. Only then is the AWS configuration read.
			params.baseUrl === undefined && !isMantleProtocol(route)
				? (await resolveConfiguredBedrockEndpoints({ profile: this.config.profile })).runtime
				: undefined,
		);

		// Create abort controller with cleanup to prevent EventEmitter memory leaks
		const { abortController, cleanup } = createAbortControllerFromToken(params.cancellationToken);

		const isAnthropic = route === "anthropic-messages";

		// For Anthropic models on Bedrock, pass thinking config via providerOptions.
		// The createBedrockAnthropic provider uses AnthropicMessagesLanguageModel internally,
		// so it accepts the same `anthropic` provider options as the direct Anthropic provider.
		// Some Claude models reject the `eager_input_streaming` field on Bedrock; opt
		// those out (see rejectsEagerInputStreaming). Others accept it, so leave them on.
		const anthropicOptions = isAnthropic
			? anthropicRequestOptions({
					effort: params.thinkingEffort,
					blockBinding: params.thinkingBlockBinding,
					clientOptions: rejectsEagerInputStreaming(params.model) ? { toolStreaming: false } : {},
				})
			: { providerOptions: undefined, headers: undefined };

		const isMantleChat = route === "openai-chat";
		const isMantleResponses = route === "openai-responses";
		// Transport veto: Mantle serializes OpenAI explicit-cache fields only on
		// its Responses route, so the host's opt-in is honored there alone.
		const usesExplicitPromptCaching =
			params.usesExplicitPromptCaching === true && isMantleResponses;
		const mantleReasoningEffort =
			isMantleResponses && params.thinkingEffort === "off"
				? "none"
				: isThinkingEnabled(params.thinkingEffort)
					? params.thinkingEffort
					: undefined;
		// Converse accepts tool-result images only from some models (Nova,
		// Claude), so it transforms them only when the host says the model
		// can't take them; an absent flag keeps them native.
		const isConverse = route === "bedrock-converse";
		let messagesToSend = projection ? projection.messages : params.messages;
		if (
			hasImagesInToolResults(params.messages) &&
			(isMantleChat ||
				(isMantleResponses && !params.supportsToolResultImages) ||
				(isConverse && params.supportsToolResultImages === false))
		) {
			messagesToSend = transformToolResultImagesForCompletions(
				params.messages,
				params.supportsImages ?? false,
			);
		}
		// `usesExplicitPromptCaching` already folds in the Chat-route veto, so the
		// seam strips markers on that route too — Mantle would otherwise serialize
		// them.
		const prepared = prepareExplicitOpenAIRequest(messagesToSend, {
			enabled: usesExplicitPromptCaching,
			apiMode: "responses",
			sessionId: params.metadata?.sessionId,
		});
		messagesToSend = prepared.messages;
		const promptCacheKey = prepared.promptCacheKey;

		const providerOptions = isMantleResponses
			? {
					openai: {
						// Mantle Responses retains content by default. Keep requests
						// stateless; forceReasoning also makes the SDK round-trip
						// encrypted reasoning content when store is false.
						store: false,
						forceReasoning: true,
						reasoningEffort: mantleReasoningEffort,
						// "detailed" matches the direct OpenAI client. Bedrock briefly
						// rejected explicit levels for some models (Sep 2026) and has
						// supported `reasoning.summary` on all OpenAI models since
						// https://aws.amazon.com/about-aws/whats-new/2026/10/amazon-bedrock-reasoning-summaries-openai/
						// Summary text is still model-discretionary per request. If
						// explicit levels are rejected again, fall back to "auto".
						reasoningSummary: "detailed",
						...(usesExplicitPromptCaching
							? {
									promptCacheOptions: EXPLICIT_PROMPT_CACHE_OPTIONS,
									...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
								}
							: {}),
					},
				}
			: isMantleChat && isThinkingEnabled(params.thinkingEffort)
				? {
						openai: {
							reasoningEffort: params.thinkingEffort,
						},
					}
				: anthropicOptions.providerOptions;

		// The Anthropic Messages wire validates tool_use.id against
		// `^[a-zA-Z0-9_-]+$`; sanitize outbound IDs on that route only.
		if (isAnthropic) {
			messagesToSend = sanitizeToolCallIdsForAnthropic(messagesToSend, this.logger);
		}

		// Stream the response
		const result = streamText({
			allowSystemInMessages: projection
				? projection.allowSystemInMessages
				: params.allowSystemInMessages,
			model,
			messages: messagesToSend,
			instructions: params.systemPrompt,
			// GPT-5.x has no published family-wide ceiling. Do not impose the
			// historic Bedrock fallback on Mantle Responses; all existing routes
			// retain it, and gpt-oss discovery supplies 16,384 explicitly.
			maxOutputTokens: isMantleResponses ? params.maxOutputTokens : params.maxOutputTokens || 4096,
			tools,
			toolOrder: projection?.toolOrder,
			toolChoice: tools ? "auto" : undefined,
			abortSignal: abortController.signal,
			providerOptions,
			headers: anthropicOptions.headers,
			// Capture raw JSON on each step finish
			...stepLoggingOptions(
				params.stepLoggers || [],
				isMantleChat || isMantleResponses ? "bedrock-mantle" : "bedrock",
				params.model,
			),
		});

		// Convert to platform-agnostic format with cleanup on completion
		return convertAiSdkStreamToPlatform(result.stream, cleanup);
	}

	/**
	 * Create the appropriate AI SDK model instance for the given model ID.
	 *
	 * - Anthropic models use `createBedrockAnthropic` (native Anthropic InvokeModel API
	 *   through Bedrock) for full feature parity including prompt caching via
	 *   `providerOptions.anthropic.cacheControl`.
	 * - OpenAI protocols use Bedrock Mantle.
	 * - All other models use `createAmazonBedrock` (Converse API).
	 *
	 * The Anthropic and Converse routes honor an explicit `baseUrl` (e.g. a
	 * Connect gateway route), then the AWS configured runtime endpoint, falling
	 * back to the resolved AWS runtime endpoint otherwise. A configured endpoint
	 * is always refused under FIPS. When FIPS endpoints are mandated, an
	 * explicit `baseUrl` is rejected unless
	 * {@link BedrockClientConfig.allowBaseUrlUnderFips} opts in (then the
	 * override is logged). Mantle also honors an explicit `baseUrl` but has no
	 * runtime-endpoint or configured-endpoint fallback and is vetoed entirely
	 * under FIPS, with no override.
	 */
	private createModel(
		modelId: string,
		transport: BedrockTransport,
		route: BedrockRoute,
		baseUrl: string | undefined,
		session: string | undefined,
		configuredRuntimeEndpoint: string | undefined,
	): LanguageModelV4 {
		const credentialProvider = createAwsCredentialProvider(this.config);
		// Explicit keys are the intended identity (for example, Connect-minted
		// gateway credentials); an ambient AWS_BEARER_TOKEN_BEDROCK must not
		// replace them, so blank the SDK's apiKey lookup.
		const explicitKeyAuth = hasManualAwsKeys(this.config) ? { apiKey: "" } : {};
		const headers = safeSdkCustomHeaders(this.config.customHeaders);
		const loggedFetch = withRawHttpLogging(undefined, {
			provider: "bedrock",
			model: modelId,
			session,
		});

		if (isMantleProtocol(route)) {
			if (!transport.mantleEnabled) {
				throw new Error(
					`Bedrock protocol ${route} is unavailable when AWS FIPS endpoints are enabled`,
				);
			}
			const mantle = createBedrockMantle({
				region: this.config.region,
				baseURL: baseUrl,
				headers,
				credentialProvider,
				// Enforce the AWS-credentials-only contract. Without this explicit
				// opt-out, a stale AWS_BEARER_TOKEN_BEDROCK overrides SigV4.
				apiKey: "",
				...(loggedFetch && { fetch: loggedFetch }),
			});
			return route === "openai-chat" ? mantle.chat(modelId) : mantle.responses(modelId);
		}

		if (baseUrl && transport.useFipsEndpoint) {
			if (!this.config.allowBaseUrlUnderFips) {
				throw new Error(
					`Bedrock base URL override to ${baseUrl} is not permitted while AWS FIPS endpoints ` +
						`are enforced (resolved FIPS endpoint: ${transport.runtimeBaseUrl}).`,
				);
			}
			this.logger?.warn(
				`[Bedrock] Explicit base URL ${baseUrl} overrides the FIPS runtime endpoint ${transport.runtimeBaseUrl}`,
			);
		}
		const runtimeBaseUrl =
			baseUrl ?? selectBedrockRuntimeBaseUrl(transport, configuredRuntimeEndpoint);

		if (route === "anthropic-messages") {
			return createBedrockAnthropic({
				region: this.config.region,
				baseURL: runtimeBaseUrl,
				headers,
				credentialProvider,
				...explicitKeyAuth,
				fetch: withPrefixMismatchBehavior(credentialProvider, loggedFetch),
			})(modelId);
		}

		return createAmazonBedrock({
			region: this.config.region,
			baseURL: runtimeBaseUrl,
			headers,
			credentialProvider,
			...explicitKeyAuth,
			...(loggedFetch && { fetch: loggedFetch }),
		})(modelId);
	}
}
