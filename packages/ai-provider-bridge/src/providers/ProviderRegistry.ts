/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Provider Plugin Registry - Backend Plugin System
 *
 * This registry allows providers to register their backend implementations
 * (model fetchers and client factories) without modifying core services.
 *
 * Adding a new provider requires:
 * 1. Registering a model fetcher (async function that returns ModelInfo[])
 * 2. Registering a client factory (function that creates a ModelClient)
 */

import type { ClientKind } from "ai-config";

import {
	expandHeaderReferences,
	isHeaderCarrying,
	userAgentHeaderValue,
	type HeaderReferenceLookup,
} from "../custom-headers.js";
import type { ModelClient } from "../model-clients/ModelClient.js";
import type { Logger, ModelInfo, ProviderId, ProviderCredentials } from "../types.js";
import type {
	ModelRequestCoalescer,
	ModelRequestExecutor,
	ModelRequestIdentity,
} from "./request-coalescer.js";
import { InFlightRequestCoalescer } from "./request-coalescer.js";

const USER_AGENT_HEADER_NAME = "user-agent";

// ---------------------------------------------------------------------------
// Client-kind → factory-id mapping
// ---------------------------------------------------------------------------

/**
 * Non-identity client-kind → factory-id mapping table.
 *
 * **Single source of truth.** The resolver (`resolveFactoryId`) and the
 * shape guard (`NON_IDENTITY_CLIENT_KINDS`, `NON_IDENTITY_FACTORY_IDS`)
 * are all derived from this one constant. Add new non-identity entries
 * here and everything else updates automatically.
 *
 * Client kinds not listed here resolve to a factory registered under the
 * same name (identity). These non-identity entries exist because some
 * built-in providers register their factory under the provider id
 * (e.g. "bedrock"), but the corresponding client kind uses a different
 * label (e.g. "aws").
 */
export const NON_IDENTITY_MAPPING = [
	["aws", "bedrock"],
	["snowflake", "snowflake-cortex"],
] as const satisfies ReadonlyArray<readonly [ClientKind, ProviderId]>;

/**
 * Non-identity client-kind keys — derived from `NON_IDENTITY_MAPPING` at
 * the type level. The shape guard uses this to verify every ai-config
 * `ClientKind` resolves to a registered factory.
 */
export type NonIdentityClientKind = (typeof NON_IDENTITY_MAPPING)[number][0];

/**
 * Non-identity factory ids — derived from `NON_IDENTITY_MAPPING` at the
 * type level. The shape guard uses this to verify the targets are valid
 * provider ids.
 */
export type NonIdentityFactoryId = (typeof NON_IDENTITY_MAPPING)[number][1];

/** Lookup map built from the canonical table. */
const CLIENT_KIND_TO_FACTORY_ID = new Map<string, string>(NON_IDENTITY_MAPPING);

/** Resolve the factory registration key for a given client kind. */
function resolveFactoryId(clientKind: ClientKind): string {
	return CLIENT_KIND_TO_FACTORY_ID.get(clientKind) ?? clientKind;
}

/**
 * Function that fetches models for a provider
 * Called when auth status changes or models need refreshing
 *
 * @param credentials - Provider credentials (API key, token, endpoint, etc.)
 * @param metadata - Optional provider-specific metadata from auth status
 * @returns Array of available models for this provider
 */
export type ModelFetcher = (
	credentials: ProviderCredentials,
	metadata?: Record<string, unknown>,
) => Promise<ModelInfo[]>;

/**
 * What one model listing learned about the credential it was sent with:
 * the provider `accepted` it (fresh successful listing), `rejected` it
 * (classified HTTP rejection), or the call learned nothing (`unknown` —
 * never "fine": cache hits, timeouts, network errors, keyless requests, and
 * fetchers that cannot classify all land here).
 */
export type CredentialCheck = "accepted" | "rejected" | "unknown";

/** Models from one listing plus what it learned about the credential. */
export interface ModelDiscoveryResult {
	models: ModelInfo[];
	credentialCheck: CredentialCheck;
}

type ClearableModelFetcher = ModelFetcher & {
	clearCache?: () => void;
	getFetchState?: () => unknown;
	discover?: (credentials: ProviderCredentials) => Promise<ModelDiscoveryResult>;
};

/**
 * Only a request that carried a non-empty API key can have it accepted or
 * rejected. Truthiness matches the fetchers' own gate, and also covers untyped
 * runtime callers that omit `apiKey`.
 */
function carriesApiKey(credentials: ProviderCredentials): boolean {
	return credentials.type === "apikey" && Boolean(credentials.apiKey);
}

/**
 * Function that creates an API client for a provider
 * Called when making chat requests to this provider
 *
 * @param credentials - Provider credentials
 * @returns ModelClient instance for making API calls
 */
export type ClientFactory = (credentials: ProviderCredentials) => ModelClient;

