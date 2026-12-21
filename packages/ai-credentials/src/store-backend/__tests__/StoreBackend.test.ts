/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Tests for createStoreBackend — the store→env→null resolver + OAuth hooks.
 *
 * Uses a real SingleFileStore over a temp file so persistence + the on-disk
 * shape are exercised end-to-end.
 */

import { existsSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	createSingleFileStoreFixture,
	type SingleFileStoreFixture,
} from "../../../tests/helpers/single-file-store-fixture.js";
import type { CredentialSourceContext } from "../../Backend.js";
import { storageKeyFor, type AwsCredentials } from "../../types/index.js";
import type { AuthMethodDescriptor } from "../StoreBackend.js";
import { createStoreBackend } from "../StoreBackend.js";
import type { StoredProviderCredentials } from "../StoredProviderCredentials.js";

const DESCRIPTORS: Record<string, AuthMethodDescriptor> = {
	anthropic: { authMethodId: "apikey" },
	"openai-compatible": { authMethodId: "apikey", apiKeyOptional: true },
	ollama: { authMethodId: "local" },
	bedrock: { authMethodId: "aws-credentials" },
	positai: { authMethodId: "oauth" },
	databricks: { authMethodId: "apikey" },
};

function resolveAuthMethod(id: string): AuthMethodDescriptor | undefined {
	return DESCRIPTORS[id];
}

