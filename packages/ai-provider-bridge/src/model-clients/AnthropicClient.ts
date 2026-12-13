/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Anthropic API Client
 *
 * Implements ModelClient interface for Anthropic models
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import type * as ai from "ai";

import { safeSdkCustomHeaders } from "../custom-headers";
import { streamTextAnthropicWire } from "../tool-call-ids";
import type { LMStreamPart, Logger } from "../types";
import { anthropicRequestOptions } from "../utils";
import {
	convertAiSdkStreamToPlatform,
	createAbortControllerFromToken,
	stepLoggingOptions,
	suppressAiSdkDefaultErrorLogging,
} from "./ai-sdk-helpers";
import { projectAnthropicTools } from "./anthropic-tool-projection";
import type { ModelClient, ModelClientChatParams } from "./ModelClient";
import { mergeProviderTools } from "./provider-tools";
import { withRawHttpLogging } from "./raw-http-logging";

/** Maximum number of web searches per request */
const WEB_SEARCH_MAX_USES = 5;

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
		// (see base-url.ts), not here.
		const effectiveBaseUrl = params.baseUrl ?? this.baseURL;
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
			...(effectiveBaseUrl && { baseURL: effectiveBaseUrl }),
			...(effectiveFetch && { fetch: effectiveFetch }),
			...(headers && { headers }),
		});
		const model = provider(params.model);

		// Build tools - add web search if explicitly enabled per-request. Project
		// the tool ledger first so the merge also rejects a hosted name that
		// equals a withdrawn declaration, and before the abort subscription so a
		// rejected request can't leak it.
		const projection = projectAnthropicTools(params, params.webSearchEnabled ? ["web_search"] : []);
		let tools: Record<string, ai.Tool> | undefined = projection.tools;
		if (params.webSearchEnabled) {
			const webSearchTool = provider.tools.webSearch_20250305({
				maxUses: WEB_SEARCH_MAX_USES,
			});
			tools = mergeProviderTools(projection.tools, { web_search: webSearchTool });
		}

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
