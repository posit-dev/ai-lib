/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Anthropic API Client
 *
 * Implements ModelClient interface for Anthropic models
 */

import { createAnthropic } from "@ai-sdk/anthropic";

import { safeSdkCustomHeaders } from "../custom-headers.js";
import { streamTextAnthropicWire } from "../tool-call-ids.js";
import type { LMStreamPart, Logger } from "../types.js";
import { anthropicRequestOptions } from "../utils.js";
import {
	convertAiSdkStreamToPlatform,
	createAbortControllerFromToken,
	stepLoggingOptions,
	suppressAiSdkDefaultErrorLogging,
} from "./ai-sdk-helpers.js";
import { anthropicHostedWebSearch, projectAnthropicTools } from "./anthropic-tool-projection.js";
import type { ModelClient, ModelClientChatParams } from "./ModelClient.js";
import { withRawHttpLogging } from "./raw-http-logging.js";

/**
 * Non-empty sentinel passed to the AI SDK for anonymous (auth-less custom
 * provider) connections, where `apiKey === ""` is the canonical signal. The
 * SDK falls back to the ambient `ANTHROPIC_API_KEY` env var when given an
 * empty/undefined key, so an explicit non-empty value is required to stay
 * anonymous; the fetch middleware strips the resulting `x-api-key` (and any
 * `Authorization`) header before the request is logged or sent, so the
 * sentinel never reaches the wire or the raw logs.
 */
const ANONYMOUS_API_KEY_SENTINEL = "pa-anonymous-api-key";

/** Anthropic's Messages API, for a client given no URL. */
const ANTHROPIC_API_URL = "https://api.anthropic.com/v1";

/**
 * How this client authenticates to the Anthropic Messages API.
 *
 * The two schemes are mutually exclusive on the wire: `apiKey` sends
 * `x-api-key`, `authToken` sends `Authorization: Bearer` (used by gateways
 * that front the Messages API, e.g. Databricks' native passthrough). The SDK
 * owns both header schemes and rejects being given both at once, so the
 * discriminated union keeps that impossible by construction.
 */
export type AnthropicClientAuth = { apiKey: string } | { authToken: string };

/** Spread the auth config into exactly one `createAnthropic` credential option. */
function anthropicAuthSettings(
	auth: AnthropicClientAuth,
): { apiKey: string } | { authToken: string } {
	return "apiKey" in auth ? { apiKey: auth.apiKey } : { authToken: auth.authToken };
}

export class AnthropicClient implements ModelClient {
	private readonly auth: AnthropicClientAuth;
	private readonly baseURL?: string;
	private readonly customHeaders?: Record<string, string>;
	private readonly logger?: Logger;

	constructor(
		auth: AnthropicClientAuth,
		baseURL?: string,
		customHeaders?: Record<string, string>,
		logger?: Logger,
	) {
		this.auth = auth;
		this.baseURL = baseURL;
		this.customHeaders = customHeaders;
		this.logger = logger;
	}

	async chat(params: ModelClientChatParams): Promise<AsyncIterable<LMStreamPart>> {
		// Per-request routing override wins over the constructor value. The URL is
		// trusted as given — bare-host correction happens at the config seam
		// (see base-url.ts), not here. With neither, Anthropic's own API: the SDK
		// would otherwise read `ANTHROPIC_BASE_URL`, an endpoint the host that
		// supplied these URLs never saw or classified.
		const effectiveBaseUrl = (params.baseUrl ?? this.baseURL) || ANTHROPIC_API_URL;
		const headers = safeSdkCustomHeaders(this.customHeaders);
		// Anonymous mode (auth-less custom providers): a sentinel key keeps the
		// SDK from inheriting ANTHROPIC_API_KEY, and a stripping middleware
		// removes the auth headers the SDK adds. Raw HTTP logging sits
		// innermost (wrapping the global fetch) so the log records the physical
		// wire call after the strip — neither the sentinel nor a real key from
		// the environment can reach the wire or the logs.
		const isAnonymous = "apiKey" in this.auth && this.auth.apiKey === "";
		const loggedFetch = withRawHttpLogging(undefined, {
			provider: "anthropic",
			model: params.model,
			session: params.metadata?.sessionId,
		});
		const wireFetch = loggedFetch ?? globalThis.fetch;
		const effectiveFetch = isAnonymous
			? async (url: string | URL | globalThis.Request, init?: RequestInit) => {
					const headers = new Headers(init?.headers);
					headers.delete("x-api-key");
					headers.delete("authorization");
					return wireFetch(url, { ...init, headers });
				}
			: loggedFetch;
		const provider = createAnthropic({
			...(isAnonymous ? { apiKey: ANONYMOUS_API_KEY_SENTINEL } : anthropicAuthSettings(this.auth)),
			baseURL: effectiveBaseUrl,
			...(effectiveFetch && { fetch: effectiveFetch }),
			...(headers && { headers }),
		});
		const model = provider(params.model);

		// Build tools - attach hosted web search according to the ledger or
		// per-request toggle. Before the abort subscription, so a rejected ledger
		// or hosted-tool collision can't leak it.
		const projection = projectAnthropicTools(params, anthropicHostedWebSearch(provider));
		const tools = projection.tools;

		// Create abort controller with cleanup to prevent EventEmitter memory leaks
		const { abortController, cleanup } = createAbortControllerFromToken(params.cancellationToken);

		const { providerOptions, headers: requestHeaders } = anthropicRequestOptions({
			effort: params.thinkingEffort,
			blockBinding: params.thinkingBlockBinding,
			clientOptions: {},
		});

		// Stream the response
		const result = streamTextAnthropicWire(
			{
				allowSystemInMessages: projection.allowSystemInMessages,
				model,
				messages: projection.messages,
				instructions: params.systemPrompt,
				maxOutputTokens: params.maxOutputTokens, // Respect caller's value
				tools,
				toolOrder: projection.toolOrder,
				toolChoice: tools ? "auto" : undefined,
				abortSignal: abortController.signal,
				providerOptions,
				headers: requestHeaders,
				onError: suppressAiSdkDefaultErrorLogging,
				// Capture raw JSON on each step finish
				...stepLoggingOptions(params.stepLoggers || [], "anthropic", params.model),
			},
			this.logger,
		);

		// Convert to platform-agnostic format with cleanup on completion
		return convertAiSdkStreamToPlatform(result.stream, cleanup);
	}
}
