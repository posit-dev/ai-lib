/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	anthropicGatewayApiBaseUrl,
	anthropicGatewayIssuerForApiBase,
	createAnthropicGatewayDeviceCodeGrantResolver,
} from "../anthropic-gateway-oauth.js";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("createAnthropicGatewayDeviceCodeGrantResolver", () => {
	it("resolves a grant by discovery alone, with no client id, scope or registration", async () => {
		const requests: Array<{ url: string; method: string }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn((input: string | URL | Request, init?: RequestInit) => {
				requests.push({ url: String(input), method: init?.method ?? "GET" });
				return Promise.resolve(
					new Response(
						JSON.stringify({
							issuer: "https://gateway.example.com",
							device_authorization_endpoint: "https://gateway.example.com/oauth/device",
							token_endpoint: "https://gateway.example.com/oauth/token",
							// Advertised but never used: the gateway takes no client id.
							registration_endpoint: "https://gateway.example.com/oauth/register",
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					),
				);
			}),
		);
		const resolveGrant = createAnthropicGatewayDeviceCodeGrantResolver();

		const grant = await resolveGrant("https://gateway.example.com/");
		expect(await resolveGrant("https://gateway.example.com")).toBe(grant);

		expect(grant).toEqual({
			grantType: "device-code",
			deviceAuthorizationEndpoint: "https://gateway.example.com/oauth/device",
			tokenEndpoint: "https://gateway.example.com/oauth/token",
			credentialBaseUrl: "https://gateway.example.com",
		});
		expect(requests).toEqual([
			{
				url: "https://gateway.example.com/.well-known/oauth-authorization-server",
				method: "GET",
			},
		]);
	});
});

describe("gateway issuer and API base", () => {
	it.each([
		[
			"https://gateway.example.com/",
			"https://gateway.example.com/v1",
			"https://gateway.example.com",
		],
		[
			"https://gateway.example.com/claude",
			"https://gateway.example.com/claude/v1",
			"https://gateway.example.com/claude",
		],
	])("derives the API base of %s and maps it back", (issuer, apiBase, normalizedIssuer) => {
		expect(anthropicGatewayApiBaseUrl(issuer)).toBe(apiBase);
		expect(anthropicGatewayIssuerForApiBase(`${apiBase}/`)).toBe(normalizedIssuer);
	});

	it.each([
		"https://gateway.example.com",
		"https://gateway.example.com/api",
		"https://gateway.example.com/xv1",
		"http://gateway.example.com/v1",
		"not a url",
	])("finds no issuer for the API base %s", (apiBase) => {
		expect(anthropicGatewayIssuerForApiBase(apiBase)).toBeUndefined();
	});
});
