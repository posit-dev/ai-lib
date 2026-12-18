/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type {
	AcquisitionBackendHooks,
	AuthenticationCommitResult,
	CredentialSourceContext,
	MutableBackend,
	OAuthGrantConfig,
	OAuthProviderConfig,
	RefreshTransaction,
	StoredOAuthTokens,
} from "../Backend.js";
import type {
	CredentialMutation,
	CredentialSourceInput,
	CredentialStatus,
	Disposable,
} from "../CredentialProvider.js";
import type {
	EnvironmentCredentialStep,
	Logger,
	ProviderCredentials,
	StoredCredentialStep,
	TokenData,
} from "../types/index.js";
import { normalizeDatabricksHost, requireBareAuthHost, storageKeyFor } from "../types/index.js";
import {
	credentialEnvironmentNames,
	isWorkbenchManagedDatabricks,
	resolveCredentialsFromEnv,
} from "./envCredentialResolver.js";
import { PROVIDER_ENV_MAPPINGS } from "./providerEnvMappings.js";
import {
	storedProviderCredentialsSchema,
	type StoredProviderCredentials,
} from "./StoredProviderCredentials.js";

/**
 * Storage backing consumed by `createStoreBackend`.
 *
 * `SingleFileStore` (`ai-credentials/store`) satisfies this interface
 * structurally, but any backing with atomic per-key writes can serve it —
 * e.g. VS Code `SecretStorage` in an extension host.
 *
 * How much exclusion `withLock` gives is up to the backing. It must exclude
 * every writer of the same keys — across processes when several processes
 * share the storage (`SingleFileStore` uses a lock file; a VS Code
 * `SecretStorage` backing needs its own cross-window lock).
 *
 * Every OAuth record carries a `generation`, and a commit writes only while the
 * stored record still holds the one it read. That check and the write are
 * separate steps, so they are atomic only under a lock that excludes every
 * writer: under a narrower lock two writers can both pass the check before
 * either writes (e.g. a sign-in commit overwriting another window's clear).
 *
 * AWS `preserve` mutations have no such marker and need a backing that excludes
 * every writer of the same keys.
 */
export interface StoreBackendStorage {
	/** Read a value. A backing may repair its storage here (e.g. file permissions). */
	get<T>(key: string): Promise<T | undefined>;
	/**
	 * Read a value with no side effects at all, for passive inspection
	 * (`describeCredentialSource`). A backing whose `get` has none can reuse it.
	 */
	peek<T>(key: string): Promise<T | undefined>;
	set<T>(key: string, value: T): Promise<void>;
	withLock<T>(fn: () => Promise<T>): Promise<T>;
	/** Invoke `handler` whenever any stored value may have changed. */
	watch(handler: () => void): Disposable;
	/**
	 * Where the records live (e.g. a file path), for diagnostics; `null` when
	 * there is no such place to show. Never a secret.
	 */
	readonly location: string | null;
}

/**
 * Account of the store backend's credential lookup for one provider: the
 * stored step, then the environment step, in the order `getCredentials`
 * checks them. Built from the same decision, passively: no token refresh,
 * grant setup, or write of any kind (not even a permission repair).
 */
export interface StoreCredentialSourceDescription {
	/** Secret-free. */
	readonly steps: readonly [StoredCredentialStep, EnvironmentCredentialStep];
	/** Whether the lookup would supply a credential (a stored sign-in counts when ready). */
	readonly supplies: boolean;
	/**
	 * `getCredentialStatus`'s answer from the same passive read, for host
	 * policy checks on the source (its workspace host or server). Not for
	 * display: its error and metadata are free-form.
	 */
	readonly status: CredentialStatus;
}

/** The store-backed `MutableBackend`, plus a passive description of its lookup. */
export interface StoreBackend extends MutableBackend {
	describeCredentialSource(providerId: string): Promise<StoreCredentialSourceDescription>;
}

export interface AuthMethodDescriptor {
	authMethodId: string;
	apiKeyOptional?: boolean;
}

export interface CreateStoreBackendOptions {
	store: StoreBackendStorage;
	resolveAuthMethod(providerId: string): AuthMethodDescriptor | undefined;
	awsConnectionForProvider?: (
		providerId: string,
	) => { region?: string; profile?: string } | undefined;
	oauthConfigForProvider?: (
		providerId: string,
		source?: CredentialSourceContext,
	) =>
		| OAuthGrantConfig
		| OAuthProviderConfig
		| undefined
		| Promise<OAuthGrantConfig | OAuthProviderConfig | undefined>;
	/**
	 * Shape an acquired token into provider credentials. Returning `undefined`
	 * keeps the default shaping, so a wrapper can shape only its own providers.
	 */
	shapeToken?: (
		providerId: string,
		accessToken: string,
		config: OAuthGrantConfig,
		source: CredentialSourceContext,
	) => ProviderCredentials | undefined;
	notifyReady?: (providerId: string) => void;
	/**
	 * Providers whose stored API-key records resolve no credential (e.g. a key
	 * saved before the provider moved to sign-in). Decided on the same read the
	 * credential would come from, so a concurrent writer cannot slip one past it.
	 */
	ignoresStoredApiKey?: (providerId: string) => boolean;
	/**
	 * Host policy for serving a stored, unexpired server-bound device token when
	 * grant setup is unavailable. Not called for fixed-host OAuth or sign-in.
	 */
	allowOfflineServerToken?: (providerId: string, serverUrl: string) => boolean | Promise<boolean>;
	/**
	 * The authorization server rejected a grant resolved by
	 * `oauthConfigForProvider` with `invalid_client`; drop any cached copy.
	 */
	onGrantRejected?: (providerId: string, config: OAuthGrantConfig) => void;
	watchedProviderIds?: string[];
	env?: Readonly<Record<string, string | undefined>>;
	logger?: Logger;
	generationFactory?: () => string;
	/**
	 * The host application writing records, persisted with a rejected
	 * refresh's `failure` so a terminal record names its writer.
	 */
	writer?: { host: string; version: string };
}

