/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { jsonSchema } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

const { resolveBedrockTransport } = vi.hoisted(() => ({
	resolveBedrockTransport: vi.fn(async () => ({
		useFipsEndpoint: false,
		runtimeBaseUrl: "https://bedrock-runtime.us-east-2.amazonaws.com",
		mantleEnabled: true,
	})),
}));

vi.mock("../../providers/bedrock-transport.js", () => ({ resolveBedrockTransport }));

import { createRawFetchCapture } from "../../../tests/helpers/raw-fetch-capture.js";
import { registerOpenAIProvider } from "../../providers/openai-provider.js";
import { ProviderRegistry } from "../../providers/ProviderRegistry.js";
import type { AiToolWithJsonSchema, CancellationToken, Protocol } from "../../types.js";
import { BedrockClient } from "../BedrockClient.js";
import type { ModelClient } from "../ModelClient.js";
import { OpenAIClient } from "../OpenAIClient.js";

const cancellationToken: CancellationToken = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
};

const logger = { info() {}, warn() {}, error() {}, debug() {}, trace() {} };

function functionTool(): AiToolWithJsonSchema {
	return {
		description: "A tool.",
		inputSchema: jsonSchema({
			type: "object",
			properties: { code: { type: "string" } },
			required: ["code"],
			additionalProperties: false,
		}),
	};
}

/** The `strict` value of each function tool in the captured request body, by name. */
async function strictByTool(
	client: ModelClient,
	model: string,
	protocol: Protocol | undefined,
): Promise<Record<string, unknown>> {
	const fetchCapture = createRawFetchCapture(
		async () =>
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
	);
	vi.stubGlobal("fetch", fetchCapture.mock);
	try {
		const stream = await client.chat({
			model,
			protocol,
			messages: [{ role: "user", content: "Hello" }],
			tools: { codeMode: functionTool(), read: functionTool() },
			strictTools: ["codeMode"],
			cancellationToken,
		});
		for await (const _part of stream) {
			// Drain the minimal mocked event stream.
		}
	} catch {
		// The wire body is captured before the intentionally incomplete stream ends.
	}
	const body: { tools: Array<Record<string, unknown>> } = JSON.parse(
		String(fetchCapture.single()[1]?.body),
	);
	return Object.fromEntries(
		body.tools.map((tool) => {
			// Responses tools are flat; Chat Completions nests them under `function`.
			const fn = (tool.function ?? tool) as Record<string, unknown>;
			return [String(fn.name), fn.strict];
		}),
	);
}

function openAIProviderClient(): ModelClient {
	const registry = new ProviderRegistry(logger);
	registerOpenAIProvider(registry, logger);
	const client = registry.getClientForProvider("openai", { type: "apikey", apiKey: "sk-test" });
	if (!client) throw new Error("no OpenAI client");
	return client;
}

const bedrockClient = new BedrockClient({
	region: "us-east-2",
	accessKeyId: "AKIDEXAMPLE",
	secretAccessKey: "secret",
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("strict tools on the wire", () => {
	it("marks only the named tools strict on OpenAI's Responses API", async () => {
		expect(await strictByTool(openAIProviderClient(), "gpt-6.2-sol", undefined)).toEqual({
			codeMode: true,
			read: false,
		});
	});

	it("marks only the named tools strict on Bedrock Mantle Responses", async () => {
		expect(await strictByTool(bedrockClient, "openai.gpt-6.2-sol", "openai-responses")).toEqual({
			codeMode: true,
			read: false,
		});
	});

	it.each([
		[
			"an OpenAI-compatible Responses endpoint",
			new OpenAIClient({ apiKey: "k", apiMode: "responses" }),
			"m",
			undefined,
		],
		["OpenAI Chat Completions", openAIProviderClient(), "gpt-6.2-sol", "openai-chat"],
		["Bedrock Mantle Chat Completions", bedrockClient, "openai.gpt-oss-120b-1:0", "openai-chat"],
	] as const)("sends no strict tools on %s", async (_route, client, model, protocol) => {
		const strict = await strictByTool(client, model, protocol);
		expect(Object.values(strict)).not.toContain(true);
	});
});
