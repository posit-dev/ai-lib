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
 * references at its original position. Appending a turn then only extends
 * the earlier request.
 *
 * Pure: only `import type` from `ai`, so suites that mock `ai` still load it.
 */

import type { ModelMessage } from "ai";

import type { AiToolWithJsonSchema } from "../types";
import type { ModelClientChatParams, ToolLedger, ToolLedgerChange } from "./ModelClient";

/** What a Claude client hands `streamText` in place of the request's own fields. */
export interface AnthropicToolProjection {
	tools: Record<string, AiToolWithJsonSchema> | undefined;
	/** Every tool name in wire order, or `undefined` without a ledger (insertion order). */
	toolOrder: string[] | undefined;
	messages: ModelMessage[];
	allowSystemInMessages: boolean | undefined;
}

/**
 * Whether each change's position is valid on the Anthropic wire: followed by
 * an assistant message or at the end, after at least one non-system message
 * (a change in the leading system block is dropped by the SDK), and not
 * between a tool call and its result.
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
	if (next !== undefined && next.role !== "assistant") {
		return false;
	}
	const before = messages.slice(0, index);
	if (before.every((message) => message.role === "system")) {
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
	return !messages
		.slice(index)
		.some((message) =>
			toolParts(message).some(
				(part) => part.type === "tool-result" && unanswered.has(part.toolCallId),
			),
		);
}

/** Tool calls and results in a message; provider-executed results live in assistant messages. */
function toolParts(
	message: ModelMessage,
): Array<{ type: "tool-call" | "tool-result"; toolCallId: string }> {
	if (message.role !== "assistant" && message.role !== "tool") {
		return [];
	}
	if (typeof message.content === "string") {
		return [];
	}
	const parts: Array<{ type: "tool-call" | "tool-result"; toolCallId: string }> = [];
	for (const part of message.content) {
		if (part.type === "tool-call" || part.type === "tool-result") {
			parts.push({ type: part.type, toolCallId: part.toolCallId });
		}
	}
	return parts;
}

/**
 * Project the request's tools and messages for a Claude route.
 *
 * Without a ledger, returns the request's own values unchanged. With one,
 * returns every declared tool (additions with `deferLoading`), the wire order
 * (baseline names, then `hostedToolNames`, then additions) and the messages
 * with each change inserted as a system message. Hosted tools are merged by
 * the caller afterwards, so `mergeProviderTools` also rejects a hosted name
 * that equals a withdrawn declaration.
 *
 * Throws when the ledger contradicts `tools` or a change can't be placed.
 */
export function projectAnthropicTools(
	params: Pick<
		ModelClientChatParams,
		"tools" | "messages" | "toolLedger" | "allowSystemInMessages"
	>,
	hostedToolNames: readonly string[],
): AnthropicToolProjection {
	const ledger = params.toolLedger;
	if (ledger === undefined) {
		return {
			tools: params.tools,
			toolOrder: undefined,
			messages: params.messages,
			allowSystemInMessages: params.allowSystemInMessages,
		};
	}
	validateLedger(ledger, params.tools ?? {});
	const changes = ledger.changes.filter((c) => c.add.length > 0 || c.remove.length > 0);
	if (!canPlaceToolChanges(params.messages, changes)) {
		throw new Error(
			"toolLedger has a change that can't be placed on the Anthropic wire " +
				"(check canPlaceToolChanges before sending)",
		);
	}

	const tools: Record<string, AiToolWithJsonSchema> = {};
	for (const { name, tool, baseline } of ledger.declared) {
		tools[name] = baseline ? tool : deferred(tool);
	}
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
		tools: ledger.declared.length > 0 ? tools : undefined,
		toolOrder: [...baselineNames, ...hostedToolNames, ...additionNames],
		messages,
		allowSystemInMessages:
			changes.length > 0 && !callerSendsSystem ? true : params.allowSystemInMessages,
	};
}

function deferred(tool: AiToolWithJsonSchema): AiToolWithJsonSchema {
	return {
		...tool,
		providerOptions: {
			...tool.providerOptions,
			anthropic: { ...tool.providerOptions?.anthropic, deferLoading: true },
		},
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
 * Check the ledger against itself and the active `tools`, so a contradiction
 * fails here with a clear message rather than as a provider 400.
 */
function validateLedger(
	ledger: ToolLedger,
	activeTools: Record<string, AiToolWithJsonSchema>,
): void {
	const declared = new Set<string>();
	for (const { name } of ledger.declared) {
		if (declared.has(name)) {
			throw new Error(`toolLedger declares "${name}" more than once`);
		}
		declared.add(name);
	}
	const active = new Set(ledger.declared.filter((d) => d.baseline).map((d) => d.name));
	for (const change of ledger.changes) {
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
