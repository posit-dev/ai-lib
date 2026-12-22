/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Wire regressions for `toolLedger` on the Claude transports: tool additions
 * and withdrawals render as mid-conversation tool changes at their original
 * positions while every earlier declaration keeps its place, so a later
 * request only extends an earlier one. Bodies are read raw from `fetch`.
 *
 * Golden bodies record each transport's rendering of sampled requests under its
 * `renderingRevision`, so rendering drift fails here. They can't prove that a
 * changed golden came with a revision bump (a golden deleted and regenerated,
 * or edited by hand, passes), so reviewers check that. Regenerate them with
 * `UPDATE_RENDERING_GOLDENS=1 npx vitest run <this file>`, then `npm run format`;
 * a transport's golden is only rewritten when its revision changed, and a
 * golden of the current revision only gains cases it lacks.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	asSchema,
	type JSONSchema7,
	jsonSchema,
	type LogWarningsFunction,
	type ModelMessage,
	type ToolResultPart,
} from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { resolveBedrockTransport } = vi.hoisted(() => ({
	resolveBedrockTransport: vi.fn(async () => ({
		useFipsEndpoint: false,
		runtimeBaseUrl: "https://bedrock-runtime.us-east-2.amazonaws.com",
		mantleEnabled: true,
	})),
}));

// No AWS configured endpoint, whatever the ambient environment holds.
vi.mock("../../providers/bedrock-transport", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../providers/bedrock-transport")>()),
	resolveBedrockTransport,
	resolveConfiguredBedrockEndpoints: async () => ({ runtime: undefined, listing: undefined }),
}));

import {
	createRawFetchCapture,
	type RawFetchCapture,
} from "../../../tests/helpers/raw-fetch-capture";
import type { AiToolWithJsonSchema, CancellationToken, Logger } from "../../types";
import { canPlaceToolChanges, projectAnthropicTools } from "../anthropic-tool-projection";
import { AnthropicClient } from "../AnthropicClient";
import { BedrockClient } from "../BedrockClient";
import { GoogleVertexClient } from "../GoogleVertexClient";
import type {
	DeferredToolDefinition,
	ModelClient,
	ModelClientChatParams,
	ToolLedger,
	ToolLedgerDeclaration,
} from "../ModelClient";
import { PositAiClient } from "../PositAiClient";
import { type ClaudeTransport, renderingRevision } from "../rendering-revision";
import { SnowflakeClient } from "../SnowflakeClient";

const cancellationToken: CancellationToken = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
};

const logger: Logger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
	trace: () => {},
};

const TOOL_CHANGE_BETAS = [
	"mid-conversation-system-2026-04-07",
	"mid-conversation-tool-changes-2026-07-01",
];
const INLINE_TOOLS_BETA = "inline-tools-2026-09-15";

const targetSchema: JSONSchema7 = {
	type: "object",
	properties: { target: { type: "string" } },
	required: ["target"],
};

function functionTool(description: string): AiToolWithJsonSchema {
	return { description, inputSchema: jsonSchema(targetSchema) };
}

const read = functionTool("Read a file");
const write = functionTool("Write a file");
const queryDb = functionTool("Query the database");

function declare(
	name: string,
	tool: AiToolWithJsonSchema,
	baseline: boolean,
): ToolLedgerDeclaration {
	return { name, description: tool.description ?? "", inputSchema: targetSchema, baseline };
}

/** A conversation the turns below take growing prefixes of. */
const conversation: ModelMessage[] = [
	{ role: "user", content: "List the files" },
	{
		role: "assistant",
		content: [
			{ type: "text", text: "Reading." },
			{ type: "tool-call", toolCallId: "toolu_01", toolName: "read", input: { target: "." } },
		],
	},
	{
		role: "tool",
		content: [
			{
				type: "tool-result",
				toolCallId: "toolu_01",
				toolName: "read",
				output: { type: "text", value: "data.csv" },
			},
		],
	},
	{ role: "assistant", content: "One file: data.csv." },
	{ role: "user", content: "Connect the database" },
	{ role: "assistant", content: "Connected." },
	{ role: "user", content: "Query it" },
	{ role: "assistant", content: "Done." },
	{ role: "user", content: "Thanks" },
];

/** Baseline `read` and `write`, then `query_db` added before message 5 and `write` withdrawn before 7. */
const declared: ToolLedger["declared"] = [
	declare("read", read, true),
	declare("write", write, true),
	declare("query_db", queryDb, false),
];
const addQueryDb = { messageIndex: 5, add: ["query_db"], remove: [], define: [] };
const removeWrite = { messageIndex: 7, add: [], remove: ["write"], define: [] };

/**
 * A reply holding only a provider-executed call and its result, from a hosted
 * tool the Anthropic SDK has no block for (here another provider's).
 */
const providerToolOnlyReply: ModelMessage = {
	role: "assistant",
	content: [
		{
			type: "tool-call",
			toolCallId: "ig_01",
			toolName: "image_generation",
			input: { prompt: "A bar chart" },
			providerExecuted: true,
		},
		{
			type: "tool-result",
			toolCallId: "ig_01",
			toolName: "image_generation",
			output: { type: "json", value: { status: "completed" } },
		},
	],
};

function successfulAnthropicStreamResponse(): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_test",
				model: "claude-haiku-5-5",
				role: "assistant",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 0 },
		},
		{ type: "message_stop" },
	];
	const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface ClaudeRoute {
	transport: ClaudeTransport;
	model: string;
	client: () => ModelClient;
	/** Where the transport requires its betas: Bedrock reads only the body's `anthropic_beta`. */
	betasIn: "header" | "body";
}

const routes: ClaudeRoute[] = [
	{
		transport: "anthropic",
		betasIn: "header",
		model: "claude-haiku-5-5",
		client: () => new AnthropicClient({ apiKey: "sk-ant-test" }),
	},
	{
		transport: "bedrock",
		betasIn: "body",
		model: "us.anthropic.claude-haiku-5-5",
		client: () =>
			new BedrockClient({
				region: "us-east-2",
				accessKeyId: "AKIDEXAMPLE",
				secretAccessKey: "secret",
			}),
	},
	{
		transport: "google-vertex",
		betasIn: "header",
		model: "claude-haiku-5-5",
		client: () =>
			new GoogleVertexClient(
				{
					project: "test-project",
					location: "us-central1",
					credentialSource: { kind: "brokered", accessToken: "test-token" },
				},
				logger,
			),
	},
	{
		transport: "positai",
		betasIn: "header",
		model: "claude-haiku-5-5",
		client: () => new PositAiClient("token", "https://api.posit.example", "test-agent", logger),
	},
	{
		transport: "snowflake-cortex",
		betasIn: "header",
		model: "claude-haiku-5-5",
		client: () =>
			new SnowflakeClient("token", "https://acct.snowflakecomputing.com/api/v2/cortex", "bearer"),
	},
];

const anthropicRoute = routes[0];

/** One request exactly as it reached `fetch`. */
interface WireRequest {
	/** The raw body string. */
	raw: string;
	body: Record<string, unknown>;
	/** The raw `anthropic-beta` header, or `null`. */
	anthropicBeta: string | null;
	/** The betas where the route requires them ({@link ClaudeRoute.betasIn}). */
	betas: string[];
}

let fetchCapture: RawFetchCapture;