interface NormalizedStored {
	readiness: "pending" | "ready" | "unauthenticated";
	generation?: string;
	source?: CredentialSourceInput;
	tokens?: StoredOAuthTokens;
	error?: string;
	/**
	 * Why a record has no source, when known: a clear's tombstone (no source
	 * named, nothing held), or AWS keys waiting for a region from the catalog.
	 * Absent for a record that is merely incomplete.
	 */
	sourceless?: "cleared" | "needs-aws-region";
}

const NOOP_DISPOSABLE: Disposable = { dispose() {} };

/** An ordinary read, or a passive one with no side effects (see {@link StoreBackendStorage.peek}). */
type StoreRead = "ordinary" | "passive";

/**
 * Which part of the store backend answers a credential read, decided from the
 * stored record. Shared by `getCredentials` and `describeCredentialSource`.
 */
type StoredSourceDecision =
	/** The stored source answers (OAuth sources through acquisition); the environment is never read. */
	| { readonly kind: "stored"; readonly source: CredentialSourceInput }
	/** A stored API key the provider refuses; nothing is served, not even from the environment. */
	| { readonly kind: "ignored-key" }
	/** Nothing usable is stored, so the environment answers. */
	| {
			readonly kind: "environment";
			readonly stored:
				| "absent"
				| NonNullable<NormalizedStored["sourceless"]>
				| "unusable"
				| "empty-key";
	  };

