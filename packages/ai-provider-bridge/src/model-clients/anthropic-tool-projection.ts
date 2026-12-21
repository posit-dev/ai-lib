/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Renders a {@link ToolLedger} on the Anthropic Messages wire.
 *
 * Claude checks that a request's prefix (tools, system, earlier messages)
 * matches the one earlier thinking was signed against, so a tool that
 * appears or disappears in `tools` drops that thinking. Instead, every tool
 * the conversation ever declared stays in `tools` in its first-declaration
 * order, additions are declared with `defer_loading`, and each change is a
 * mid-conversation system message carrying `tool_addition`/`tool_removal`
 * references at its original position, so a tool change doesn't alter what
 * an earlier request sent.
 *
 * It also renders `toolLoads`: a tool loaded mid-conversation is declared
 * with `defer_loading` after every other declaration and referenced by a
 * `tool_reference` in the tool result that loaded it. `deferredTools` are
 * declared with `defer_loading` after those, unreferenced, so a later load
 * doesn't add the conversation's first deferred declaration.
 */

import type { AnthropicProvider } from "@ai-sdk/anthropic";
import type * as ai from "ai";
import { jsonSchema, type ModelMessage, type ToolResultPart } from "ai";

import type { AiToolWithJsonSchema } from "../types";
import type {
	ModelClientChatParams,
	ToolLedger,
	ToolLedgerChange,
	ToolLedgerDeclaration,
	ToolLedgerDefinition,
	ToolLoad,
	ToolLoadDefinition,
} from "./ModelClient";
import { mergeProviderTools } from "./provider-tools";

/** Wire name of Anthropic's hosted web search tool. */
const WEB_SEARCH_TOOL_NAME = "web_search";

/** Maximum number of hosted web searches per request. */
const WEB_SEARCH_MAX_USES = 5;

type JsonObject = { [key: string]: ai.JSONValue | undefined };

/** The SDK's hosted web search tool. */
type HostedWebSearchTool = ReturnType<AnthropicProvider["tools"]["webSearch_20250305"]>;

/**
 * Hosted tools a Claude client can attach. Clients without hosted tools
 * (Bedrock, Vertex, Snowflake) pass `{}`; clients with Anthropic hosted web
 * search pass {@link anthropicHostedWebSearch}.
 */
export interface AnthropicHostedTools {
	/**
	 * Builds the hosted web search tool. Called only for requests that use
	 * search; its inline `tool_addition` form is derived from the same tool.
	 */
	webSearch?: () => HostedWebSearchTool;
}

/**
 * Hosted web search for `@ai-sdk/anthropic`-backed clients (Anthropic and
 * Posit AI), built lazily so search-free requests don't touch
 * `provider.tools`.
 */
export function anthropicHostedWebSearch(
	provider: Pick<AnthropicProvider, "tools">,
): AnthropicHostedTools {
	return { webSearch: () => provider.tools.webSearch_20250305({ maxUses: WEB_SEARCH_MAX_USES }) };
}

/** What a Claude client hands `streamText` in place of the request's own fields. */
interface AnthropicToolProjection {
	tools: Record<string, ai.Tool> | undefined;
	/** Every tool name in wire order, or `undefined` without a ledger (insertion order). */
	toolOrder: string[] | undefined;
	messages: ModelMessage[];
	allowSystemInMessages: boolean | undefined;
}

/**
 * Whether each change's position is valid on the Anthropic wire: right after a
 * user turn the SDK surely sends (tool results count; system messages between
 * are skipped), followed by an assistant message it surely sends or at the
 * end, and not between a tool call and its result.
 */
export function canPlaceToolChanges(
	messages: readonly ModelMessage[],
	changes: ReadonlyArray<Pick<ToolLedgerChange, "messageIndex">>,
): boolean {
	return changes.every(({ messageIndex }) => canPlaceAt(messages, messageIndex));
}

