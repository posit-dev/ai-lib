/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025-2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type { ResolvedProviderId } from "ai-config";
import { ANTHROPIC_API_VERSION, ANTHROPIC_HOST, getAnthropicModelCapabilities } from "ai-config";

import { AnthropicClient } from "../model-clients/AnthropicClient.js";
import type { Logger, ModelInfo } from "../types.js";
import type { ApiKeyCredentials } from "../types.js";
import { normalizeProviderBaseUrl } from "../utils.js";
import { createCachedModelFetcher } from "./cached-model-fetcher.js";
import type { ClientFactory, ProviderRegistry } from "./ProviderRegistry.js";

/**
 * Models that are documented and usable but not yet returned by Anthropic's
 * `/v1/models` endpoint. We surface them here so they appear in the selector;
 * each entry is de-duplicated against the live list, so once the endpoint
 * starts returning a model its real `display_name` takes over automatically.
 */
const SUPPLEMENTAL_MODELS: ReadonlyArray<{ id: string; name: string }> = [
	// { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
	{ id: "claude-opus-5-5", name: "Claude Opus 5.5" },
	{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
	{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
];

/** Build a `ModelInfo` for an Anthropic model, enriched with inferred capabilities. */
function buildAnthropicModel(
	providerId: ResolvedProviderId,
	id: string,
	name: string,
	supportsWebSearch: boolean,
): ModelInfo {
	const capabilities = getAnthropicModelCapabilities(id);
	return {
		id,
		name,
		providerId,
		vendor: "anthropic",
		family: undefined,
		maxInputTokens: 200000,
		maxOutputTokens: 16000,
		supportsTools: true,
		supportsImages: true,
		supportsToolResultImages: true,
		supportedInputMediaTypes: [
			"image/png",
			"image/jpeg",
			"image/gif",
			"image/webp",
			"application/pdf",
		],
		maxContextLength: 200000,
		// Spread Anthropic capabilities (family, token limits, thinking effort)
		...capabilities,
		supportsWebSearch,
	};
}

/**
 * The API base of a Claude apps gateway when `credentials` hold a gateway
 * token. Every request made with that token goes there, with Bearer auth,
 * whatever `baseUrl` or per-request URL says.
 */
function gatewayApiBaseUrl(credentials: ApiKeyCredentials): string | undefined {
	return credentials.anthropic?.gateway.apiBaseUrl;
}

/** Bearer for a gateway token, `x-api-key` for a key, nothing for an empty (anonymous) key. */
function authHeaders(credentials: ApiKeyCredentials): Record<string, string> {
	if (gatewayApiBaseUrl(credentials) !== undefined) {
		return { Authorization: `Bearer ${credentials.apiKey}` };
	}
	return credentials.apiKey !== "" ? { "x-api-key": credentials.apiKey } : {};
}

function modelsUrl(credentials: ApiKeyCredentials): string {
	const base = normalizeProviderBaseUrl(
		gatewayApiBaseUrl(credentials) ?? credentials.baseUrl,
		ANTHROPIC_HOST,
		ANTHROPIC_API_VERSION,
	);
	return `${base}/models`;
}

function createAnthropicModelFetcher(
	providerId: ResolvedProviderId,
	includeHostedModels: boolean,
	logger: Logger,
	registry: ProviderRegistry,
) {
	return createCachedModelFetcher<ApiKeyCredentials>({
		providerId,
		resolveUrl: modelsUrl,
		// A gateway and an API key on the same URL list different models.
		cacheKey: (credentials) =>
			`${gatewayApiBaseUrl(credentials) ? "gateway" : "api-key"}\n${modelsUrl(credentials)}`,
		// An empty-string key is the canonical anonymous signal (auth-less
		// custom providers whose endpoint needs no key, e.g. an
		// SSO-authenticating proxy): discovery proceeds without a credential
		// header. Only a MISSING key falls back to the static model list.
		hasCredentials: (credentials) => typeof credentials.apiKey === "string",
		createHeaders: (credentials) => ({
			...authHeaders(credentials),
			"anthropic-version": "2023-06-01",
		}),
		requestCoalescer: registry,
		parseResponse: (data: unknown, credentials) => {
			const typedData = data as { data: Array<{ id: string; display_name: string }> };
			// A gateway lists exactly what it serves, and doesn't offer
			// Anthropic's hosted web search.
			const gateway = gatewayApiBaseUrl(credentials) !== undefined;
			const models = typedData.data.map((model) =>
				buildAnthropicModel(providerId, model.id, model.display_name, !gateway),
			);
			// Append documented models the endpoint doesn't return yet, skipping
			// any that the live list already includes.
			if (includeHostedModels && !gateway) {
				for (const supplemental of SUPPLEMENTAL_MODELS) {
					if (!models.some((model) => model.id === supplemental.id)) {
						models.push(buildAnthropicModel(providerId, supplemental.id, supplemental.name, true));
					}
				}
			}
			return models;
		},
		fallbackModels: [],
		logger,
	});
}

function createAnthropicClientFactory(logger: Logger): ClientFactory {
	return (credentials) => {
		if (credentials.type !== "apikey") {
			throw new Error(`Anthropic provider requires API key credentials, got: ${credentials.type}`);
		}
		const gatewayBaseUrl = gatewayApiBaseUrl(credentials);
		if (gatewayBaseUrl !== undefined) {
			const client = new AnthropicClient(
				{ authToken: credentials.apiKey },
				gatewayBaseUrl,
				credentials.customHeaders,
				logger,
			);
			// A model route's per-request URL must not send the token elsewhere.
			return { chat: (params) => client.chat({ ...params, baseUrl: gatewayBaseUrl }) };
		}
		return new AnthropicClient(
			{ apiKey: credentials.apiKey },
			credentials.baseUrl,
			credentials.customHeaders,
			logger,
		);
	};
}

export function registerAnthropicProvider(registry: ProviderRegistry, logger: Logger): void {
	registry.registerModelFetcher(
		"anthropic",
		createAnthropicModelFetcher("anthropic", true, logger, registry),
	);
	registry.registerClientFactory("anthropic", createAnthropicClientFactory(logger));
}

export function registerCustomAnthropicProvider(
	registry: ProviderRegistry,
	providerId: ResolvedProviderId,
	logger: Logger,
): void {
	registry.registerModelFetcher(
		providerId,
		createAnthropicModelFetcher(providerId, false, logger, registry),
	);
	registry.registerClientFactory("anthropic", createAnthropicClientFactory(logger));
}
