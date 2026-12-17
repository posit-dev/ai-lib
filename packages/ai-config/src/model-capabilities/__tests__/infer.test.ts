/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";

import { customModelSchema } from "../../schema.js";
import { getAnthropicModelCapabilities } from "../anthropic-helpers.js";
import { getGeminiModelCapabilities } from "../gemini-helpers.js";
import { inferModelCapabilities } from "../infer.js";
import { getOpenAIModelCapabilities } from "../openai-helpers.js";

type HostedGemmaCase = {
	name: string;
	modelId: string;
};

const HOSTED_GEMMA_CASES = [
	{ name: "dense hosted Gemma", modelId: "gemma-4-31b-it" },
	{ name: "mixture-of-experts hosted Gemma", modelId: "gemma-4-26b-a4b-it" },
] satisfies readonly HostedGemmaCase[];

describe("inferModelCapabilities", () => {
	it("returns the generic baseline for an unknown model on an unknown provider", () => {
		expect(
			inferModelCapabilities("openai-compatible", "totally-unknown-model").operational,
		).toEqual({
			maxContextLength: 128_000,
			supportsTools: true,
			supportsImages: false,
			supportsToolResultImages: false,
			supportsWebSearch: false,
			maxInputTokens: 128_000,
			maxOutputTokens: 16_384,
		});
	});

	it("applies anthropic family inference above the baseline", () => {
		const caps = inferModelCapabilities("anthropic", "claude-opus-4-8");
		expect(caps.maxContextLength).toBe(1_000_000);
		expect(caps.maxOutputTokens).toBe(128_000);
		expect(caps.maxInputTokens).toBe(1_000_000 - 128_000);
		expect(caps.supportsTools).toBe(true);
		expect(caps.supportsToolResultImages).toBe(true);
		expect(caps.family).toBe("claude-4.8");
	});

	it("uses the anthropic table for bedrock ids", () => {
		const caps = inferModelCapabilities("bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0");
		expect(caps.family).toBe("claude-4.5");
		expect(caps.maxContextLength).toBe(200_000);
		expect(caps.maxOutputTokens).toBe(16_000);
		expect(caps.maxInputTokens).toBe(200_000 - 16_000);
	});

	it("derives supportsImages when a table lists image media types but omits the flag", () => {
		// The anthropic and gemini tables set supportedInputMediaTypes but never
		// supportsImages; the derivation must lift the flag above the baseline.
		expect(inferModelCapabilities("anthropic", "claude-opus-4-8").supportsImages).toBe(true);
		expect(inferModelCapabilities("gemini", "gemini-2.5-pro").supportsImages).toBe(true);
	});

	it("derives openai maxInputTokens from the context window", () => {
		const caps = inferModelCapabilities("openai", "gpt-4o");
		expect(caps.maxContextLength).toBe(128_000);
		expect(caps.maxOutputTokens).toBe(16_384);
		expect(caps.maxInputTokens).toBe(128_000 - 16_384);
	});

	it("preserves GPT-5.6 provider facts separately from operational defaults", () => {
		const alias = inferModelCapabilities("openai", "gpt-5.6");
		const sol = inferModelCapabilities("openai", "gpt-5.6-sol");
		expect(alias.facts.maxContextLength).toBe(1_050_000);
		expect(alias.facts.maxOutputTokens).toBe(128_000);
		expect(alias.facts.maxInputTokens).toBe(922_000);
		expect(alias.maxInputTokens).toBe(sol.maxInputTokens);
	});

	it("applies the GPT-6 envelope to bare and dated-suffix IDs", () => {
		for (const modelId of ["gpt-6-sol", "gpt-6-luna", "gpt-6-sol-2026-09-22", "gpt-6.1-terra"]) {
			const caps = inferModelCapabilities("openai", modelId);
			expect(caps.facts.maxContextLength).toBe(1_050_000);
			expect(caps.facts.maxOutputTokens).toBe(128_000);
			expect(caps.facts.maxInputTokens).toBe(1_050_000 - 128_000);
			expect(caps.facts.thinkingEffortLevels).toEqual([
				"off",
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			]);
		}
	});

	it("omits the off/none effort level for GPT-6 Astra", () => {
		for (const modelId of ["gpt-6-astra", "gpt-6-astra-2026-09-08"]) {
			const caps = inferModelCapabilities("openai", modelId);
			expect(caps.facts.maxContextLength).toBe(1_050_000);
			expect(caps.facts.thinkingEffortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
		}
	});

	it("omits off but allows max for GPT-6.1 Sol on OpenAI and Bedrock", () => {
		for (const [providerId, modelId] of [
			["openai", "gpt-6.1-sol"],
			["openai", "gpt-6.1-sol-2026-09-29"],
			["bedrock", "openai.gpt-6.1-sol"],
			["bedrock", "openai.gpt-6.1-sol-2026-09-29"],
		]) {
			const levels = inferModelCapabilities(providerId, modelId).facts.thinkingEffortLevels;
			expect(levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
		}
	});

	it("keeps provider-owned GPT-6 capacities while sharing reasoning levels", () => {
		const openai = inferModelCapabilities("openai", "gpt-6.1-sol");
		const bedrock = inferModelCapabilities("bedrock", "openai.gpt-6.1-sol");
		expect(openai.facts.maxContextLength).toBe(1_050_000);
		expect(openai.facts.maxOutputTokens).toBe(128_000);
		expect(openai.facts.maxInputTokens).toBe(1_050_000 - 128_000);
		expect(bedrock.facts.maxContextLength).toBe(1_000_000);
		expect(bedrock.facts.maxInputTokens).toBeUndefined();
		expect(bedrock.facts.maxOutputTokens).toBe(131_072);
	});

	it("omits off but allows max for GPT-6 IDs without a documented none effort", () => {
		for (const name of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.2"]) {
			for (const [providerId, modelId] of [
				["openai", name],
				["bedrock", `openai.${name}`],
			]) {
				const levels = inferModelCapabilities(providerId, modelId).facts.thinkingEffortLevels;
				expect(levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
			}
		}
	});

	it("keeps off for GPT-6 models that document none, on OpenAI and Bedrock", () => {
		for (const name of ["gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra-2026-10-27"]) {
			for (const [providerId, modelId] of [
				["openai", name],
				["bedrock", `openai.${name}`],
			]) {
				const levels = inferModelCapabilities(providerId, modelId).facts.thinkingEffortLevels;
				expect(levels).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
			}
		}
	});

	it("keeps Mantle GPT-5.6 output unknown while completing the operational view", () => {
		const caps = inferModelCapabilities("bedrock", "openai.gpt-5.6-sol");
		expect(caps.facts.maxContextLength).toBe(1_000_000);
		expect(caps.facts.maxInputTokens).toBeUndefined();
		expect(caps.facts.maxOutputTokens).toBeUndefined();
		expect(caps.operational.maxInputTokens).toBe(128_000);
		expect(caps.operational.maxOutputTokens).toBe(16_384);
	});

	it("uses the DeepSeek input limit as the window even for unknown models", () => {
		const caps = inferModelCapabilities("deepseek", "deepseek-unknown");
		expect(caps.maxInputTokens).toBe(1_000_000);
		expect(caps.maxContextLength).toBe(1_000_000);
		expect(caps.supportsTools).toBe(true);
		expect(caps.supportsImages).toBe(false);
	});

	it("resolves legacy DeepSeek Flash aliases to the current model", () => {
		const flash = inferModelCapabilities("deepseek", "deepseek-flash");
		for (const alias of ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]) {
			expect(inferModelCapabilities("deepseek", alias)).toEqual(flash);
		}
	});

	it("resolves snowflake claude ids to the anthropic-messages protocol", () => {
		expect(inferModelCapabilities("snowflake-cortex", "claude-sonnet-4-5").protocol).toBe(
			"anthropic-messages",
		);
	});

	it("resolves snowflake non-claude ids to openai-chat and strips the openai- prefix", () => {
		const caps = inferModelCapabilities("snowflake-cortex", "openai-gpt-4o");
		expect(caps.protocol).toBe("openai-chat");
		expect(caps.family).toBe("gpt-4o"); // OpenAI table matched after the strip
	});

	it("sets no protocol for non-snowflake providers", () => {
		expect(inferModelCapabilities("anthropic", "claude-sonnet-4-5").protocol).toBeUndefined();
	});

	it("passes gemma thinking levels through the positai family", () => {
		const caps = inferModelCapabilities("positai", "google/gemma-4-27b-it");
		expect(caps.thinkingEffortLevels).toEqual(["off", "on"]);
	});

	it("resolves Baseten Model APIs models through the positai family", () => {
		const glm = inferModelCapabilities("positai", "zai-org/GLM-5.2");
		expect(glm.family).toBe("glm");
		expect(glm.thinkingEffortLevels).toEqual(["off", "on"]);
		expect(glm.supportsImages).toBe(false);
		expect(glm.maxContextLength).toBe(256_000);

		const kimi = inferModelCapabilities("positai", "moonshotai/Kimi-K2.7-Code");
		expect(kimi.family).toBe("kimi");
		expect(kimi.thinkingEffortLevels).toEqual(["off", "on"]);
		// The table lists image media types without the flag; the derivation
		// must lift supportsImages for this vision-capable model.
		expect(kimi.supportsImages).toBe(true);
		expect(kimi.maxContextLength).toBe(262_000);

		const kimiK3 = inferModelCapabilities("positai", "moonshotai/Kimi-K3");
		expect(kimiK3.maxContextLength).toBe(250_000);
		expect(kimiK3.maxInputTokens).toBe(250_000);
		expect(kimiK3.maxOutputTokens).toBe(131_072);
	});

	it("omits requiresChatTemplateKwargs so the result fits a models.custom entry", () => {
		// The Gemma table sets this runtime-only flag, but the strict custom-model
		// schema rejects it; inferModelCapabilities must not surface it.
		const caps = inferModelCapabilities("positai", "google/gemma-4-27b-it");
		expect(caps).not.toHaveProperty("requiresChatTemplateKwargs");
	});

	it("produces a spread that validates against the strict customModelSchema", () => {
		// The migration use case: { id, name, ...inferModelCapabilities(...) } must
		// parse. Gemma is the regression case — its table sets a key the schema
		// rejects. Cover a representative id per provider family.
		for (const [providerId, modelId] of [
			["positai", "google/gemma-4-27b-it"],
			["positai", "zai-org/GLM-5.2"],
			["positai", "moonshotai/Kimi-K2.7-Code"],
			["anthropic", "claude-opus-4-8"],
			["openai", "gpt-4o"],
			["gemini", "gemini-2.5-pro"],
			["deepseek", "deepseek-v4-pro"],
			["snowflake-cortex", "claude-sonnet-4-5"],
			["snowflake-cortex", "openai-gpt-5.2"],
			["google-vertex", "gemini-2.5-pro"],
			["openai-compatible", "totally-unknown-model"],
		] as const) {
			const result = customModelSchema.safeParse({
				id: modelId,
				name: modelId,
				...inferModelCapabilities(providerId, modelId).operational,
			});
			expect(result.success, `${providerId}/${modelId}: ${result.error?.message}`).toBe(true);
		}
	});

	it("serves snowflake catalog models with the upstream windows and output limits", () => {
		// Cortex routes Claude through the Anthropic Messages API; limits are the
		// upstream tables', whatever Cortex may actually cap.
		const upstreamClaude = getAnthropicModelCapabilities("claude-opus-4-8");
		const caps = inferModelCapabilities("snowflake-cortex", "claude-opus-4-8");
		expect(caps.protocol).toBe("anthropic-messages");
		expect(caps.maxContextLength).toBe(upstreamClaude?.maxContextLength);
		expect(caps.maxOutputTokens).toBe(upstreamClaude?.maxOutputTokens);
		expect(caps.supportsToolResultImages).toBe(true);
		expect(caps.family).toBe(upstreamClaude?.family);

		// Chat Completions models likewise, with Cortex's `openai-` prefix stripped.
		const upstreamOpenai = getOpenAIModelCapabilities("gpt-5.6-sol");
		const openai = inferModelCapabilities("snowflake-cortex", "openai-gpt-5.6-sol");
		expect(openai.protocol).toBe("openai-chat");
		expect(openai.maxContextLength).toBe(upstreamOpenai?.maxContextLength);
		expect(openai.maxOutputTokens).toBe(upstreamOpenai?.maxOutputTokens);
		expect(openai.maxInputTokens).toBe(openai.maxContextLength - openai.maxOutputTokens);
		expect(openai.supportsImages).toBe(true); // gpt-5.x accepts images
		expect(openai.supportsToolResultImages).toBe(false);
	});

	it("falls back to conservative windows for snowflake ids outside the catalog", () => {
		const claude = inferModelCapabilities("snowflake-cortex", "claude-poet-9");
		expect(claude.protocol).toBe("anthropic-messages");
		expect(claude.maxContextLength).toBe(200_000);
		// No explicit Anthropic rule matches, so the helper's optimistic 64k
		// default is rejected in favor of the conservative fallback.
		expect(claude.maxOutputTokens).toBe(16_384);
		expect(claude.maxInputTokens).toBe(200_000 - 16_384);
		expect(claude.supportsToolResultImages).toBe(true);

		const other = inferModelCapabilities("snowflake-cortex", "openai-gpt-oss-120b");
		expect(other.protocol).toBe("openai-chat");
		expect(other.maxContextLength).toBe(128_000);
		expect(other.maxOutputTokens).toBe(16_384); // conservative fallback
		expect(other.maxInputTokens).toBe(128_000 - 16_384);
		expect(other.supportsToolResultImages).toBe(false);
	});

	it.each(HOSTED_GEMMA_CASES)(
		"resolves a $name through the gemini endpoint composition",
		({ modelId }) => {
			const caps = inferModelCapabilities("gemini", modelId);
			expect(caps.family).toBe("gemma-4");
			expect(caps.maxInputTokens).toBe(262_144);
			expect(caps.maxContextLength).toBe(262_144);
			expect(caps.maxOutputTokens).toBe(32_768);
			// Product-level vocabulary; the bridge maps off→minimal on the wire.
			expect(caps.thinkingEffortLevels).toEqual(["off", "high"]);
			expect(caps.supportsTools).toBe(true);
			expect(caps.supportsImages).toBe(true);
			expect(caps.supportsToolResultImages).toBe(true);
			expect(caps.supportedInputMediaTypes).toEqual([
				"image/png",
				"image/jpeg",
				"image/gif",
				"image/webp",
				"application/pdf",
			]);
		},
	);

	it("gives gemini-3.7 models low/medium/high only (3.7-flash rejects minimal)", () => {
		const caps = inferModelCapabilities("gemini", "gemini-3.7-flash");
		expect(caps.family).toBe("gemini-3");
		expect(caps.thinkingEffortLevels).toEqual(["low", "medium", "high"]);
		// The generic 3.x rule still adds minimal for other 3.x models
		expect(inferModelCapabilities("gemini", "gemini-3.6-flash").thinkingEffortLevels).toEqual([
			"minimal",
			"low",
			"medium",
			"high",
		]);
	});

	it("gives gemini-3.8-flash low/medium/high only (rejects minimal, like 3.7)", () => {
		const caps = inferModelCapabilities("gemini", "gemini-3.8-flash");
		expect(caps.family).toBe("gemini-3");
		expect(caps.thinkingEffortLevels).toEqual(["low", "medium", "high"]);
		expect(caps.maxInputTokens).toBe(1_000_000);
		expect(caps.maxContextLength).toBe(1_000_000);
		expect(caps.maxOutputTokens).toBe(65_536);
	});

	it("gives future Flash versions the newest Flash levels (no minimal)", () => {
		const caps = inferModelCapabilities("gemini", "gemini-3.9-flash");
		expect(caps.family).toBe("gemini-3");
		expect(caps.thinkingEffortLevels).toEqual(["low", "medium", "high"]);
	});

	it("keeps hosted-Gemma semantics out of google-vertex and the shared gemini table", () => {
		// Vertex does not serve the hosted-Gemma contract: a gemma id falls
		// through to the conservative baseline.
		const vertex = inferModelCapabilities("google-vertex", "gemma-4-31b-it");
		expect(vertex.family).toBeUndefined();
		expect(vertex.thinkingEffortLevels).toBeUndefined();
		expect(vertex.maxContextLength).toBe(128_000);

		// The shared Gemini-family table (also used by provider-agnostic core
		// inference and VS Code LM discovery) still rejects bare gemma ids.
		expect(getGeminiModelCapabilities("gemma-4-31b-it")).toBeUndefined();
	});

	it("infers google-vertex gemini models from the gemini table", () => {
		const caps = inferModelCapabilities("google-vertex", "gemini-2.5-pro");
		expect(caps.maxContextLength).toBe(1_000_000);
		expect(caps.supportsImages).toBe(true);
		expect(caps.family).toBe("gemini-2.5");
	});

	it("infers google-vertex anthropic partner models, stripping resource prefixes", () => {
		const caps = inferModelCapabilities(
			"google-vertex",
			"publishers/anthropic/models/claude-opus-4-7",
		);
		expect(caps.family).toBe("claude-4.7");
		expect(caps.maxContextLength).toBe(1_000_000);
		expect(caps.supportsImages).toBe(true);
	});
});

describe("inferModelCapabilities — opencode", () => {
	it("gives unknown opencode models conservative defaults with no protocol stamp", () => {
		// A custom/override model id on the single `opencode` provider still
		// gets the conservative OpenCode defaults.
		const caps = inferModelCapabilities("opencode", "some-future-model");
		expect(caps.operational.supportsTools).toBe(true);
		expect(caps.operational.supportsImages).toBe(false);
		// No stamp: the chat client applies its constructor-default apiMode.
		expect(caps.facts.protocol).toBeUndefined();
		expect(caps.facts.maxContextLength).toBe(128_000);
	});

	it("applies probe-verified table overrides above the defaults", () => {
		// Mechanism coverage: one table row proves the override path; other
		// rows ride on it.
		expect(inferModelCapabilities("opencode", "mimo-v2.5-free").supportsImages).toBe(true);
	});
});