function canPlaceAt(messages: readonly ModelMessage[], index: number): boolean {
	if (!Number.isInteger(index) || index < 1 || index > messages.length) {
		return false;
	}
	const next = messages[index];
	if (next !== undefined && !(next.role === "assistant" && isSurelySent(next))) {
		return false;
	}
	const before = messages.slice(0, index);
	if (!followsUserTurn(before)) {
		return false;
	}
	const unanswered = new Set<string>();
	for (const message of before) {
		for (const part of toolParts(message)) {
			if (part.type === "tool-call") {
				unanswered.add(part.toolCallId);
			} else {
				unanswered.delete(part.toolCallId);
			}
		}
	}
	for (const message of messages.slice(index)) {
		for (const part of toolParts(message)) {
			if (part.type === "tool-result" && unanswered.has(part.toolCallId)) {
				return false;
			}
		}
	}
	return true;
}

/**
 * Whether the last message before a change, past any system messages, is a
 * user or tool message the SDK surely sends. Claude rejects a tool change
 * after an assistant turn, even one paused on a server tool result, and
 * whether the SDK drops an assistant message can't always be told here. A
 * surely sent message also keeps the change out of the leading system block,
 * whose tool changes the SDK drops.
 */
function followsUserTurn(before: readonly ModelMessage[]): boolean {
	for (let index = before.length - 1; index >= 0; index--) {
		const message = before[index];
		if (message.role !== "system") {
			return message.role !== "assistant" && isSurelySent(message);
		}
	}
	return false;
}

/**
 * Whether the SDK surely sends `message` as a block outside the system
 * prompt. It drops an assistant message whose parts produce no content, such
 * as an empty reply, reasoning it can't replay or provider-executed tool calls
 * and results it has no block for, so only text and client tool calls count
 * there; a tool message counts by its tool results. Refusing a doubtful
 * position costs the host a fresh start rather than a provider error.
 */
function isSurelySent(message: ModelMessage): boolean {
	switch (message.role) {
		case "system":
			return false;
		case "user":
			return message.content.length > 0;
		case "assistant":
			if (typeof message.content === "string") {
				return message.content.trim().length > 0;
			}
			return message.content.some(
				(part) =>
					(part.type === "tool-call" && part.providerExecuted !== true) ||
					(part.type === "text" && part.text.trim().length > 0),
			);
		case "tool":
			return message.content.some((part) => part.type === "tool-result");
	}
}

/** Tool calls and results in a message; provider-executed results live in assistant messages. */
function* toolParts(message: ModelMessage) {
	if (
		(message.role !== "assistant" && message.role !== "tool") ||
		typeof message.content === "string"
	) {
		return;
	}
	for (const part of message.content) {
		if (part.type === "tool-call" || part.type === "tool-result") {
			yield part;
		}
	}
}

/**
 * Project the request's tools and messages for a Claude route.
 *
 * `hostedTools` describes the client's provider-defined tools (hosted web
 * search on Anthropic and Posit AI; `{}` on routes without hosted tools). A
 * hosted name that equals a request tool or any declaration — withdrawn ones
 * included — is rejected whenever hosted search appears anywhere in the request
 * or ledger.
 *
 * Without a ledger or loads, returns the request's own values, declaring
 * `web_search` when `webSearchEnabled` is true. With a ledger, returns every
 * declared tool in its declared wording (additions with `deferLoading`),
 * validated by the live tool of the same name, plus `web_search` iff
 * `ledger.webSearchBaseline`; the wire order (baseline names, then hosted
 * names, then additions); and the messages with each change inserted as a
 * system message carrying reference `tool_addition`/`tool_removal` blocks and
 * inline `tool_addition` definitions. Each tool in `toolLoads` is declared in
 * its loaded wording with `deferLoading` after the ledger's declarations, in
 * first-load order, and the tool result that loaded it becomes its references.
 * Each of `deferredTools` is declared with `deferLoading` after those.
 *
 * Throws when the ledger contradicts `tools` or `webSearchEnabled`, a change
 * can't be placed, hosted search is used on a route without it, a hosted
 * name collides, `toolLoads` loads a name twice or one the ledger declares,
 * or names a tool result that isn't exactly one successful client tool result,
 * or a `deferredTools` name is listed twice, offered in `tools`, loaded, or
 * declared by the ledger.
 */
