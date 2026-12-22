/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Provider registration orchestrator
 *
 * Centralizes the "register every provider into a ProviderRegistry" loop that
 * downstream consumers would otherwise hand-roll. The caller owns the registry's
 * lifecycle and passes it in.
 */

import { isSupportedCustomClientKind } from "ai-config";
import type { ResolvedProviderId, SupportedCustomClientKind } from "ai-config";

import type { HeaderReferenceLookup } from "./custom-headers.js";
import {
	registerAnthropicProvider,
	registerCustomAnthropicProvider,
} from "./providers/anthropic-provider.js";
import {
	registerBedrockProvider,
	registerCustomBedrockProvider,
	type BedrockProviderCallbacks,
} from "./providers/bedrock-provider.js";
import {
	registerConnectProvider,
	type ConnectProviderCallbacks,
} from "./providers/connect-provider.js";
import { registerDatabricksProvider } from "./providers/databricks-provider.js";
import {
	registerCustomDeepSeekProvider,
	registerDeepSeekProvider,
} from "./providers/deepseek-provider.js";
import {
	registerCustomFoundryProvider,
	registerFoundryProvider,
} from "./providers/foundry-provider.js";
import {
	registerCustomGeminiProvider,
	registerGeminiProvider,
} from "./providers/gemini-provider.js";
import {
	registerCustomGoogleVertexProvider,
	registerGoogleVertexProvider,
	type GoogleVertexProviderCallbacks,
} from "./providers/google-vertex-provider.js";
import {
	registerCustomLitellmProvider,
	registerLitellmProvider,
} from "./providers/litellm-provider.js";
import {
	registerCustomLMStudioProvider,
	registerLMStudioProvider,
} from "./providers/lmstudio-provider.js";
import {
	registerCustomOllamaProvider,
	registerOllamaProvider,
} from "./providers/ollama-provider.js";
import {
	registerCustomOpenAICompatibleProvider,
	registerOpenAICompatibleProvider,
} from "./providers/openai-compatible-provider.js";
import {
	registerCustomOpenAIProvider,
	registerOpenAIProvider,
} from "./providers/openai-provider.js";
import { registerOpencodeProvider } from "./providers/opencode-provider.js";
import {
	registerCustomOpenRouterProvider,
	registerOpenRouterProvider,
} from "./providers/openrouter-provider.js";
import {
	registerCustomPortkeyProvider,
	registerPortkeyProvider,
} from "./providers/portkey-provider.js";
import { registerPositAiProvider } from "./providers/positai-provider.js";
import type { ProviderRegistry } from "./providers/ProviderRegistry.js";
import {
	registerCustomSnowflakeProvider,
	registerSnowflakeCortexProvider,
	type SnowflakeProviderCallbacks,
} from "./providers/snowflake-cortex-provider.js";
import { PROVIDER_IDS, type Logger, type ProviderId } from "./types.js";

export interface ProviderRegistrationConfig {
	/** Posit AI Pass base URL, optionally resolved lazily when models are fetched. */
	positAiBaseUrl: string | (() => string);
	/**
	 * Login hosts that may have issued the Posit AI Pass token, in preference
	 * order (bare hosts or `https://` URLs), read at each lookup. Enables the
	 * account-email lookup while setup is pending; the token is sent only to
	 * the first host whose public keys verify it. Omit to disable the lookup
	 * (e.g. on shared multi-user servers).
	 */
	getPositAiAuthHostCandidates?: () => readonly string[];
	/**
	 * Host product User-Agent. Sent to Posit AI Pass as-is, and applied by the
	 * registry as the default `User-Agent` for every other provider (every
	 * non-OAuth credential variant), beneath any explicit custom value.
	 */
	userAgent?: string;
	/**
	 * Reads the variable named by a `{env:NAME}` reference in a custom header
	 * value, or returns `undefined` when it is unavailable. Called each time
	 * credentials enter a fetcher or client factory. The host decides which
	 * variables are readable.
	 */
	headerReferenceLookup: HeaderReferenceLookup;
	/** If set, only these providers register; an empty list registers none. */
	allowedProviders?: ProviderId[];
	/** Pre-built by the caller; the bridge never constructs host callbacks. */
	bedrockCallbacks?: BedrockProviderCallbacks;
	googleVertexCallbacks?: GoogleVertexProviderCallbacks;
	snowflakeCallbacks?: SnowflakeProviderCallbacks;
	connectCallbacks?: ConnectProviderCallbacks;
	/** Host-captured environment for SDK credential constructors after ambient scrubbing. */
	credentialEnvironment?: Readonly<Record<string, string | undefined>>;
	/** `providers.custom` entries to register after the built-ins; independent of `allowedProviders`. */
	customProviders?: ReadonlyArray<{
		readonly id: ResolvedProviderId;
		readonly clientKind: SupportedCustomClientKind;
	}>;
}

/**
 * One provider's registration. Receives the caller's registry/logger plus the full config so
 * each entry pulls whatever it needs (base URL, callbacks) without the orchestrator
 * special-casing it. Providers that ignore the config satisfy this with their plain
 * `(registry, logger)` signature (the trailing `config` arg is simply unused).
 */
type ProviderRegistrar = (
	registry: ProviderRegistry,
	logger: Logger,
	config: ProviderRegistrationConfig,
) => void;