export function createStoreBackend(options: CreateStoreBackendOptions): StoreBackend {
	const {
		store,
		resolveAuthMethod,
		awsConnectionForProvider,
		oauthConfigForProvider,
		shapeToken,
		notifyReady,
		ignoresStoredApiKey,
		allowOfflineServerToken,
		onGrantRejected,
		watchedProviderIds = [],
		logger,
		generationFactory = defaultGeneration,
		writer,
	} = options;
	const currentEnvironment = () => options.env ?? process.env;

	function keyFor(providerId: string): string | undefined {
		const descriptor = resolveAuthMethod(providerId);
		return descriptor ? storageKeyFor(providerId, descriptor.authMethodId) : undefined;
	}

	/**
	 * Read a provider's stored record. A `passive` read has no side effects;
	 * an ordinary one lets the backing repair its storage.
	 */
	async function readRecord(
		providerId: string,
		read: StoreRead = "ordinary",
	): Promise<StoredProviderCredentials | undefined> {
		const key = keyFor(providerId);
		if (!key) return undefined;
		const raw = read === "passive" ? await store.peek<unknown>(key) : await store.get<unknown>(key);
		if (raw === undefined) return undefined;
		const parsed = storedProviderCredentialsSchema.safeParse(raw);
		if (!parsed.success) {
			logger?.warn(`[ai-credentials] Ignoring invalid credential record for ${providerId}`);
			return undefined;
		}
		return parsed.data;
	}

	function normalize(
		providerId: string,
		record: StoredProviderCredentials | undefined,
	): NormalizedStored | null {
		if (!record) return null;
		const readiness =
			record.readiness ??
			(record.authenticated === true
				? "ready"
				: record.authenticated === false
					? "unauthenticated"
					: undefined);

		if (record.source === "oauth-m2m" && record.clientCredentialsAuth) {
			return {
				readiness: readiness === "pending" ? "pending" : "ready",
				generation: record.generation,
				source: { type: "oauth-m2m", ...record.clientCredentialsAuth },
			};
		}

		if (record.source === "oauth-u2m") {
			const workspaceHost = record.oauthAuth?.workspaceHost;
			if (!workspaceHost)
				return { readiness: "unauthenticated", generation: record.generation, error: record.error };
			return {
				readiness: readiness ?? "unauthenticated",
				generation: record.generation,
				source: { type: "oauth-u2m", workspaceHost },
				tokens: readiness === "ready" ? storedTokens(record) : undefined,
				error: record.error,
			};
		}

		if (record.apiKeyAuth && (record.source === undefined || record.source === "api-key")) {
			return {
				readiness: "ready",
				generation: record.generation,
				source: {
					type: "api-key",
					apiKey: record.apiKeyAuth.apiKey,
					...(record.apiKeyAuth.baseUrl ? { baseUrl: record.apiKeyAuth.baseUrl } : {}),
				},
			};
		}

		if (record.source === "oauth-device" || (record.source === undefined && record.oauthAuth)) {
			const tokenData = record.oauthAuth?.tokenData;
			const serverUrl = record.oauthAuth?.serverUrl;
			return {
				readiness: readiness ?? (tokenData ? "ready" : "unauthenticated"),
				generation: record.generation,
				source: { type: "oauth-device", ...(serverUrl ? { serverUrl } : {}) },
				tokens:
					readiness === "ready" || (readiness === undefined && tokenData)
						? storedTokens(record)
						: undefined,
				error: record.error,
			};
		}

		if (record.localAuth) {
			return {
				readiness: "ready",
				generation: record.generation,
				source: { type: "local", endpoint: record.localAuth.endpoint },
			};
		}
		if (record.awsAuth) {
			return {
				readiness: "ready",
				generation: record.generation,
				source: { type: "aws-credentials", ...record.awsAuth },
			};
		}
		if (record.awsKeys) {
			const connection = awsConnectionForProvider?.(providerId);
			if (!connection?.region) {
				return {
					readiness: "unauthenticated",
					generation: record.generation,
					error: "AWS region is required",
					sourceless: "needs-aws-region",
				};
			}
			return {
				readiness: "ready",
				generation: record.generation,
				source: {
					type: "aws-credentials",
					region: connection.region,
					...(connection.profile ? { profile: connection.profile } : {}),
					...record.awsKeys,
				},
			};
		}
		if (record.googleCloudAuth) {
			return {
				readiness: "ready",
				generation: record.generation,
				source: { type: "google-cloud", ...record.googleCloudAuth },
			};
		}
		return {
			readiness: "unauthenticated",
			generation: record.generation,
			error: record.error,
			...(record.source === undefined && record.error === undefined
				? { sourceless: "cleared" as const }
				: {}),
		};
	}

	async function storedSource(
		providerId: string,
		read: StoreRead = "ordinary",
	): Promise<NormalizedStored | null> {
		return normalize(providerId, await readRecord(providerId, read));
	}

	type EnvironmentResolution =
		| {
				kind: "credentials";
				credentials: ProviderCredentials;
		  }
		| {
				kind: "oauth-m2m";
				source: Extract<CredentialSourceContext, { type: "oauth-m2m" }>;
		  }
		| {
				kind: "incomplete-oauth-m2m";
				workspaceHost?: string;
				error: string;
		  }
		| { kind: "none" };

	function environmentResolution(providerId: string): EnvironmentResolution {
		const env = currentEnvironment();
		if (providerId !== "databricks") {
			const credentials = resolveCredentialsFromEnv(providerId, env);
			return credentials ? { kind: "credentials", credentials } : { kind: "none" };
		}

		if (isWorkbenchManagedDatabricks(env)) return { kind: "none" };

		// External build variants ship an empty PROVIDER_ENV_MAPPINGS; guard the
		// dereference so Databricks resolution degrades to "none" there.
		const mapping = PROVIDER_ENV_MAPPINGS.databricks;
		const oauthM2m = mapping?.oauthM2m;
		if (!oauthM2m) return { kind: "none" };
		const token = mapping.apiKey ? env[mapping.apiKey.name] : undefined;
		const explicitlyM2m = env[oauthM2m.authType.name] === "oauth-m2m";
		if (token && !explicitlyM2m) {
			const credentials = resolveCredentialsFromEnv(providerId, env);
			return credentials ? { kind: "credentials", credentials } : { kind: "none" };
		}
		const clientId = env[oauthM2m.clientId.name];
		const clientSecret = env[oauthM2m.clientSecret.name];
		const configuredHost = env[oauthM2m.host.name];
		if (clientId && clientSecret && configuredHost) {
			let workspaceHost: string;
			try {
				workspaceHost = normalizeDatabricksHost(configuredHost);
			} catch (error) {
				return {
					kind: "incomplete-oauth-m2m",
					workspaceHost: configuredHost,
					error: error instanceof Error ? error.message : "Invalid Databricks workspace URL",
				};
			}
			return {
				kind: "oauth-m2m",
				source: {
					type: "oauth-m2m",
					origin: "environment",
					clientId,
					clientSecret,
					workspaceHost,
				},
			};
		}
		if (explicitlyM2m) {
			return {
				kind: "incomplete-oauth-m2m",
				workspaceHost: configuredHost,
				error:
					"Databricks OAuth M2M requires DATABRICKS_HOST, DATABRICKS_CLIENT_ID, and DATABRICKS_CLIENT_SECRET",
			};
		}
		return { kind: "none" };
	}

	async function sourceContext(providerId: string): Promise<CredentialSourceContext | undefined> {
		const normalized = await storedSource(providerId);
		if (normalized?.source) {
			if (normalized.source.type === "oauth-device") {
				const { serverUrl } = normalized.source;
				return { type: "oauth-device", origin: "stored", ...(serverUrl ? { serverUrl } : {}) };
			}
			if (normalized.source.type === "oauth-u2m") {
				return { ...normalized.source, origin: "stored" };
			}
			if (normalized.source.type === "oauth-m2m") {
				return { ...normalized.source, origin: "stored" };
			}
			return undefined;
		}
		if (providerId === "databricks") {
			const environment = environmentResolution(providerId);
			return environment.kind === "oauth-m2m" ? environment.source : undefined;
		}
		if (resolveAuthMethod(providerId)?.authMethodId === "oauth") {
			return { type: "oauth-device", origin: "implicit" };
		}
		return undefined;
	}

	/** Identity of the source a grant is resolved for, without its secret. */
	async function grantSetupScope(providerId: string): Promise<string | undefined> {
		const source = await sourceContext(providerId);
		switch (source?.type) {
			case undefined:
				return undefined;
			case "oauth-device":
				return `oauth-device:${source.serverUrl ?? ""}`;
			case "oauth-u2m":
				return `oauth-u2m:${source.workspaceHost}`;
			case "oauth-m2m":
				return `oauth-m2m:${source.workspaceHost}:${source.clientId}`;
		}
	}

	async function resolveGrant(providerId: string): Promise<OAuthGrantConfig | undefined> {
		if (!oauthConfigForProvider) return undefined;
		const source = await sourceContext(providerId);
		if (!source) return undefined;
		const config = await oauthConfigForProvider(providerId, source);
		if (!config) return undefined;
		if ("grantType" in config) return config;
		const authHost = requireBareAuthHost(config.authHost);
		return {
			grantType: "device-code",
			clientId: config.clientId,
			scope: config.scope,
			deviceAuthorizationEndpoint: `https://${authHost}/oauth/device/authorize`,
			tokenEndpoint: `https://${authHost}/oauth/token`,
		};
	}

	function decideStoredSource(
		providerId: string,
		descriptor: AuthMethodDescriptor,
		normalized: NormalizedStored | null,
	): StoredSourceDecision {
		const source = normalized?.source;
		if (!source) {
			const stored = !normalized ? "absent" : (normalized.sourceless ?? "unusable");
			return { kind: "environment", stored };
		}
		if (source.type === "api-key") {
			if (ignoresStoredApiKey?.(providerId)) return { kind: "ignored-key" };
			if (!source.apiKey && !descriptor.apiKeyOptional) {
				return { kind: "environment", stored: "empty-key" };
			}
		}
		return { kind: "stored", source };
	}

	async function getCredentials(providerId: string): Promise<ProviderCredentials | null> {
		const descriptor = resolveAuthMethod(providerId);
		if (!descriptor) return null;
		const decision = decideStoredSource(providerId, descriptor, await storedSource(providerId));
		switch (decision.kind) {
			case "stored":
				return runtimeCredentials(decision.source);
			case "ignored-key":
				return null;
			case "environment": {
				const environment = environmentResolution(providerId);
				return environment.kind === "credentials" ? environment.credentials : null;
			}
		}
	}

	async function describeCredentialSource(
		providerId: string,
	): Promise<StoreCredentialSourceDescription> {
		const env = currentEnvironment();
		const variables = credentialEnvironmentNames(providerId).map((name) => ({
			name,
			set: Boolean(env[name]),
		}));
		const normalized = await storedSource(providerId, "passive");
		const status = statusFor(providerId, normalized);
		const storedFacts = {
			kind: "stored" as const,
			location: store.location,
			credentialType: storedCredentialType(normalized),
			readiness: storedReadiness(normalized),
			expiresAt: normalized?.tokens?.expiresAt ?? null,
		};
		const descriptor = resolveAuthMethod(providerId);
		const decision: StoredSourceDecision = descriptor
			? decideStoredSource(providerId, descriptor, normalized)
			: { kind: "environment", stored: "absent" };
		switch (decision.kind) {
			case "stored": {
				// OAuth sources serve through acquisition, which needs a ready sign-in.
				const supplies =
					runtimeCredentials(decision.source) !== null || normalized?.readiness === "ready";
				return {
					steps: [
						{
							...storedFacts,
							outcome: supplies ? "used" : "not-used",
							reason: supplies ? "supplies" : "stored-signed-out",
						},
						{
							kind: "environment",
							variables,
							outcome: "not-consulted",
							reason: "stored-checked-first",
						},
					],
					supplies,
					status,
				};
			}
			case "ignored-key":
				return {
					steps: [
						{ ...storedFacts, outcome: "not-used", reason: "stored-key-ignored" },
						{
							kind: "environment",
							variables,
							outcome: "not-consulted",
							reason: "earlier-step-decided",
						},
					],
					supplies: false,
					status,
				};
			case "environment": {
				const storedReason = (
					{
						absent: "nothing-stored",
						cleared: "stored-cleared",
						"needs-aws-region": "stored-aws-no-region",
						"empty-key": "stored-key-empty",
						unusable: "stored-unusable",
					} as const
				)[decision.stored];
				const environment: EnvironmentResolution = descriptor
					? environmentResolution(providerId)
					: { kind: "none" };
				const supplies = environment.kind === "credentials" || environment.kind === "oauth-m2m";
				return {
					steps: [
						{ ...storedFacts, outcome: "not-used", reason: storedReason },
						{
							kind: "environment",
							variables,
							outcome: supplies ? "used" : "not-used",
							reason: supplies
								? "supplies"
								: variables.length === 0
									? "no-environment-variables"
									: variables.some((variable) => variable.set)
										? "environment-unusable"
										: "no-variables-set",
						},
					],
					supplies,
					status,
				};
			}
		}
	}

	async function mutateCredentials(
		providerId: string,
		mutation: CredentialMutation,
	): Promise<void> {
		const key = keyFor(providerId);
		if (!key) throw new Error(`Unknown provider: ${providerId}`);
		await store.withLock(async () => {
			const current = await readRecord(providerId);
			const generation = generationFactory();
			if (mutation.kind === "clear") {
				await store.set(key, {
					generation,
					readiness: "unauthenticated",
					configured: false,
					authenticated: false,
				} satisfies StoredProviderCredentials);
				return;
			}
			if (mutation.kind === "update-aws") {
				let manualKeys: {
					accessKeyId?: string;
					secretAccessKey?: string;
					sessionToken?: string;
				} = {};
				if (mutation.keys.kind === "preserve") {
					const existing = current?.awsAuth;
					if (!existing?.accessKeyId || !existing.secretAccessKey) {
						throw new Error("No stored manual AWS keys are available to preserve");
					}
					manualKeys = {
						accessKeyId: existing.accessKeyId,
						secretAccessKey: existing.secretAccessKey,
						...(existing.sessionToken ? { sessionToken: existing.sessionToken } : {}),
					};
				} else if (mutation.keys.kind === "replace") {
					manualKeys = {
						accessKeyId: mutation.keys.accessKeyId,
						secretAccessKey: mutation.keys.secretAccessKey,
						...(mutation.keys.sessionToken ? { sessionToken: mutation.keys.sessionToken } : {}),
					};
				}
				await store.set(
					key,
					recordForSource(
						{
							type: "aws-credentials",
							region: mutation.region,
							...(mutation.profile ? { profile: mutation.profile } : {}),
							...manualKeys,
						},
						generation,
					),
				);
				return;
			}
			if (mutation.kind === "update-aws-keys") {
				if (mutation.keys.kind === "clear") {
					await store.set(key, {
						generation,
						readiness: "unauthenticated",
						configured: false,
						authenticated: false,
					} satisfies StoredProviderCredentials);
					return;
				}
				if (mutation.keys.kind === "preserve") {
					const legacy = current?.awsAuth;
					if (legacy?.accessKeyId && legacy.secretAccessKey) {
						await store.set(key, {
							generation,
							readiness: "ready",
							configured: true,
							authenticated: true,
							awsKeys: {
								accessKeyId: legacy.accessKeyId,
								secretAccessKey: legacy.secretAccessKey,
								...(legacy.sessionToken ? { sessionToken: legacy.sessionToken } : {}),
							},
						} satisfies StoredProviderCredentials);
						return;
					}
					if (current?.awsKeys) return;
					throw new Error("No stored manual AWS keys are available to preserve");
				}
				await store.set(key, {
					generation,
					readiness: "ready",
					configured: true,
					authenticated: true,
					awsKeys: {
						accessKeyId: mutation.keys.accessKeyId,
						secretAccessKey: mutation.keys.secretAccessKey,
						...(mutation.keys.sessionToken ? { sessionToken: mutation.keys.sessionToken } : {}),
					},
				} satisfies StoredProviderCredentials);
				return;
			}
			await store.set(key, recordForSource(mutation.source, generation));
		});
	}

	async function getCredentialSource(providerId: string): Promise<CredentialSourceInput | null> {
		const normalized = await storedSource(providerId);
		return normalized?.source ?? null;
	}

	async function getCredentialStatus(providerId: string): Promise<CredentialStatus> {
		return statusFor(providerId, await storedSource(providerId));
	}

	function statusFor(providerId: string, normalized: NormalizedStored | null): CredentialStatus {
		if (normalized?.source) {
			const metadata = sourceMetadata(normalized.source);
			return {
				configured: true,
				authenticated: normalized.readiness === "ready",
				readiness: normalized.readiness,
				source: normalized.source.type,
				origin: "stored",
				expiresAt: normalized.tokens?.expiresAt,
				scope: normalized.tokens?.scope,
				error: "error" in normalized ? normalized.error : undefined,
				metadata,
			};
		}
		const environment = environmentResolution(providerId);
		if (environment.kind === "oauth-m2m") {
			return {
				configured: true,
				authenticated: true,
				readiness: "ready",
				source: "oauth-m2m",
				origin: "environment",
				metadata: { workspaceHost: environment.source.workspaceHost },
			};
		}
		if (environment.kind === "credentials") {
			return {
				configured: true,
				authenticated: true,
				readiness: "ready",
				source: "api-key",
				origin: "environment",
			};
		}
		if (environment.kind === "incomplete-oauth-m2m") {
			return {
				configured: false,
				authenticated: false,
				readiness: "unauthenticated",
				source: "oauth-m2m",
				origin: "environment",
				error: environment.error,
				metadata: environment.workspaceHost
					? { workspaceHost: environment.workspaceHost }
					: undefined,
			};
		}
		return {
			configured: false,
			authenticated: false,
			readiness: "unauthenticated",
			error: normalized?.error,
		};
	}

	async function beginAuthentication(
		providerId: string,
		config: OAuthGrantConfig,
	): Promise<string> {
		const key = keyFor(providerId);
		if (!key) throw new Error(`Unknown provider: ${providerId}`);
		return store.withLock(async () => {
			const normalized = normalize(providerId, await readRecord(providerId));
			const generation = generationFactory();
			let source: CredentialSourceInput = { type: "oauth-device" };
			if (normalized?.source) source = normalized.source;
			if (source.type !== "oauth-device" && source.type !== "oauth-u2m") {
				throw new Error(`Stored source ${source.type} is not interactive`);
			}
			if (!matchesGrantServer(source, config)) {
				throw new Error("The OAuth server changed while sign-in was starting");
			}
			await store.set(key, pendingRecord(source, generation));
			return generation;
		});
	}

	type RecordBuilder = (current: NormalizedStored) => StoredProviderCredentials | null;

	function authenticatedWith(tokens: TokenData): RecordBuilder {
		return (current) => {
			if (!current.source) return null;
			if (current.source.type !== "oauth-device" && current.source.type !== "oauth-u2m")
				return null;
			return authenticatedOAuthRecord(current.source, tokens, generationFactory());
		};
	}

	/** A terminal record; a refresh's `rejectionCode` also records who wrote it and why. */
	function terminalWith(error: string, rejectionCode?: string): RecordBuilder {
		return (current) => {
			if (!current.source) return null;
			const record = terminalOAuthRecord(current.source, generationFactory(), error);
			if (rejectionCode === undefined) return record;
			return {
				...record,
				failure: {
					at: new Date().toISOString(),
					code: rejectionCode,
					pid: process.pid,
					...(writer ? { host: writer.host, version: writer.version } : {}),
				},
			};
		};
	}

	async function commitAuthentication(
		providerId: string,
		generation: string,
		tokens: TokenData,
	): Promise<AuthenticationCommitResult> {
		return compareAndWrite(providerId, generation, authenticatedWith(tokens));
	}

	async function finishAuthentication(
		providerId: string,
		generation: string,
		error: string,
	): Promise<AuthenticationCommitResult> {
		return compareAndWrite(providerId, generation, terminalWith(error));
	}

	async function compareAndWrite(
		providerId: string,
		generation: string,
		build: RecordBuilder,
	): Promise<AuthenticationCommitResult> {
		return store.withLock(() => writeIfGeneration(providerId, generation, build));
	}

	/**
	 * Write `build`'s record only while the stored record still holds
	 * `generation`. The caller holds the store lock.
	 */
	async function writeIfGeneration(
		providerId: string,
		generation: string | undefined,
		build: RecordBuilder,
	): Promise<AuthenticationCommitResult> {
		const key = keyFor(providerId);
		if (!key) return "superseded";
		const current = normalize(providerId, await readRecord(providerId));
		if (!current || current.generation !== generation) return "superseded";
		const next = build(current);
		if (!next) return "superseded";
		await store.set(key, next);
		return "committed";
	}

	function readyOAuthTokens(
		normalized: NormalizedStored | null,
		config: OAuthGrantConfig,
	): StoredOAuthTokens | null {
		if (!normalized || normalized.readiness !== "ready" || !normalized.source) return null;
		if (normalized.source.type !== "oauth-device" && normalized.source.type !== "oauth-u2m")
			return null;
		if (!matchesGrantServer(normalized.source, config)) return null;
		return normalized.tokens ?? null;
	}

	async function readOnGrantSetupFailure(
		providerId: string,
	): Promise<{ tokens: StoredOAuthTokens; credentials: ProviderCredentials } | null> {
		if (!allowOfflineServerToken || resolveAuthMethod(providerId)?.authMethodId !== "apikey") {
			return null;
		}
		const stored = await storedSource(providerId);
		if (stored?.readiness !== "ready" || stored.source?.type !== "oauth-device") return null;
		const serverUrl = stored.source.serverUrl;
		if (!serverUrl || !stored.tokens || !(await allowOfflineServerToken(providerId, serverUrl))) {
			return null;
		}
		// Host policy may have awaited; do not serve an older server's token if
		// another window replaced or cleared the record in the meantime.
		const current = await storedSource(providerId);
		if (
			!current ||
			current.generation !== stored.generation ||
			current.readiness !== "ready" ||
			current.source?.type !== "oauth-device" ||
			current.source.serverUrl !== serverUrl ||
			!current.tokens
		)
			return null;
		return {
			tokens: current.tokens,
			credentials: { type: "apikey", apiKey: current.tokens.accessToken, baseUrl: serverUrl },
		};
	}

	async function holdsAuthentication(providerId: string, generation: string): Promise<boolean> {
		const current = await storedSource(providerId);
		return current?.readiness === "pending" && current.generation === generation;
	}

	async function readTokens(
		providerId: string,
		config: OAuthGrantConfig,
	): Promise<StoredOAuthTokens | null> {
		return readyOAuthTokens(await storedSource(providerId), config);
	}

	/**
	 * Read the record once under the lock, and bind the refresh's commits to the
	 * generation of that same read so the tokens refreshed and the generation
	 * checked can never come from different records.
	 */
	async function withRefreshTransaction<T>(
		providerId: string,
		config: OAuthGrantConfig,
		operation: (refresh: RefreshTransaction | null) => Promise<T>,
	): Promise<T> {
		return store.withLock(async () => {
			const read = normalize(providerId, await readRecord(providerId));
			const tokens = readyOAuthTokens(read, config);
			if (!read || !tokens) return operation(null);
			let open = true;
			const commit = async (build: RecordBuilder): Promise<AuthenticationCommitResult> =>
				open ? writeIfGeneration(providerId, read.generation, build) : "superseded";
			try {
				return await operation({
					tokens,
					commitTokens: (refreshed) => commit(authenticatedWith(refreshed)),
					commitError: (error, rejectionCode) => commit(terminalWith(error, rejectionCode)),
				});
			} finally {
				open = false;
			}
		});
	}

	const acquisition: AcquisitionBackendHooks | undefined = oauthConfigForProvider
		? {
				configForProvider: resolveGrant,
				grantSetupScope,
				readOnGrantSetupFailure,
				readTokens,
				beginAuthentication,
				holdsAuthentication,
				commitAuthentication,
				finishAuthentication,
				withRefreshTransaction,
				shapeToken: asyncShapeToken,
				notifyReady(providerId) {
					notifyReady?.(providerId);
				},
				rejectGrant(providerId, config) {
					onGrantRejected?.(providerId, config);
				},
			}
		: undefined;

	function asyncShapeToken(
		providerId: string,
		accessToken: string,
		config: OAuthGrantConfig,
	): ProviderCredentials {
		const descriptor = resolveAuthMethod(providerId);
		// shapeToken is intentionally synchronous. The source was already resolved
		// by configForProvider, so provider-specific shaping can be derived from the
		// descriptor/config. Databricks baseUrl is attached by Node's catalog merge.
		// Custom shapers that need the source should encode its non-secret identity
		// in the resolved grant configuration. Keep secrets out of errors/logs.
		const fallback: CredentialSourceContext = { type: "oauth-device", origin: "implicit" };
		const shaped = shapeToken?.(providerId, accessToken, config, fallback);
		if (shaped) return shaped;
		return descriptor?.authMethodId === "apikey"
			? { type: "apikey", apiKey: accessToken, baseUrl: config.credentialBaseUrl }
			: { type: "oauth", accessToken };
	}

	function onDidChangeCredentials(callback: (providerIds: string[]) => void): Disposable {
		if (watchedProviderIds.length === 0) return NOOP_DISPOSABLE;
		return store.watch(() => callback([...watchedProviderIds]));
	}

	return {
		getCredentials,
		onDidChangeCredentials,
		...(acquisition ? { acquisition } : {}),
		mutateCredentials,
		getCredentialStatus,
		getCredentialSource,
		describeCredentialSource,
	};
}