/**
 * Registry for provider implementations
 *
 * Providers register their backend implementations here:
 * - Model fetcher: Returns list of available models
 * - Client factory: Creates API client for chat requests
 *
 * The registry is used by ModelService to discover models and send requests
 * without hard-coded provider logic.
 */
export class ProviderRegistry implements ModelRequestCoalescer {
	private modelFetchers = new Map<string, ClearableModelFetcher>();
	private clientFactories = new Map<string, ClientFactory>();
	private defaultUserAgent: string | undefined;
	/** Fails closed until a host supplies its lookup: every reference is unavailable. */
	private headerReferenceLookup: HeaderReferenceLookup = () => undefined;
	/**
	 * In-flight-only request coalescer, owned per registry so a replaced
	 * registry can never join an old registry's flight. Opted-in fetchers
	 * reach it through {@link coalesceModelRequest}.
	 */
	private readonly requestCoalescer = new InFlightRequestCoalescer();

	constructor(private readonly logger: Logger) {}

	/**
	 * Set the product identity added to every header-carrying credential (all
	 * variants except OAuth) before it enters a fetcher or client factory. An
	 * explicit non-empty User-Agent always wins. Hosts may update the value
	 * after registration; the latest value applies when credentials next enter
	 * a fetcher or client factory.
	 */
	setDefaultUserAgent(userAgent: string | undefined): void {
		this.defaultUserAgent = userAgent;
	}

	/**
	 * Set how `{env:NAME}` references in custom header values are read. The
	 * lookup runs each time credentials enter a fetcher or client factory.
	 * Until one is set, every reference is unavailable.
	 */
	setHeaderReferenceLookup(lookup: HeaderReferenceLookup): void {
		this.headerReferenceLookup = lookup;
	}

	/**
	 * Shape credentials before they enter a fetcher or client factory: expand
	 * header references, then apply the default User-Agent beneath any explicit
	 * one (so a templated User-Agent still wins). Throws when a reference is
	 * unavailable; the message carries no header values.
	 */
	private shapeCredentials(
		providerId: string,
		credentials: ProviderCredentials,
	): ProviderCredentials {
		if (!isHeaderCarrying(credentials)) {
			return credentials;
		}

		const expanded = expandHeaderReferences(
			providerId,
			credentials.customHeaders,
			this.headerReferenceLookup,
		);
		const shaped =
			expanded === credentials.customHeaders
				? credentials
				: { ...credentials, customHeaders: expanded };

		if (!this.defaultUserAgent || userAgentHeaderValue(expanded) !== undefined) {
			return shaped;
		}

		const customHeaders = Object.fromEntries(
			Object.entries(expanded ?? {}).filter(
				([name]) => name.toLowerCase() !== USER_AGENT_HEADER_NAME,
			),
		);
		return {
			...shaped,
			customHeaders: { ...customHeaders, "User-Agent": this.defaultUserAgent },
		};
	}

	/**
	 * Join an identical in-flight model-discovery request instead of issuing a
	 * second HTTP request. Opted-in fetchers call this with their provider id
	 * and the normalized request identity; see request-coalescer.ts for the
	 * clear/join and cancellation contract. In-flight only — completed results
	 * are owned by each fetcher's own TTL cache.
	 */
	coalesceModelRequest(
		providerId: string,
		identity: ModelRequestIdentity,
		caller: AbortSignal,
		execute: ModelRequestExecutor,
	): Promise<unknown> {
		return this.requestCoalescer.coalesceModelRequest(providerId, identity, caller, execute);
	}

	/**
	 * Register a model fetcher for a provider
	 *
	 * @param providerId - Provider ID (e.g., "anthropic", "openrouter")
	 * @param fetcher - Async function that returns models
	 */
	registerModelFetcher(providerId: string, fetcher: ModelFetcher): void {
		// A replaced fetcher must not join a flight its predecessor started:
		// raise the provider's join barrier first.
		this.requestCoalescer.retireProvider(providerId);
		this.modelFetchers.set(providerId, fetcher as ClearableModelFetcher);
	}

	/**
	 * Register a client factory for a provider
	 *
	 * @param providerId - Provider ID
	 * @param factory - Function that creates ModelClient
	 */
	registerClientFactory(providerId: string, factory: ClientFactory): void {
		this.clientFactories.set(providerId, factory);
	}