beforeEach(() => {
	fetchCapture = createRawFetchCapture(async () => successfulAnthropicStreamResponse());
	vi.stubGlobal("fetch", fetchCapture.mock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

type RequestParams = Omit<ModelClientChatParams, "model" | "cancellationToken">;

/** Send requests in order on one route and return each as it reached `fetch`. */
async function send(route: ClaudeRoute, ...requests: RequestParams[]): Promise<WireRequest[]> {
	const firstCall = fetchCapture.calls.length;
	const client = route.client();
	for (const request of requests) {
		const stream = await client.chat({
			model: route.model,
			maxOutputTokens: 1024,
			systemPrompt: "You are helpful.",
			cancellationToken,
			...request,
		});
		for await (const _part of stream) {
			// Drain the successful mocked event stream.
		}
	}
	return fetchCapture.calls.slice(firstCall).map(([, init]) => {
		const raw = String(init?.body);
		const body: Record<string, unknown> = JSON.parse(raw);
		const anthropicBeta = new Headers(init?.headers).get("anthropic-beta");
		const bodyBetas = body.anthropic_beta;
		return {
			raw,
			body,
			anthropicBeta,
			betas:
				route.betasIn === "body"
					? Array.isArray(bodyBetas)
						? bodyBetas.map(String)
						: []
					: (anthropicBeta?.split(",") ?? []),
		};
	});
}

/** The tool-change betas a request carries where its route requires them, sorted. */
function toolChangeBetas(request: WireRequest): string[] {
	return request.betas.filter((beta) => TOOL_CHANGE_BETAS.includes(beta)).sort();
}

function arrayField(body: Record<string, unknown>, key: string): unknown[] {
	const value = body[key];
	if (!Array.isArray(value)) {
		throw new Error(`body.${key} is not an array`);
	}
	return value;
}

function toolNames(body: Record<string, unknown>): string[] {
	return arrayField(body, "tools").map((tool) => {
		if (typeof tool !== "object" || tool === null || !("name" in tool)) {
			throw new Error("tool without a name");
		}
		return String(tool.name);
	});
}

function withoutFields(
	body: Record<string, unknown>,
	...fields: string[]
): Record<string, unknown> {
	return Object.fromEntries(Object.entries(body).filter(([key]) => !fields.includes(key)));
}

function expectEarlierMessagesKept(later: WireRequest, earlier: WireRequest): void {
	const earlierMessages = arrayField(earlier.body, "messages");
	expect(arrayField(later.body, "messages").slice(0, earlierMessages.length)).toEqual(
		earlierMessages,
	);
}

/** Request N extends request N-1: same tools and settings, earlier messages unchanged. */
function expectExtends(later: WireRequest, earlier: WireRequest): void {
	expect(withoutFields(later.body, "messages")).toEqual(withoutFields(earlier.body, "messages"));
	expectEarlierMessagesKept(later, earlier);
}

const firstTurn: RequestParams = {
	messages: conversation.slice(0, 5),
	tools: { read, write, query_db: queryDb },
	toolLedger: { declared, webSearchBaseline: false, changes: [addQueryDb] },
};
const secondTurn: RequestParams = {
	messages: conversation.slice(0, 7),
	tools: { read, query_db: queryDb },
	toolLedger: { declared, webSearchBaseline: false, changes: [addQueryDb, removeWrite] },
};
const thirdTurn: RequestParams = {
	messages: conversation.slice(0, 9),
	tools: { read, query_db: queryDb },
	toolLedger: { declared, webSearchBaseline: false, changes: [addQueryDb, removeWrite] },
};

/** {@link conversation} with a first reply that opens with signed thinking. */
const signedConversation: ModelMessage[] = [
	conversation[0],
	{
		role: "assistant",
		content: [
			{
				type: "reasoning",
				text: "List before reading.",
				providerOptions: { anthropic: { signature: "sig_listing" } },
			},
			{ type: "text", text: "Reading." },
			{ type: "tool-call", toolCallId: "toolu_01", toolName: "read", input: { target: "." } },
		],
	},
	...conversation.slice(2),
];

/** A signed baseline, then the first addition, then a withdrawal. */
const signedToolChanges: RequestParams[] = [
	{
		messages: signedConversation.slice(0, 3),
		tools: { read, write },
		toolLedger: {
			declared: declared.filter((d) => d.baseline),
			webSearchBaseline: false,
			changes: [],
		},
	},
	{ ...firstTurn, messages: signedConversation.slice(0, 5) },
	{ ...secondTurn, messages: signedConversation.slice(0, 7) },
];

/** The block the signed reply renders as. */
const signedThinking = {
	type: "thinking",
	thinking: "List before reading.",
	signature: "sig_listing",
};

describe("Claude tool changes on the wire", () => {
	it("keeps every earlier position over add, remove and an unchanged turn", async () => {
		const [first, second, third] = await send(anthropicRoute, firstTurn, secondTurn, thirdTurn);

		// Every declaration stays in `tools`, the addition deferred.
		expect(toolNames(first.body)).toEqual(["read", "write", "query_db"]);
		expect(arrayField(first.body, "tools")[2]).toMatchObject({ defer_loading: true });
		expect(arrayField(first.body, "tools")[0]).not.toHaveProperty("defer_loading");

		// Each change sits at its original position.
		expect(arrayField(first.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "query_db" } }],
		});
		expect(arrayField(second.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "write" } }],
		});

		expectExtends(second, first);
		expectExtends(third, second);
		for (const request of [first, second, third]) {
			expect(toolChangeBetas(request)).toEqual(TOOL_CHANGE_BETAS);
		}
	});

	it.each(routes)(
		"keeps signed thinking over the first addition and a withdrawal on $transport",
		async (route) => {
			const [baseline, added, withdrawn] = await send(route, ...signedToolChanges);

			expect(arrayField(baseline.body, "messages")[1]).toMatchObject({
				role: "assistant",
				content: expect.arrayContaining([signedThinking]),
			});
			// The first addition only appends a deferred declaration (and its betas).
			const baselineTools = arrayField(baseline.body, "tools");
			expect(arrayField(added.body, "tools").slice(0, baselineTools.length)).toEqual(baselineTools);
			expect(arrayField(added.body, "tools").slice(baselineTools.length)).toEqual([
				expect.objectContaining({ name: "query_db", defer_loading: true }),
			]);
			expect(withoutFields(added.body, "messages", "tools", "anthropic_beta")).toEqual(
				withoutFields(baseline.body, "messages", "tools", "anthropic_beta"),
			);
			expectEarlierMessagesKept(added, baseline);
			expectExtends(withdrawn, added);
		},
	);

	it("withdraws the only tool and re-offers it without a second declaration", async () => {
		const onlyRead: ToolLedger["declared"] = [declare("read", read, true)];
		const removeRead = { messageIndex: 7, add: [], remove: ["read"], define: [] };
		const reOfferRead = { messageIndex: 9, add: ["read"], remove: [], define: [] };
		const [withRead, withoutTools, reOffered] = await send(
			anthropicRoute,
			{
				messages: conversation.slice(0, 5),
				tools: { read },
				toolLedger: { declared: onlyRead, webSearchBaseline: false, changes: [] },
			},
			{
				messages: conversation.slice(0, 7),
				toolLedger: { declared: onlyRead, webSearchBaseline: false, changes: [removeRead] },
			},
			{
				messages: conversation.slice(0, 9),
				tools: { read },
				toolLedger: {
					declared: onlyRead,
					webSearchBaseline: false,
					changes: [removeRead, reOfferRead],
				},
			},
		);

		expect(toolChangeBetas(withRead)).toEqual([]);
		expect(toolNames(withoutTools.body)).toEqual(["read"]);
		expect(arrayField(withoutTools.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "read" } }],
		});
		expect(toolNames(reOffered.body)).toEqual(["read"]);
		expect(arrayField(reOffered.body, "tools")[0]).not.toHaveProperty("defer_loading");
		expect(arrayField(reOffered.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "read" } }],
		});
		expectExtends(withoutTools, withRead);
		expectExtends(reOffered, withoutTools);
	});

	it("sends a tool-free request after a re-offer with no tools, changes or betas", async () => {
		const [, toolFree] = await send(anthropicRoute, thirdTurn, {
			messages: conversation.slice(0, 9),
		});
		expect(toolFree.body).not.toHaveProperty("tools");
		expect(
			arrayField(toolFree.body, "messages").some((message) =>
				typeof message === "object" && message !== null && "role" in message
					? message.role === "system"
					: false,
			),
		).toBe(false);
		expect(toolFree.betas).toEqual([]);
	});

	it("puts an MCP addition after web search and leaves earlier declarations alone", async () => {
		const baseline: ToolLedger["declared"] = [declare("read", read, true)];
		const [before, after] = await send(
			anthropicRoute,
			{
				messages: conversation.slice(0, 5),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: { declared: baseline, webSearchBaseline: true, changes: [] },
			},
			{
				messages: conversation.slice(0, 7),
				tools: { read, query_db: queryDb },
				webSearchEnabled: true,
				toolLedger: {
					declared: [...baseline, declare("query_db", queryDb, false)],
					webSearchBaseline: true,
					changes: [{ messageIndex: 7, add: ["query_db"], remove: [], define: [] }],
				},
			},
		);
		expect(toolNames(before.body)).toEqual(["read", "web_search"]);
		expect(toolNames(after.body)).toEqual(["read", "web_search", "query_db"]);
		expect(arrayField(after.body, "tools")[2]).toMatchObject({ defer_loading: true });
		expect(arrayField(after.body, "tools").slice(0, 2)).toEqual(arrayField(before.body, "tools"));
	});

	it("rejects a hosted tool named like a withdrawn declaration", async () => {
		await expect(
			anthropicRoute.client().chat({
				model: anthropicRoute.model,
				messages: conversation.slice(0, 7),
				webSearchEnabled: true,
				toolLedger: {
					declared: [declare("web_search", read, true)],
					webSearchBaseline: true,
					changes: [{ messageIndex: 5, add: [], remove: ["web_search"], define: [] }],
				},
				cancellationToken,
			}),
		).rejects.toThrow('Cannot attach provider tool "web_search"');
		// Also collides when web search is only introduced inline (even if later removed).
		await expect(
			anthropicRoute.client().chat({
				model: anthropicRoute.model,
				messages: conversation.slice(0, 9),
				webSearchEnabled: false,
				toolLedger: {
					declared: [declare("web_search", read, true)],
					webSearchBaseline: false,
					changes: [
						{ messageIndex: 5, add: [], remove: ["web_search"], define: [{ kind: "web_search" }] },
						{ messageIndex: 7, add: [], remove: ["web_search"], define: [] },
					],
				},
				cancellationToken,
			}),
		).rejects.toThrow('Cannot attach provider tool "web_search"');
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("rejects a ledger whose active set differs from tools, or a change it can't place", async () => {
		const request = (params: RequestParams) =>
			anthropicRoute.client().chat({ model: anthropicRoute.model, cancellationToken, ...params });
		await expect(request({ ...secondTurn, tools: { read } })).rejects.toThrow(
			"toolLedger's active tools [read, query_db] differ from tools [read]",
		);
		await expect(
			request({
				...firstTurn,
				toolLedger: {
					declared,
					webSearchBaseline: false,
					changes: [{ ...addQueryDb, messageIndex: 4 }],
				},
			}),
		).rejects.toThrow("can't be placed on the Anthropic wire");
		// At the end, but after an assistant reply rather than a user turn.
		await expect(
			request({
				messages: conversation.slice(0, 6),
				tools: firstTurn.tools,
				toolLedger: {
					declared,
					webSearchBaseline: false,
					changes: [{ ...addQueryDb, messageIndex: 6 }],
				},
			}),
		).rejects.toThrow("can't be placed on the Anthropic wire");
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("rejects a live tool with fields the ledger can't render", async () => {
		const unsupported: Record<string, AiToolWithJsonSchema> = {
			execute: { ...read, execute: async () => "data.csv" },
			needsApproval: { ...read, needsApproval: true },
			strict: { ...read, strict: true },
			type: {
				type: "provider",
				id: "anthropic.web_fetch",
				args: {},
				isProviderExecuted: true,
				inputSchema: jsonSchema(targetSchema),
			},
		};
		for (const [field, tool] of Object.entries(unsupported)) {
			await expect(
				anthropicRoute.client().chat({
					model: anthropicRoute.model,
					cancellationToken,
					...secondTurn,
					tools: { read: tool, query_db: queryDb },
				}),
			).rejects.toThrow(`toolLedger can't render "read", which has ${field}`);
		}
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("still refuses a caller's own system message the caller didn't allow", async () => {
		// Changes insert system messages, but that mustn't let the caller's own through.
		const stream = await anthropicRoute.client().chat({
			model: anthropicRoute.model,
			cancellationToken,
			messages: [
				conversation[0],
				{ role: "system", content: "Be brief." },
				...conversation.slice(1, 7),
			],
			tools: secondTurn.tools,
			toolLedger: {
				declared,
				webSearchBaseline: false,
				changes: [
					{ ...addQueryDb, messageIndex: 6 },
					{ ...removeWrite, messageIndex: 8 },
				],
			},
		});
		const parts = [];
		for await (const part of stream) {
			parts.push(part);
		}
		expect(parts).toContainEqual(
			expect.objectContaining({
				type: "error",
				error: expect.objectContaining({ name: "AI_InvalidPromptError" }),
			}),
		);
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("rejects changes out of message order, which would render a different tool set", async () => {
		// Folded in list order, adding then removing `query_db` agrees with `tools`;
		// rendered in message order, the removal would come first.
		await expect(
			anthropicRoute.client().chat({
				model: anthropicRoute.model,
				cancellationToken,
				messages: conversation.slice(0, 7),
				tools: { read, write },
				toolLedger: {
					declared,
					webSearchBaseline: false,
					changes: [
						{ messageIndex: 7, add: ["query_db"], remove: [], define: [] },
						{ messageIndex: 5, add: [], remove: ["query_db"], define: [] },
					],
				},
			}),
		).rejects.toThrow("not in message order");
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("refuses a change before a reply the SDK drops for holding only provider tool parts", async () => {
		const messages = [
			conversation[0],
			providerToolOnlyReply,
			{ role: "user" as const, content: "Again" },
		];
		// The SDK warns that it can't send the provider-executed call or result;
		// collect its warnings instead of letting them reach stderr.
		const warnings: Parameters<LogWarningsFunction>[0]["warnings"][number][] = [];
		vi.stubGlobal("AI_SDK_LOG_WARNINGS", ((options) => {
			warnings.push(...options.warnings);
		}) satisfies LogWarningsFunction);

		// Without a change, the reply leaves no message: one user turn follows another.
		const [withoutChange] = await send(anthropicRoute, { messages });
		expect(arrayField(withoutChange.body, "messages")).toEqual([
			{ role: "user", content: [{ type: "text", text: "List the files" }] },
			{ role: "user", content: [{ type: "text", text: "Again" }] },
		]);
		expect(warnings).toEqual([
			{
				type: "other",
				message: "provider executed tool call for tool image_generation is not supported",
			},
			{
				type: "other",
				message: "provider executed tool result for tool image_generation is not supported",
			},
		]);

		// A change before it would sit between two user messages, so it is refused.
		await expect(
			anthropicRoute.client().chat({
				model: anthropicRoute.model,
				cancellationToken,
				messages,
				tools: { read, query_db: queryDb },
				toolLedger: {
					declared: [declare("read", read, true), declare("query_db", queryDb, false)],
					webSearchBaseline: false,
					changes: [{ messageIndex: 1, add: ["query_db"], remove: [], define: [] }],
				},
			}),
		).rejects.toThrow("can't be placed on the Anthropic wire");
		expect(fetchCapture.calls).toHaveLength(1);
	});

	it("sends different bodies with web search baseline on and off", async () => {
		const [off, on] = await send(anthropicRoute, secondTurn, {
			...secondTurn,
			webSearchEnabled: true,
			toolLedger: {
				declared,
				webSearchBaseline: true,
				changes: [addQueryDb, removeWrite],
			},
		});
		expect(toolNames(off.body)).toEqual(["read", "write", "query_db"]);
		expect(toolNames(on.body)).toEqual(["read", "write", "web_search", "query_db"]);
		expect(on.raw).not.toBe(off.raw);
	});

	it("replaces a function tool inline, keeps its declaration, removes it, and replays history", async () => {
		const v2Schema: JSONSchema7 = {
			type: "object",
			properties: { path: { type: "string" }, limit: { type: "number" } },
			required: ["path"],
		};
		const readV2: AiToolWithJsonSchema = {
			description: "Read a file with a line limit",
			inputSchema: jsonSchema(v2Schema),
		};
		const baselineDeclared: ToolLedger["declared"] = [
			declare("read", read, true),
			declare("write", write, true),
		];
		const replaceRead = {
			messageIndex: 5,
			add: [],
			remove: [],
			define: [
				{
					kind: "function" as const,
					name: "read",
					description: "Read a file with a line limit",
					inputSchema: v2Schema,
				},
			],
		};
		const removeRead = { messageIndex: 7, add: [], remove: ["read"], define: [] };
		const reOfferReadV2 = { ...replaceRead, messageIndex: 9 };

		const [baseline, replaced, removed, replayed, reOffered] = await send(
			anthropicRoute,
			{
				messages: conversation.slice(0, 3),
				tools: { read, write },
				toolLedger: { declared: baselineDeclared, webSearchBaseline: false, changes: [] },
			},
			{
				messages: conversation.slice(0, 5),
				tools: { read: readV2, write },
				toolLedger: {
					declared: baselineDeclared,
					webSearchBaseline: false,
					changes: [replaceRead],
				},
			},
			{
				messages: conversation.slice(0, 7),
				tools: { write },
				toolLedger: {
					declared: baselineDeclared,
					webSearchBaseline: false,
					changes: [replaceRead, removeRead],
				},
			},
			{
				messages: conversation.slice(0, 9),
				tools: { write },
				toolLedger: {
					declared: baselineDeclared,
					webSearchBaseline: false,
					changes: [replaceRead, removeRead],
				},
			},
			{
				messages: conversation.slice(0, 9),
				tools: { read: readV2, write },
				toolLedger: {
					declared: baselineDeclared,
					webSearchBaseline: false,
					changes: [replaceRead, removeRead, reOfferReadV2],
				},
			},
		);

		// Original declaration stays untouched in `tools` across every turn.
		expect(arrayField(replaced.body, "tools")).toEqual(arrayField(baseline.body, "tools"));
		expect(arrayField(replaced.body, "tools")[0]).toMatchObject({
			name: "read",
			description: "Read a file",
			input_schema: targetSchema,
		});

		// Inline replacement appears at its original message position.
		const expectedInlineRead = {
			role: "system",
			content: [
				{
					type: "tool_addition",
					tool: {
						type: "tool_definition",
						definition: expect.objectContaining({
							name: "read",
							description: "Read a file with a line limit",
							input_schema: v2Schema,
						}),
					},
				},
			],
		};
		expect(arrayField(replaced.body, "messages").at(-1)).toEqual(expectedInlineRead);
		expect(arrayField(removed.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "read" } }],
		});
		expect(arrayField(reOffered.body, "messages").at(-1)).toEqual(expectedInlineRead);

		expectExtends(replaced, baseline);
		expectExtends(removed, replaced);
		expectExtends(replayed, removed);
		expectExtends(reOffered, replayed);

		// Inline beta appears only once a `define` entry is present.
		expect(baseline.betas).not.toContain(INLINE_TOOLS_BETA);
		expect(replaced.betas).toContain(INLINE_TOOLS_BETA);
		expect(removed.betas).toContain(INLINE_TOOLS_BETA);
		expect(replayed.betas).toContain(INLINE_TOOLS_BETA);
		expect(reOffered.betas).toContain(INLINE_TOOLS_BETA);
	});

	it("keeps an own __proto__ property in an inline replacement's schema", async () => {
		const schemaJson =
			'{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}';
		const v2Schema: JSONSchema7 = JSON.parse(schemaJson);
		const [replaced] = await send(anthropicRoute, {
			messages: conversation.slice(0, 5),
			tools: { read: { description: "Read v2", inputSchema: jsonSchema(v2Schema) } },
			toolLedger: {
				declared: [declare("read", read, true)],
				webSearchBaseline: false,
				changes: [
					{
						messageIndex: 5,
						add: [],
						remove: [],
						define: [
							{ kind: "function", name: "read", description: "Read v2", inputSchema: v2Schema },
						],
					},
				],
			},
		});

		expect(JSON.stringify(arrayField(replaced.body, "messages").at(-1))).toContain(
			`"input_schema":${schemaJson}`,
		);
	});

	it("toggles web search off→on→off→on inline without a baseline declaration", async () => {
		const onlyRead: ToolLedger["declared"] = [declare("read", read, true)];
		const defineWebSearch = (messageIndex: number) => ({
			messageIndex,
			add: [],
			remove: [],
			define: [{ kind: "web_search" as const }],
		});
		const removeWebSearch = { messageIndex: 7, add: [], remove: ["web_search"], define: [] };

		const [off1, on1, off2, on2] = await send(
			anthropicRoute,
			{
				messages: conversation.slice(0, 3),
				tools: { read },
				webSearchEnabled: false,
				toolLedger: { declared: onlyRead, webSearchBaseline: false, changes: [] },
			},
			{
				messages: conversation.slice(0, 5),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: {
					declared: onlyRead,
					webSearchBaseline: false,
					changes: [defineWebSearch(5)],
				},
			},
			{
				messages: conversation.slice(0, 7),
				tools: { read },
				webSearchEnabled: false,
				toolLedger: {
					declared: onlyRead,
					webSearchBaseline: false,
					changes: [defineWebSearch(5), removeWebSearch],
				},
			},
			{
				messages: conversation.slice(0, 9),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: {
					declared: onlyRead,
					webSearchBaseline: false,
					changes: [defineWebSearch(5), removeWebSearch, defineWebSearch(9)],
				},
			},
		);

		const expectedWebSearchDef = {
			type: "web_search_20250305",
			name: "web_search",
			max_uses: 5,
		};

		// `web_search` is never declared in top-level `tools`.
		for (const request of [off1, on1, off2, on2]) {
			expect(toolNames(request.body)).toEqual(["read"]);
		}
		expect(arrayField(on1.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [
				{
					type: "tool_addition",
					tool: { type: "tool_definition", definition: expectedWebSearchDef },
				},
			],
		});
		expect(arrayField(off2.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "web_search" } }],
		});
		expect(arrayField(on2.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [
				{
					type: "tool_addition",
					tool: { type: "tool_definition", definition: expectedWebSearchDef },
				},
			],
		});

		expectExtends(on1, off1);
		expectExtends(off2, on1);
		expectExtends(on2, off2);
		expect(off1.betas).not.toContain(INLINE_TOOLS_BETA);
		expect(on1.betas).toContain(INLINE_TOOLS_BETA);
		expect(off2.betas).toContain(INLINE_TOOLS_BETA);
		expect(on2.betas).toContain(INLINE_TOOLS_BETA);
	});

	it("toggles web search on→off→on by reference when declared at baseline", async () => {
		const onlyRead: ToolLedger["declared"] = [declare("read", read, true)];
		const removeWebSearch = { messageIndex: 5, add: [], remove: ["web_search"], define: [] };
		const addWebSearch = { messageIndex: 7, add: ["web_search"], remove: [], define: [] };

		const [on1, off, on2] = await send(
			anthropicRoute,
			{
				messages: conversation.slice(0, 3),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: { declared: onlyRead, webSearchBaseline: true, changes: [] },
			},
			{
				messages: conversation.slice(0, 5),
				tools: { read },
				webSearchEnabled: false,
				toolLedger: {
					declared: onlyRead,
					webSearchBaseline: true,
					changes: [removeWebSearch],
				},
			},
			{
				messages: conversation.slice(0, 7),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: {
					declared: onlyRead,
					webSearchBaseline: true,
					changes: [removeWebSearch, addWebSearch],
				},
			},
		);

		// `web_search` stays in `tools` even while turned off.
		for (const request of [on1, off, on2]) {
			expect(toolNames(request.body)).toEqual(["read", "web_search"]);
		}
		expect(arrayField(on1.body, "tools")[1]).toEqual({
			type: "web_search_20250305",
			name: "web_search",
			max_uses: 5,
		});
		expect(arrayField(off.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "web_search" } }],
		});
		expect(arrayField(on2.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "web_search" } }],
		});

		expectExtends(off, on1);
		expectExtends(on2, off);
		// Reference-only changes never emit the inline-tools beta.
		for (const request of [on1, off, on2]) {
			expect(request.betas).not.toContain(INLINE_TOOLS_BETA);
		}
		expect(toolChangeBetas(on1)).toEqual([]);
		expect(toolChangeBetas(off)).toEqual(TOOL_CHANGE_BETAS);
		expect(toolChangeBetas(on2)).toEqual(TOOL_CHANGE_BETAS);
	});

	it("emits inline-tools beta only on requests with a define entry (and matches baseline web search on Posit AI)", async () => {
		const positAiRoute = routes.find((r) => r.transport === "positai");
		if (positAiRoute === undefined) {
			throw new Error("positai route missing");
		}
		const onlyRead: ToolLedger["declared"] = [declare("read", read, true)];
		const [baselineSearch, inlineSearch] = await send(
			positAiRoute,
			{
				messages: conversation.slice(0, 3),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: { declared: onlyRead, webSearchBaseline: true, changes: [] },
			},
			{
				messages: conversation.slice(0, 5),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: {
					declared: onlyRead,
					webSearchBaseline: false,
					changes: [{ messageIndex: 5, add: [], remove: [], define: [{ kind: "web_search" }] }],
				},
			},
		);

		// Baseline declaration and inline definition share the exact same wire shape.
		const baselineTool = arrayField(baselineSearch.body, "tools")[1];
		expect(arrayField(inlineSearch.body, "messages").at(-1)).toEqual({
			role: "system",
			content: [
				{
					type: "tool_addition",
					tool: { type: "tool_definition", definition: baselineTool },
				},
			],
		});
		expect(baselineSearch.betas).not.toContain(INLINE_TOOLS_BETA);
		expect(inlineSearch.betas).toContain(INLINE_TOOLS_BETA);
	});

	it("rejects webSearchEnabled/ledger contradictions, invalid definitions, and web search on unsupported routes", async () => {
		const request = (params: RequestParams, route: ClaudeRoute = anthropicRoute) =>
			route.client().chat({ model: route.model, cancellationToken, ...params });

		// Ledger leaves web search inactive, but webSearchEnabled is true.
		await expect(request({ ...secondTurn, webSearchEnabled: true })).rejects.toThrow(
			"toolLedger's web search state (false) differs from webSearchEnabled (true)",
		);
		// Ledger leaves web search active, but webSearchEnabled is false.
		await expect(
			request({
				...secondTurn,
				webSearchEnabled: false,
				toolLedger: { declared, webSearchBaseline: true, changes: [addQueryDb, removeWrite] },
			}),
		).rejects.toThrow("toolLedger's web search state (true) differs from webSearchEnabled (false)");
		// Defining an undeclared function tool.
		await expect(
			request({
				messages: conversation.slice(0, 5),
				tools: { read, write },
				toolLedger: {
					declared: [declare("read", read, true), declare("write", write, true)],
					webSearchBaseline: false,
					changes: [
						{
							messageIndex: 5,
							add: [],
							remove: [],
							define: [
								{
									kind: "function",
									name: "undeclared_tool",
									description: "Nope",
									inputSchema: targetSchema,
								},
							],
						},
					],
				},
			}),
		).rejects.toThrow('toolLedger defines "undeclared_tool", which is not declared');
		// Adding web_search by reference when it was not declared at baseline.
		await expect(
			request({
				messages: conversation.slice(0, 5),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: {
					declared: [declare("read", read, true)],
					webSearchBaseline: false,
					changes: [{ messageIndex: 5, add: ["web_search"], remove: [], define: [] }],
				},
			}),
		).rejects.toThrow('toolLedger adds "web_search", which is undeclared or already active');
		// Defining web_search when it is already active.
		await expect(
			request({
				messages: conversation.slice(0, 5),
				tools: { read },
				webSearchEnabled: true,
				toolLedger: {
					declared: [declare("read", read, true)],
					webSearchBaseline: true,
					changes: [{ messageIndex: 5, add: [], remove: [], define: [{ kind: "web_search" }] }],
				},
			}),
		).rejects.toThrow('toolLedger defines "web_search", which is already active');
		// Ledger using web search (even if removed by this turn) on a route without hosted web search.
		const bedrockRoute = routes.find((r) => r.transport === "bedrock");
		if (bedrockRoute === undefined) {
			throw new Error("bedrock route missing");
		}
		await expect(
			request(
				{
					messages: conversation.slice(0, 5),
					tools: { read },
					webSearchEnabled: false,
					toolLedger: {
						declared: [declare("read", read, true)],
						webSearchBaseline: true,
						changes: [{ messageIndex: 5, add: [], remove: ["web_search"], define: [] }],
					},
				},
				bedrockRoute,
			),
		).rejects.toThrow('toolLedger uses hosted "web_search", which this route does not support');
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("decodes streamed server_tool_use and web_search_tool_result when web_search is defined inline", async () => {
		const sseEvents = [
			{
				type: "message_start",
				message: {
					id: "msg_ws_inline",
					model: "claude-haiku-5-5",
					role: "assistant",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 0 },
				},
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "server_tool_use",
					id: "srvtoolu_01",
					name: "web_search",
					input: {},
				},
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: '{"query":"posit assistant"}' },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "content_block_start",
				index: 1,
				content_block: {
					type: "web_search_tool_result",
					tool_use_id: "srvtoolu_01",
					content: [
						{
							type: "web_search_result",
							url: "https://assistant.posit.co",
							title: "Posit Assistant",
							encrypted_content: "enc_abc123",
							page_age: "1 day ago",
						},
					],
				},
			},
			{ type: "content_block_stop", index: 1 },
			{
				type: "content_block_start",
				index: 2,
				content_block: { type: "text", text: "" },
			},
			{
				type: "content_block_delta",
				index: 2,
				delta: { type: "text_delta", text: "Posit Assistant is a data analysis assistant." },
			},
			{
				type: "content_block_delta",
				index: 2,
				delta: {
					type: "citations_delta",
					citation: {
						type: "web_search_result_location",
						url: "https://assistant.posit.co",
						title: "Posit Assistant",
						encrypted_index: "idx_1",
						cited_text: "data analysis assistant",
					},
				},
			},
			{ type: "content_block_stop", index: 2 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 15 },
			},
			{ type: "message_stop" },
		];
		const sseBody = sseEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
		fetchCapture = createRawFetchCapture(
			async () =>
				new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		vi.stubGlobal("fetch", fetchCapture.mock);

		const stream = await anthropicRoute.client().chat({
			model: anthropicRoute.model,
			maxOutputTokens: 1024,
			systemPrompt: "You are helpful.",
			messages: conversation.slice(0, 5),
			tools: { read },
			webSearchEnabled: true,
			toolLedger: {
				declared: [declare("read", read, true)],
				webSearchBaseline: false,
				changes: [{ messageIndex: 5, add: [], remove: [], define: [{ kind: "web_search" }] }],
			},
			cancellationToken,
		});

		const parts = [];
		for await (const part of stream) {
			parts.push(part);
		}

		// Confirm `web_search` was only defined inline, not declared in top-level `tools`.
		const sentBody: Record<string, unknown> = JSON.parse(String(fetchCapture.calls[0]?.[1]?.body));
		expect(toolNames(sentBody)).toEqual(["read"]);

		expect(parts.filter((part) => part.type === "error")).toEqual([]);
		expect(parts).toContainEqual(
			expect.objectContaining({
				type: "tool-call",
				toolCallId: "srvtoolu_01",
				toolName: "web_search",
				providerExecuted: true,
				input: { query: "posit assistant" },
			}),
		);
		expect(parts).toContainEqual(
			expect.objectContaining({
				type: "tool-result",
				toolCallId: "srvtoolu_01",
				toolName: "web_search",
				output: [
					{
						type: "web_search_result",
						url: "https://assistant.posit.co",
						title: "Posit Assistant",
						encryptedContent: "enc_abc123",
						pageAge: "1 day ago",
					},
				],
			}),
		);
		expect(parts).toContainEqual(
			expect.objectContaining({
				type: "source",
				sourceType: "url",
				url: "https://assistant.posit.co",
				title: "Posit Assistant",
			}),
		);
		expect(parts).toContainEqual(
			expect.objectContaining({
				type: "text-delta",
				text: "Posit Assistant is a data analysis assistant.",
			}),
		);
	});
});

