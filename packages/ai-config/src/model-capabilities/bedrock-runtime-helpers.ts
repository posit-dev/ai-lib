/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type { InferredModelCapabilities } from "../types.js";
import { getAnthropicModelCapabilities } from "./anthropic-helpers.js";

/** Input media types Nova models accept on the Converse API. */
const NOVA_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"];

// Matched by containment so bare, inference-profile (`us.`, `global.`), and
// ARN forms that contain the model id all match. Application-profile ARNs are
// opaque and match nothing.
const ERGO = /(?:^|[./:])amazon\.ergo-/;
// Nova Micro is text-only.
const NOVA_WITH_IMAGES = /(?:^|[./:])amazon\.nova-(?!micro)/;

// Amazon Ergo 1.0 model card (checked 2026-12-11):
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html
// Text input only. Input and output share one window, as in the Claude table.
const ERGO_CONTEXT = 1_000_000;
const ERGO_OUTPUT = 131_072;

/**
 * Capabilities of a model served on the Bedrock Runtime endpoint (Converse,
 * or Anthropic Messages for Claude), keyed by model id. Shared by direct
 * Bedrock discovery, `inferModelCapabilities`, and the Posit Connect Bedrock
 * gateway so they agree on every fact it answers.
 *
 * Image flags are always answered. Converse accepts images in tool results
 * only from Claude and Nova (AWS `ToolResultContentBlock` reference), so every
 * other model, known or not, gets neither user-message nor tool-result images:
 * understating costs a plot, overstating fails the request. Token limits are
 * present only for models the tables know; callers apply their own fallbacks.
 */
export function getBedrockRuntimeModelCapabilities(
	modelId: string,
): Partial<InferredModelCapabilities> & {
	supportsImages: boolean;
	supportsToolResultImages: boolean;
} {
	const claude = getAnthropicModelCapabilities(modelId);
	if (claude) {
		return { ...claude, supportsImages: true, supportsToolResultImages: true };
	}
	if (ERGO.test(modelId)) {
		return {
			maxContextLength: ERGO_CONTEXT,
			maxInputTokens: ERGO_CONTEXT - ERGO_OUTPUT,
			maxOutputTokens: ERGO_OUTPUT,
			supportsImages: false,
			supportsToolResultImages: false,
		};
	}
	if (NOVA_WITH_IMAGES.test(modelId)) {
		return {
			supportsImages: true,
			supportsToolResultImages: true,
			supportedInputMediaTypes: [...NOVA_MEDIA_TYPES],
		};
	}
	return { supportsImages: false, supportsToolResultImages: false };
}
