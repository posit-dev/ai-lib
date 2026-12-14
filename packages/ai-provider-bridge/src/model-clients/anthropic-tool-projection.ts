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
 */

import type * as ai from "ai";
import { jsonSchema, type ModelMessage } from "ai";

import type { AiToolWithJsonSchema } from "../types";
import type {
	ModelClientChatParams,
	ToolLedger,
	ToolLedgerChange,
	ToolLedgerDeclaration,
} from "./ModelClient";
import { mergeProviderTools } from "./provider-tools";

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
 * `hostedTools` are the client's provider-defined tools (such as web search),
 * merged into the result; a hosted name that equals a request tool or any
 * declaration, withdrawn ones included, is rejected.
 *
 * Without a ledger, returns the request's own values, with the hosted tools
 * merged in. With one, returns every declared tool in its declared wording
 * (additions with `deferLoading`), validated by the live tool of the same
 * name, plus the hosted tools; the wire order (baseline names, then hosted
 * names, then additions); and the messages with each change inserted as a
 * system message.
 *
 * Throws when the ledger contradicts `tools`, a change can't be placed or a
 * hosted name collides.
 */
export function projectAnthropicTools(
	params: Pick<
		ModelClientChatParams,
		"tools" | "messages" | "toolLedger" | "allowSystemInMessages"
	>,
	hostedTools: Record<string, ai.Tool>,
): AnthropicToolProjection {
	const ledger = params.toolLedger;
	if (ledger === undefined) {
		return {
			tools: withHostedTools(params.tools, hostedTools),
			toolOrder: undefined,
			messages: params.messages,
			allowSystemInMessages: params.allowSystemInMessages,
		};
	}
	const activeTools = params.tools ?? {};
	validateLedger(ledger, activeTools);
	const changes = ledger.changes.filter((c) => c.add.length > 0 || c.remove.length > 0);
	if (!canPlaceToolChanges(params.messages, changes)) {
		throw new Error(
			"toolLedger has a change that can't be placed on the Anthropic wire " +
				"(check canPlaceToolChanges before sending)",
		);
	}

	// Own-property lookups and `fromEntries`, so names like `constructor` or
	// `__proto__` stay ordinary keys.
	const tools: Record<string, AiToolWithJsonSchema> = Object.fromEntries(
		ledger.declared.map((declaration) => [
			declaration.name,
			wireTool(
				declaration,
				Object.hasOwn(activeTools, declaration.name) ? activeTools[declaration.name] : undefined,
			),
		]),
	);
	const baselineNames = ledger.declared.filter((d) => d.baseline).map((d) => d.name);
	const additionNames = ledger.declared.filter((d) => !d.baseline).map((d) => d.name);

	const messages: ModelMessage[] = [];
	for (let index = 0; index <= params.messages.length; index++) {
		for (const change of changes) {
			if (change.messageIndex === index) {
				messages.push(toolChangeMessage(change));
			}
		}
		const message = params.messages[index];
		if (message !== undefined) {
			messages.push(message);
		}
	}

	// The SDK rejects system messages in `messages` unless allowed. Allow the
	// ones inserted here, but keep refusing a caller's own system messages
	// when the caller didn't allow them.
	const callerSendsSystem = params.messages.some((message) => message.role === "system");
	return {
		tools: withHostedTools(ledger.declared.length > 0 ? tools : undefined, hostedTools),
		toolOrder: [...baselineNames, ...Object.keys(hostedTools), ...additionNames],
		messages,
		allowSystemInMessages:
			changes.length > 0 && !callerSendsSystem ? true : params.allowSystemInMessages,
	};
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
	return {
		description: declaration.description,
		inputSchema: jsonSchema(declaration.inputSchema, { validate: live?.inputSchema.validate }),
		...(!declaration.baseline && { providerOptions: { anthropic: { deferLoading: true } } }),
	};
}

function toolChangeMessage(change: ToolLedgerChange): ModelMessage {
	return {
		role: "system",
		content: "",
		providerOptions: {
			anthropic: {
				toolChanges: [
					...change.add.map((toolName) => ({ type: "tool_addition", toolName })),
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

function unsupportedFields(tool: AiToolWithJsonSchema): string[] {
	return Object.entries(tool)
		.filter(
			([field, value]) =>
				value !== undefined &&
				!LEDGERED_TOOL_FIELDS.has(field) &&
				!(field === "type" && value === "function"),
		)
		.map(([field]) => field);
}

/**
 * Check the ledger against itself and the active `tools`, so a contradiction
 * fails here with a clear message rather than as a provider 400 or a dropped
 * tool field. Changes are folded in the order they render, so the checked
 * tool set is the sent one.
 */
function validateLedger(
	ledger: ToolLedger,
	activeTools: Record<string, AiToolWithJsonSchema>,
): void {
	for (const [name, tool] of Object.entries(activeTools)) {
		const unsupported = unsupportedFields(tool);
		if (unsupported.length > 0) {
			throw new Error(
				`toolLedger can't render "${name}", which has ${unsupported.join(", ")}: ` +
					"a tool sent with a ledger carries only a description and an input schema",
			);
		}
	}
	const declared = new Set<string>();
	for (const { name } of ledger.declared) {
		if (declared.has(name)) {
			throw new Error(`toolLedger declares "${name}" more than once`);
		}
		declared.add(name);
	}
	const active = new Set(ledger.declared.filter((d) => d.baseline).map((d) => d.name));
	let previousIndex = -Infinity;
	for (const change of ledger.changes) {
		if (change.messageIndex < previousIndex) {
			throw new Error(
				`toolLedger's changes are not in message order (index ${change.messageIndex} ` +
					`after ${previousIndex})`,
			);
		}
		previousIndex = change.messageIndex;
		for (const name of change.add) {
			if (!declared.has(name) || active.has(name)) {
				throw new Error(`toolLedger adds "${name}", which is undeclared or already active`);
			}
			active.add(name);
		}
		for (const name of change.remove) {
			if (!active.delete(name)) {
				throw new Error(`toolLedger removes "${name}", which is not active`);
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
}
