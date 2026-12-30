/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025-2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import {
	getOpenAIModelCapabilities,
	OPENAI_API_VERSION,
	OPENAI_HOST,
	openaiMaxInputTokens,
} from "ai-config";
import type { ResolvedProviderId } from "ai-config";

import { OpenAIClient } from "../model-clients/OpenAIClient.js";
import type { Logger, ModelInfo } from "../types.js";
import type { ApiKeyCredentials } from "../types.js";
import { normalizeProviderBaseUrl } from "../utils.js";
import { createCachedModelFetcher } from "./cached-model-fetcher.js";
import { getOpenAIModelName } from "./openai-model-names.js";
import type { ClientFactory, ProviderRegistry } from "./ProviderRegistry.js";

/** Default capabilities for unrecognized OpenAI models (GPT-3.5, unknown) */
const OPENAI_DEFAULT_CAPABILITIES = {
	supportsTools: true,
	supportsImages: false,
	supportsToolResultImages: false,
	maxContextLength: 128000,
	maxOutputTokens: 16384,
};

// Static fallback models for Responses API - current as of September 2026
// Only includes models confirmed to support Responses API
const OPENAI_FALLBACK_IDS = [
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6.1-sol",
	"gpt-6.1-terra",
	"gpt-6.2-sol",
	"gpt-6.2-astra",
	"gpt-6.3-astra",
	"gpt-6-luna",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.4-nano",
	"gpt-5.4-pro",
	"gpt-5-chat-latest",
];

function buildOpenAIModel(providerId: ResolvedProviderId, id: string, name: string): ModelInfo {
	const facts = getOpenAIModelCapabilities(id) ?? {};
	const caps = {
		...OPENAI_DEFAULT_CAPABILITIES,
		...facts,
	};

	return {
		id,
		name,
		providerId,
		vendor: "openai",
		family: caps.family,
		maxInputTokens: openaiMaxInputTokens(caps),
		maxOutputTokens: caps.maxOutputTokens,
		capabilityFacts: {
			maxContextLength: facts.maxContextLength,
			maxInputTokens: openaiMaxInputTokens(facts),
			maxOutputTokens: facts.maxOutputTokens,
		},
		supportsTools: caps.supportsTools,
		supportsImages: caps.supportsImages,
		supportedInputMediaTypes: caps.supportedInputMediaTypes,
		supportsToolResultImages: caps.supportsToolResultImages,
		maxContextLength: caps.maxContextLength,
		thinkingEffortLevels: caps.thinkingEffortLevels,
		supportsWebSearch: false,
	};
}

function createOpenAIModelFetcher(
	providerId: ResolvedProviderId,
	includeHostedModels: boolean,
	logger: Logger,
	registry: ProviderRegistry,
) {
	return createCachedModelFetcher<ApiKeyCredentials>({
		providerId,
		resolveUrl: (credentials) => {
			const base = normalizeProviderBaseUrl(credentials.baseUrl, OPENAI_HOST, OPENAI_API_VERSION);
			return `${base}/models`;
		},
		hasCredentials: (credentials) => Boolean(credentials.apiKey),
		createHeaders: (credentials) => ({
			Authorization: `Bearer ${credentials.apiKey}`,
		}),
		requestCoalescer: registry,
		parseResponse: (data) => {
			const typedData = data as {
				data: Array<{ id: string; object: string; owned_by: string }>;
			};
			// Filter to GPT-4+ and o-series models (skip embeddings, audio, GPT-3.5,
			// etc.); later generations are admitted so they list before a table update.
			const chatModels = typedData.data.filter(
				(model) =>
					(Number(/^gpt-(\d+)/.exec(model.id)?.[1] ?? 0) >= 4 || model.id.startsWith("o")) &&
					!model.id.includes("instruct"), // Exclude legacy instruct models
			);

			return chatModels.map((model) =>
				buildOpenAIModel(providerId, model.id, getOpenAIModelName(model.id)),
			);
		},
		fallbackModels: includeHostedModels
			? OPENAI_FALLBACK_IDS.map((id) => buildOpenAIModel(providerId, id, getOpenAIModelName(id)))
			: [],
		logger,
	});
}

const openAIClientFactory: ClientFactory = (credentials) => {
	if (credentials.type !== "apikey") {
		throw new Error(`OpenAI provider requires API key credentials, got: ${credentials.type}`);
	}
	return new OpenAIClient({
		apiKey: credentials.apiKey,
		baseUrl: credentials.baseUrl,
		apiMode: "responses",
		customHeaders: credentials.customHeaders,
		enforcesStrictTools: true,
	});
};

export function registerOpenAIProvider(registry: ProviderRegistry, logger: Logger): void {
	registry.registerModelFetcher(
		"openai",
		createOpenAIModelFetcher("openai", true, logger, registry),
	);
	registry.registerClientFactory("openai", openAIClientFactory);
}

export function registerCustomOpenAIProvider(
	registry: ProviderRegistry,
	providerId: ResolvedProviderId,
	logger: Logger,
): void {
	registry.registerModelFetcher(
		providerId,
		createOpenAIModelFetcher(providerId, false, logger, registry),
	);
	registry.registerClientFactory("openai", openAIClientFactory);
}
