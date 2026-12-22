/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import {
	getGeminiInteractionsProfile,
	hasGeminiInteractionsProfile,
	isGeminiApiChatModel,
} from "../model-capabilities/gemini-interactions.js";
import {
	buildInteractionsOptions,
	extractPreviousInteractionId,
	filterUnsignedReasoning,
} from "../model-clients/GeminiClient.js";

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------
describe("hasGeminiInteractionsProfile", () => {
	it("accepts profiled chat models", () => {
		expect(hasGeminiInteractionsProfile("gemini-2.5-pro")).toBe(true);
		expect(hasGeminiInteractionsProfile("gemini-3.5-flash")).toBe(true);
		expect(hasGeminiInteractionsProfile("gemma-4-31b-it")).toBe(true);
	});

	it("rejects unprofiled models (fail-closed for thinking only)", () => {
		expect(hasGeminiInteractionsProfile("gemini-3-pro-preview")).toBe(false);
		expect(hasGeminiInteractionsProfile("gemini-2.0-flash")).toBe(false);
		expect(hasGeminiInteractionsProfile("gemini-2.5-flash-image")).toBe(false);
		expect(hasGeminiInteractionsProfile("gemma-3-27b-it")).toBe(false);
		expect(hasGeminiInteractionsProfile("unknown-model")).toBe(false);
	});

	it("follows getGeminiInteractionsProfile for inherited profiles", () => {
		expect(hasGeminiInteractionsProfile("gemini-3.9-flash")).toBe(true);
	});
});

describe("getGeminiInteractionsProfile inheritance", () => {
	it.each([
		{ id: "gemini-3.9-flash", donor: "gemini-3.8-flash" },
		{ id: "gemini-3.10-flash", donor: "gemini-3.8-flash" },
		{ id: "gemini-4-pro", donor: "gemini-3.1-pro-preview" },
		// Equal version: an alias of the newest profiled id
		{ id: "gemini-3.1-pro", donor: "gemini-3.1-pro-preview" },
		// Gemini 4 names are variants too, so suffixed ids and later versions inherit
		{ id: "gemini-4-argon-cyber-permissive", donor: "gemini-4-argon" },
		{ id: "gemini-4.1-hydrogen", donor: "gemini-4-hydrogen" },
	])("$id inherits the newest same-variant profile", ({ id, donor }) => {
		const profile = getGeminiInteractionsProfile(id);
		expect(profile).toBeDefined();
		expect(profile).toEqual(getGeminiInteractionsProfile(donor));
	});

	it.each([
		// Older than the newest Pro profile (3.1): level sets aren't monotone
		"gemini-3-pro-preview",
		// Older than the newest Flash profile (3.8)
		"gemini-2.5-flash-preview-09-2025",
		// Non-chat id at the newest Flash-Lite version
		"gemini-3.1-flash-lite-image",
		// No recognized variant or not a Gemini variant id
		"gemini-4-ultra",
		"gemini-flash-latest",
		"gemma-5-8b-it",
	])("%s stays unprofiled", (id) => {
		expect(getGeminiInteractionsProfile(id)).toBeUndefined();
	});
});