/** The runtime credential a stored source serves directly; OAuth sources serve through acquisition. */
function runtimeCredentials(source: CredentialSourceInput): ProviderCredentials | null {
	switch (source.type) {
		case "api-key":
			return { type: "apikey", apiKey: source.apiKey, baseUrl: source.baseUrl };
		case "local":
			return { type: "local", endpoint: source.endpoint };
		case "aws-credentials":
			return { ...source };
		case "google-cloud":
			return { ...source };
		case "oauth-device":
		case "oauth-u2m":
		case "oauth-m2m":
			return null;
	}
}

/** A stored record's readiness for the report; "unauthenticated" is too vague for a sourceless one. */
function storedReadiness(normalized: NormalizedStored | null): StoredCredentialStep["readiness"] {
	if (!normalized || normalized.sourceless === "cleared") return "none";
	if (normalized.sourceless === "needs-aws-region") return "needs-region";
	return normalized.readiness;
}

function storedCredentialType(
	normalized: NormalizedStored | null,
): StoredCredentialStep["credentialType"] {
	if (!normalized) return "none";
	switch (normalized.source?.type) {
		case undefined:
			if (normalized.sourceless === "cleared") return "cleared";
			// The keys are AWS credentials; they lack only a region (see storedReadiness).
			if (normalized.sourceless === "needs-aws-region") return "aws";
			return "unusable";
		case "api-key":
			return "api-key";
		case "oauth-device":
		case "oauth-u2m":
			return "oauth";
		case "oauth-m2m":
			return "oauth-client-credentials";
		case "local":
			return "local";
		case "aws-credentials":
			return "aws";
		case "google-cloud":
			return "google-cloud";
	}
}

