/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Device-code request bodies on the wire. A grant without a `clientId` (a
 * Claude apps gateway) sends no `client_id` on device authorization, polling
 * or refresh, and one without a `scope` sends no `scope`. A Connect-shaped
 * grant (`scope: ""`) keeps sending both.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { AcquisitionEngine } from "../acquisition";
import type { AcquisitionBackendHooks, OAuthGrantConfig, StoredOAuthTokens } from "../Backend";

interface RecordedRequest {
	url: string;
	body: string;
}

const tokenResponse = {
	access_token: "new-access-secret",
	refresh_token: "new-refresh",
	expires_in: 3600,
	token_type: "Bearer",
};

/** Stub fetch, recording each request's URL and raw body exactly as sent. */
function stubOAuthServer(deviceOverrides: Record<string, unknown> = {}): RecordedRequest[] {
	const requests: RecordedRequest[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			requests.push({ url, body: typeof init?.body === "string" ? init.body : "" });
			const body = url.endsWith("/device")
				? {
						device_code: "dev-code",
						user_code: "ABCD-EFGH",
						verification_uri: "https://gateway.test/device",
						verification_uri_complete: "https://gateway.test/device?code=ABCD-EFGH",
						interval: 0.01,
						expires_in: 600,
						...deviceOverrides,
					}
				: tokenResponse;
			return Promise.resolve(
				new Response(JSON.stringify(body), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
		}),
	);
	return requests;
}

function hooksFor(
	config: OAuthGrantConfig,
	tokens: StoredOAuthTokens | null,
	committed: string[],
): AcquisitionBackendHooks {
	return {
		configForProvider: () => Promise.resolve(config),
		readTokens: () => Promise.resolve(tokens),
		beginAuthentication: () => Promise.resolve("generation"),
		holdsAuthentication: () => Promise.resolve(true),
		commitAuthentication: (_providerId, _generation, data) => {
			committed.push(data.accessToken);
			return Promise.resolve("committed");
		},
		finishAuthentication: () => Promise.resolve("committed"),
		withRefreshTransaction: (_providerId, _config, operation) =>
			operation(
				tokens
					? {
							tokens,
							commitTokens: () => Promise.resolve("committed"),
							commitError: () => Promise.resolve("committed"),
						}
					: null,
			),
		shapeToken: (_providerId, accessToken) => ({ type: "apikey", apiKey: accessToken }),
		notifyReady: () => {},
	};
}

const endpoints = {
	deviceAuthorizationEndpoint: "https://gateway.test/device",
	tokenEndpoint: "https://gateway.test/token",
	credentialBaseUrl: "https://gateway.test",
};

const gatewayGrant: OAuthGrantConfig = { grantType: "device-code", ...endpoints };
const connectGrant: OAuthGrantConfig = {
	grantType: "device-code",
	clientId: "client",
	scope: "",
	...endpoints,
};

const expiredTokens: StoredOAuthTokens = {
	accessToken: "old-access-secret",
	refreshToken: "old-refresh",
	expiresAt: new Date(Date.now() - 60_000).toISOString(),
	tokenType: "Bearer",
	scope: "",
};

afterEach(() => {
	vi.unstubAllGlobals();
});

async function signIn(config: OAuthGrantConfig): Promise<RecordedRequest[]> {
	const requests = stubOAuthServer();
	const committed: string[] = [];
	const engine = new AcquisitionEngine(hooksFor(config, null, committed));
	await engine.startAuthentication("anthropic");
	await vi.waitFor(() => expect(committed).toEqual(["new-access-secret"]));
	await engine.dispose();
	return requests;
}

async function refresh(config: OAuthGrantConfig): Promise<RecordedRequest[]> {
	const requests = stubOAuthServer();
	const engine = new AcquisitionEngine(hooksFor(config, expiredTokens, []));
	expect((await engine.getCredentials("anthropic")).credentials).toEqual({
		type: "apikey",
		apiKey: "new-access-secret",
	});
	return requests;
}

describe("device-code verification URLs", () => {
	it.each([
		["verification_uri_complete", "file:///etc/passwd"],
		["verification_uri_complete", "http://gateway.test/device?code=ABCD-EFGH"],
		["verification_uri", "https://user:pass@gateway.test/device"],
		["verification_uri", "not a url"],
	])("refuses a device challenge whose %s is %s, before polling", async (field, value) => {
		const requests = stubOAuthServer({ [field]: value });
		const engine = new AcquisitionEngine(hooksFor(gatewayGrant, null, []));

		await expect(engine.startAuthentication("anthropic")).rejects.toThrow(`malformed_${field}`);
		expect(requests.map((request) => request.url)).toEqual(["https://gateway.test/device"]);
		await engine.dispose();
	});

	it("accepts a plaintext verification page on a loopback host", async () => {
		stubOAuthServer({
			verification_uri: "http://127.0.0.1:3939/device",
			verification_uri_complete: "http://localhost:3939/device?code=ABCD-EFGH",
		});
		const engine = new AcquisitionEngine(hooksFor(gatewayGrant, null, []));

		await expect(engine.startAuthentication("anthropic")).resolves.toMatchObject({
			status: "started",
		});
		await engine.dispose();
	});
});

describe("device-code request bodies", () => {
	it("sends no client_id or scope on device authorization and polling without them", async () => {
		const requests = await signIn(gatewayGrant);

		expect(requests).toEqual([
			{ url: "https://gateway.test/device", body: "" },
			{
				url: "https://gateway.test/token",
				body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=dev-code",
			},
		]);
	});

	it("sends no client_id on refresh without one", async () => {
		const requests = await refresh(gatewayGrant);

		expect(requests).toEqual([
			{
				url: "https://gateway.test/token",
				body: "grant_type=refresh_token&refresh_token=old-refresh",
			},
		]);
	});

	it("still sends client_id and an empty scope for a Connect grant", async () => {
		const signInRequests = await signIn(connectGrant);
		expect(signInRequests.map((request) => request.body)).toEqual([
			"scope=&client_id=client",
			"grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&client_id=client&scope=&device_code=dev-code",
		]);

		const refreshRequests = await refresh(connectGrant);
		expect(refreshRequests.map((request) => request.body)).toEqual([
			"grant_type=refresh_token&client_id=client&refresh_token=old-refresh",
		]);
	});
});
