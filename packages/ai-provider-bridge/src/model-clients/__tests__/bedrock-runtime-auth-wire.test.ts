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
vi.mock("../../providers/bedrock-transport.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../providers/bedrock-transport.js")>()),
	resolveBedrockTransport,
	resolveConfiguredBedrockEndpoints: async () => ({ runtime: undefined, listing: undefined }),
}));

import { createRawFetchCapture } from "../../../tests/helpers/raw-fetch-capture.js";
import type { CancellationToken } from "../../types.js";
import { BedrockClient } from "../BedrockClient.js";
import type { ModelClientChatParams } from "../ModelClient.js";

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
 * Send one request through a stubbed fetch and return the captured call. The
 * mocked 400 fails the call, and BedrockClient leaves AI SDK's default error
 * logging on, so expect its one APICallError log.
 */
async function captureFailedRequest(request: () => ReturnType<BedrockClient["chat"]>) {
	const capture = createRawFetchCapture(async () => new Response("{}", { status: 400 }));
	vi.stubGlobal("fetch", capture.mock);
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await consumeIgnoringNetworkFailure(request());
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(consoleError).toHaveBeenCalledWith(
			expect.objectContaining({ name: "AI_APICallError", statusCode: 400 }),
		);
	} finally {
		consoleError.mockRestore();
	}
	return capture.single();
}

async function send(client: BedrockClient, model: string, baseUrl?: string) {
	const [input, init] = await captureFailedRequest(() =>
		client.chat({
			model,
			baseUrl,
			messages: [{ role: "user", content: "Hello" }],
			cancellationToken,
		}),
	);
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

	type ImageOptions = Pick<
		ModelClientChatParams,
		"protocol" | "supportsImages" | "supportsToolResultImages"
	>;

	async function sendConverse(model: string, options: ImageOptions) {
		// The SDK deprecates `image-data` tool-result parts, which the host still
		// sends, and the `image` user parts the transform moves them into; collect
		// its warnings instead of letting them reach stderr.
		const warnings: Parameters<LogWarningsFunction>[0]["warnings"][number][] = [];
		vi.stubGlobal("AI_SDK_LOG_WARNINGS", ((options) => {
			warnings.push(...options.warnings);
		}) satisfies LogWarningsFunction);
		const [, init] = await captureFailedRequest(() =>
			new BedrockClient(explicitKeys).chat({
				model,
				...options,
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
		for (const warning of warnings) {
			expect(warning).toMatchObject({
				type: "deprecated",
				setting: expect.toBeOneOf([
					'"tool-result" content of type "image-data"',
					'"image" content part',
				]),
			});
		}
		const raw = String(init?.body);
		const body: {
			messages: Array<{ content: Array<{ toolResult?: ConverseToolResult; image?: unknown }> }>;
		} = JSON.parse(raw);
		const blocks = body.messages.flatMap((message) => message.content);
		return {
			plotCount: raw.split(PLOT).length - 1,
			toolResults: blocks.flatMap((block) => (block.toolResult ? [block.toolResult] : [])),
			separateImages: blocks.filter((block) => block.image !== undefined),
		};
	}

	const nativeImage = expect.objectContaining({
		image: expect.objectContaining({ source: { bytes: PLOT } }),
	});

	it.each([
		{
			label: "text-only model (Ergo): a note, no image anywhere",
			model: "us.amazon.ergo-1.0",
			options: { supportsImages: false, supportsToolResultImages: false },
			toolResult: [{ text: expect.stringContaining("does not support image input") }],
			separateImages: [],
			plotCount: 0,
		},
		{
			label: "model with tool-result images (Nova): image stays in the result",
			model: "us.amazon.nova-pro-v1:0",
			options: { supportsImages: true, supportsToolResultImages: true },
			toolResult: [nativeImage],
			separateImages: [],
			plotCount: 1,
		},
		{
			label: "model with no capability flags: image stays in the result",
			model: "us.amazon.ergo-1.0",
			options: {},
			toolResult: [nativeImage],
			separateImages: [],
			plotCount: 1,
		},
		{
			label: "explicit Converse, user-message images only: image moves out of the result",
			model: "us.amazon.ergo-1.0",
			options: {
				protocol: "bedrock-converse",
				supportsImages: true,
				supportsToolResultImages: false,
			},
			toolResult: [{ text: "Retrieved. Image follows." }],
			separateImages: [nativeImage],
			plotCount: 1,
		},
	] satisfies Array<{
		label: string;
		model: string;
		options: ImageOptions;
		toolResult: unknown[];
		separateImages: unknown[];
		plotCount: number;
	}>)("$label", async ({ model, options, toolResult, separateImages, plotCount }) => {
		const result = await sendConverse(model, options);

		expect(result.toolResults).toHaveLength(1);
		expect(result.toolResults[0].toolUseId).toBe("call-1");
		expect(result.toolResults[0].content).toEqual(toolResult);
		expect(result.separateImages).toEqual(separateImages);
		expect(result.plotCount).toBe(plotCount);
	});
});