function storedTokens(record: StoredProviderCredentials): StoredOAuthTokens | undefined {
	const tokenData = record.oauthAuth?.tokenData;
	if (!tokenData) return undefined;
	return {
		accessToken: tokenData.accessToken,
		refreshToken: tokenData.refreshToken,
		expiresAt: tokenData.expiresAt,
		tokenType: tokenData.tokenType,
		scope: tokenData.scope,
	};
}

function recordForSource(
	source: CredentialSourceInput,
	generation: string,
): StoredProviderCredentials {
	switch (source.type) {
		case "api-key":
			return {
				generation,
				readiness: "ready",
				source: "api-key",
				configured: true,
				authenticated: true,
				apiKeyAuth: {
					apiKey: source.apiKey,
					...(source.baseUrl ? { baseUrl: source.baseUrl } : {}),
				},
			};
		case "oauth-device":
			return terminalOAuthRecord(source, generation);
		case "oauth-u2m":
			return terminalOAuthRecord(source, generation);
		case "oauth-m2m":
			return {
				generation,
				readiness: "ready",
				source: "oauth-m2m",
				configured: true,
				authenticated: true,
				clientCredentialsAuth: {
					clientId: source.clientId,
					clientSecret: source.clientSecret,
					workspaceHost: source.workspaceHost,
				},
			};
		case "local":
			return {
				generation,
				readiness: "ready",
				configured: true,
				localAuth: { endpoint: source.endpoint },
			};
		case "aws-credentials":
			// Project field by field: a runtime AwsCredentials value (which may
			// carry registry-injected request headers) is assignable to this
			// source, and nothing beyond the documented fields may persist.
			return {
				generation,
				readiness: "ready",
				configured: true,
				awsAuth: {
					region: source.region,
					...(source.profile !== undefined ? { profile: source.profile } : {}),
					...(source.accessKeyId !== undefined ? { accessKeyId: source.accessKeyId } : {}),
					...(source.secretAccessKey !== undefined
						? { secretAccessKey: source.secretAccessKey }
						: {}),
					...(source.sessionToken !== undefined ? { sessionToken: source.sessionToken } : {}),
				},
			};
		case "google-cloud":
			return {
				generation,
				readiness: "ready",
				configured: true,
				googleCloudAuth: { project: source.project, location: source.location },
			};
	}
}