describe("getGeminiInteractionsProfile", () => {
	it("2.5 Pro: low/medium/high only", () => {
		const pro = getGeminiInteractionsProfile("gemini-2.5-pro");
		expect(pro).toBeDefined();
		expect(pro!.effortToWireLevel).toEqual({ low: "low", medium: "medium", high: "high" });
	});

	it("2.5 Flash: low/medium/high only (no minimal, no off)", () => {
		const flash = getGeminiInteractionsProfile("gemini-2.5-flash");
		expect(flash).toBeDefined();
		expect(flash!.effortToWireLevel).toEqual({ low: "low", medium: "medium", high: "high" });
	});

	it("2.5 Flash-Lite: low/medium/high only (no minimal on Interactions API)", () => {
		const lite = getGeminiInteractionsProfile("gemini-2.5-flash-lite");
		expect(lite).toBeDefined();
		expect(lite!.effortToWireLevel).toEqual({ low: "low", medium: "medium", high: "high" });
	});

	it("3-flash-preview: supports minimal thinkingLevel", () => {
		const flash3 = getGeminiInteractionsProfile("gemini-3-flash-preview");
		expect(flash3).toBeDefined();
		expect(flash3!.effortToWireLevel).toEqual({
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
		});
	});

	it("3.5-flash: supports minimal thinkingLevel", () => {
		const flash35 = getGeminiInteractionsProfile("gemini-3.5-flash");
		expect(flash35).toBeDefined();
		expect(flash35!.effortToWireLevel).toEqual({
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
		});
	});

	it("3.8-flash: low/medium/high only (rejects minimal)", () => {
		const flash38 = getGeminiInteractionsProfile("gemini-3.8-flash");
		expect(flash38).toBeDefined();
		expect(flash38!.effortToWireLevel).toEqual({ low: "low", medium: "medium", high: "high" });
	});

	it("Gemma 4: binary thinking maps product off→minimal, high→high", () => {
		for (const modelId of ["gemma-4-31b-it", "gemma-4-26b-a4b-it"]) {
			const profile = getGeminiInteractionsProfile(modelId);
			expect(profile).toBeDefined();
			expect(profile!.effortToWireLevel).toEqual({ off: "minimal", high: "high" });
		}
	});

	it("returns undefined for ineligible models", () => {
		expect(getGeminiInteractionsProfile("gemini-2.0-flash")).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Discovery gate (fail-open)
// ---------------------------------------------------------------------------
describe("isGeminiApiChatModel", () => {
	const CHAT_METHODS = ["generateContent", "countTokens"];

	it("accepts versioned Gemini and Gemma chat IDs, profiled or not", () => {
		expect(isGeminiApiChatModel("gemini-2.5-pro", CHAT_METHODS)).toBe(true);
		expect(isGeminiApiChatModel("gemini-3.6-flash", CHAT_METHODS)).toBe(true);
		expect(isGeminiApiChatModel("gemma-4-31b-it", CHAT_METHODS)).toBe(true);
		// Unprofiled but chat-shaped: fail-open
		expect(isGeminiApiChatModel("gemini-3.5-flash-lite", CHAT_METHODS)).toBe(true);
		expect(isGeminiApiChatModel("gemini-9.9-flash", CHAT_METHODS)).toBe(true);
		expect(isGeminiApiChatModel("gemma-5-8b-it", CHAT_METHODS)).toBe(true);
	});

	it("accepts chat-shaped IDs when generation methods are absent", () => {
		expect(isGeminiApiChatModel("gemini-3.6-flash")).toBe(true);
	});

	it("rejects non-versioned families by name", () => {
		expect(isGeminiApiChatModel("gemini-embedding-001", ["embedContent", "countTokens"])).toBe(
			false,
		);
		expect(isGeminiApiChatModel("gemini-robotics-er-2-preview", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-omni-flash-preview", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("deep-research-pro-preview-12-2025", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("unknown-model", CHAT_METHODS)).toBe(false);
	});

	it("rejects -latest aliases to avoid duplicate picker entries", () => {
		expect(isGeminiApiChatModel("gemini-flash-latest", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-pro-latest", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-flash-lite-latest", CHAT_METHODS)).toBe(false);
	});

	it("rejects non-chat suffixes that still report generateContent", () => {
		expect(isGeminiApiChatModel("gemini-3-pro-image", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-3.1-flash-image-preview", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-3.1-flash-lite-image", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-2.5-flash-preview-tts", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-3.1-flash-tts-preview", CHAT_METHODS)).toBe(false);
		expect(isGeminiApiChatModel("gemini-2.5-computer-use-preview-10-2025", CHAT_METHODS)).toBe(
			false,
		);
	});

	it("rejects models without generateContent when methods are reported", () => {
		// Audio/live/streaming models report only bidiGenerateContent
		expect(
			isGeminiApiChatModel("gemini-2.5-flash-native-audio-latest", [
				"countTokens",
				"bidiGenerateContent",
			]),
		).toBe(false);
		expect(isGeminiApiChatModel("gemini-3.1-flash-live-preview", ["bidiGenerateContent"])).toBe(
			false,
		);
		expect(isGeminiApiChatModel("gemini-3.5-live-translate-preview", ["bidiGenerateContent"])).toBe(
			false,
		);
	});
});

// ---------------------------------------------------------------------------
// Interaction ID Extraction
// ---------------------------------------------------------------------------
describe("extractPreviousInteractionId", () => {
	it("returns null for empty messages", () => {
		const result = extractPreviousInteractionId([]);
		expect(result.previousInteractionId).toBeNull();
		expect(result.deltaStartIndex).toBe(0);
	});

	it("returns null when no assistant messages have interactionId", () => {
		const messages: ModelMessage[] = [
			{ role: "user", content: [{ type: "text", text: "hello" }] },
			{ role: "assistant", content: [{ type: "text", text: "hi" }] },
		];
		const result = extractPreviousInteractionId(messages);
		expect(result.previousInteractionId).toBeNull();
	});

	it("extracts message-level interactionId", () => {
		const messages: ModelMessage[] = [
			{ role: "user", content: [{ type: "text", text: "hello" }] },
			{
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				providerOptions: {
					providerMetadata: {
						google: { interactionId: "int-123" },
					},
				},
			},
			{ role: "user", content: [{ type: "text", text: "followup" }] },
		];
		const result = extractPreviousInteractionId(messages);
		expect(result.previousInteractionId).toBe("int-123");
		expect(result.deltaStartIndex).toBe(2); // after the assistant message
	});

	it("extracts part-level interactionId from reasoning parts", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "thinking...",
						providerOptions: {
							google: { interactionId: "int-456", signature: "sig" },
						},
					},
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = extractPreviousInteractionId(messages);
		expect(result.previousInteractionId).toBe("int-456");
		expect(result.deltaStartIndex).toBe(1);
	});

	it("returns the most recent interactionId", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: "first" }],
				providerOptions: {
					providerMetadata: {
						google: { interactionId: "old-id" },
					},
				},
			},
			{ role: "user", content: [{ type: "text", text: "next" }] },
			{
				role: "assistant",
				content: [{ type: "text", text: "second" }],
				providerOptions: {
					providerMetadata: {
						google: { interactionId: "new-id" },
					},
				},
			},
			{ role: "user", content: [{ type: "text", text: "third" }] },
		];
		const result = extractPreviousInteractionId(messages);
		expect(result.previousInteractionId).toBe("new-id");
		expect(result.deltaStartIndex).toBe(3);
	});

	it("treats compaction boundary as hard stop", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: "compaction summary" }],
				providerOptions: {
					providerMetadata: {
						google: { interactionId: "compaction-id" },
						positai: { isCompactionSummary: true },
					},
				},
			},
			{ role: "user", content: [{ type: "text", text: "hello after compact" }] },
		];
		const result = extractPreviousInteractionId(messages);
		expect(result.previousInteractionId).toBeNull();
		expect(result.deltaStartIndex).toBe(0);
	});

	it("chains from post-compaction response (not the summary)", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: "compaction summary" }],
				providerOptions: {
					providerMetadata: {
						google: { interactionId: "compaction-id" },
						positai: { isCompactionSummary: true },
					},
				},
			},
			{ role: "user", content: [{ type: "text", text: "first post-compaction" }] },
			{
				role: "assistant",
				content: [{ type: "text", text: "fresh response" }],
				providerOptions: {
					providerMetadata: {
						google: { interactionId: "fresh-id" },
					},
				},
			},
			{ role: "user", content: [{ type: "text", text: "second post-compaction" }] },
		];
		const result = extractPreviousInteractionId(messages);
		expect(result.previousInteractionId).toBe("fresh-id");
		expect(result.deltaStartIndex).toBe(3);
	});
});

