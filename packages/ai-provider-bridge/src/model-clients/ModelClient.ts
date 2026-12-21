/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * ModelClient interface and shared chat params type.
 */

import type { JSONSchema7, ModelMessage } from "ai";

import type { StepLogger } from "../StepLogger";
import type { AiToolWithJsonSchema, CancellationToken, LMStreamPart, Protocol } from "../types";
import type { ThinkingBlockBinding } from "../utils";

/**
 * Runtime request metadata supplied by the host for a chat request.
 *
 * Both fields are opaque routing identities owned by the host; the bridge
 * never derives, splits, or invents them.
 *
 * - `sessionId`: the host's full structured session identity for this
 *   request. Projections that consume it (Posit AI Pass `Session-Id`,
 *   OpenAI explicit `prompt_cache_key`) continue to use this value.
 * - `rootConversationId`: the identity of the root conversation the request
 *   belongs to. Endpoint-specific transport policies (e.g. OpenCode's
 *   `x-opencode-session`) route on this value so every request in a
 *   conversation — main chat, subagents, auxiliary requests — shares it.
 *
 * This is runtime metadata only; it is not a persisted schema.
 */
export interface ChatRequestMetadata {
	sessionId?: string;
	rootConversationId?: string;
}

/**
 * One tool declaration in a {@link ToolLedger}: the wording a request first
 * sent for the tool. An active tool is validated by its entry in
 * `ModelClientChatParams.tools`; a withdrawn one isn't validated.
 */
export interface ToolLedgerDeclaration {
	name: string;
	description: string;
	inputSchema: JSONSchema7;
	/** `true` for the conversation's baseline tools; `false` for later additions. */
	baseline: boolean;
}

/**
 * One tool defined by value in a {@link ToolLedgerChange}: either a
 * replacement or re-offer of a declared function tool, or hosted web search.
 */
export type ToolLedgerDefinition =
	| {
			readonly kind: "function";
			readonly name: string;
			readonly description: string;
			readonly inputSchema: JSONSchema7;
	  }
	| { readonly kind: "web_search" };

/**
 * One tool-set change in a {@link ToolLedger}. It is placed before
 * `messages[messageIndex]`, or after the last message when `messageIndex`
 * equals `messages.length`. On Claude routes that position must follow a user
 * turn and be followed by an assistant message or be the end (see
 * `canPlaceToolChanges`).
 */
export interface ToolLedgerChange {
	messageIndex: number;
	add: readonly string[];
	remove: readonly string[];
	/** Tools defined by value here: a replacement or re-offer, or web search. */
	define: readonly ToolLedgerDefinition[];
}

/**
 * Every tool declaration a conversation has made and every tool-set change on
 * the request's path. `ModelClientChatParams.tools` stays the active set, so a
 * client that ignores the ledger is still correct; Claude routes render it so
 * earlier declarations keep their positions (see `anthropic-tool-projection.ts`).
 */
export interface ToolLedger {
	/** Baseline declarations first, then additions in first-declaration order. */
	declared: readonly ToolLedgerDeclaration[];
	/** Hosted web search is declared in `tools` (non-deferred) from the baseline. */
	webSearchBaseline: boolean;
	/** Every surviving change on this request, in ascending `messageIndex` order. */
	changes: readonly ToolLedgerChange[];
}

/** A deferred tool's definition, in the wording to declare it with. */
export interface ToolLoadDefinition {
	name: string;
	description: string;
	inputSchema: JSONSchema7;
}

/**
 * The tools one loading tool result loaded. `toolCallId` must name exactly one
 * tool result in `ModelClientChatParams.messages`, in a `tool` message, whose
 * output is not an error or a denial.
 */
export interface ToolLoad {
	toolCallId: string;
	tools: readonly ToolLoadDefinition[];
}

/**
 * Parameters for a chat request. Shared across all ModelClient implementations
 * so the contract is defined in one place.
 */