function pendingRecord(
	source: Extract<CredentialSourceInput, { type: "oauth-device" | "oauth-u2m" }>,
	generation: string,
): StoredProviderCredentials {
	return {
		generation,
		readiness: "pending",
		source: source.type,
		configured: true,
		authenticated: false,
		oauthAuth: oauthIdentity(source),
	};
}

function authenticatedOAuthRecord(
	source: Extract<CredentialSourceInput, { type: "oauth-device" | "oauth-u2m" }>,
	tokens: TokenData,
	generation: string,
): StoredProviderCredentials {
	const expiresAt = new Date(Date.now() + tokens.expiresIn * 1000).toISOString();
	return {
		generation,
		readiness: "ready",
		source: source.type,
		configured: true,
		authenticated: true,
		oauthAuth: {
			tokenData: {
				accessToken: tokens.accessToken,
				refreshToken: tokens.refreshToken,
				expiresAt,
				tokenType: tokens.tokenType,
				scope: tokens.scope,
			},
			expiresAt,
			scope: tokens.scope,
			...oauthIdentity(source),
		},
	};
}

function terminalOAuthRecord(
	source: CredentialSourceInput,
	generation: string,
	error?: string,
): StoredProviderCredentials {
	if (source.type !== "oauth-device" && source.type !== "oauth-u2m") {
		return {
			generation,
			readiness: "unauthenticated",
			configured: false,
			authenticated: false,
			error,
		};
	}
	return {
		generation,
		readiness: "unauthenticated",
		source: source.type,
		configured: true,
		authenticated: false,
		error,
		oauthAuth: oauthIdentity(source),
	};
}

