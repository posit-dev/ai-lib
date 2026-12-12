/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type { InferredModelCapabilities } from "../types.js";

/**
 * Model traits that hold for a GPT-6 model on every endpoint that serves it.
 * Deliberately excludes token limits, routing, and web search: those are
 * endpoint policy owned by each provider helper.
 */
export type Gpt6ModelProfile = Required<
	Pick<
		InferredModelCapabilities,
		| "family"
		| "supportsTools"
		| "supportsImages"
		| "supportedInputMediaTypes"
		| "supportsToolResultImages"
		| "thinkingEffortLevels"
	>
>;

const GPT6_NO_OFF_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const GPT6_EFFORT_LEVELS = ["off", ...GPT6_NO_OFF_EFFORT_LEVELS];
// The product's "off" maps onto OpenAI's "none" effort (the OpenAI client
// omits reasoning_effort; Bedrock Mantle sends the wire value "none").
// Most GPT-6 models don't offer "none", so "off" is the exception: only models
// whose OpenAI page documents it are listed here. Every other GPT-6 ID,
// including unknown future ones, gets no "off". A wrong guess in that direction
// costs little: with built-in metadata, the host maps a stored "off" to the
// lowest level ("low") rather than sending the unsupported "none", so the
// model still spends some reasoning tokens.
// Sources:
// https://developers.openai.com/api/docs/models/gpt-6-sol
// https://developers.openai.com/api/docs/models/gpt-6-luna
// https://developers.openai.com/api/docs/models/gpt-6.1-terra
// This is a model property, so it applies to the bare ID and its dated
// snapshots, but not to other suffixes (`gpt-6-solar`, `gpt-6-sol-preview`).
const GPT6_NONE_EFFORT_MODEL = /^gpt-6(?:-sol|-luna|\.1-terra)(?:-\d{4}-\d{2}-\d{2})?$/;
const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"];

/**
 * Shared GPT-6 traits for a canonical, unprefixed OpenAI model ID, or
 * `undefined` for IDs outside the GPT-6 family. Provider helpers strip any
 * vendor namespace first and layer their own endpoint limits on top.
 */
export function getGpt6ModelProfile(modelId: string): Gpt6ModelProfile | undefined {
	if (!modelId.startsWith("gpt-6")) return undefined;
	return {
		family: "gpt-6",
		supportsTools: true,
		supportsImages: true,
		supportedInputMediaTypes: IMAGE_MEDIA_TYPES,
		supportsToolResultImages: true,
		thinkingEffortLevels: GPT6_NONE_EFFORT_MODEL.test(modelId)
			? GPT6_EFFORT_LEVELS
			: GPT6_NO_OFF_EFFORT_LEVELS,
	};
}