export function projectAnthropicTools(
	params: Pick<
		ModelClientChatParams,
		| "tools"
		| "messages"
		| "toolLedger"
		| "toolLoads"
		| "deferredTools"
		| "allowSystemInMessages"
		| "webSearchEnabled"
	>,
	hostedTools: AnthropicHostedTools,
): AnthropicToolProjection {
	const ledger = params.toolLedger;
	const loads =
		params.toolLoads !== undefined && params.toolLoads.length > 0
			? renderToolLoads(params.toolLoads, params.messages, params.tools ?? {})
			: undefined;
	const deferred =
		params.deferredTools !== undefined && params.deferredTools.length > 0
			? renderDeferredTools(params.deferredTools, params.tools ?? {}, loads?.names ?? [])
			: undefined;
	if (ledger === undefined) {
		const baselineHostedTools: Record<string, ai.Tool> =
			params.webSearchEnabled && hostedTools.webSearch !== undefined
				? { [WEB_SEARCH_TOOL_NAME]: hostedTools.webSearch() }
				: {};
		if (loads === undefined && deferred === undefined) {
			return {
				tools: withHostedTools(params.tools, baselineHostedTools),
				toolOrder: undefined,
				messages: params.messages,
				allowSystemInMessages: params.allowSystemInMessages,
			};
		}
		const eagerTools = loads?.eagerTools ?? params.tools ?? {};
		return {
			tools: withHostedTools(
				{ ...eagerTools, ...loads?.tools, ...deferred?.tools },
				baselineHostedTools,
			),
			toolOrder: [
				...Object.keys(eagerTools),
				...Object.keys(baselineHostedTools),
				...(loads?.names ?? []),
				...(deferred?.names ?? []),
			],
			messages: loads?.messages ?? params.messages,
			allowSystemInMessages: params.allowSystemInMessages,
		};
	}
	// Loaded tools are callable but not the ledger's to track.
	const activeTools = loads?.eagerTools ?? params.tools ?? {};
	const webSearchEnabled = Boolean(params.webSearchEnabled);
	validateLedger(
		ledger,
		activeTools,
		{ toolLoads: loads?.names ?? [], deferredTools: deferred?.names ?? [] },
		webSearchEnabled,
		hostedTools,
	);
	const changes = ledger.changes.filter(
		(c) => c.add.length > 0 || c.remove.length > 0 || c.define.length > 0,
	);
	const requestMessages = loads?.messages ?? params.messages;
	if (!canPlaceToolChanges(requestMessages, changes)) {
		throw new Error(
			"toolLedger has a change that can't be placed on the Anthropic wire " +
				"(check canPlaceToolChanges before sending)",
		);
	}

	// Own-property lookups and `fromEntries`, so names like `constructor` or
	// `__proto__` stay ordinary keys.
	const tools: Record<string, AiToolWithJsonSchema> = Object.fromEntries([
		...ledger.declared.map((declaration) => [
			declaration.name,
			wireTool(
				declaration,
				Object.hasOwn(activeTools, declaration.name) ? activeTools[declaration.name] : undefined,
			),
		]),
		...Object.entries(loads?.tools ?? {}),
		...Object.entries(deferred?.tools ?? {}),
	]);
	const baselineHostedTools: Record<string, ai.Tool> =
		ledger.webSearchBaseline && hostedTools.webSearch !== undefined
			? { [WEB_SEARCH_TOOL_NAME]: hostedTools.webSearch() }
			: {};
	const baselineNames = ledger.declared.filter((d) => d.baseline).map((d) => d.name);
	const additionNames = ledger.declared.filter((d) => !d.baseline).map((d) => d.name);

	const messages: ModelMessage[] = [];
	for (let index = 0; index <= requestMessages.length; index++) {
		for (const change of changes) {
			if (change.messageIndex === index) {
				messages.push(toolChangeMessage(change, hostedTools));
			}
		}
		const message = requestMessages[index];
		if (message !== undefined) {
			messages.push(message);
		}
	}

	const projectedTools = withHostedTools(
		Object.keys(tools).length > 0 ? tools : undefined,
		baselineHostedTools,
	);
	// The SDK rejects system messages in `messages` unless allowed. Allow the
	// ones inserted here, but keep refusing a caller's own system messages
	// when the caller didn't allow them.
	const callerSendsSystem = params.messages.some((message) => message.role === "system");
	return {
		tools: projectedTools,
		toolOrder:
			projectedTools !== undefined
				? [
						...baselineNames,
						...Object.keys(baselineHostedTools),
						...additionNames,
						...(loads?.names ?? []),
						...(deferred?.names ?? []),
					]
				: undefined,
		messages,
		allowSystemInMessages:
			changes.length > 0 && !callerSendsSystem ? true : params.allowSystemInMessages,
	};
}

