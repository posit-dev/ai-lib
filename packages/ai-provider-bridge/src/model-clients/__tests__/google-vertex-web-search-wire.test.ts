/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type { ModelMessage } from "ai";
import { jsonSchema } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRawFetchCapture } from "../../../tests/helpers/raw-fetch-capture.js";
import type { AiToolWithJsonSchema, CancellationToken } from "../../types.js";
import { GoogleVertexClient } from "../GoogleVertexClient.js";

const cancellationToken: CancellationToken = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
};

const messages: ModelMessage[] = [{ role: "user", content: "Hello" }];

function localFunctionTool(): AiToolWithJsonSchema {
	return {
		description: "Look up a value",
		inputSchema: jsonSchema({
			type: "object",
			properties: { query: { type: "string" } },
		}),
	};
}

function createClient(): GoogleVertexClient {
	return new GoogleVertexClient({
		project: "test-project",
		location: "us-central1",
		credentialSource: { kind: "brokered", accessToken: "test-token" },
	});
}

interface CaptureOptions {
	model?: string;
	thinkingEffort?: string;
	webSearchEnabled?: boolean;
	tools?: Record<string, AiToolWithJsonSchema>;
}

/**
 * Drive a Vertex chat request through a stubbed fetch and return the parsed
 * request body. The mocked stream is empty; only the outbound request matters.
 */
async function captureRequest(options: CaptureOptions): Promise<Record<string, unknown>> {
	const fetchCapture = createRawFetchCapture(
		async () =>
			new Response("", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
	);
	vi.stubGlobal("fetch", fetchCapture.mock);

	const client = createClient();
	try {
		const stream = await client.chat({
			model: options.model ?? "gemini-4-neon",
			messages,
			thinkingEffort: options.thinkingEffort,
			webSearchEnabled: options.webSearchEnabled,
			tools: options.tools,
			cancellationToken,
		});
		for await (const _part of stream) {
			// Drain the minimal mocked event stream.
		}
	} catch {
		// The mocked stream is minimal; only the serialized request body matters.
	}

	const [, init] = fetchCapture.single();
	return JSON.parse(String(init?.body));
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("Google Vertex web search wire requests", () => {
	it("serializes googleSearch alongside functionDeclarations with VALIDATED mode when search is enabled", async () => {
		const requestBody = await captureRequest({
			webSearchEnabled: true,
			tools: { lookup: localFunctionTool() },
		});

		expect(requestBody.tools).toEqual([
			{ googleSearch: {} },
			{
				functionDeclarations: [
					{
						name: "lookup",
						description: "Look up a value",
						parametersJsonSchema: { type: "object", properties: { query: { type: "string" } } },
					},
				],
			},
		]);
		expect(requestBody.toolConfig).toEqual({
			functionCallingConfig: { mode: "VALIDATED" },
		});
	});

	it("omits both tools and toolConfig when search is disabled", async () => {
		const requestBody = await captureRequest({ webSearchEnabled: false });

		expect(requestBody).not.toHaveProperty("tools");
		expect(requestBody).not.toHaveProperty("toolConfig");
	});

	it.each([
		["Anthropic model ID", { model: "claude-sonnet-4-6" }],
		[
			"explicit anthropic-messages protocol",
			{ model: "custom-model", protocol: "anthropic-messages" as const },
		],
	])(
		"rejects webSearchEnabled on the Anthropic route (%s) before any request",
		async (_name, route) => {
			const fetchCapture = createRawFetchCapture(async () => new Response());
			vi.stubGlobal("fetch", fetchCapture.mock);
			const client = createClient();

			await expect(
				client.chat({
					model: route.model,
					protocol: route.protocol,
					messages,
					webSearchEnabled: true,
					cancellationToken,
				}),
			).rejects.toThrow(/Anthropic/);
			expect(fetchCapture.mock).not.toHaveBeenCalled();
		},
	);

	it("rejects a local tool occupying the reserved google_search key before any request", async () => {
		const fetchCapture = createRawFetchCapture(async () => new Response());
		vi.stubGlobal("fetch", fetchCapture.mock);
		const client = createClient();

		await expect(
			client.chat({
				model: "gemini-4-neon",
				messages,
				webSearchEnabled: true,
				tools: { google_search: localFunctionTool() },
				cancellationToken,
			}),
		).rejects.toThrow(/local tool named "google_search"/);
		expect(fetchCapture.mock).not.toHaveBeenCalled();
	});
});

describe("Google Vertex Gemini thinking wire requests", () => {
	it("sends the chosen thinking level with thought summaries for a profiled model", async () => {
		const requestBody = await captureRequest({ thinkingEffort: "xhigh" });

		expect(requestBody.generationConfig).toMatchObject({
			thinkingConfig: { thinkingLevel: "xhigh", includeThoughts: true },
		});
	});

	it("sends no thinkingConfig when no effort is set", async () => {
		const requestBody = await captureRequest({});

		expect(requestBody.generationConfig).not.toHaveProperty("thinkingConfig");
	});

	it("sends no thinkingConfig for a model without a generateContent profile", async () => {
		const requestBody = await captureRequest({
			model: "gemini-2.0-flash",
			thinkingEffort: "high",
		});

		expect(requestBody.generationConfig).not.toHaveProperty("thinkingConfig");
	});
});