describe("createStoreBackend", () => {
	let fixture: SingleFileStoreFixture;
	let store: SingleFileStoreFixture["store"];

	beforeEach(() => {
		fixture = createSingleFileStoreFixture("aicred-");
		store = fixture.store;
	});

	afterEach(() => {
		fixture.cleanup();
	});

	describe("getCredentials — store then env then null", () => {
		it("returns stored api-key credentials", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor("anthropic", "apikey"), {
				apiKeyAuth: { apiKey: "sk-stored-secret", baseUrl: "https://gw.example" },
			});
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });

			expect(await backend.getCredentials("anthropic")).toEqual({
				type: "apikey",
				apiKey: "sk-stored-secret",
				baseUrl: "https://gw.example",
			});
		});

		it("falls back to env when the store is empty", async () => {
			const backend = createStoreBackend({
				store,
				resolveAuthMethod,
				env: { ANTHROPIC_API_KEY: "sk-env" },
			});
			expect(await backend.getCredentials("anthropic")).toEqual({
				type: "apikey",
				apiKey: "sk-env",
			});
		});

		it("returns null when neither store nor env has credentials", async () => {
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			expect(await backend.getCredentials("anthropic")).toBeNull();
		});

		it("returns null for unknown providers", async () => {
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			expect(await backend.getCredentials("mystery")).toBeNull();
		});

		it("returns null for OAuth providers (root handles those)", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor("positai", "oauth"), {
				authenticated: true,
				oauthAuth: {
					tokenData: {
						accessToken: "x",
						refreshToken: "y",
						expiresAt: "z",
						tokenType: "Bearer",
						scope: "prism",
					},
					expiresAt: "z",
					scope: "prism",
				},
			});
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			expect(await backend.getCredentials("positai")).toBeNull();
		});

		it("returns stored local + aws credentials", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor("ollama", "local"), {
				localAuth: { endpoint: "http://localhost:11434" },
			});
			await store.set<StoredProviderCredentials>(storageKeyFor("bedrock", "aws-credentials"), {
				awsAuth: { region: "us-west-2", accessKeyId: "AK", secretAccessKey: "SK" },
			});
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });

			expect(await backend.getCredentials("ollama")).toEqual({
				type: "local",
				endpoint: "http://localhost:11434",
			});
			expect(await backend.getCredentials("bedrock")).toMatchObject({
				type: "aws-credentials",
				region: "us-west-2",
				accessKeyId: "AK",
				secretAccessKey: "SK",
			});
		});

		it("treats an empty required api key as unset and falls through to env", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor("anthropic", "apikey"), {
				apiKeyAuth: { apiKey: "" },
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod,
				env: { ANTHROPIC_API_KEY: "sk-env" },
			});
			expect(await backend.getCredentials("anthropic")).toEqual({
				type: "apikey",
				apiKey: "sk-env",
			});
		});
	});

	describe("Zod validation (Phase 0 #5 runtime guard)", () => {
		it("parses a tolerant legacy record (subset of fields) unchanged", async () => {
			// Legacy api-key record with no `configured`/`authenticated` flags.
			await store.set(storageKeyFor("anthropic", "apikey"), {
				apiKeyAuth: { apiKey: "sk-legacy-secret" },
			});
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			expect(await backend.getCredentials("anthropic")).toEqual({
				type: "apikey",
				apiKey: "sk-legacy-secret",
				baseUrl: undefined,
			});
		});

		it("drops a structurally invalid record (apiKeyAuth missing required apiKey)", async () => {
			// Missing the required `apiKey` string → schema rejects the record.
			await store.set(storageKeyFor("anthropic", "apikey"), {
				apiKeyAuth: { baseUrl: "https://gw.example" },
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod,
				env: { ANTHROPIC_API_KEY: "sk-env" },
			});
			// Invalid record ignored → falls through to env fallback.
			expect(await backend.getCredentials("anthropic")).toEqual({
				type: "apikey",
				apiKey: "sk-env",
			});
		});

		it("drops an invalid record with no env fallback → null", async () => {
			await store.set(storageKeyFor("bedrock", "aws-credentials"), {
				awsAuth: { accessKeyId: "AK" }, // missing required `region`
			});
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			expect(await backend.getCredentials("bedrock")).toBeNull();
		});
	});

	describe("readTokens", () => {
		const oauthConfigForProvider = () => ({
			authHost: "auth.test",
			scope: "prism",
			clientId: "databot",
		});

		it("ignores a record marked authenticated:false with stale tokenData", async () => {
			// Legacy refresh-failure shape: authenticated flipped to false but
			// oauthAuth.tokenData left in place. Must NOT be treated as usable.
			await store.set<StoredProviderCredentials>(storageKeyFor("positai", "oauth"), {
				authenticated: false,
				error: "refresh_failed",
				oauthAuth: {
					tokenData: {
						accessToken: "stale",
						refreshToken: "rt",
						expiresAt: new Date(Date.now() + 3600_000).toISOString(),
						tokenType: "Bearer",
						scope: "prism",
					},
					expiresAt: new Date(Date.now() + 3600_000).toISOString(),
					scope: "prism",
				},
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod,
				oauthConfigForProvider,
				env: {},
			});
			const grant = await backend.acquisition?.configForProvider("positai");
			if (!grant) throw new Error("expected grant");
			expect(await backend.acquisition?.readTokens("positai", grant)).toBeNull();
		});
	});

	describe("Databricks environment source selection", () => {
		it("rejects an insecure environment M2M workspace without falling back", async () => {
			const backend = createStoreBackend({
				store,
				resolveAuthMethod,
				oauthConfigForProvider: () => undefined,
				env: {
					DATABRICKS_AUTH_TYPE: "oauth-m2m",
					DATABRICKS_HOST: "http://workspace.test",
					DATABRICKS_CLIENT_ID: "client",
					DATABRICKS_CLIENT_SECRET: "secret",
				},
			});

			expect(await backend.getCredentials("databricks")).toBeNull();
			expect(await backend.getCredentialStatus("databricks")).toMatchObject({
				configured: false,
				authenticated: false,
				error: "Databricks workspace URL must use HTTPS",
			});
		});

		it("does not report PAT readiness when explicitly selected M2M is incomplete", async () => {
			const backend = createStoreBackend({
				store,
				resolveAuthMethod,
				env: {
					DATABRICKS_AUTH_TYPE: "oauth-m2m",
					DATABRICKS_TOKEN: "must-not-be-used",
					DATABRICKS_HOST: "https://workspace.test",
					DATABRICKS_CLIENT_ID: "incomplete-client",
				},
			});

			expect(await backend.getCredentials("databricks")).toBeNull();
			expect(await backend.getCredentialStatus("databricks")).toMatchObject({
				configured: false,
				authenticated: false,
				readiness: "unauthenticated",
				source: "oauth-m2m",
				origin: "environment",
			});
		});

		it("uses the same complete M2M source for material and status", async () => {
			const backend = createStoreBackend({
				store,
				resolveAuthMethod,
				oauthConfigForProvider: (_providerId, source) =>
					source?.type === "oauth-m2m"
						? {
								grantType: "client-credentials",
								clientId: source.clientId,
								clientSecret: source.clientSecret,
								tokenEndpoint: `${source.workspaceHost}/token`,
								credentialBaseUrl: source.workspaceHost,
								cacheKey: source.clientId,
							}
						: undefined,
				env: {
					DATABRICKS_AUTH_TYPE: "oauth-m2m",
					DATABRICKS_TOKEN: "must-not-be-used",
					DATABRICKS_HOST: "https://workspace.test",
					DATABRICKS_CLIENT_ID: "client",
					DATABRICKS_CLIENT_SECRET: "secret",
				},
			});

			expect(await backend.getCredentials("databricks")).toBeNull();
			expect(await backend.getCredentialStatus("databricks")).toMatchObject({
				configured: true,
				authenticated: true,
				source: "oauth-m2m",
				origin: "environment",
			});
		});

		describe("when Workbench manages the Databricks profile", () => {
			const WORKBENCH_CONFIG_FILE = "/home/user/.posit-workbench/databricks/cfg";

			it.each([
				[
					"complete M2M variables",
					{
						DATABRICKS_HOST: "https://workspace.test",
						DATABRICKS_CLIENT_ID: "client",
						DATABRICKS_CLIENT_SECRET: "secret",
					},
				],
				[
					"a PAT with M2M explicitly selected",
					{
						DATABRICKS_AUTH_TYPE: "oauth-m2m",
						DATABRICKS_TOKEN: "shell-pat",
						DATABRICKS_HOST: "https://workspace.test",
						DATABRICKS_CLIENT_ID: "client",
						DATABRICKS_CLIENT_SECRET: "secret",
					},
				],
				[
					"incomplete explicitly selected M2M",
					{
						DATABRICKS_AUTH_TYPE: "oauth-m2m",
						DATABRICKS_CLIENT_ID: "client",
					},
				],
				["a PAT", { DATABRICKS_TOKEN: "shell-pat" }],
			])("resolves nothing from %s in the shell", async (_label, shellEnv) => {
				const backend = createStoreBackend({
					store,
					resolveAuthMethod,
					oauthConfigForProvider: (_providerId, source) =>
						source?.type === "oauth-m2m"
							? {
									grantType: "client-credentials",
									clientId: source.clientId,
									clientSecret: source.clientSecret,
									tokenEndpoint: `${source.workspaceHost}/token`,
									credentialBaseUrl: source.workspaceHost,
									cacheKey: source.clientId,
								}
							: undefined,
					env: { ...shellEnv, DATABRICKS_CONFIG_FILE: WORKBENCH_CONFIG_FILE },
				});

				expect(await backend.getCredentials("databricks")).toBeNull();
				expect(await backend.acquisition?.configForProvider("databricks")).toBeUndefined();
				expect(await backend.getCredentialStatus("databricks")).toEqual({
					configured: false,
					authenticated: false,
					readiness: "unauthenticated",
					error: undefined,
				});
			});
		});
	});

	describe("onDidChangeCredentials", () => {
		it("is a no-op when no watched providers are given", () => {
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			const disposable = backend.onDidChangeCredentials(() => {
				throw new Error("should not fire");
			});
			expect(typeof disposable.dispose).toBe("function");
			disposable.dispose();
		});
	});

	describe("update-aws mutation", () => {
		it("preserves or clears stored manual keys while updating non-secret settings", async () => {
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			await backend.mutateCredentials("bedrock", {
				kind: "replace",
				source: {
					type: "aws-credentials",
					region: "eu-west-1",
					profile: "prod",
					accessKeyId: "AKIA_TEST",
					secretAccessKey: "secret_test",
					sessionToken: "token_test",
				},
			});

			await backend.mutateCredentials("bedrock", {
				kind: "update-aws",
				region: "eu-west-2",
				profile: "staging",
				keys: { kind: "preserve" },
			});
			expect(await backend.getCredentials("bedrock")).toEqual({
				type: "aws-credentials",
				region: "eu-west-2",
				profile: "staging",
				accessKeyId: "AKIA_TEST",
				secretAccessKey: "secret_test",
				sessionToken: "token_test",
			});

			await backend.mutateCredentials("bedrock", {
				kind: "update-aws",
				region: "ca-central-1",
				keys: { kind: "clear" },
			});
			expect(await backend.getCredentials("bedrock")).toEqual({
				type: "aws-credentials",
				region: "ca-central-1",
			});
		});

		it("replaces manual keys and removes an omitted session token", async () => {
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			await backend.mutateCredentials("bedrock", {
				kind: "replace",
				source: {
					type: "aws-credentials",
					region: "eu-west-1",
					accessKeyId: "AKIA_OLD",
					secretAccessKey: "secret_old",
					sessionToken: "token_old",
				},
			});

			await backend.mutateCredentials("bedrock", {
				kind: "update-aws",
				region: "eu-west-2",
				profile: "staging",
				keys: {
					kind: "replace",
					accessKeyId: "AKIA_NEW",
					secretAccessKey: "secret_new",
					sessionToken: "token_new",
				},
			});
			expect(await backend.getCredentials("bedrock")).toEqual({
				type: "aws-credentials",
				region: "eu-west-2",
				profile: "staging",
				accessKeyId: "AKIA_NEW",
				secretAccessKey: "secret_new",
				sessionToken: "token_new",
			});

			await backend.mutateCredentials("bedrock", {
				kind: "update-aws",
				region: "ca-central-1",
				keys: {
					kind: "replace",
					accessKeyId: "AKIA_NEWER",
					secretAccessKey: "secret_newer",
				},
			});
			expect(await backend.getCredentials("bedrock")).toEqual({
				type: "aws-credentials",
				region: "ca-central-1",
				accessKeyId: "AKIA_NEWER",
				secretAccessKey: "secret_newer",
			});
		});

		it("persists only documented AWS fields when replaced with registry-enriched credentials", async () => {
			// The registry adds `customHeaders` (the product User-Agent) to
			// runtime AwsCredentials, which remain assignable to the AWS source
			// input. Request headers must never reach the credential store.
			const enriched: AwsCredentials = {
				type: "aws-credentials",
				region: "us-east-1",
				profile: "prod",
				accessKeyId: "AKIA_ENRICHED",
				secretAccessKey: "secret_enriched",
				sessionToken: "token_enriched",
				customHeaders: { "User-Agent": "PositAssistant/1.0" },
			};
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });

			await backend.mutateCredentials("bedrock", { kind: "replace", source: enriched });

			const stored = await store.get<StoredProviderCredentials>(
				storageKeyFor("bedrock", "aws-credentials"),
			);
			expect(stored?.awsAuth).toEqual({
				region: "us-east-1",
				profile: "prod",
				accessKeyId: "AKIA_ENRICHED",
				secretAccessKey: "secret_enriched",
				sessionToken: "token_enriched",
			});
		});

		it("fails closed when no complete stored keypair is available to preserve", async () => {
			const backend = createStoreBackend({ store, resolveAuthMethod, env: {} });
			await backend.mutateCredentials("bedrock", {
				kind: "replace",
				source: { type: "aws-credentials", region: "eu-west-1", profile: "prod" },
			});

			await expect(
				backend.mutateCredentials("bedrock", {
					kind: "update-aws",
					region: "eu-west-2",
					profile: "staging",
					keys: { kind: "preserve" },
				}),
			).rejects.toThrow("No stored manual AWS keys are available to preserve");
			expect(await backend.getCredentials("bedrock")).toEqual({
				type: "aws-credentials",
				region: "eu-west-1",
				profile: "prod",
			});
		});
	});

	describe("custom providers (widened ResolvedProviderId, Phase 0 #2)", () => {
		// Custom catalog providers arrive as arbitrary (minted) id strings whose
		// descriptors come from the resolved catalog at runtime, not a fixed map.
		// The backend must resolve them exactly like built-ins.
		const CUSTOM_ID = "my-gateway";
		const CUSTOM_AWS_ID = "my-bedrock";
		const resolveCustom = (id: string): AuthMethodDescriptor | undefined =>
			id === CUSTOM_ID
				? { authMethodId: "apikey", apiKeyOptional: true }
				: id === CUSTOM_AWS_ID
					? { authMethodId: "aws-credentials" }
					: undefined;

		it("resolves stored api-key credentials for a custom provider id", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor(CUSTOM_ID, "apikey"), {
				apiKeyAuth: { apiKey: "sk-custom-secret", baseUrl: "https://gw.custom" },
			});
			const backend = createStoreBackend({ store, resolveAuthMethod: resolveCustom, env: {} });

			expect(await backend.getCredentials(CUSTOM_ID)).toEqual({
				type: "apikey",
				apiKey: "sk-custom-secret",
				baseUrl: "https://gw.custom",
			});
		});

		it("resolves an api-key-optional custom provider even with no stored key", async () => {
			// openai-compatible-style gateways may need only a baseUrl (apiKeyOptional).
			await store.set<StoredProviderCredentials>(storageKeyFor(CUSTOM_ID, "apikey"), {
				apiKeyAuth: { apiKey: "", baseUrl: "https://gw.custom" },
			});
			const backend = createStoreBackend({ store, resolveAuthMethod: resolveCustom, env: {} });

			expect(await backend.getCredentials(CUSTOM_ID)).toEqual({
				type: "apikey",
				apiKey: "",
				baseUrl: "https://gw.custom",
			});
		});

		it("returns null for a custom id with no catalog descriptor", async () => {
			const backend = createStoreBackend({ store, resolveAuthMethod: resolveCustom, env: {} });
			expect(await backend.getCredentials("unregistered-custom")).toBeNull();
		});

		it("combines stored custom AWS keys with catalog-owned connection fields", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor(CUSTOM_AWS_ID, "aws-credentials"), {
				awsKeys: {
					accessKeyId: "AKIA_CUSTOM",
					secretAccessKey: "secret",
					sessionToken: "session",
				},
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod: resolveCustom,
				awsConnectionForProvider: (id) =>
					id === CUSTOM_AWS_ID ? { region: "eu-west-1", profile: "catalog-profile" } : undefined,
				env: {},
			});

			expect(await backend.getCredentials(CUSTOM_AWS_ID)).toEqual({
				type: "aws-credentials",
				region: "eu-west-1",
				profile: "catalog-profile",
				accessKeyId: "AKIA_CUSTOM",
				secretAccessKey: "secret",
				sessionToken: "session",
			});
		});

		it("leaves custom AWS keys unready when the catalog has no region", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor(CUSTOM_AWS_ID, "aws-credentials"), {
				awsKeys: { accessKeyId: "AKIA_CUSTOM", secretAccessKey: "secret" },
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod: resolveCustom,
				awsConnectionForProvider: () => ({ profile: "missing-region" }),
				env: {},
			});

			expect(await backend.getCredentials(CUSTOM_AWS_ID)).toBeNull();
			expect(await backend.getCredentialStatus(CUSTOM_AWS_ID)).toMatchObject({
				configured: false,
				authenticated: false,
				readiness: "unauthenticated",
			});
		});

		it("prefers a legacy complete awsAuth record when both AWS groups are present", async () => {
			await store.set<StoredProviderCredentials>(storageKeyFor(CUSTOM_AWS_ID, "aws-credentials"), {
				awsAuth: { region: "us-west-2", accessKeyId: "LEGACY", secretAccessKey: "legacy" },
				awsKeys: { accessKeyId: "CUSTOM", secretAccessKey: "custom" },
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod: resolveCustom,
				awsConnectionForProvider: () => ({ region: "eu-west-1" }),
				env: {},
			});

			expect(await backend.getCredentials(CUSTOM_AWS_ID)).toMatchObject({
				region: "us-west-2",
				accessKeyId: "LEGACY",
			});
		});

		it("writes mutually-exclusive AWS groups and tombstones keys-only records on clear", async () => {
			const key = storageKeyFor(CUSTOM_AWS_ID, "aws-credentials");
			const backend = createStoreBackend({
				store,
				resolveAuthMethod: resolveCustom,
				awsConnectionForProvider: () => ({ region: "eu-west-1" }),
				env: {},
			});
			await backend.mutateCredentials(CUSTOM_AWS_ID, {
				kind: "update-aws-keys",
				keys: { kind: "replace", accessKeyId: "CUSTOM", secretAccessKey: "custom" },
			});
			expect(await store.get<StoredProviderCredentials>(key)).toMatchObject({
				awsKeys: { accessKeyId: "CUSTOM", secretAccessKey: "custom" },
			});

			await backend.mutateCredentials(CUSTOM_AWS_ID, { kind: "clear" });
			expect(await store.get<StoredProviderCredentials>(key)).toMatchObject({
				readiness: "unauthenticated",
				configured: false,
				authenticated: false,
			});
		});

		it("tombstones a keys-only record when credential-chain mode clears manual keys", async () => {
			const key = storageKeyFor(CUSTOM_AWS_ID, "aws-credentials");
			await store.set<StoredProviderCredentials>(key, {
				awsKeys: { accessKeyId: "CUSTOM", secretAccessKey: "custom" },
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod: resolveCustom,
				awsConnectionForProvider: () => ({ region: "eu-west-1" }),
				env: {},
			});

			await backend.mutateCredentials(CUSTOM_AWS_ID, {
				kind: "update-aws-keys",
				keys: { kind: "clear" },
			});

			expect(await store.get<StoredProviderCredentials>(key)).toMatchObject({
				readiness: "unauthenticated",
				configured: false,
				authenticated: false,
			});
		});

		it("converts complete legacy awsAuth keys when preserving custom AWS credentials", async () => {
			const key = storageKeyFor(CUSTOM_AWS_ID, "aws-credentials");
			await store.set<StoredProviderCredentials>(key, {
				awsAuth: {
					region: "us-west-2",
					profile: "legacy-profile",
					accessKeyId: "LEGACY",
					secretAccessKey: "legacy",
					sessionToken: "legacy-session",
				},
			});
			const backend = createStoreBackend({
				store,
				resolveAuthMethod: resolveCustom,
				awsConnectionForProvider: () => ({ region: "eu-west-1" }),
				env: {},
			});

			await backend.mutateCredentials(CUSTOM_AWS_ID, {
				kind: "update-aws-keys",
				keys: { kind: "preserve" },
			});

			const stored = await store.get<StoredProviderCredentials>(key);
			expect(stored?.awsAuth).toBeUndefined();
			expect(stored).toMatchObject({
				readiness: "ready",
				configured: true,
				authenticated: true,
				awsKeys: {
					accessKeyId: "LEGACY",
					secretAccessKey: "legacy",
					sessionToken: "legacy-session",
				},
			});
		});
	});

	describe("device sign-in against a stored server (Posit Connect)", () => {
		const SERVER_A = "https://connect-a.example";
		const SERVER_B = "https://connect-b.example";
		const key = storageKeyFor("connect", "apikey");
		const tokens = {
			accessToken: "issued-by-a-secret",
			refreshToken: "refresh-a",
			expiresIn: 3600,
			tokenType: "Bearer",
			scope: "",
		};

		function createConnectBackend(grantSources: CredentialSourceContext[]) {
			return createStoreBackend({
				store,
				resolveAuthMethod: (id) => (id === "connect" ? { authMethodId: "apikey" } : undefined),
				oauthConfigForProvider: (_id, source) => {
					grantSources.push(source);
					if (source.type !== "oauth-device" || !source.serverUrl) return undefined;
					return {
						grantType: "device-code",
						clientId: "client",
						scope: "",
						deviceAuthorizationEndpoint: `${source.serverUrl}/device`,
						tokenEndpoint: `${source.serverUrl}/token`,
						credentialBaseUrl: source.serverUrl,
					};
				},
				env: {},
			});
		}

		it("carries the configured server through sign-in to the grant and the credential", async () => {
			const grantSources: CredentialSourceContext[] = [];
			const backend = createConnectBackend(grantSources);
			const hooks = backend.acquisition;
			if (!hooks) throw new Error("expected acquisition hooks");

			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_A },
			});
			expect(await backend.getCredentialStatus("connect")).toMatchObject({
				configured: true,
				authenticated: false,
				metadata: { serverUrl: SERVER_A },
			});

			const grant = await hooks.configForProvider("connect");
			if (!grant) throw new Error("expected a device-code grant");
			const generation = await hooks.beginAuthentication("connect", grant);
			expect(await hooks.commitAuthentication("connect", generation, tokens)).toBe("committed");

			expect(grantSources.at(-1)).toEqual({
				type: "oauth-device",
				origin: "stored",
				serverUrl: SERVER_A,
			});
			expect(await store.get<StoredProviderCredentials>(key)).toMatchObject({
				source: "oauth-device",
				oauthAuth: { serverUrl: SERVER_A, tokenData: { accessToken: "issued-by-a-secret" } },
			});
			expect(hooks.shapeToken("connect", "issued-by-a-secret", grant)).toEqual({
				type: "apikey",
				apiKey: "issued-by-a-secret",
				baseUrl: SERVER_A,
			});
		});

		it("does not begin sign-in against a stale server grant", async () => {
			const backend = createConnectBackend([]);
			const hooks = backend.acquisition;
			if (!hooks) throw new Error("expected acquisition hooks");
			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_A },
			});
			const grant = await hooks.configForProvider("connect");
			if (!grant) throw new Error("expected a device-code grant");
			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_B },
			});

			await expect(hooks.beginAuthentication("connect", grant)).rejects.toThrow(
				"OAuth server changed",
			);
			expect(await backend.getCredentialStatus("connect")).toMatchObject({
				readiness: "unauthenticated",
				metadata: { serverUrl: SERVER_B },
			});
		});

		it("does not let a sign-in whose discovery outlived a clear recreate the record", async () => {
			const backend = createConnectBackend([]);
			const hooks = backend.acquisition;
			if (!hooks) throw new Error("expected acquisition hooks");
			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_A },
			});
			// Discovery resolved A's grant, then Disconnect ran before the
			// sign-in's beginAuthentication.
			const grant = await hooks.configForProvider("connect");
			if (!grant) throw new Error("expected a device-code grant");
			await backend.mutateCredentials("connect", { kind: "clear" });

			await expect(hooks.beginAuthentication("connect", grant)).rejects.toThrow(
				"OAuth server changed",
			);
			expect(await store.get<StoredProviderCredentials>(key)).toMatchObject({
				readiness: "unauthenticated",
				configured: false,
			});
			expect(await backend.getCredentialStatus("connect")).toMatchObject({
				configured: false,
				authenticated: false,
			});
		});

		it("does not expose another server's tokens to a stale refresh grant", async () => {
			const backend = createConnectBackend([]);
			const hooks = backend.acquisition;
			if (!hooks) throw new Error("expected acquisition hooks");
			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_A },
			});
			const grantA = await hooks.configForProvider("connect");
			if (!grantA) throw new Error("expected a device-code grant");

			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_B },
			});
			const grantB = await hooks.configForProvider("connect");
			if (!grantB) throw new Error("expected a device-code grant");
			const generation = await hooks.beginAuthentication("connect", grantB);
			expect(await hooks.commitAuthentication("connect", generation, tokens)).toBe("committed");

			expect(
				await hooks.withRefreshTransaction("connect", grantA, async (refresh) => refresh),
			).toBeNull();
			expect(
				await hooks.withRefreshTransaction(
					"connect",
					grantB,
					async (refresh) => refresh?.tokens.accessToken,
				),
			).toBe("issued-by-a-secret");
		});

		it("drops the old server's token when a different server is configured", async () => {
			const backend = createConnectBackend([]);
			const hooks = backend.acquisition;
			if (!hooks) throw new Error("expected acquisition hooks");
			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_A },
			});
			const grant = await hooks.configForProvider("connect");
			if (!grant) throw new Error("expected a device-code grant");
			const generation = await hooks.beginAuthentication("connect", grant);
			await hooks.commitAuthentication("connect", generation, tokens);

			await backend.mutateCredentials("connect", {
				kind: "replace",
				source: { type: "oauth-device", serverUrl: SERVER_B },
			});

			expect(await hooks.readTokens("connect", grant)).toBeNull();
			expect(await store.get<StoredProviderCredentials>(key)).toMatchObject({
				oauthAuth: { serverUrl: SERVER_B },
			});
			expect(
				(await store.get<StoredProviderCredentials>(key))?.oauthAuth?.tokenData,
			).toBeUndefined();
		});
	});
});

