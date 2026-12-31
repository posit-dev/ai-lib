/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * OpenAI API Client
 *
 * Implements ModelClient interface for OpenAI models
 */

import { createOpenAI } from "@ai-sdk/openai";
import { streamText } from "ai";

import { safeSdkCustomHeaders } from "../custom-headers.js";
import {
	hasImagesInToolResults,
	transformToolResultImagesForCompletions,
} from "../tool-result-images.js";
import type { LMStreamPart } from "../types.js";
import { normalizeProtocol } from "../types.js";
import { isThinkingEnabled } from "../utils.js";
import {
	convertAiSdkStreamToPlatform,
	createAbortControllerFromToken,
	stepLoggingOptions,
	suppressAiSdkDefaultErrorLogging,
} from "./ai-sdk-helpers.js";
import type { ModelClient, ModelClientChatParams } from "./ModelClient.js";
import { prepareExplicitOpenAIRequest } from "./openai-prompt-caching.js";
import { mergeOpenAIWebSearchTool, withStrictTools } from "./provider-tools.js";
import { withRawHttpLogging } from "./raw-http-logging.js";

export type OpenAIApiMode = "completions" | "responses";

const EXPLICIT_PROMPT_CACHE_OPTIONS: { mode: "explicit"; ttl: "30m" } = {
	mode: "explicit",
	ttl: "30m",
};

export interface OpenAIClientConfig {
	apiMode: OpenAIApiMode;
	apiKey?: string;
	baseUrl?: string;
	/**
	 * Fetch middleware factory: receives the wire fetch (the raw-HTTP-logging
	 * wrapper when active, otherwise the global fetch) and returns the fetch
	 * the SDK should use. Taking a delegate keeps raw HTTP logging innermost,
	 * so logs record the physical wire call after the middleware's mutations.
	 */
	customFetch?: (delegate: typeof globalThis.fetch) => typeof globalThis.fetch;
	customHeaders?: Record<string, string>;
	/**
	 * Whether to apply `strictTools` on the Responses route. The OpenAI
	 * factory sets it for the built-in and custom `openai`-kind providers,
	 * whatever their base URL. Other clients built on this one, such as
	 * OpenAI-compatible servers, leave it unset and ignore `strictTools`.
	 */
	enforcesStrictTools?: boolean;
}

export class OpenAIClient implements ModelClient {
	private readonly apiKey?: string;
	private readonly baseURL?: string;
	private readonly apiMode: OpenAIApiMode;
	private readonly customFetch?: (delegate: typeof globalThis.fetch) => typeof globalThis.fetch;
	private readonly customHeaders?: Record<string, string>;
	private readonly enforcesStrictTools: boolean;

	constructor(config: OpenAIClientConfig) {
		this.apiKey = config.apiKey;
		this.baseURL = config.baseUrl;
		this.apiMode = config.apiMode;
		this.customFetch = config.customFetch;
		this.customHeaders = config.customHeaders;
		this.enforcesStrictTools = config.enforcesStrictTools === true;
	}