/**
 * A grant resolved before a server switch must never consume the replacement's
 * tokens. A server-bound device grant (one with a `credentialBaseUrl`) also
 * requires the source to still name that server: a source without one (e.g.
 * the tombstone a clear writes while discovery is pending) must not be
 * recreated as a record that has lost its issuing server. Fixed-host device
 * grants (Posit AI Pass) carry no `credentialBaseUrl` and match any source.
 */
function matchesGrantServer(
	source: Extract<CredentialSourceInput, { type: "oauth-device" | "oauth-u2m" }>,
	config: OAuthGrantConfig,
): boolean {
	if (source.type !== "oauth-device") return true;
	if (config.credentialBaseUrl === undefined) return !source.serverUrl;
	return source.serverUrl === config.credentialBaseUrl;
}

/** Non-secret identity an interactive OAuth record keeps across its lifecycle. */
function oauthIdentity(
	source: Extract<CredentialSourceInput, { type: "oauth-device" | "oauth-u2m" }>,
): { workspaceHost: string } | { serverUrl: string } | undefined {
	if (source.type === "oauth-u2m") return { workspaceHost: source.workspaceHost };
	return source.serverUrl ? { serverUrl: source.serverUrl } : undefined;
}

function sourceMetadata(source: CredentialSourceInput): Record<string, unknown> | undefined {
	if (source.type === "api-key" && source.baseUrl) return { baseUrl: source.baseUrl };
	if (source.type === "oauth-u2m" || source.type === "oauth-m2m") {
		return { workspaceHost: source.workspaceHost };
	}
	if (source.type === "oauth-device" && source.serverUrl) return { serverUrl: source.serverUrl };
	if (source.type === "local") return { endpoint: source.endpoint };
	if (source.type === "google-cloud") return { project: source.project, location: source.location };
	return undefined;
}

function defaultGeneration(): string {
	const bytes = new Uint8Array(16);
	globalThis.crypto.getRandomValues(bytes);
	return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}
