/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Posit AI Pass Client
 *
 * Multi-protocol client that supports both Anthropic and OpenAI API formats
 * with OAuth Bearer token authentication. Routes internally based on model ID:
 * Claude models use Anthropic Messages API, all others use OpenAI Chat Completions.
 *
 * Uses Vercel AI SDK with custom fetch wrapper to replace x-api-key header
 * with Authorization: Bearer header required by Posit AI Pass.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText } from "ai";

import { streamTextAnthropicWire } from "../tool-call-ids";
import {
	hasImagesInToolResults,
	transformToolResultImagesForCompletions,
} from "../tool-result-images";
import type { LMStreamPart, Logger, Protocol } from "../types";
import { normalizeProtocol } from "../types";
import {
	anthropicRequestOptions,
	isAgreementRequiredBody,
	isClaudeModel,
	joinPath,
	positAiThinkingRequestFields,
} from "../utils";
import {
	convertAiSdkStreamToPlatform,
	createAbortControllerFromToken,
	stepLoggingOptions,
} from "./ai-sdk-helpers";
import { projectAnthropicTools } from "./anthropic-tool-projection";
import type { ModelClient, ModelClientChatParams } from "./ModelClient";
import { withRawHttpLogging } from "./raw-http-logging";

/**
 * Custom fetch wrapper that replaces x-api-key header with Authorization: Bearer
 * required by Posit AI Pass's OAuth authentication
 */
function createAuthenticatedFetch(
	accessToken: string,
	logger: Logger,
	delegate: typeof globalThis.fetch,
	customHeaders?: Record<string, string>,
	onCreditsDepleted?: () => void,
	onAgreementRequired?: () => void,
): typeof globalThis.fetch {
	return async (url: string | URL | Request, options?: RequestInit) => {
		const headers = new Headers(options?.headers);

		// Remove x-api-key header that AI SDK adds by default
		headers.delete("x-api-key");

		// Add OAuth Bearer token
		headers.set("Authorization", `Bearer ${accessToken}`);

		// Add custom headers (User-Agent, Session-Id, etc.)
		if (customHeaders) {
			for (const [key, value] of Object.entries(customHeaders)) {
				if (value) {
					headers.set(key, value);
				}
			}
		}

		logger.trace("[PositAiClient] Request to:", url.toString());
		logger.trace("[PositAiClient] Method:", options?.method || "GET");

		// Log all headers
		const headerObj: Record<string, string> = {};
		headers.forEach((value, key) => {
			// Truncate Authorization header for security
			if (key.toLowerCase() === "authorization") {
				headerObj[key] = value.substring(0, 20) + "...[truncated]";
			} else {
				headerObj[key] = value;
			}
		});
		logger.trace("[PositAiClient] Headers:", JSON.stringify(headerObj, null, 2));
		logger.trace("[PositAiClient] Body:", options?.body);

		const response = await delegate(url, {
			...options,
			headers,
		});

		// Log response headers
		const responseHeaderObj: Record<string, string> = {};
		response.headers.forEach((value, key) => {
			responseHeaderObj[key] = value;
		});
		logger.trace("[PositAiClient] Response status:", response.status);
		logger.trace("[PositAiClient] Response headers:", JSON.stringify(responseHeaderObj, null, 2));

		// Detect credits depleted (402) response from gateway
		if (response.status === 402 && onCreditsDepleted) {
			onCreditsDepleted();
		}

		// Detect agreement not signed (403) response from gateway
		if (response.status === 403 && onAgreementRequired) {
			try {
				const body = await response.clone().text();
				if (isAgreementRequiredBody(body)) {
					onAgreementRequired();
				}
			} catch {
				// Can't read body — don't trigger agreement notification
			}
		}

		return response;
	};
}

/**
 * The wire route a Posit AI request takes: the explicit protocol when set,
 * otherwise Anthropic Messages for Claude models and OpenAI Chat Completions
 * for everything else. Throws for a protocol Posit AI can't send. Hosts that
 * describe a route before sending it use this to name the same protocol.
 */
export function positAiProtocol(
	protocol: string | undefined,
	modelId: string,
): Extract<Protocol, "anthropic-messages" | "openai-chat"> {
	const normalized =
		(protocol && normalizeProtocol(protocol)) ||
		(isClaudeModel(modelId) ? "anthropic-messages" : "openai-chat");
	switch (normalized) {
		case "anthropic-messages":
		case "openai-chat":
			return normalized;
		default:
			throw new Error(`Unsupported protocol for Posit AI Pass: ${normalized}`);
	}
}

/** Maximum number of web searches per request */
const WEB_SEARCH_MAX_USES = 5;

export class PositAiClient implements ModelClient {
	private readonly accessToken: string;
	private readonly baseURL: string;
	private readonly userAgent: string;
	private readonly logger: Logger;

	constructor(accessToken: string, baseURL: string, userAgent: string, logger: Logger) {
		this.accessToken = accessToken;
		this.baseURL = baseURL;
		this.userAgent = userAgent;
		this.logger = logger;
	}