describe("projectAnthropicTools", () => {
	it("sends the declared wording but validates with the live tool", async () => {
		const liveRead: AiToolWithJsonSchema = {
			description: "Read a file, reworded since",
			inputSchema: jsonSchema(targetSchema, {
				validate: () => ({ success: false, error: new Error("rejected by the live tool") }),
			}),
		};
		const { tools } = projectAnthropicTools(
			{ ...secondTurn, tools: { read: liveRead, query_db: queryDb } },
			{},
		);
		expect(tools?.read?.description).toBe("Read a file");
		expect(await tools?.read?.inputSchema.validate?.({ target: "." })).toEqual({
			success: false,
			error: new Error("rejected by the live tool"),
		});
		// `write` is withdrawn: declared, but nothing validates a call to it.
		expect(tools?.write?.inputSchema.validate).toBeUndefined();
	});

	it("validates a replaced function tool with its live validator while keeping the declared wording", async () => {
		const v2Schema: JSONSchema7 = {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
		};
		const liveReadV2: AiToolWithJsonSchema = {
			description: "Read a file v2",
			inputSchema: jsonSchema(v2Schema, {
				validate: (value) =>
					typeof value === "object" && value !== null && "path" in value
						? { success: true, value }
						: { success: false, error: new Error("expected v2 path") },
			}),
		};
		const { tools } = projectAnthropicTools(
			{
				messages: conversation.slice(0, 5),
				tools: { read: liveReadV2 },
				toolLedger: {
					declared: [declare("read", read, true)],
					webSearchBaseline: false,
					changes: [
						{
							messageIndex: 5,
							add: [],
							remove: [],
							define: [
								{
									kind: "function",
									name: "read",
									description: "Read a file v2",
									inputSchema: v2Schema,
								},
							],
						},
					],
				},
			},
			{},
		);
		expect(tools?.read?.description).toBe("Read a file");
		expect(await tools?.read?.inputSchema.validate?.({ path: "a.txt" })).toEqual({
			success: true,
			value: { path: "a.txt" },
		});
		expect(await tools?.read?.inputSchema.validate?.({ target: "." })).toEqual({
			success: false,
			error: new Error("expected v2 path"),
		});
	});

	it("keeps tools named like Object.prototype members", () => {
		const names = ["constructor", "__proto__"];
		const { tools } = projectAnthropicTools(
			{
				messages: conversation.slice(0, 7),
				tools: Object.fromEntries([["__proto__", read]]),
				toolLedger: {
					declared: names.map((name) => declare(name, read, true)),
					webSearchBaseline: false,
					changes: [{ messageIndex: 5, add: [], remove: ["constructor"], define: [] }],
				},
			},
			{},
		);
		expect(Object.keys(tools ?? {})).toEqual(names);
	});
});

