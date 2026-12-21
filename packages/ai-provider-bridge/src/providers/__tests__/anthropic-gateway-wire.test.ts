/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Anthropic credentials carrying the Claude apps gateway marker. The token
 * goes out as `Authorization: Bearer`, and chat and model listing go to the
 * marker's API base whatever `baseUrl` or a per-request URL names.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { createRawFetchCapture } from "../../../tests/helpers/raw-fetch-capture";
import type { ApiKeyCredentials, CancellationToken, Logger } from "../../types";
import { registerAnthropicProvider } from "../anthropic-provider";
import { ProviderRegistry } from "../ProviderRegistry";

const logger: Logger = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	trace: vi.fn(),
};

const cancellationToken: CancellationToken = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
};

const GATEWAY_API_BASE = "https://gateway.example.com/v1";

const gatewayCredentials: ApiKeyCredentials = {
	type: "apikey",
	apiKey: "gateway-token-secret",
	// A stale or catalog-merged base URL the marker must override.
	baseUrl: "https://elsewhere.example.com/v1",
	anthropic: { gateway: { apiBaseUrl: GATEWAY_API_BASE } },
};

afterEach(() => {
	vi.unstubAllGlobals();
});

function modelsResponse(ids: string[]): Response {
	return new Response(JSON.stringify({ data: ids.map((id) => ({ id, display_name: id })) }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function createRegistry(): ProviderRegistry {
	const registry = new ProviderRegistry(logger);
	registerAnthropicProvider(registry, logger);
	return registry;
}

describe("Anthropic gateway credentials", () => {
	it.each([undefined, "https://route.example.com/v1"])(
		"sends chat to the gateway with Bearer auth (per-request baseUrl %s)",
		async (baseUrl) => {
			const capture = createRawFetchCapture(
				async () =>
					new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
			);
			vi.stubGlobal("fetch", capture.mock);
			const client = createRegistry().getClientForProvider("anthropic", gatewayCredentials);
			if (!client) throw new Error("Expected an Anthropic client");

			try {
				const stream = await client.chat({
					model: "claude-sonnet-4-6",
					messages: [{ role: "user", content: "hello" }],
					cancellationToken,
					baseUrl,
				});
				for await (const _part of stream) {
					// Drain the (empty) mocked event stream.
				}
			} catch {
				// The mocked stream is minimal; only the request matters.
			}

			const [url, init] = capture.single();
			expect(String(url)).toBe(`${GATEWAY_API_BASE}/messages`);
			const headers = new Headers(init?.headers);
			expect(headers.get("authorization")).toBe("Bearer gateway-token-secret");
			expect(headers.get("x-api-key")).toBeNull();
		},
	);

	it("lists the gateway's models with Bearer auth, without web search or supplemental models", async () => {
		const capture = createRawFetchCapture(async () => modelsResponse(["claude-sonnet-4-6"]));
		vi.stubGlobal("fetch", capture.mock);

		const models = await createRegistry().getModelsForProvider("anthropic", gatewayCredentials);

		const [url, init] = capture.single();
		expect(url).toBe(`${GATEWAY_API_BASE}/models`);
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe("Bearer gateway-token-secret");
		expect(headers.get("x-api-key")).toBeNull();
		expect(models.map((model) => [model.id, model.supportsWebSearch])).toEqual([
			["claude-sonnet-4-6", false],
		]);
	});

	it("keeps separate model lists for an API key and a gateway on the same URL", async () => {
		const capture = createRawFetchCapture(async (_input, init) =>
			modelsResponse(
				new Headers(init?.headers).has("authorization") ? ["gateway-model"] : ["api-key-model"],
			),
		);
		vi.stubGlobal("fetch", capture.mock);
		const registry = createRegistry();
		const apiKeyCredentials: ApiKeyCredentials = {
			type: "apikey",
			apiKey: "sk-test",
			baseUrl: GATEWAY_API_BASE,
		};
		const ids = async (credentials: ApiKeyCredentials) =>
			(await registry.getModelsForProvider("anthropic", credentials))
				.map((model) => model.id)
				.filter((id) => id.endsWith("-model"));

		expect(await ids(apiKeyCredentials)).toEqual(["api-key-model"]);
		expect(await ids(gatewayCredentials)).toEqual(["gateway-model"]);
		expect(await ids(apiKeyCredentials)).toEqual(["api-key-model"]);
		expect(capture.calls).toHaveLength(2);
	});
});
