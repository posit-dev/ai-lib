/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Context window assumed for a Bedrock model whose id the capability tables do
 * not recognize. Shared by the direct Bedrock provider and the Posit Connect
 * Bedrock gateway so both report the same value.
 */
export const BEDROCK_FALLBACK_CONTEXT_LENGTH = 200_000;

/**
 * Whether to offer tool use for a Bedrock model on the Converse API. Tool use
 * is reliable only for Anthropic and Amazon models, and only when the model
 * streams responses. Shared by the direct Bedrock provider and the Posit
 * Connect Bedrock gateway.
 */
export function supportsBedrockConverseTools(
	vendor: string,
	responseStreamingSupported: boolean | undefined,
): boolean {
	return Boolean(responseStreamingSupported && (vendor === "anthropic" || vendor === "amazon"));
}