describe("canPlaceToolChanges", () => {
	it("accepts a change before an assistant reply and one at the end", () => {
		expect(canPlaceToolChanges(conversation.slice(0, 7), [addQueryDb, removeWrite])).toBe(true);
	});

	it("accepts a change right after tool results, or after a system message that follows a user turn", () => {
		expect(canPlaceToolChanges(conversation.slice(0, 3), [{ messageIndex: 3 }])).toBe(true);
		const afterSystem: ModelMessage[] = [
			conversation[0],
			{ role: "system", content: "Be brief." },
			conversation[3],
		];
		expect(canPlaceToolChanges(afterSystem, [{ messageIndex: 2 }])).toBe(true);
	});

	it("rejects a change between two assistant replies", () => {
		const twoReplies: ModelMessage[] = [
			conversation[0],
			conversation[3],
			{ role: "assistant", content: "Anything else?" },
		];
		expect(canPlaceToolChanges(twoReplies, [{ messageIndex: 2 }])).toBe(false);
	});

	it("rejects a surviving change whose following assistant reply was removed", () => {
		const replyRemoved = conversation.slice(0, 7).filter((_, index) => index !== 5);
		expect(canPlaceToolChanges(replyRemoved, [addQueryDb])).toBe(false);
	});

	it("rejects a change between an assistant's tool call and its result", () => {
		const split: ModelMessage[] = [
			conversation[0],
			conversation[1],
			{ role: "assistant", content: "Still reading." },
			conversation[2],
		];
		expect(canPlaceToolChanges(split, [{ messageIndex: 2 }])).toBe(false);
	});

	it("rejects a position whose following assistant reply the SDK drops", () => {
		const dropped: ModelMessage[] = [
			{ role: "assistant", content: [] },
			// Reasoning without Anthropic replay metadata produces no block.
			{ role: "assistant", content: [{ type: "reasoning", text: "Thinking." }] },
		];
		for (const reply of dropped) {
			const messages = [conversation[0], reply, { role: "user" as const, content: "Again" }];
			expect(canPlaceToolChanges(messages, [{ messageIndex: 1 }])).toBe(false);
		}
	});

	it("rejects a position whose following reply holds only a hosted tool call", () => {
		// Even a hosted tool the SDK replays today, such as web search, doesn't
		// count. (The wire test above covers one the SDK drops.)
		const webSearchOnlyReply: ModelMessage = {
			role: "assistant",
			content: [
				{
					type: "tool-call",
					toolCallId: "srvtoolu_01",
					toolName: "web_search",
					input: { query: "data.csv" },
					providerExecuted: true,
				},
			],
		};
		const messages = [
			conversation[0],
			webSearchOnlyReply,
			{ role: "user" as const, content: "Again" },
		];
		expect(canPlaceToolChanges(messages, [{ messageIndex: 1 }])).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Deferred tools
// ---------------------------------------------------------------------------

const loadTools = functionTool("Load deferred tools");
const exportCsv = functionTool("Export a CSV");
const lookupTicket = functionTool("Look up a ticket");

function deferredDefinition(name: string, tool: AiToolWithJsonSchema): DeferredToolDefinition {
	return {
		name,
		description: typeof tool.description === "string" ? tool.description : "",
		inputSchema: targetSchema,
	};
}

function toolExchange(
	toolCallId: string,
	toolName: string,
	result: string,
	text?: string,
): ModelMessage[] {
	return [
		{
			role: "assistant",
			content: [
				...(text !== undefined ? [{ type: "text" as const, text }] : []),
				{ type: "tool-call", toolCallId, toolName, input: { target: "." } },
			],
		},
		{
			role: "tool",
			content: [
				{ type: "tool-result", toolCallId, toolName, output: { type: "text", value: result } },
			],
		},
	];
}

/** Loads `query_db` (toolu_02), calls it, then loads `export_csv` (toolu_04). */
const loadConversation: ModelMessage[] = [
	{ role: "user", content: "Query the database" },
	...toolExchange("toolu_02", "load_tools", "Loaded: query_db.", "Loading."),
	...toolExchange("toolu_03", "query_db", "3 rows"),
	...toolExchange("toolu_04", "load_tools", "Loaded: export_csv."),
	{ role: "assistant", content: "Exported." },
	{ role: "user", content: "Thanks" },
];
const loadQueryDb = { toolCallId: "toolu_02", names: ["query_db"] };
const loadExportCsv = { toolCallId: "toolu_04", names: ["export_csv"] };
const queryDbDefinition = deferredDefinition("query_db", queryDb);
const exportCsvDefinition = deferredDefinition("export_csv", exportCsv);
const lookupTicketDefinition = deferredDefinition("lookup_ticket", lookupTicket);

const beforeLoad = {
	messages: loadConversation.slice(0, 1),
	tools: { read, load_tools: loadTools },
	toolLedger: {
		declared: [declare("read", read, true), declare("load_tools", loadTools, true)],
		webSearchBaseline: false,
		changes: [],
	},
} satisfies RequestParams;
const afterFirstLoad = {
	...beforeLoad,
	messages: loadConversation.slice(0, 3),
	tools: { ...beforeLoad.tools, query_db: queryDb },
	deferred: { definitions: [queryDbDefinition], loads: [loadQueryDb] },
} satisfies RequestParams;
const afterSecondLoad = {
	...afterFirstLoad,
	messages: loadConversation.slice(0, 7),
	tools: { ...afterFirstLoad.tools, export_csv: exportCsv },
	deferred: {
		definitions: [queryDbDefinition, exportCsvDefinition],
		loads: [loadQueryDb, loadExportCsv],
	},
} satisfies RequestParams;
/** {@link beforeLoad}, {@link afterFirstLoad} and {@link afterSecondLoad} with the rest declared up front. */
const deferredBeforeLoad: RequestParams = {
	...beforeLoad,
	deferred: {
		definitions: [exportCsvDefinition, lookupTicketDefinition, queryDbDefinition],
		loads: [],
	},
};
const deferredAfterFirstLoad: RequestParams = {
	...afterFirstLoad,
	deferred: {
		definitions: [queryDbDefinition, exportCsvDefinition, lookupTicketDefinition],
		loads: afterFirstLoad.deferred.loads,
	},
};
const deferredAfterSecondLoad: RequestParams = {
	...afterSecondLoad,
	deferred: {
		definitions: [...afterSecondLoad.deferred.definitions, lookupTicketDefinition],
		loads: afterSecondLoad.deferred.loads,
	},
};
/** {@link afterSecondLoad} with a ledger that adds `write` before the first reply. */
const ledgerAfterSecondLoad = {
	...afterSecondLoad,
	tools: { ...afterSecondLoad.tools, write },
	toolLedger: {
		...afterSecondLoad.toolLedger,
		declared: [...afterSecondLoad.toolLedger.declared, declare("write", write, false)],
		changes: [{ messageIndex: 1, add: ["write"], remove: [], define: [] }],
	},
} satisfies RequestParams;
const ledgerDeferredAfterSecondLoad: RequestParams = {
	...ledgerAfterSecondLoad,
	deferred: deferredAfterSecondLoad.deferred,
};

describe("Deferred tools on the wire", () => {
	const request = (params: RequestParams) =>
		anthropicRoute.client().chat({ model: anthropicRoute.model, cancellationToken, ...params });

	it("rejects deferred without a tool ledger, even when empty", async () => {
		await expect(
			request({ ...beforeLoad, toolLedger: undefined, deferred: { definitions: [], loads: [] } }),
		).rejects.toThrow("deferred requires a toolLedger");
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it.each(routes)(
		"declares each load deferred after the eager tools and references it from its result on $transport",
		async (route) => {
			const [before, first, second] = await send(
				route,
				beforeLoad,
				afterFirstLoad,
				afterSecondLoad,
			);

			// A load only appends a deferred declaration in its loaded wording.
			const beforeTools = arrayField(before.body, "tools");
			expect(arrayField(first.body, "tools").slice(0, beforeTools.length)).toEqual(beforeTools);
			expect(arrayField(first.body, "tools").slice(beforeTools.length)).toEqual([
				expect.objectContaining({
					name: "query_db",
					description: "Query the database",
					defer_loading: true,
				}),
			]);
			expect(withoutFields(first.body, "messages", "tools")).toEqual(
				withoutFields(before.body, "messages", "tools"),
			);
			expectEarlierMessagesKept(first, before);
			expect(arrayField(first.body, "messages")[2]).toEqual({
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_02",
						content: [{ type: "tool_reference", tool_name: "query_db" }],
					},
				],
			});

			// A later load comes after earlier ones; earlier messages are unchanged.
			const firstTools = arrayField(first.body, "tools");
			expect(arrayField(second.body, "tools").slice(0, firstTools.length)).toEqual(firstTools);
			expect(toolNames(second.body).slice(firstTools.length)).toEqual(["export_csv"]);
			expectEarlierMessagesKept(second, first);
			for (const request of [first, second]) {
				expect(toolChangeBetas(request)).toEqual([]);
			}
		},
	);

	it("declares loaded tools after the ledger's, in definition order rather than load list order", async () => {
		const [request] = await send(anthropicRoute, {
			...ledgerAfterSecondLoad,
			deferred: { ...ledgerAfterSecondLoad.deferred, loads: [loadExportCsv, loadQueryDb] },
		});
		expect(toolNames(request.body)).toEqual([
			"read",
			"load_tools",
			"write",
			"query_db",
			"export_csv",
		]);
		expect(arrayField(request.body, "tools").slice(2)).toEqual([
			expect.objectContaining({ defer_loading: true }),
			expect.objectContaining({ defer_loading: true }),
			expect.objectContaining({ defer_loading: true }),
		]);
		expect(toolChangeBetas(request)).toEqual(TOOL_CHANGE_BETAS);
	});

	it("declares loaded tools after hosted web search", async () => {
		const [request] = await send(anthropicRoute, {
			...afterFirstLoad,
			webSearchEnabled: true,
			toolLedger: { ...afterFirstLoad.toolLedger, webSearchBaseline: true },
		});
		expect(toolNames(request.body)).toEqual(["read", "load_tools", "web_search", "query_db"]);
	});

	it.each(routes)(
		"declares loadable tools up front, unreferenced, on $transport",
		async (route) => {
			const [eager, before, first, second] = await send(
				route,
				beforeLoad,
				deferredBeforeLoad,
				deferredAfterFirstLoad,
				deferredAfterSecondLoad,
			);
			const eagerTools = arrayField(eager.body, "tools");
			expect(arrayField(before.body, "tools").slice(0, eagerTools.length)).toEqual(eagerTools);
			expect(arrayField(before.body, "tools").slice(eagerTools.length)).toEqual([
				expect.objectContaining({ name: "export_csv", defer_loading: true }),
				expect.objectContaining({ name: "lookup_ticket", defer_loading: true }),
				expect.objectContaining({ name: "query_db", defer_loading: true }),
			]);
			expect(withoutFields(before.body, "tools")).toEqual(withoutFields(eager.body, "tools"));
			// A load moves its definition ahead of the remaining loadable tools.
			expect(toolNames(first.body).slice(eagerTools.length)).toEqual([
				"query_db",
				"export_csv",
				"lookup_ticket",
			]);
			expect(toolNames(second.body).slice(eagerTools.length)).toEqual([
				"query_db",
				"export_csv",
				"lookup_ticket",
			]);
			expect(JSON.stringify(arrayField(second.body, "messages"))).not.toContain("lookup_ticket");
			for (const request of [before, first, second]) {
				expect(toolChangeBetas(request)).toEqual([]);
			}
		},
	);

	it("declares unloaded tools after a ledger's declarations and loaded tools", async () => {
		const [request] = await send(anthropicRoute, ledgerDeferredAfterSecondLoad);
		expect(toolNames(request.body)).toEqual([
			"read",
			"load_tools",
			"write",
			"query_db",
			"export_csv",
			"lookup_ticket",
		]);
		expect(arrayField(request.body, "tools")[5]).toEqual(
			expect.objectContaining({ defer_loading: true }),
		);
	});

	it("declares and references a loaded tool even when it is unavailable", async () => {
		const [available, unavailable] = await send(anthropicRoute, afterFirstLoad, {
			...afterFirstLoad,
			tools: beforeLoad.tools,
		});
		expect(unavailable.raw).toBe(available.raw);
	});

	it("declares the loaded wording but keeps the callable tool's validator", () => {
		const inputSchema = jsonSchema(targetSchema, {
			validate: () => ({ success: true, value: {} }),
		});
		const { tools } = projectAnthropicTools(
			{
				...afterFirstLoad,
				tools: {
					...beforeLoad.tools,
					query_db: {
						description: "Query the database, with newer wording",
						inputSchema,
					},
				},
			},
			{},
		);
		expect(tools?.query_db?.description).toBe("Query the database");
		expect(asSchema(tools?.query_db?.inputSchema).validate).toBe(inputSchema.validate);
	});

	it("rejects duplicate definitions, unloaded callable tools and tools the ledger owns", async () => {
		await expect(
			request({
				...beforeLoad,
				tools: { ...beforeLoad.tools, lookup_ticket: lookupTicket },
				deferred: { definitions: [lookupTicketDefinition], loads: [] },
			}),
		).rejects.toThrow('deferred tool "lookup_ticket" is callable but isn\'t loaded');
		await expect(
			request({
				...afterFirstLoad,
				deferred: {
					...afterFirstLoad.deferred,
					definitions: [queryDbDefinition, queryDbDefinition],
				},
			}),
		).rejects.toThrow('deferred.definitions lists "query_db" more than once');
		await expect(
			request({
				...afterFirstLoad,
				toolLedger: {
					...afterFirstLoad.toolLedger,
					declared: [...afterFirstLoad.toolLedger.declared, declare("query_db", queryDb, true)],
				},
			}),
		).rejects.toThrow('deferred.definitions lists "query_db", which the toolLedger declares');
		await expect(
			request({
				...ledgerAfterSecondLoad,
				tools: afterSecondLoad.tools,
				toolLedger: {
					...ledgerAfterSecondLoad.toolLedger,
					changes: [
						...ledgerAfterSecondLoad.toolLedger.changes,
						{ messageIndex: 3, add: [], remove: ["write"], define: [] },
					],
				},
				deferred: {
					...afterSecondLoad.deferred,
					definitions: [
						...afterSecondLoad.deferred.definitions,
						deferredDefinition("write", write),
					],
				},
			}),
		).rejects.toThrow('deferred.definitions lists "write", which the toolLedger declares');
		await expect(
			request({
				...afterFirstLoad,
				tools: { ...beforeLoad.tools, query_db: { ...queryDb, needsApproval: true } },
			}),
		).rejects.toThrow('deferred can\'t render "query_db", which has needsApproval');
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("rejects deferred declarations that clash with hosted search", async () => {
		const webSearchDefinitions = [deferredDefinition("web_search", lookupTicket)];
		await expect(
			request({
				...beforeLoad,
				webSearchEnabled: true,
				toolLedger: { ...beforeLoad.toolLedger, webSearchBaseline: true },
				deferred: { definitions: webSearchDefinitions, loads: [] },
			}),
		).rejects.toThrow('Cannot attach provider tool "web_search"');
		await expect(
			request({
				...beforeLoad,
				messages: afterSecondLoad.messages,
				toolLedger: {
					...beforeLoad.toolLedger,
					changes: [
						{ messageIndex: 1, add: [], remove: [], define: [{ kind: "web_search" }] },
						{ messageIndex: 7, add: [], remove: ["web_search"], define: [] },
					],
				},
				deferred: {
					definitions: webSearchDefinitions,
					loads: [{ toolCallId: "toolu_02", names: ["web_search"] }],
				},
			}),
		).rejects.toThrow('Cannot attach provider tool "web_search"');
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("rejects loads with repeated IDs, no names, or repeated or undefined names", async () => {
		const { deferred } = afterSecondLoad;
		await expect(
			request({
				...afterSecondLoad,
				deferred: { ...deferred, loads: [loadQueryDb, { ...loadQueryDb, toolCallId: "toolu_04" }] },
			}),
		).rejects.toThrow('deferred.loads loads "query_db" more than once');
		await expect(
			request({
				...afterSecondLoad,
				deferred: {
					...deferred,
					loads: [loadQueryDb, { ...loadExportCsv, toolCallId: "toolu_02" }],
				},
			}),
		).rejects.toThrow('deferred.loads lists tool result "toolu_02" more than once');
		await expect(
			request({
				...afterSecondLoad,
				deferred: { ...deferred, loads: [loadQueryDb, { ...loadExportCsv, names: [] }] },
			}),
		).rejects.toThrow('deferred.loads lists tool result "toolu_04" with no tools');
		await expect(
			request({
				...afterSecondLoad,
				deferred: { ...deferred, loads: [loadQueryDb, { ...loadExportCsv, names: ["unknown"] }] },
			}),
		).rejects.toThrow('deferred.loads loads "unknown", which deferred.definitions does not list');
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("requires exactly one client tool result for each load", async () => {
		await expect(request({ ...afterFirstLoad, messages: beforeLoad.messages })).rejects.toThrow(
			'tool result "toolu_02", which matches 0 tool results',
		);
		await expect(
			request({
				...afterFirstLoad,
				messages: [...afterFirstLoad.messages, ...toolExchange("toolu_02", "read", "data.csv")],
			}),
		).rejects.toThrow('tool result "toolu_02", which matches 2 tool results');
		// A loading result can't share its ID with a provider-executed result.
		await expect(
			request({
				...afterFirstLoad,
				messages: [
					...afterFirstLoad.messages,
					{
						role: "assistant",
						content: [
							{
								type: "tool-result",
								toolCallId: "toolu_02",
								toolName: "image_generation",
								output: { type: "json", value: { status: "completed" } },
							},
						],
					},
				],
			}),
		).rejects.toThrow('tool result "toolu_02", which a provider-executed tool result also uses');
		expect(fetchCapture.calls).toHaveLength(0);
	});

	it("rejects loads matched to unsuccessful tool results", async () => {
		const outputs: ToolResultPart["output"][] = [
			{ type: "error-text", value: "Unable to load" },
			{ type: "error-json", value: { error: "Unable to load" } },
			{ type: "execution-denied", reason: "User denied the load" },
		];
		for (const output of outputs) {
			await expect(
				request({
					...afterFirstLoad,
					messages: [
						...afterFirstLoad.messages.slice(0, 2),
						{
							role: "tool",
							content: [
								{ type: "tool-result", toolCallId: "toolu_02", toolName: "load_tools", output },
							],
						},
					],
				}),
			).rejects.toThrow(`tool result "toolu_02", whose output is ${output.type}, not a load`);
		}
		expect(fetchCapture.calls).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Golden bodies per Claude transport
// ---------------------------------------------------------------------------

const GOLDEN_DIR = join(__dirname, "goldens", "anthropic-tool-changes");

const GOLDEN_CASES = ["noLedger", "ledger", "ledgerLoads", "ledgerDeferred"] as const;
type GoldenCase = (typeof GOLDEN_CASES)[number];

interface GoldenRequest {
	anthropicBeta: string | null;
	body: unknown;
}

interface Golden {
	renderingRevision: string;
	/** A case added since the golden was written is missing until regenerated. */
	requests: Partial<Record<GoldenCase, GoldenRequest>>;
}

const goldenCases: Record<GoldenCase, RequestParams> = {
	noLedger: { messages: secondTurn.messages, tools: secondTurn.tools },
	ledger: secondTurn,
	ledgerLoads: ledgerAfterSecondLoad,
	ledgerDeferred: ledgerDeferredAfterSecondLoad,
};

function goldenPath(transport: ClaudeTransport): string {
	return join(GOLDEN_DIR, `${transport}.json`);
}

function readGolden(transport: ClaudeTransport): Golden {
	return JSON.parse(readFileSync(goldenPath(transport), "utf8"));
}

/**
 * Why captured requests don't match a transport's golden, or `undefined` when
 * they do. A body that drifted from a golden of the current revision names the
 * constant to bump.
 */
function goldenMismatch(
	transport: ClaudeTransport,
	golden: Golden,
	revision: string,
	captured: Record<GoldenCase, WireRequest>,
): string | undefined {
	const missing = GOLDEN_CASES.filter((goldenCase) => golden.requests[goldenCase] === undefined);
	if (missing.length > 0) {
		return `The ${transport} golden lacks ${missing.join(", ")}; regenerate it to add them.`;
	}
	const changed = GOLDEN_CASES.filter(
		(goldenCase) =>
			JSON.stringify(golden.requests[goldenCase]?.body) !== captured[goldenCase].raw ||
			golden.requests[goldenCase]?.anthropicBeta !== captured[goldenCase].anthropicBeta,
	);
	if (changed.length > 0 && golden.renderingRevision === revision) {
		return (
			`The ${transport} request body changed (${changed.join(", ")}) but its rendering ` +
			`revision is still "${revision}". Bump RENDERING_REVISIONS["${transport}"] in ` +
			`src/model-clients/rendering-revision.ts, then regenerate the golden.`
		);
	}
	if (golden.renderingRevision !== revision || changed.length > 0) {
		return `The ${transport} golden is for revision "${golden.renderingRevision}"; regenerate it for "${revision}".`;
	}
	return undefined;
}

describe.each(routes)("$transport golden bodies", (route) => {
	it("match the golden stored with its rendering revision", async () => {
		const [noLedger, ledger, ledgerLoads, ledgerDeferred] = await send(
			route,
			...GOLDEN_CASES.map((goldenCase) => goldenCases[goldenCase]),
		);
		const captured: Record<GoldenCase, WireRequest> = {
			noLedger,
			ledger,
			ledgerLoads,
			ledgerDeferred,
		};
		const revision = renderingRevision(route.transport, route.model);
		// Only a revision bump rewrites a golden; a golden of the current revision
		// fails on drift, and only gains cases it lacks. (Deleting it first would
		// bypass this, see the header.)
		const stored = existsSync(goldenPath(route.transport))
			? readGolden(route.transport)
			: undefined;
		const keep = stored?.renderingRevision === revision ? stored.requests : {};
		if (
			process.env.UPDATE_RENDERING_GOLDENS === "1" &&
			GOLDEN_CASES.some((goldenCase) => keep[goldenCase] === undefined)
		) {
			const golden: Golden = {
				renderingRevision: revision,
				requests: Object.fromEntries(
					GOLDEN_CASES.map((goldenCase) => [
						goldenCase,
						keep[goldenCase] ?? {
							anthropicBeta: captured[goldenCase].anthropicBeta,
							body: captured[goldenCase].body,
						},
					]),
				),
			};
			writeFileSync(goldenPath(route.transport), `${JSON.stringify(golden, null, 2)}\n`);
		}
		expect(goldenMismatch(route.transport, readGolden(route.transport), revision, captured)).toBe(
			undefined,
		);
		expect(toolChangeBetas(captured.noLedger)).toEqual([]);
		expect(toolChangeBetas(captured.ledger)).toEqual(TOOL_CHANGE_BETAS);
		expect(toolChangeBetas(captured.ledgerLoads)).toEqual(TOOL_CHANGE_BETAS);
		expect(toolChangeBetas(captured.ledgerDeferred)).toEqual(TOOL_CHANGE_BETAS);
	});
});

// ---------------------------------------------------------------------------
// Rendering revisions per model
// ---------------------------------------------------------------------------

/**
 * Claude models whose renderings are compared, by wire ID: Opus 4.1 (the
 * legacy `claude-4` family), Sonnet 4.5 and 4.6 (Bedrock and Snowflake drop
 * `eager_input_streaming` for 4.5), Opus 4.8 (no strict tools on Bedrock), and
 * Haiku and Sonnet 5.5 (one family; Haiku is the golden model). The Snowflake
 * 4.5/4.6 pair probes rendering only: it isn't evidence an account serves them.
 */
const bareRevisionModels = [
	"claude-opus-4-1",
	"claude-sonnet-4-5",
	"claude-sonnet-4-6",
	"claude-opus-4-8",
	"claude-haiku-5-5",
	"claude-sonnet-5-5",
];
const revisionModels: Record<ClaudeTransport, string[]> = {
	anthropic: bareRevisionModels,
	bedrock: [
		"us.anthropic.claude-opus-4-1-20250805-v1:0",
		"us.anthropic.claude-sonnet-4-5-20250929-v1:0",
		"us.anthropic.claude-sonnet-4-6-v1",
		"us.anthropic.claude-opus-4-8",
		"us.anthropic.claude-haiku-5-5",
		"us.anthropic.claude-sonnet-5-5",
	],
	"google-vertex": [
		"claude-opus-4-1@20250805",
		"claude-sonnet-4-5@20250929",
		"claude-sonnet-4-6",
		"claude-opus-4-8",
		"claude-haiku-5-5",
		"claude-sonnet-5-5",
	],
	positai: bareRevisionModels,
	"snowflake-cortex": bareRevisionModels,
};

describe.each(routes)("$transport rendering revisions", (route) => {
	it("give models that render tools, system or messages differently different revisions", async () => {
		// Per revision, the first model seen and its fields from each request.
		const firstByRevision = new Map<string, { model: string; fields: string[][] }>();
		for (const model of revisionModels[route.transport]) {
			const requests = await send({ ...route, model }, ...signedToolChanges);

			// The fixture still exercises signed thinking, an addition and a withdrawal.
			expect(requests).toHaveLength(3);
			const [baseline, added, withdrawn] = requests;
			expect(arrayField(baseline.body, "messages")[1]).toMatchObject({
				content: expect.arrayContaining([signedThinking]),
			});
			expect(arrayField(added.body, "messages").at(-1)).toEqual({
				role: "system",
				content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "query_db" } }],
			});
			expect(arrayField(withdrawn.body, "messages").at(-1)).toEqual({
				role: "system",
				content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "write" } }],
			});

			const fields = requests.map(({ body }) =>
				[body.tools, body.system, body.messages].map((field) => JSON.stringify(field)),
			);
			const revision = renderingRevision(route.transport, model);
			const first = firstByRevision.get(revision);
			if (first === undefined) {
				firstByRevision.set(revision, { model, fields });
			} else {
				expect(
					fields,
					`${model} renders differently from ${first.model} under "${revision}"`,
				).toEqual(first.fields);
			}
		}
	});
});