// ---------------------------------------------------------------------------
// Signature Filter
// ---------------------------------------------------------------------------
describe("filterUnsignedReasoning", () => {
	it("passes through non-assistant messages unchanged", () => {
		const messages: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
		expect(filterUnsignedReasoning(messages)).toEqual(messages);
	});

	it("retains reasoning with google.signature", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "thinking...",
						providerOptions: { google: { signature: "abc123" } },
					},
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		expect((result[0].content as unknown[]).length).toBe(2);
	});

	it("drops reasoning without google.signature", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "unsigned thought" },
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		const content = result[0].content as unknown[];
		expect(content).toHaveLength(1);
		expect((content[0] as { type: string }).type).toBe("text");
	});

	it("drops reasoning with legacy thoughtSignature (not google.signature)", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "legacy thought",
						providerOptions: { anthropic: { thoughtSignature: "sig" } },
					},
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		const content = result[0].content as unknown[];
		expect(content).toHaveLength(1);
		expect((content[0] as { type: string }).type).toBe("text");
	});

	it("drops entire message when all parts are unsigned reasoning", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [{ type: "reasoning", text: "only thought" }],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(0);
	});

	it("retains tool-call parts even without signature", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "unsigned" },
					{
						type: "tool-call",
						toolCallId: "tc1",
						toolName: "search",
						args: {},
					},
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		const content = result[0].content as unknown[];
		expect(content).toHaveLength(1);
		expect((content[0] as { type: string }).type).toBe("tool-call");
	});

	it("drops reasoning with empty-string google.signature", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "summarized thought",
						providerOptions: { google: { signature: "" } },
					},
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		const content = result[0].content as unknown[];
		expect(content).toHaveLength(1);
		expect((content[0] as { type: string }).type).toBe("text");
	});

	it("drops reasoning with null google.signature", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "null-signed thought",
						providerOptions: { google: { signature: null } },
					},
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		const content = result[0].content as unknown[];
		expect(content).toHaveLength(1);
		expect((content[0] as { type: string }).type).toBe("text");
	});

	it("drops reasoning with non-string google.signature", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "numeric-signed thought",
						providerOptions: { google: { signature: 12345 } },
					},
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		const content = result[0].content as unknown[];
		expect(content).toHaveLength(1);
		expect((content[0] as { type: string }).type).toBe("text");
	});

	it("retains reasoning with non-empty string google.signature", () => {
		const messages: ModelMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "properly signed",
						providerOptions: { google: { signature: "valid-sig-abc123" } },
					},
					{ type: "text", text: "answer" },
				],
			},
		];
		const result = filterUnsignedReasoning(messages);
		expect(result).toHaveLength(1);
		expect((result[0].content as unknown[]).length).toBe(2);
	});

	it("handles string content (no parts to filter)", () => {
		const messages: ModelMessage[] = [{ role: "assistant", content: "plain text response" }];
		expect(filterUnsignedReasoning(messages)).toEqual(messages);
	});
});

