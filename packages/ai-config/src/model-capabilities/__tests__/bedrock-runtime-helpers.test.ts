/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";

import { getBedrockRuntimeModelCapabilities } from "../bedrock-runtime-helpers.js";
import { inferModelCapabilities } from "../infer.js";

describe("getBedrockRuntimeModelCapabilities", () => {
	it.each([
		"us.amazon.ergo-1.0",
		"global.amazon.ergo-1.0",
		"arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0",
	])("matches %s like the bare id", (id) => {
		const bare = getBedrockRuntimeModelCapabilities("amazon.ergo-1.0");

		expect(bare.maxContextLength).toBeDefined();
		expect(getBedrockRuntimeModelCapabilities(id)).toEqual(bare);
	});

	// Converse rejects a request carrying an image the model can't take, so
	// only models documented to accept tool-result images may claim them.
	it.each([
		["us.anthropic.claude-sonnet-4-5-20250929-v1:0", true],
		["us.amazon.nova-pro-v1:0", true],
		["us.amazon.nova-micro-v1:0", false],
		["us.amazon.ergo-1.0", false],
		["moonshotai.kimi-k3", false],
	])("answers image support for %s: %s", (id, images) => {
		expect(getBedrockRuntimeModelCapabilities(id)).toMatchObject({
			supportsImages: images,
			supportsToolResultImages: images,
		});
	});

	it("is what inference uses for Bedrock Runtime ids", () => {
		// Entries inferred from settings (no live discovery) keep Nova's plots.
		expect(inferModelCapabilities("bedrock", "us.amazon.nova-pro-v1:0")).toMatchObject({
			supportsImages: true,
			supportsToolResultImages: true,
		});
		expect(inferModelCapabilities("bedrock", "us.amazon.ergo-1.0").maxContextLength).toBe(
			getBedrockRuntimeModelCapabilities("us.amazon.ergo-1.0").maxContextLength,
		);
	});
});
