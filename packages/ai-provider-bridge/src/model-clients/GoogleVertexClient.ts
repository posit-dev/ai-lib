/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Google Vertex AI Client
 *
 * Implements ModelClient interface for Google Vertex AI models.
 * Supports both Google Gemini models and Anthropic Claude partner models
 * through a single provider, routing to the appropriate AI SDK based on model ID.
 */

import { createVertex, vertex } from "@ai-sdk/google-vertex";
import { createVertexAnthropic } from "@ai-sdk/google-vertex/anthropic";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type * as ai from "ai";
import { streamText } from "ai";
import { getGeminiGenerateContentProfile } from "ai-config";

import { safeSdkCustomHeaders } from "../custom-headers.js";
import {
	type GoogleVertexCredentialSource,
	googleVertexAuthOptions,
} from "../google-vertex-credentials.js";
import { sanitizeToolCallIdsForAnthropic } from "../tool-call-ids.js";
import type { LMStreamPart, Logger } from "../types.js";
import { normalizeProtocol } from "../types.js";
import { anthropicRequestOptions } from "../utils.js";
import {
	convertAiSdkStreamToPlatform,
	createAbortControllerFromToken,
	stepLoggingOptions,
} from "./ai-sdk-helpers.js";
import { projectAnthropicTools } from "./anthropic-tool-projection.js";
import { buildGenerateContentOptions } from "./GeminiGenerateContentClient.js";
import type { ModelClient, ModelClientChatParams } from "./ModelClient.js";
import { mergeProviderTools } from "./provider-tools.js";
import { withRawHttpLogging } from "./raw-http-logging.js";

/**
 * Check if a Vertex model ID refers to an Anthropic partner model.
 * Matches IDs like "claude-*", "anthropic/*", "publishers/anthropic/*".
 */
export function isVertexAnthropicModel(modelId: string): boolean {
	return /(?:^|[/.])(?:anthropic|claude)/.test(modelId);
}

/**
 * Determine the effective location for a model request.
 * Anthropic models and preview models are routed to the global endpoint
 * for broader availability. All other models use the configured location.
 */
export function getEffectiveLocation(modelId: string, configuredLocation: string): string {
	if (isVertexAnthropicModel(modelId)) return "global";
	if (/-preview(-\d+)?$/.test(modelId)) return "global";
	return configuredLocation.trim().toLowerCase();
}

/**
 * Thinking options for a Gemini request on Vertex, from the same
 * generateContent profile the model listing advertises levels from. A model
 * with no profile, or a turn with no effort (compaction, models declared
 * without levels), sends nothing and keeps the model's default thinking.
 * `vertex` is the SDK's documented options key for this provider.
 */
function geminiThinkingOptions(params: ModelClientChatParams) {
	const profile = getGeminiGenerateContentProfile(params.model);
	if (!profile || params.thinkingEffort === undefined) return undefined;
	return {
		vertex: buildGenerateContentOptions({ thinkingEffort: params.thinkingEffort, profile }).google,
	};
}

export interface GoogleVertexClientConfig {
	project: string;
	location: string;
	/** The credential requests authenticate with, from `resolveGoogleVertexCredentialSource`. */
	credentialSource: GoogleVertexCredentialSource;
	/** Additive request headers (the product User-Agent); the SDK appends its own tokens. */
	customHeaders?: Record<string, string>;
}

export class GoogleVertexClient implements ModelClient {
	private readonly config: GoogleVertexClientConfig;
	private readonly logger?: Logger;

	constructor(config: GoogleVertexClientConfig, logger?: Logger) {
		this.config = config;
		this.logger = logger;
	}