/**
 * Every provider's registration, keyed by the canonical ProviderId tuple. The `satisfies` check
 * makes missing or extra registrations a compile error, so this implementation detail does not
 * need to be exposed for a runtime shape test.
 *
 * `copilot` is the one ProviderId without a registrar: Copilot models are reached through
 * vscode.lm, not a bridge client.
 */
const PROVIDER_REGISTRARS = {
	positai: (registry, logger, config) =>
		registerPositAiProvider(
			registry,
			config.positAiBaseUrl,
			config.userAgent,
			logger,
			config.getPositAiAuthHostCandidates,
		),
	bedrock: (registry, logger, config) =>
		registerBedrockProvider(registry, logger, config.bedrockCallbacks),
	"google-vertex": (registry, logger, config) =>
		registerGoogleVertexProvider(
			registry,
			logger,
			config.googleVertexCallbacks,
			config.credentialEnvironment,
		),
	anthropic: registerAnthropicProvider,
	openai: registerOpenAIProvider,
	openrouter: registerOpenRouterProvider,
	ollama: registerOllamaProvider,
	lmstudio: registerLMStudioProvider,
	gemini: registerGeminiProvider,
	"openai-compatible": registerOpenAICompatibleProvider,
	"ms-foundry": (registry, logger, config) =>
		registerFoundryProvider(registry, logger, config.credentialEnvironment),
	"snowflake-cortex": (registry, logger, config) =>
		registerSnowflakeCortexProvider(registry, logger, config.snowflakeCallbacks),
	deepseek: registerDeepSeekProvider,
	databricks: registerDatabricksProvider,
	litellm: registerLitellmProvider,
	portkey: registerPortkeyProvider,
	"posit-connect": (registry, logger, config) =>
		registerConnectProvider(registry, logger, config.connectCallbacks),
	opencode: registerOpencodeProvider,
} satisfies Record<Exclude<ProviderId, "copilot">, ProviderRegistrar>;

type CustomProviderRegistrar = (
	registry: ProviderRegistry,
	providerId: ResolvedProviderId,
	logger: Logger,
	config: ProviderRegistrationConfig,
) => void;

/** One registrar per supported custom kind; each reads its callbacks from the same config the built-ins use. */
const CUSTOM_PROVIDER_REGISTRARS = {
	"openai-compatible": (registry, id, logger) =>
		registerCustomOpenAICompatibleProvider(registry, id, logger),
	anthropic: (registry, id, logger) => registerCustomAnthropicProvider(registry, id, logger),
	openai: (registry, id, logger) => registerCustomOpenAIProvider(registry, id, logger),
	gemini: (registry, id, logger) => registerCustomGeminiProvider(registry, id, logger),
	aws: (registry, id, logger, config) =>
		registerCustomBedrockProvider(registry, id, logger, config.bedrockCallbacks),
	snowflake: (registry, id, logger, config) =>
		registerCustomSnowflakeProvider(registry, id, logger, config.snowflakeCallbacks),
	"google-vertex": (registry, id, logger, config) =>
		registerCustomGoogleVertexProvider(
			registry,
			id,
			logger,
			config.googleVertexCallbacks,
			config.credentialEnvironment,
		),
	ollama: (registry, id, logger) => registerCustomOllamaProvider(registry, id, logger),
	lmstudio: (registry, id, logger) => registerCustomLMStudioProvider(registry, id, logger),
	deepseek: (registry, id, logger) => registerCustomDeepSeekProvider(registry, id, logger),
	openrouter: (registry, id, logger) => registerCustomOpenRouterProvider(registry, id, logger),
	"ms-foundry": (registry, id, logger, config) =>
		registerCustomFoundryProvider(registry, id, logger, config.credentialEnvironment),
	litellm: (registry, id, logger) => registerCustomLitellmProvider(registry, id, logger),
	portkey: (registry, id, logger) => registerCustomPortkeyProvider(registry, id, logger),
} satisfies Record<SupportedCustomClientKind, CustomProviderRegistrar>;

/**
 * Register every provider with the given registry, honoring `config.allowedProviders`.
 *
 * `config.customProviders` entries register after the built-ins, are not
 * filtered by `allowedProviders`, and are looked up through
 * `ProviderRegistry.getClientForProviderOrKind` because their client
 * factories are keyed by kind. An entry with an unsupported kind is skipped
 * with a warning.
 */
export function registerAllProviders(
	registry: ProviderRegistry,
	logger: Logger,
	config: ProviderRegistrationConfig,
): void {
	registry.setDefaultUserAgent(config.userAgent);
	registry.setHeaderReferenceLookup(config.headerReferenceLookup);
	for (const id of PROVIDER_IDS) {
		if (id === "copilot") continue;
		if (!config.allowedProviders || config.allowedProviders.includes(id)) {
			PROVIDER_REGISTRARS[id](registry, logger, config);
		}
	}

	for (const { id, clientKind } of config.customProviders ?? []) {
		// Untyped callers (e.g. kinds read over IPC) can still pass an unsupported
		// kind; skip that entry so one stale entry cannot block the rest.
		if (!isSupportedCustomClientKind(clientKind)) {
			logger.warn(
				`[registerAllProviders] Skipping custom provider "${id}": unsupported kind ${String(clientKind)}`,
			);
			continue;
		}
		CUSTOM_PROVIDER_REGISTRARS[clientKind](registry, id, logger, config);
		logger.debug(
			`[registerAllProviders] Registered ${clientKind} support for custom provider "${id}"`,
		);
	}
}
