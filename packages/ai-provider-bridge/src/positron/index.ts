/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// ai-provider-bridge/positron -- VS Code extensions (requires vscode)
//
// PROVIDER_MAP and MAPPED_PROVIDER_IDS are exported from the main entrypoint
// (ai-provider-bridge) since they have no vscode dependency.

// Credential shaping vocab (the Positron credential backend now lives in
// `ai-credentials/positron`; the bridge's own auth adapter was removed in Phase 7).
export { CONFIG_KEY_OVERRIDES } from "../credential-shaping.js";
export type { CredentialConfig } from "../credential-shaping.js";

// VS Code LM client (ModelClient implementation wrapping vscode.lm)
export { VscodeLmClient } from "./VscodeLmClient.js";
export type { TokenUsage, VscodeLmClientOptions } from "./VscodeLmClient.js";

// VS Code LM model discovery
export { isProviderId, listVscodeLmModels, toProviderId } from "./vscode-lm-models.js";
export type { ListVscodeLmModelsOptions } from "./vscode-lm-models.js";

// VS Code LM ↔ AI SDK message conversion (AI SDK → VS Code direction)
export {
	fromAiMessages2,
	hasAnthropicCacheControl,
	setAnthropicCacheControl,
} from "./message-formats.js";
export type { FromAiMessagesOptions } from "./message-formats.js";

// VS Code Language Model part helpers
export {
	cacheBreakpointPart,
	isCacheBreakpointPart,
	isLanguageModelDataPart,
	isLanguageModelTextPart,
	isLanguageModelToolCallPart,
	isLanguageModelToolResultPart,
} from "./lm-helpers.js";

// Binary data normalization
export { ensureUint8Array } from "./utils.js";