/** What {@link renderToolLoads} makes of a request's loads. */
interface RenderedToolLoads {
	/** Loaded names in first-load order. */
	names: string[];
	/** Each loaded tool's deferred declaration. */
	tools: Record<string, AiToolWithJsonSchema>;
	/** `tools` without the loaded names. */
	eagerTools: Record<string, AiToolWithJsonSchema>;
	/** The messages with each loading tool result replaced by its references. */
	messages: ModelMessage[];
}

/**
 * Declare each loaded tool deferred, in its loaded wording validated by the
 * live tool of the same name, and make the tool result that loaded it one
 * `tool_reference` per loaded tool.
 */
function renderToolLoads(
	toolLoads: readonly ToolLoad[],
	messages: ModelMessage[],
	liveTools: Record<string, AiToolWithJsonSchema>,
): RenderedToolLoads {
	const references = new Map<string, string[]>();
	// Each loaded definition by name, in first-load order.
	const definitions = new Map<string, ToolLoadDefinition>();
	for (const load of toolLoads) {
		if (references.has(load.toolCallId)) {
			throw new Error(`toolLoads lists tool result "${load.toolCallId}" more than once`);
		}
		if (load.tools.length === 0) {
			throw new Error(`toolLoads lists tool result "${load.toolCallId}" with no tools`);
		}
		for (const definition of load.tools) {
			if (definitions.has(definition.name)) {
				throw new Error(`toolLoads loads "${definition.name}" more than once`);
			}
			definitions.set(definition.name, definition);
		}
		references.set(
			load.toolCallId,
			load.tools.map((definition) => definition.name),
		);
	}

	const matches = new Map<string, number>();
	const projected = messages.map((message): ModelMessage => {
		if (message.role === "assistant" && typeof message.content !== "string") {
			for (const part of message.content) {
				if (part.type === "tool-result" && references.has(part.toolCallId)) {
					throw new Error(
						`toolLoads names tool result "${part.toolCallId}", which a provider-executed ` +
							"tool result also uses",
					);
				}
			}
		}
		if (message.role !== "tool") {
			return message;
		}
		let changed = false;
		const content = message.content.map((part) => {
			const toolNames = part.type === "tool-result" ? references.get(part.toolCallId) : undefined;
			if (part.type !== "tool-result" || toolNames === undefined) {
				return part;
			}
			matches.set(part.toolCallId, (matches.get(part.toolCallId) ?? 0) + 1);
			changed = true;
			return { ...part, output: withToolReferences(part.toolCallId, part.output, toolNames) };
		});
		return changed ? { ...message, content } : message;
	});
	for (const toolCallId of references.keys()) {
		const count = matches.get(toolCallId) ?? 0;
		if (count !== 1) {
			throw new Error(
				`toolLoads names tool result "${toolCallId}", which matches ${count} tool results ` +
					"instead of exactly one",
			);
		}
	}

	const tools: Record<string, AiToolWithJsonSchema> = {};
	for (const definition of definitions.values()) {
		const live = Object.hasOwn(liveTools, definition.name) ? liveTools[definition.name] : undefined;
		if (live !== undefined) {
			rejectUnsupportedFields("toolLoads", definition.name, live);
		}
		defineDeferred(tools, definition, live?.inputSchema.validate);
	}
	return {
		names: [...definitions.keys()],
		tools,
		eagerTools: Object.fromEntries(
			Object.entries(liveTools).filter(([name]) => !definitions.has(name)),
		),
		messages: projected,
	};
}