	async chat(params: ModelClientChatParams): Promise<AsyncIterable<LMStreamPart>> {
		const normalizedProtocol = normalizeProtocol(params.protocol);

		// Determine API mode: explicit protocol → override; absent → constructor default
		let effectiveApiMode: OpenAIApiMode;
		if (normalizedProtocol) {
			if (normalizedProtocol === "openai-chat") {
				effectiveApiMode = "completions";
			} else if (
				normalizedProtocol === "openai-responses" ||
				// Databricks' unified MLflow Responses API speaks the same wire
				// shape; only the base URL differs (see `databricksBaseUrl`).
				normalizedProtocol === "mlflow-responses"
			) {
				effectiveApiMode = "responses";
			} else {
				throw new Error(`Unsupported protocol for OpenAI: ${normalizedProtocol}`);
			}
		} else {
			effectiveApiMode = this.apiMode;
		}

		// Hosted web search exists only on OpenAI's own Responses route.
		// Databricks' MLflow Responses route shares the Responses wire shape
		// but not OpenAI's hosted tools, so the coarse API-mode check is not
		// enough — reject it explicitly, along with Chat Completions, before
		// any network call rather than silently dropping the requested
		// capability.
		if (
			params.webSearchEnabled &&
			(effectiveApiMode !== "responses" || normalizedProtocol === "mlflow-responses")
		) {
			throw new Error(
				`webSearchEnabled requires the OpenAI Responses API, but this request routes to ` +
					`${normalizedProtocol === "mlflow-responses" ? "the Databricks MLflow Responses API" : "Chat Completions"} ` +
					`(model: ${params.model})`,
			);
		}

		// Attach the hosted web_search tool when requested, with OpenAI's
		// default search options. The merged record is the single source for
		// both `tools` and `toolChoice`. Compute it before any cancellation
		// registration below: a rejected merge (provider-tool name collision)
		// throws synchronously and must not leak the abort subscription.
		const tools = mergeOpenAIWebSearchTool(
			this.enforcesStrictTools && effectiveApiMode === "responses"
				? withStrictTools(params.tools, params.strictTools)
				: params.tools,
			params.webSearchEnabled === true,
		);

		// Per-request routing override wins over the constructor value. The URL is
		// trusted as given — bare-host correction happens at the config seam
		// (see base-url.ts), not here.
		const effectiveBaseUrl = params.baseUrl ?? this.baseURL;

		// Create OpenAI provider.
		// When apiKey === "" (openai-compatible unauthenticated endpoints), pass a
		// placeholder to prevent the SDK falling back to OPENAI_API_KEY env var, and
		// inject a custom fetch that strips the Authorization header.
		// When a customFetch is provided (e.g., OpenAI-compatible response transforms),
		// it wraps the wire fetch — it handles auth stripping internally if needed.
		//
		// Raw HTTP logging sits innermost (wrapping the global fetch) so the log
		// records the physical wire call after any middleware mutations.
		const isEmptyKey = this.apiKey === "";
		const loggedFetch = withRawHttpLogging(undefined, {
			provider: "openai",
			model: params.model,
			session: params.metadata?.sessionId,
		});
		const wireFetch = loggedFetch ?? globalThis.fetch;
		const effectiveFetch = this.customFetch
			? this.customFetch(wireFetch)
			: isEmptyKey
				? async (url: string | URL | globalThis.Request, init?: RequestInit) => {
						const headers = new Headers(init?.headers);
						headers.delete("Authorization");
						return wireFetch(url, { ...init, headers });
					}
				: loggedFetch;
		const headers = safeSdkCustomHeaders(this.customHeaders);
		const provider = createOpenAI({
			apiKey: isEmptyKey ? "sk-placeholder" : this.apiKey,
			...(effectiveBaseUrl && { baseURL: effectiveBaseUrl }),
			...(effectiveFetch && { fetch: effectiveFetch }),
			...(headers && { headers }),
		});
		const model =
			effectiveApiMode === "responses"
				? provider.responses(params.model)
				: provider.chat(params.model);

		// Create abort controller with cleanup to prevent EventEmitter memory leaks
		const { abortController, cleanup } = createAbortControllerFromToken(params.cancellationToken);

		// Transform tool result images for completions API (doesn't support images in tool results)
		let messagesToSend = params.messages;
		if (effectiveApiMode === "completions" && hasImagesInToolResults(params.messages)) {
			messagesToSend = transformToolResultImagesForCompletions(
				params.messages,
				params.supportsImages ?? false,
			);
		}

		const usesExplicitPromptCaching = params.usesExplicitPromptCaching === true;
		const prepared = prepareExplicitOpenAIRequest(messagesToSend, {
			enabled: usesExplicitPromptCaching,
			apiMode: effectiveApiMode,
			sessionId: params.metadata?.sessionId,
		});
		messagesToSend = prepared.messages;
		const promptCacheKey = prepared.promptCacheKey;

		const useThinking = isThinkingEnabled(params.thinkingEffort);
		const providerOptions =
			usesExplicitPromptCaching || useThinking
				? {
						openai: {
							...(usesExplicitPromptCaching
								? {
										promptCacheOptions: EXPLICIT_PROMPT_CACHE_OPTIONS,
										...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
									}
								: {}),
							...(useThinking
								? {
										// store: false requests encrypted reasoning content so it can be
										// sent back on subsequent stateless turns.
										store: false,
										reasoningEffort: params.thinkingEffort,
										...(effectiveApiMode === "responses"
											? {
													// The SDK only recognizes `o\d+` / `gpt-5+` IDs as
													// reasoning models; on Responses any other ID (Qwen,
													// deployment names, …) would drop `reasoning` and the
													// encrypted-content include. Forcing also sends the system
													// prompt as the `developer` role, which Responses defines
													// natively. Not forced on Chat, where `developer` and
													// `max_completion_tokens` break many compatible servers.
													forceReasoning: true,
													// Responses-only; Chat drops it with a warning.
													reasoningSummary: "detailed",
												}
											: {}),
									}
								: {}),
						},
					}
				: undefined;

		// Stream the response
		const result = streamText({
			allowSystemInMessages: params.allowSystemInMessages,
			model,
			messages: messagesToSend,
			instructions: params.systemPrompt,
			maxOutputTokens: params.maxOutputTokens, // Respect caller's value!
			tools,
			toolChoice: tools ? "auto" : undefined,
			abortSignal: abortController.signal,
			providerOptions,
			onError: suppressAiSdkDefaultErrorLogging,
			// Capture raw JSON on each step finish
			...stepLoggingOptions(params.stepLoggers || [], "openai", params.model),
		});

		// Convert to platform-agnostic format with cleanup on completion
		return convertAiSdkStreamToPlatform(result.stream, cleanup);
	}
}