/**
 * Disk-format compatibility (Phase 0 #5 — v1 is byte-compatible).
 *
 * A legacy `data.json` (records with the current 9-key shape, no stored version)
 * must round-trip byte-identically through the store backend: resolving
 * credentials only reads, never rewrites the file.
 */
describe("createStoreBackend — legacy data.json byte-compatibility", () => {
	let fixture: SingleFileStoreFixture;

	beforeEach(() => {
		fixture = createSingleFileStoreFixture("aicred-compat-");
	});
	afterEach(() => {
		const { directory } = fixture;
		fixture.cleanup();
		expect(existsSync(directory)).toBe(false);
	});

	// A representative pre-existing store: one record per auth method, no version
	// marker, exactly as written by the shipping credential store today.
	const LEGACY_JSON = JSON.stringify(
		{
			"auth:anthropic:apikey": {
				configured: true,
				authenticated: true,
				apiKeyAuth: { apiKey: "sk-legacy-anthropic-secret" },
			},
			"auth:ollama:local": {
				configured: true,
				localAuth: { endpoint: "http://localhost:11434" },
			},
			"auth:bedrock:aws-credentials": {
				configured: true,
				awsAuth: { region: "us-west-2", accessKeyId: "AK", secretAccessKey: "SK" },
			},
			"auth:positai:oauth": {
				authenticated: true,
				oauthAuth: {
					tokenData: {
						accessToken: "at",
						refreshToken: "rt",
						expiresAt: "2999-01-01T00:00:00.000Z",
						tokenType: "Bearer",
						scope: "prism",
					},
					expiresAt: "2999-01-01T00:00:00.000Z",
					scope: "prism",
				},
			},
		},
		null,
		2,
	);

	it("reads legacy records via the tolerant Zod schema without rewriting the file", async () => {
		const before = Buffer.from(LEGACY_JSON);
		fixture.writeBytes(before);
		expect(fixture.readBytes().equals(before)).toBe(true);

		const backend = createStoreBackend({
			store: fixture.store,
			resolveAuthMethod,
			env: {},
		});

		// Existing records parse and resolve to runtime credentials.
		expect(await backend.getCredentials("anthropic")).toEqual({
			type: "apikey",
			apiKey: "sk-legacy-anthropic-secret",
			baseUrl: undefined,
		});
		expect(await backend.getCredentials("ollama")).toEqual({
			type: "local",
			endpoint: "http://localhost:11434",
		});
		expect(await backend.getCredentials("bedrock")).toMatchObject({
			type: "aws-credentials",
			region: "us-west-2",
		});
		// OAuth is resolved by the root state machine, so the backend returns null
		// here — but the stored oauth record must remain untouched on disk.
		expect(await backend.getCredentials("positai")).toBeNull();

		// The file is byte-identical after all reads (no migration, no re-serialize).
		const after = fixture.readBytes();
		expect(after.equals(before)).toBe(true);
	});
});