/** What {@link renderDeferredTools} makes of a request's `deferredTools`. */
interface RenderedDeferredTools {
	/** Names in the given order. */
	names: string[];
	/** Each tool's deferred declaration. */
	tools: Record<string, AiToolWithJsonSchema>;
}

/**
 * Declare each of `deferredTools` deferred and unreferenced. Each name must be
 * listed once and be neither callable (in `liveTools`) nor loaded.
 */
function renderDeferredTools(
	deferredTools: readonly ToolLoadDefinition[],
	liveTools: Record<string, AiToolWithJsonSchema>,
	loadedNames: readonly string[],
): RenderedDeferredTools {
	const tools: Record<string, AiToolWithJsonSchema> = {};
	for (const definition of deferredTools) {
		const { name } = definition;
		if (Object.hasOwn(tools, name)) {
			throw new Error(`deferredTools lists "${name}" more than once`);
		}
		if (Object.hasOwn(liveTools, name)) {
			throw new Error(
				`deferredTools lists "${name}", which tools offers: a deferred tool isn't callable`,
			);
		}
		if (loadedNames.includes(name)) {
			throw new Error(`deferredTools lists "${name}", which toolLoads loads`);
		}
		defineDeferred(tools, definition, undefined);
	}
	return { names: deferredTools.map((definition) => definition.name), tools };
}