export interface ModelClientChatParams {
	/** The stable model ID from ModelInfo; the client may translate it for the wire. */
	model: string;
	/** Chat messages in AI SDK format. */
	messages: ModelMessage[];
	/** System prompt. */
	systemPrompt?: string;
	/** Maximum tokens to generate. */
	maxOutputTokens?: number;
	/** Available tools (if supported). */
	tools?: Record<string, AiToolWithJsonSchema>;
	/**
	 * Declarations and changes behind `tools`, for routes that render tool-set
	 * changes in place (Claude routes). Its active set must equal `tools` less
	 * the names `toolLoads` loads, and
	 * each `tools` entry may carry only a description and an input schema
	 * (Claude routes reject anything else, such as `execute`). Other routes
	 * ignore it.
	 */
	toolLedger?: ToolLedger;
	/**
	 * Tools loaded mid-conversation, per loading tool result, in load order.
	 * `tools` stays the full callable set, loaded tools included, so a client
	 * that ignores this sends them eagerly and is still correct. Claude routes
	 * declare each loaded tool deferred, in its loaded wording (validated by the
	 * `tools` entry of the same name, if any), after the eager and ledger
	 * declarations, and send the loading tool result as its references only:
	 * that result's output is not sent, so callers put nothing the model needs
	 * there. Each entry loads at least one tool. A name may be loaded once,
	 * never by a tool the ledger declares; the ledger's active set excludes
	 * loaded names. Absent or empty means no loads.
	 */
	toolLoads?: readonly ToolLoad[];
	/**
	 * Tools to declare deferred but not callable: not in `tools`, not loaded and
	 * not declared by the ledger. Claude routes declare them after every other
	 * declaration, in this order, so the conversation's first load doesn't add
	 * its first deferred declaration and miss the cache. Other routes ignore
	 * it. Absent or empty means none.
	 */
	deferredTools?: readonly ToolLoadDefinition[];
	/** Cancellation token. */
	cancellationToken: CancellationToken;
	/** Thinking/reasoning effort level. */
	thinkingEffort?: string;
	/**
	 * Host policy for Anthropic thinking-block binding. The host sets it only for
	 * models that run the prefix check; absent means no binding controls are
	 * sent. Clients on the Anthropic Messages wire apply it with adaptive
	 * thinking; other clients ignore it.
	 */
	thinkingBlockBinding?: ThinkingBlockBinding;
	/** Context length hint for the model (e.g., Ollama num_ctx). From ModelInfo.maxContextLength. */
	contextLength?: number;
	/** Whether provider-side web search should be enabled for this request. */
	webSearchEnabled?: boolean;
	/**
	 * Whether Bedrock Mantle's hosted web search may fetch live external pages
	 * on a cache miss (`external_web_access` on the wire). Consumed only by
	 * BedrockClient on the Mantle Responses route; omitted defaults to `false`
	 * so retrieval stays within AWS's web index/cache unless the host
	 * explicitly opts in. Ignored by every other client and route.
	 */
	bedrockExternalWebAccess?: boolean;
	/** Whether the model requires vLLM-style `chat_template_kwargs` to enable thinking. */
	requiresChatTemplateKwargs?: boolean;
	/**
	 * Whether the target model accepts image input at all. Used to decide how
	 * tool-result images are transformed for APIs that can't embed images in
	 * tool results: when `true`, images are moved to a follow-up user message;
	 * when `false`, images are stripped with an explanatory note.
	 */
	supportsImages?: boolean;
	/**
	 * Whether the target model can consume images natively inside tool results.
	 * Routes that cannot do so must transform or strip them before sending.
	 */
	supportsToolResultImages?: boolean;
	/**
	 * Explicit host instruction to use OpenAI explicit prompt caching for this
	 * request (request-wide explicit mode, `prompt_cache_key` from session
	 * metadata, and forwarding of `openai.promptCacheBreakpoint` markers).
	 * Absent or `false` means the client must emit no explicit cache fields, so
	 * the provider's default (implicit) caching behavior applies. Clients never
	 * infer this from model IDs; hosts own the eligibility decision.
	 */
	usesExplicitPromptCaching?: boolean;

	// Posit Assistant-specific parameters — not part of the generic
	// provider contract; may be removed when this package is extracted.
	metadata?: ChatRequestMetadata;
	stepLoggers?: StepLogger[];

	// --- Per-request routing overrides (Phase 4) ---

	/**
	 * Resolved wire protocol for this request. When set, multi-protocol clients
	 * route on this instead of inferring from the model ID. Single-protocol
	 * clients may ignore it or validate it matches their expected protocol.
	 *
	 * Callers should pass the canonical `Protocol` value (e.g. `"anthropic-messages"`).
	 * Clients normalize legacy values via {@link normalizeProtocol} internally.
	 */
	protocol?: Protocol;

	/**
	 * Resolved base URL for this request. When set, overrides the client's
	 * constructor-time base URL. Used for per-model endpoint overrides from
	 * the provider config.
	 */
	baseUrl?: string;

	/**
	 * Whether to allow system messages in the `messages` array without warning.
	 * Passed through to AI SDK's `streamText`. When `true`, suppresses the
	 * AI SDK warning about system messages in the messages field.
	 */
	allowSystemInMessages?: boolean;
}

/**
 * Generic model client interface
 * Provider clients must implement this interface
 */
export interface ModelClient {
	/**
	 * Send a chat request and stream the response
	 *
	 * @returns Async iterable of stream parts
	 */
	chat(params: ModelClientChatParams): Promise<AsyncIterable<LMStreamPart>>;
}