	/**
	 * Discover models for a provider and report what the listing learned about
	 * the credential. Never throws: an unregistered provider or a throwing
	 * fetcher yields no models and `unknown`. A fetcher without `discover`,
	 * and any request without a non-empty API key (anonymous discovery still
	 * runs), report `unknown`.
	 *
	 * @param providerId - Provider ID
	 * @param credentials - Provider credentials
	 * @param metadata - Optional provider metadata
	 */
	async discoverModels(
		providerId: string,
		credentials: ProviderCredentials,
		metadata?: Record<string, unknown>,
	): Promise<ModelDiscoveryResult> {
		const fetcher = this.modelFetchers.get(providerId);

		if (!fetcher) {
			this.logger.warn(`No model fetcher registered for ${providerId}`);
			return { models: [], credentialCheck: "unknown" };
		}

		let shaped: ProviderCredentials;
		try {
			shaped = this.shapeCredentials(providerId, credentials);
		} catch (error) {
			// An unavailable header reference: list nothing for this provider.
			// The message names the variable, never a value.
			this.logger.warn(
				`Not listing models for ${providerId}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return { models: [], credentialCheck: "unknown" };
		}
		try {
			if (!fetcher.discover) {
				return { models: await fetcher(shaped, metadata), credentialCheck: "unknown" };
			}
			const result = await fetcher.discover(shaped);
			return carriesApiKey(credentials) ? result : { ...result, credentialCheck: "unknown" };
		} catch (error) {
			this.logger.error(`Error fetching models for ${providerId}:`, error);
			return { models: [], credentialCheck: "unknown" };
		}
	}

	/**
	 * Get models for a provider
	 * Returns empty array if provider not registered or fetch fails
	 *
	 * @param providerId - Provider ID
	 * @param credentials - Provider credentials
	 * @param metadata - Optional provider metadata
	 * @returns Array of models or empty array
	 */
	async getModelsForProvider(
		providerId: string,
		credentials: ProviderCredentials,
		metadata?: Record<string, unknown>,
	): Promise<ModelInfo[]> {
		return (await this.discoverModels(providerId, credentials, metadata)).models;
	}

	/**
	 * Clear all provider-level model caches.
	 * Called when credentials change (sign-out, key removal) to ensure
	 * the next model fetch hits the API instead of returning stale data.
	 */
	clearAllModelCaches(): void {
		// Bar new joins to all in-flight shared requests: a post-clear call
		// must not join a pre-clear flight. Attached callers still finish.
		this.requestCoalescer.retireAll();
		for (const [providerId, fetcher] of this.modelFetchers) {
			if (fetcher.clearCache) {
				this.logger.debug(`[ProviderRegistry] Clearing model cache for ${providerId}`);
				fetcher.clearCache();
			}
		}
	}

	clearModelCache(providerId: string): void {
		// Bar this provider from joining any flight started before now — even
		// one it had no caller on; other providers' callers on a shared
		// flight are not cancelled.
		this.requestCoalescer.retireProvider(providerId);
		const fetcher = this.modelFetchers.get(providerId);
		if (fetcher?.clearCache) {
			this.logger.debug(`[ProviderRegistry] Clearing model cache for ${providerId}`);
			fetcher.clearCache();
		}
	}

	getModelFetchState<T>(providerId: string): T | undefined {
		const fetcher = this.modelFetchers.get(providerId);
		if (!fetcher?.getFetchState) {
			return undefined;
		}
		return fetcher.getFetchState() as T | undefined;
	}

	/**
	 * Get client for a provider
	 * Returns null if provider not registered
	 *
	 * @param providerId - Provider ID
	 * @param credentials - Provider credentials
	 * @returns ModelClient or null
	 */
	getClientForProvider(providerId: string, credentials: ProviderCredentials): ModelClient | null {
		const factory = this.clientFactories.get(providerId);

		if (!factory) {
			this.logger.warn(`No client factory registered for ${providerId}`);
			return null;
		}

		return factory(this.shapeCredentials(providerId, credentials));
	}

	/**
	 * Get client for a provider, falling back to a client-kind lookup for
	 * custom providers that have no direct factory registration.
	 *
	 * For built-in providers, this behaves identically to `getClientForProvider`.
	 * For custom providers whose `providerId` is not in the factory map, it
	 * resolves the `clientKind` to the corresponding built-in factory via
	 * `CLIENT_KIND_TO_FACTORY_ID` (non-identity mappings) or identity.
	 *
	 * @param providerId - Provider ID (built-in or custom)
	 * @param credentials - Provider credentials
	 * @param clientKind - Client kind for fallback resolution (from catalog)
	 * @returns ModelClient or null
	 */
	getClientForProviderOrKind(
		providerId: string,
		credentials: ProviderCredentials,
		clientKind?: ClientKind,
	): ModelClient | null {
		const factory =
			this.clientFactories.get(providerId) ??
			(clientKind ? this.clientFactories.get(resolveFactoryId(clientKind)) : undefined);
		// Try direct registration first (built-ins and any manually registered),
		// then fall back to the clientKind → factory id mapping.
		if (factory) return factory(this.shapeCredentials(providerId, credentials));

		this.logger.warn(`No client factory for ${providerId} (clientKind: ${clientKind})`);
		return null;
	}
}