/** Add `definition` to `tools` as a deferred declaration, keeping odd names own keys. */
function defineDeferred(
	tools: Record<string, AiToolWithJsonSchema>,
	definition: ToolLoadDefinition,
	validate: AiToolWithJsonSchema["inputSchema"]["validate"],
): void {
	Object.defineProperty(tools, definition.name, {
		value: wireDeclaration(definition, validate, true),
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

/**
 * One `tool_reference` per name, in place of the loading result's `output`.
 * Claude rejects a `tool_result` that mixes references with other content, so
 * the output isn't sent; an error or a denial loaded nothing, so it is
 * rejected.
 */
function withToolReferences(
	toolCallId: string,
	output: ToolResultPart["output"],
	toolNames: readonly string[],
): ToolResultPart["output"] {
	switch (output.type) {
		case "text":
		case "json":
		case "content":
			return {
				type: "content",
				value: toolNames.map((toolName) => ({
					type: "custom" as const,
					providerOptions: { anthropic: { type: "tool-reference", toolName } },
				})),
			};
		default:
			throw new Error(
				`toolLoads names tool result "${toolCallId}", whose output is ${output.type}, not a load`,
			);
	}
}

/** `tools` with `hostedTools` merged in, or `tools` itself when there are none. */
function withHostedTools(
	tools: Record<string, AiToolWithJsonSchema> | undefined,
	hostedTools: Record<string, ai.Tool>,
): Record<string, ai.Tool> | undefined {
	return Object.keys(hostedTools).length > 0 ? mergeProviderTools(tools, hostedTools) : tools;
}

/** The declared wording, validated by the live tool, or not at all once withdrawn. */
function wireTool(
	declaration: ToolLedgerDeclaration,
	live: AiToolWithJsonSchema | undefined,
): AiToolWithJsonSchema {
	return wireDeclaration(declaration, live?.inputSchema.validate, !declaration.baseline);
}

/** A Claude function declaration, with `deferLoading` when `deferred`. */
function wireDeclaration(
	declaration: Pick<ToolLoadDefinition, "description" | "inputSchema">,
	validate: AiToolWithJsonSchema["inputSchema"]["validate"],
	deferred: boolean,
): AiToolWithJsonSchema {
	return {
		description: declaration.description,
		inputSchema: jsonSchema(declaration.inputSchema, { validate }),
		...(deferred && { providerOptions: { anthropic: { deferLoading: true } } }),
	};
}

function toJsonValue(value: unknown): ai.JSONValue | undefined {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return value;
	}
	if (Array.isArray(value)) {
		const result: ai.JSONValue[] = [];
		for (const item of value) {
			const converted = toJsonValue(item);
			if (converted !== undefined) {
				result.push(converted);
			}
		}
		return result;
	}
	if (typeof value === "object") {
		return toJsonObject(value);
	}
	return undefined;
}

/** `value` as JSON, keeping every own key (including `__proto__`) as an own data property. */
function toJsonObject(value: object): JsonObject {
	const result: JsonObject = {};
	for (const [key, entry] of Object.entries(value)) {
		const converted = toJsonValue(entry);
		if (converted !== undefined) {
			Object.defineProperty(result, key, {
				value: converted,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
	}
	return result;
}

function inlineToolChange(
	definition: ToolLedgerDefinition,
	hostedTools: AnthropicHostedTools,
): JsonObject {
	if (definition.kind === "web_search") {
		if (hostedTools.webSearch === undefined) {
			throw new Error(
				`toolLedger uses hosted "${WEB_SEARCH_TOOL_NAME}", which this route does not support`,
			);
		}
		const sdkTool = hostedTools.webSearch();
		return {
			type: "tool_addition",
			tool: {
				type: "provider",
				id: sdkTool.id,
				name: WEB_SEARCH_TOOL_NAME,
				args: toJsonObject(sdkTool.args),
			},
		};
	}
	return {
		type: "tool_addition",
		tool: {
			type: "function",
			name: definition.name,
			description: definition.description,
			inputSchema: toJsonObject(definition.inputSchema),
		},
	};
}

function toolChangeMessage(
	change: ToolLedgerChange,
	hostedTools: AnthropicHostedTools,
): ModelMessage {
	return {
		role: "system",
		content: "",
		providerOptions: {
			anthropic: {
				toolChanges: [
					...change.add.map((toolName) => ({ type: "tool_addition", toolName })),
					...change.define.map((definition) => inlineToolChange(definition, hostedTools)),
					...change.remove.map((toolName) => ({ type: "tool_removal", toolName })),
				],
			},
		},
	};
}

/**
 * The fields a live tool may carry with a ledger. The renderer sends the
 * declared wording and keeps only the live validator, so anything else (an
 * `execute` callback, approval, `strict`, provider options, a provider tool
 * type) would be silently dropped.
 */
const LEDGERED_TOOL_FIELDS = new Set(["description", "inputSchema"]);

function rejectUnsupportedFields(
	source: "toolLedger" | "toolLoads",
	name: string,
	tool: AiToolWithJsonSchema,
): void {
	const unsupported = Object.entries(tool)
		.filter(
			([field, value]) =>
				value !== undefined &&
				!LEDGERED_TOOL_FIELDS.has(field) &&
				!(field === "type" && value === "function"),
		)
		.map(([field]) => field);
	if (unsupported.length > 0) {
		throw new Error(
			`${source} can't render "${name}", which has ${unsupported.join(", ")}: ` +
				"a tool sent with a ledger or loaded carries only a description and an input schema",
		);
	}
}

/**
 * Check the ledger against itself, the active `tools`, `webSearchEnabled`, and
 * the route's hosted tool capability, so a contradiction fails here with a
 * clear message rather than as a provider 400 or a dropped tool field. Changes
 * are folded in the order they render, so the checked tool set is the sent one.
 */
function validateLedger(
	ledger: ToolLedger,
	activeTools: Record<string, AiToolWithJsonSchema>,
	deferredNames: { toolLoads: readonly string[]; deferredTools: readonly string[] },
	webSearchEnabled: boolean,
	hostedTools: AnthropicHostedTools,
): void {
	for (const [name, tool] of Object.entries(activeTools)) {
		rejectUnsupportedFields("toolLedger", name, tool);
	}
	const declared = new Set<string>();
	for (const { name } of ledger.declared) {
		if (declared.has(name)) {
			throw new Error(`toolLedger declares "${name}" more than once`);
		}
		declared.add(name);
	}
	// Each name has one declaration owner: the ledger, a load, or deferredTools.
	const declaredLoad = deferredNames.toolLoads.find((name) => declared.has(name));
	if (declaredLoad !== undefined) {
		throw new Error(
			`toolLoads loads "${declaredLoad}", which the toolLedger declares: ` +
				"a tool is declared by the ledger or loaded, not both",
		);
	}
	const declaredDeferred = deferredNames.deferredTools.find((name) => declared.has(name));
	if (declaredDeferred !== undefined) {
		throw new Error(`deferredTools lists "${declaredDeferred}", which the toolLedger declares`);
	}

	const hasInlineWebSearch = ledger.changes.some((change) =>
		change.define.some((definition) => definition.kind === "web_search"),
	);
	const webSearchInLedger =
		ledger.webSearchBaseline ||
		hasInlineWebSearch ||
		(!declared.has(WEB_SEARCH_TOOL_NAME) &&
			ledger.changes.some(
				(change) =>
					change.add.includes(WEB_SEARCH_TOOL_NAME) || change.remove.includes(WEB_SEARCH_TOOL_NAME),
			));
	const webSearchUsed = webSearchInLedger || webSearchEnabled;

	if (
		webSearchUsed &&
		(declared.has(WEB_SEARCH_TOOL_NAME) ||
			deferredNames.toolLoads.includes(WEB_SEARCH_TOOL_NAME) ||
			deferredNames.deferredTools.includes(WEB_SEARCH_TOOL_NAME))
	) {
		throw new Error(
			`Cannot attach provider tool "${WEB_SEARCH_TOOL_NAME}": the toolLedger, toolLoads or deferredTools already declares ` +
				`a local tool named "${WEB_SEARCH_TOOL_NAME}". Rename the local tool or disable the provider tool.`,
		);
	}
	if (webSearchUsed && hostedTools.webSearch === undefined) {
		throw new Error(
			`toolLedger uses hosted "${WEB_SEARCH_TOOL_NAME}", which this route does not support`,
		);
	}

	const active = new Set(ledger.declared.filter((d) => d.baseline).map((d) => d.name));
	const webSearchDeclared = ledger.webSearchBaseline;
	let webSearchActive = ledger.webSearchBaseline;

	let previousIndex = -Infinity;
	for (const change of ledger.changes) {
		if (change.messageIndex < previousIndex) {
			throw new Error(
				`toolLedger's changes are not in message order (index ${change.messageIndex} ` +
					`after ${previousIndex})`,
			);
		}
		previousIndex = change.messageIndex;

		const addedInChange = new Set<string>();
		for (const name of change.add) {
			if (webSearchUsed && name === WEB_SEARCH_TOOL_NAME) {
				if (!webSearchDeclared || webSearchActive) {
					throw new Error(`toolLedger adds "${name}", which is undeclared or already active`);
				}
				webSearchActive = true;
			} else {
				if (!declared.has(name) || active.has(name)) {
					throw new Error(`toolLedger adds "${name}", which is undeclared or already active`);
				}
				active.add(name);
			}
			addedInChange.add(name);
		}

		const definedInChange = new Set<string>();
		for (const definition of change.define) {
			if (definition.kind === "web_search") {
				if (webSearchActive) {
					throw new Error(`toolLedger defines "${WEB_SEARCH_TOOL_NAME}", which is already active`);
				}
				webSearchActive = true;
			} else {
				if (!declared.has(definition.name)) {
					throw new Error(`toolLedger defines "${definition.name}", which is not declared`);
				}
				if (addedInChange.has(definition.name) || definedInChange.has(definition.name)) {
					throw new Error(
						`toolLedger defines "${definition.name}" more than once or alongside an add in the same change`,
					);
				}
				definedInChange.add(definition.name);
				active.add(definition.name);
			}
		}

		for (const name of change.remove) {
			if (webSearchUsed && name === WEB_SEARCH_TOOL_NAME) {
				if (!webSearchActive) {
					throw new Error(`toolLedger removes "${name}", which is not active`);
				}
				webSearchActive = false;
			} else {
				if (!active.delete(name)) {
					throw new Error(`toolLedger removes "${name}", which is not active`);
				}
			}
		}
	}

	const activeNames = Object.keys(activeTools);
	if (activeNames.length !== active.size || activeNames.some((name) => !active.has(name))) {
		throw new Error(
			`toolLedger's active tools [${[...active].join(", ")}] differ from tools ` +
				`[${activeNames.join(", ")}]`,
		);
	}
	if (webSearchActive !== webSearchEnabled) {
		throw new Error(
			`toolLedger's web search state (${webSearchActive}) differs from webSearchEnabled ` +
				`(${webSearchEnabled})`,
		);
	}
}