// ---------------------------------------------------------------------------
// Options Builder
// ---------------------------------------------------------------------------
describe("buildInteractionsOptions", () => {
	it("always includes store:true", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: undefined,
			modelId: "gemini-2.5-pro",
			previousInteractionId: null,
		});
		expect(result.google.store).toBe(true);
	});

	it("omits thinkingLevel when effort is 'off' for a model with no off mapping", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "off",
			modelId: "gemini-2.5-flash",
			previousInteractionId: null,
		});
		expect(result.google).not.toHaveProperty("thinkingLevel");
	});

	it("sends thinkingLevel: minimal explicitly when effort is 'off' for Gemma", () => {
		// Gemma defaults to thinking ON when thinkingLevel is omitted, so the
		// product "off" effort must be sent explicitly as wire "minimal".
		const result = buildInteractionsOptions({
			thinkingEffort: "off",
			modelId: "gemma-4-31b-it",
			previousInteractionId: null,
		});
		expect(result.google.thinkingLevel).toBe("minimal");
	});

	it("sends thinkingLevel: high when effort is 'high' for Gemma", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "high",
			modelId: "gemma-4-26b-a4b-it",
			previousInteractionId: null,
		});
		expect(result.google.thinkingLevel).toBe("high");
	});

	it("emits thinkingSummaries: auto for Gemma (profiled model)", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "high",
			modelId: "gemma-4-31b-it",
			previousInteractionId: null,
		});
		expect(result.google.thinkingSummaries).toBe("auto");
	});

	it("omits thinkingLevel when effort is undefined", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: undefined,
			modelId: "gemini-2.5-pro",
			previousInteractionId: null,
		});
		expect(result.google).not.toHaveProperty("thinkingLevel");
	});

	it("includes previousInteractionId when provided", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "medium",
			modelId: "gemini-2.5-pro",
			previousInteractionId: "prev-id",
		});
		expect(result.google.previousInteractionId).toBe("prev-id");
	});

	it("emits thinkingSummaries: auto for models with a profile (2.5 model)", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "high",
			modelId: "gemini-2.5-pro",
			previousInteractionId: null,
		});
		expect(result.google.thinkingSummaries).toBe("auto");
	});

	it("emits thinkingSummaries: auto for models with a profile (3.x model)", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "high",
			modelId: "gemini-3.5-flash",
			previousInteractionId: null,
		});
		expect(result.google.thinkingSummaries).toBe("auto");
	});

	it("sends the inherited thinkingLevel and thinkingSummaries for a future id", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "medium",
			modelId: "gemini-3.9-flash",
			previousInteractionId: null,
		});
		expect(result.google.thinkingLevel).toBe("medium");
		expect(result.google.thinkingSummaries).toBe("auto");
	});

	it("omits thinkingSummaries for models without a profile", () => {
		const result = buildInteractionsOptions({
			thinkingEffort: "high",
			modelId: "unknown-model",
			previousInteractionId: null,
		});
		expect(result.google).not.toHaveProperty("thinkingSummaries");
	});

	describe("validates against per-model profile", () => {
		it("accepts levels in the model's profile", () => {
			const result = buildInteractionsOptions({
				thinkingEffort: "low",
				modelId: "gemini-2.5-pro",
				previousInteractionId: null,
			});
			expect(result.google.thinkingLevel).toBe("low");
		});

		it("omits thinkingLevel for an unrecognized effort", () => {
			const result = buildInteractionsOptions({
				thinkingEffort: "ultra",
				modelId: "gemini-2.5-pro",
				previousInteractionId: null,
			});
			expect(result.google).not.toHaveProperty("thinkingLevel");
		});

		it("omits thinkingLevel for inherited Object.prototype keys", () => {
			// "constructor" resolves through Object.prototype on a plain-object
			// mapping; it must be treated as unrecognized, not as a wire level.
			const result = buildInteractionsOptions({
				thinkingEffort: "constructor",
				modelId: "gemini-2.5-pro",
				previousInteractionId: null,
			});
			expect(result.google).not.toHaveProperty("thinkingLevel");
		});

		it("omits thinkingLevel for 'minimal' on 2.5 models (not in their profile)", () => {
			const result = buildInteractionsOptions({
				thinkingEffort: "minimal",
				modelId: "gemini-2.5-flash",
				previousInteractionId: null,
			});
			// minimal is not valid for 2.5 Flash — no mapping, so omitted
			expect(result.google).not.toHaveProperty("thinkingLevel");
		});

		it("omits thinkingLevel for a Gemini-only level on Gemma", () => {
			const result = buildInteractionsOptions({
				thinkingEffort: "medium",
				modelId: "gemma-4-31b-it",
				previousInteractionId: null,
			});
			expect(result.google).not.toHaveProperty("thinkingLevel");
		});

		it("accepts 'minimal' for 3.x Flash models", () => {
			const result = buildInteractionsOptions({
				thinkingEffort: "minimal",
				modelId: "gemini-3-flash-preview",
				previousInteractionId: null,
			});
			expect(result.google.thinkingLevel).toBe("minimal");
		});
	});
});