	async chat(params: ModelClientChatParams): Promise<AsyncIterable<LMStreamPart>> {
		const route = positAiProtocol(params.protocol, params.model);

		const effectiveBaseUrl = params.baseUrl ?? this.baseURL;

		// Build headers combining static User-Agent and per-request Session-Id
		const headers: Record<string, string> = {
			"User-Agent": this.userAgent,
		};
		if (params.metadata?.sessionId) {
			headers["Session-Id"] = params.metadata.sessionId;
		}

		// Notify step loggers on 402 (credits depleted) so LicenseHeaderMonitor
		// sends the depleted notification before the streaming error surfaces.
		const onCreditsDepleted = () => {
			for (const logger of params.stepLoggers || []) {
				try {
					logger.reportCreditsDepleted?.();
				} catch {
					// Depletion reporting must not interfere with request error handling
				}
			}
		};

		// Notify step loggers on 403 (agreement not signed) so LicenseHeaderMonitor
		// sends the setup-required notification before the streaming error surfaces.
		const onAgreementRequired = () => {
			for (const logger of params.stepLoggers || []) {
				try {
					logger.reportAgreementRequired?.();
				} catch {
					// Agreement reporting must not interfere with request error handling
				}
			}
		};

		// Raw HTTP logging sits innermost (wrapping the global fetch) so the log
		// reflects the final wire request after the auth rewrite below (auth
		// header values are redacted in the log files).
		const wireFetch =
			withRawHttpLogging(undefined, {
				provider: "positai",
				model: params.model,
				session: params.metadata?.sessionId,
			}) ?? globalThis.fetch;
		// Create custom fetch with OAuth Bearer authentication and headers
		const authenticatedFetch = createAuthenticatedFetch(
			this.accessToken,
			this.logger,
			wireFetch,
			headers,
			onCreditsDepleted,
			onAgreementRequired,
		);

		if (route === "anthropic-messages") {
			// Use Anthropic provider with OAuth authentication
			const provider = createAnthropic({
				apiKey: this.accessToken, // Required for SDK initialization, not used in header
				baseURL: joinPath(effectiveBaseUrl, "/anthropic/v1"),
				fetch: authenticatedFetch,
			});
			const model = provider(params.model);

			// Add web search if explicitly enabled per-request. Before the abort
			// subscription, so a rejected ledger or hosted-tool collision can't
			// leak it.
			const projection = projectAnthropicTools(
				params,
				params.webSearchEnabled
					? { web_search: provider.tools.webSearch_20250305({ maxUses: WEB_SEARCH_MAX_USES }) }
					: {},
			);
			const tools = projection.tools;

			// Create abort controller with cleanup to prevent EventEmitter memory leaks
			const { abortController, cleanup } = createAbortControllerFromToken(params.cancellationToken);

			const { providerOptions, headers: requestHeaders } = anthropicRequestOptions({
				effort: params.thinkingEffort,
				blockBinding: params.thinkingBlockBinding,
				clientOptions: {},
			});

			const result = streamTextAnthropicWire(
				{
					allowSystemInMessages: projection.allowSystemInMessages,
					model,
					messages: projection.messages,
					instructions: params.systemPrompt,
					maxOutputTokens: params.maxOutputTokens,
					tools,
					toolOrder: projection.toolOrder,
					toolChoice: tools ? "auto" : undefined,
					abortSignal: abortController.signal,
					providerOptions,
					headers: requestHeaders,
					// Capture raw JSON on each step finish
					...stepLoggingOptions(params.stepLoggers || [], "positai", params.model),
				},
				this.logger,
			);

			return convertAiSdkStreamToPlatform(result.stream, cleanup);
		} else {
			const thinkingFields = positAiThinkingRequestFields(
				params.model,
				params.thinkingEffort,
				params.requiresChatTemplateKwargs ?? false,
			);

			// Use OpenAI-compatible provider with OAuth authentication
			const provider = createOpenAICompatible({
				name: "positai",
				baseURL: joinPath(effectiveBaseUrl, "/openai/v1"),
				fetch: authenticatedFetch,
				...(thinkingFields && {
					transformRequestBody: (body: Record<string, unknown>) => ({
						...body,
						...thinkingFields,
					}),
				}),
			});
			const model = provider.chatModel(params.model);

			// Transform tool result images (OpenAI protocol uses completions API which doesn't support
			// images in tool results)
			let messagesToSend = params.messages;
			if (hasImagesInToolResults(params.messages)) {
				messagesToSend = transformToolResultImagesForCompletions(
					params.messages,
					params.supportsImages ?? false,
				);
			}

			// Create abort controller with cleanup to prevent EventEmitter memory leaks
			const { abortController, cleanup } = createAbortControllerFromToken(params.cancellationToken);

			const result = streamText({
				allowSystemInMessages: params.allowSystemInMessages,
				model,
				messages: messagesToSend,
				instructions: params.systemPrompt,
				maxOutputTokens: params.maxOutputTokens,
				tools: params.tools,
				toolChoice: params.tools ? "auto" : undefined,
				abortSignal: abortController.signal,
				// Capture raw JSON on each step finish
				...stepLoggingOptions(params.stepLoggers || [], "positai", params.model),
			});

			return convertAiSdkStreamToPlatform(result.stream, cleanup);
		}
	}
}
