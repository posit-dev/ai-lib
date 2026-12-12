/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { BEDROCK_FALLBACK_CONTEXT_LENGTH } from "./bedrock-defaults.js";
import { getBedrockRuntimeModelCapabilities } from "./bedrock-runtime-helpers.js";

/**
 * Output cap for an id the Bedrock Runtime lookup has no limits for, such as a
 * non-Claude model the gateway lists. Deliberately conservative: an
 * under-reported cap wastes budget, an over-reported one produces API errors.
 * The context window falls back to {@link BEDROCK_FALLBACK_CONTEXT_LENGTH}.
 */
const FALLBACK_MAX_OUTPUT_TOKENS = 4_096;

/**
 * Capabilities of a Bedrock model served through a Connect gateway route.
 * Every field is resolved — `family`, `thinkingEffortLevels`, and
 * `supportedInputMediaTypes` are `undefined` when the lookup knows nothing
 * about them for the id, not absent.
 */
export interface ConnectBedrockModelCapabilities {
	family: string | undefined;
	thinkingEffortLevels: string[] | undefined;
	maxContextLength: number;
	maxInputTokens: number;
	maxOutputTokens: number;
	supportsTools: boolean;
	supportsImages: boolean;
	supportsToolResultImages: boolean;
	supportedInputMediaTypes: string[] | undefined;
	supportsWebSearch: false;
}

/**
 * Resolve the capabilities a Connect Bedrock gateway serves a model with.
 *
 * Limits, family, thinking levels, and image support come from the same
 * Bedrock Runtime lookup the direct provider uses, so the two agree. Accepts
 * any model id, so callers never have to handle an unknown-model case (see
 * the fallbacks above).
 */
export function getConnectBedrockModelCapabilities(
	modelId: string,
): ConnectBedrockModelCapabilities {
	const caps = getBedrockRuntimeModelCapabilities(modelId);
	const maxContextLength = caps.maxContextLength ?? BEDROCK_FALLBACK_CONTEXT_LENGTH;
	const maxOutputTokens = caps.maxOutputTokens ?? FALLBACK_MAX_OUTPUT_TOKENS;
	return {
		family: caps.family,
		thinkingEffortLevels: caps.thinkingEffortLevels,
		maxContextLength,
		maxInputTokens: caps.maxInputTokens ?? maxContextLength - maxOutputTokens,
		maxOutputTokens,
		supportsTools: true,
		supportsImages: caps.supportsImages,
		supportsToolResultImages: caps.supportsToolResultImages,
		supportedInputMediaTypes: caps.supportedInputMediaTypes,
		supportsWebSearch: false,
	};
}
