/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Wire tests for the Bedrock Runtime routes: which Authorization scheme the
// InvokeModel and Converse routes send when AWS_BEARER_TOKEN_BEDROCK is set,
// and how the Converse route serializes tool-result images.

import { jsonSchema, type LogWarningsFunction, type ModelMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

const { resolveBedrockTransport } = vi.hoisted(() => ({
	resolveBedrockTransport: vi.fn(async () => ({
		useFipsEndpoint: false,
		runtimeBaseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		mantleEnabled: true,
	})),
}));

// No AWS configured endpoint, whatever the ambient environment holds.
vi.mock("../../providers/bedrock-transport", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../providers/bedrock-transport")>()),
	resolveBedrockTransport,
	resolveConfiguredBedrockEndpoints: async () => ({ runtime: undefined, listing: undefined }),
}));

import { createRawFetchCapture } from "../../../tests/helpers/raw-fetch-capture";
import type { CancellationToken } from "../../types";
import { BedrockClient } from "../BedrockClient";

const cancellationToken: CancellationToken = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
};

const GATEWAY = "https://connect.example.com/__gateway__/bedrock/g1";

async function consumeIgnoringNetworkFailure(
	streamPromise: ReturnType<BedrockClient["chat"]>,
): Promise<void> {
	try {
		const stream = await streamPromise;
		for await (const _part of stream) {
			// Consume the minimal mocked event stream.
		}
	} catch {
		// Expected.
	}
}

/**
 * Send one request through the stubbed fetch. The mocked 400 fails the call,
 * and BedrockClient leaves AI SDK's default error logging on, so expect its
 * one APICallError log.
 */
async function send(client: BedrockClient, model: string, baseUrl?: string) {
	const capture = createRawFetchCapture(async () => new Response("{}", { status: 400 }));
	vi.stubGlobal("fetch", capture.mock);
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await consumeIgnoringNetworkFailure(
			client.chat({
				model,
				baseUrl,
				messages: [{ role: "user", content: "Hello" }],
				cancellationToken,
			}),
		);
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(consoleError).toHaveBeenCalledWith(
			expect.objectContaining({ name: "AI_APICallError", statusCode: 400 }),
		);
	} finally {
		consoleError.mockRestore();
	}
	const [input, init] = capture.call(0);
	return {
		url: String(input instanceof Request ? input.url : input),
		authorization: new Headers(init?.headers).get("authorization"),
	};
}

const explicitKeys = {
	region: "us-east-1",
	accessKeyId: "AKID",
	secretAccessKey: "s",
};

afterEach(() => {
	vi.unstubAllGlobals();
	delete process.env.AWS_BEARER_TOKEN_BEDROCK;
});

describe("Bedrock InvokeModel route", () => {
	it("signs with explicit keys and ignores AWS_BEARER_TOKEN_BEDROCK", async () => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "stale";
		const { url, authorization } = await send(
			new BedrockClient(explicitKeys),
			"us.anthropic.claude-sonnet-4-5-20250929-v1:0",
			GATEWAY,
		);

		expect(url.startsWith(GATEWAY)).toBe(true);
		expect(authorization).toContain("/us-east-1/bedrock/aws4_request");
		expect(authorization).not.toContain("Bearer");
	});
});

describe("Bedrock Converse route", () => {
	it("signs with explicit keys and ignores AWS_BEARER_TOKEN_BEDROCK", async () => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "stale";
		const { url, authorization } = await send(
			new BedrockClient(explicitKeys),
			"amazon.nova-pro-v1:0",
			GATEWAY,
		);

		expect(url.startsWith(GATEWAY)).toBe(true);
		expect(authorization).toContain("/us-east-1/bedrock/aws4_request");
		expect(authorization).not.toContain("Bearer");
	});

	it("keeps the SDK bearer behavior without explicit keys", async () => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "tok";
		const { authorization } = await send(
			new BedrockClient({ region: "us-east-1" }),
			"amazon.nova-pro-v1:0",
		);

		expect(authorization).toBe("Bearer tok");
	});
});

describe("Bedrock Converse tool-result images", () => {
	const PLOT = "aGVsbG8=";
	// An assistant tool call and its result carrying a plot. The tool stays
	// active in the request: without one the SDK drops earlier tool calls.
	const messages: ModelMessage[] = [
		{ role: "user", content: "Plot it" },
		{
			role: "assistant",
			content: [{ type: "tool-call", toolCallId: "call-1", toolName: "render", input: {} }],
		},
		{
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "call-1",
					toolName: "render",
					output: {
						type: "content",
						value: [{ type: "image-data", data: PLOT, mediaType: "image/png" }],
					},
				},
			],
		},
	];

	interface ConverseToolResult {
		toolUseId: string;
		content: Array<{ text?: string; image?: { source: { bytes: string } } }>;
	}

	async function sendConverse(
		model: string,
		flags: { supportsImages?: boolean; supportsToolResultImages?: boolean },
	) {
		const capture = createRawFetchCapture(async () => new Response("{}", { status: 400 }));
		vi.stubGlobal("fetch", capture.mock);
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		// The SDK deprecates `image-data` tool-result parts, which the host still
		// sends; collect its warnings instead of letting them reach stderr.
		const warnings: Parameters<LogWarningsFunction>[0]["warnings"][number][] = [];
		vi.stubGlobal("AI_SDK_LOG_WARNINGS", ((options) => {
			warnings.push(...options.warnings);
		}) satisfies LogWarningsFunction);
		try {
			await consumeIgnoringNetworkFailure(
				new BedrockClient(explicitKeys).chat({
					model,
					...flags,
					messages,
					tools: {
						render: {
							description: "Render a plot",
							inputSchema: jsonSchema({ type: "object", properties: {} }),
						},
					},
					cancellationToken,
				}),
			);
			expect(consoleError).toHaveBeenCalledTimes(1);
		} finally {
			consoleError.mockRestore();
		}
		for (const warning of warnings) {
			expect(warning).toMatchObject({
				type: "deprecated",
				setting: '"tool-result" content of type "image-data"',
			});
		}
		const [, init] = capture.single();
		const raw = String(init?.body);
		const body: { messages: Array<{ content: Array<{ toolResult?: ConverseToolResult }> }> } =
			JSON.parse(raw);
		const toolResults = body.messages.flatMap((message) =>
			message.content.flatMap((block) => (block.toolResult ? [block.toolResult] : [])),
		);
		return { raw, toolResults };
	}

	it.each([
		["text-only model (Ergo)", "us.amazon.ergo-1.0", false],
		["model with tool-result images (Nova)", "us.amazon.nova-pro-v1:0", true],
		["model with no capability flags", "us.amazon.ergo-1.0", undefined],
	] as const)("%s", async (_label, model, flag) => {
		const flags =
			flag === undefined ? {} : { supportsImages: flag, supportsToolResultImages: flag };
		const { raw, toolResults } = await sendConverse(model, flags);

		expect(toolResults).toHaveLength(1);
		expect(toolResults[0].toolUseId).toBe("call-1");
		if (flag === false) {
			expect(raw).not.toContain(PLOT);
			expect(toolResults[0].content).toEqual([
				{ text: expect.stringContaining("does not support image input") },
			]);
		} else {
			// Both an explicit `true` and absent flags keep the image native.
			expect(toolResults[0].content).toEqual([
				expect.objectContaining({ image: expect.objectContaining({ source: { bytes: PLOT } }) }),
			]);
		}
	});
});