	async chat(params: ModelClientChatParams): Promise<AsyncIterable<LMStreamPart>> {
		const normalizedProtocol = normalizeProtocol(params.protocol);
		if (
			normalizedProtocol &&
			normalizedProtocol !== "anthropic-messages" &&
			normalizedProtocol !== "google-generative"
		) {
			throw new Error(`Unsupported protocol for Google Vertex: ${normalizedProtocol}`);
		}

		const isAnthropic = normalizedProtocol
			? normalizedProtocol === "anthropic-messages"
			: isVertexAnthropicModel(params.model);

		// Hosted Google Search grounding exists only on the Vertex Gemini route.
		// Reject an explicit request on the Anthropic partner route before any
		// network call or cancellation registration rather than silently dropping
		// the requested capability.
		if (params.webSearchEnabled && isAnthropic) {
			throw new Error(
				`webSearchEnabled is only supported on the Google Vertex Gemini route, but this ` +
					`request routes to the Anthropic partner API (model: ${params.model})`,
			);
		}

		// The Anthropic route renders the tool ledger; it has no hosted tools.
		const projection = isAnthropic ? projectAnthropicTools(params, {}) : undefined;

		// Attach Google's server-side Search grounding tool when requested. Run
		// the merge before model creation and cancellation registration so a
		// local-tool name collision throws synchronously without leaking listeners.
		let tools: Record<string, ai.Tool> | undefined = projection ? projection.tools : params.tools;
		if (params.webSearchEnabled) {
			tools = mergeProviderTools(params.tools, {
				google_search: vertex.tools.googleSearch({}),
			});
		}

		const model = this.createModel(params.model, isAnthropic, params.metadata?.sessionId);

		// Create abort controller with cleanup to prevent EventEmitter memory leaks
		const { abortController, cleanup } = createAbortControllerFromToken(params.cancellationToken);

		// For Anthropic models on Vertex, pass thinking config via providerOptions.
		// The createVertexAnthropic provider uses AnthropicMessagesLanguageModel internally,
		// so it accepts the same `anthropic` provider options as the direct Anthropic provider.
		const { providerOptions, headers: requestHeaders } = isAnthropic
			? anthropicRequestOptions({
					effort: params.thinkingEffort,
					blockBinding: params.thinkingBlockBinding,
					clientOptions: {},
				})
			: { providerOptions: geminiThinkingOptions(params), headers: undefined };

		// The Anthropic Messages wire validates tool_use.id against
		// `^[a-zA-Z0-9_-]+$`; sanitize outbound IDs on that route only.
		const messagesToSend = projection
			? sanitizeToolCallIdsForAnthropic(projection.messages, this.logger)
			: params.messages;

		// Stream the response
		const result = streamText({
			allowSystemInMessages: projection
				? projection.allowSystemInMessages
				: params.allowSystemInMessages,
			model,
			messages: messagesToSend,
			instructions: params.systemPrompt,
			maxOutputTokens: params.maxOutputTokens || 4096,
			tools,
			toolOrder: projection?.toolOrder,
			toolChoice: (projection ? projection.tools : params.tools) ? "auto" : undefined,
			abortSignal: abortController.signal,
			providerOptions,
			headers: requestHeaders,
			// Capture raw JSON on each step finish
			...stepLoggingOptions(params.stepLoggers || [], "google-vertex", params.model),
		});

		// Convert to platform-agnostic format with cleanup on completion
		return convertAiSdkStreamToPlatform(result.stream, cleanup);
	}

	/**
	 * Route to appropriate AI SDK provider by model family.
	 * - Anthropic models -> createVertexAnthropic (native Anthropic API through Vertex)
	 * - Gemini models -> createVertex (Google Generative AI through Vertex)
	 *
	 * Anthropic routes always target the global endpoint (whether matched by
	 * model ID or explicit `anthropic-messages` protocol); Gemini routes follow
	 * the location heuristic.
	 */
	private createModel(
		modelId: string,
		isAnthropic: boolean,
		session: string | undefined,
	): LanguageModelV4 {
		// Pass projectId so GoogleAuth skips gcloud/metadata project discovery;
		// @ai-sdk/google-vertex merges project automatically on the Gemini route,
		// while @ai-sdk/google-vertex/anthropic forwards googleAuthOptions as-is.
		const googleAuthOptions = {
			projectId: this.config.project,
			...googleVertexAuthOptions(this.config.credentialSource),
		};

		const location = isAnthropic ? "global" : getEffectiveLocation(modelId, this.config.location);

		const headers = safeSdkCustomHeaders(this.config.customHeaders);
		const loggedFetch = withRawHttpLogging(undefined, {
			provider: "google-vertex",
			model: modelId,
			session,
		});

		if (isAnthropic) {
			return createVertexAnthropic({
				project: this.config.project,
				location,
				googleAuthOptions,
				headers,
				...(loggedFetch && { fetch: loggedFetch }),
			})(modelId);
		}

		return createVertex({
			project: this.config.project,
			location,
			googleAuthOptions,
			headers,
			...(loggedFetch && { fetch: loggedFetch }),
		})(modelId);
	}
}
