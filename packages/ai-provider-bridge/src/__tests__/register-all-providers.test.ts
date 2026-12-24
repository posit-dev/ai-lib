/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from "vitest";

import { ProviderRegistry } from "../providers/ProviderRegistry.js";
import { registerAllProviders } from "../register-all-providers.js";
import type { Logger } from "../types.js";

function logger(): Logger {
	return {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		trace: vi.fn(),
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("registerAllProviders", () => {
	it("registers all providers by default and honors an explicit allow-list", () => {
		const credentials = { type: "apikey", apiKey: "test" } as const;
		const all = new ProviderRegistry(logger());
		registerAllProviders(all, logger(), {
			positAiBaseUrl: "https://api.posit.cloud",
			headerReferenceLookup: () => undefined,
		});

		expect(all.getClientForProvider("anthropic", credentials)).not.toBeNull();
		expect(all.getClientForProvider("openai", credentials)).not.toBeNull();

		const selected = new ProviderRegistry(logger());
		registerAllProviders(selected, logger(), {
			positAiBaseUrl: "https://api.posit.cloud",
			headerReferenceLookup: () => undefined,
			allowedProviders: ["anthropic"],
		});

		expect(selected.getClientForProvider("anthropic", credentials)).not.toBeNull();
		expect(selected.getClientForProvider("openai", credentials)).toBeNull();
	});

	it("registers nothing for an empty allow-list", () => {
		const registry = new ProviderRegistry(logger());
		registerAllProviders(registry, logger(), {
			positAiBaseUrl: "https://api.posit.cloud",
			headerReferenceLookup: () => undefined,
			allowedProviders: [],
		});

		expect(
			registry.getClientForProvider("anthropic", { type: "apikey", apiKey: "test" }),
		).toBeNull();
	});

	it("resolves a function-form Posit AI Pass base URL when models are fetched", async () => {
		let baseUrl = "https://first.example.com";
		const fetchMock = vi.fn(
			async () => new Response(JSON.stringify({ chat: [] }), { status: 200 }),
		);
		vi.stubGlobal("fetch", fetchMock);

		const registry = new ProviderRegistry(logger());
		registerAllProviders(registry, logger(), {
			positAiBaseUrl: () => baseUrl,
			headerReferenceLookup: () => undefined,
			allowedProviders: ["positai"],
		});

		baseUrl = "https://second.example.com";
		await registry.getModelsForProvider("positai", {
			type: "oauth",
			accessToken: "token",
		});

		expect(fetchMock).toHaveBeenCalledWith("https://second.example.com/models", expect.any(Object));
	});

	it("registers a per-id model fetcher and a kind-keyed client factory for each custom entry", () => {
		const registry = new ProviderRegistry(logger());
		registerAllProviders(registry, logger(), {
			positAiBaseUrl: "https://api.posit.cloud",
			headerReferenceLookup: () => undefined,
			allowedProviders: [],
			customProviders: [{ id: "my-gateway" as never, clientKind: "openai-compatible" }],
		});
		expect(
			registry.getClientForProviderOrKind(
				"my-gateway",
				{ type: "apikey", apiKey: "k", baseUrl: "https://gw.example/v1" },
				"openai-compatible",
			),
		).not.toBeNull();
		expect(registry.getClientForProvider("anthropic", { type: "apikey", apiKey: "k" })).toBeNull();
	});

	it("skips a custom entry whose kind has no registrar and still registers later entries", () => {
		const log = logger();
		const registry = new ProviderRegistry(logger());
		registerAllProviders(registry, log, {
			positAiBaseUrl: "https://api.posit.cloud",
			headerReferenceLookup: () => undefined,
			allowedProviders: [],
			customProviders: [
				{ id: "odd" as never, clientKind: "positai" as never },
				{ id: "my-gateway" as never, clientKind: "openai-compatible" },
			],
		});

		expect(log.warn).toHaveBeenCalledWith(
			'[registerAllProviders] Skipping custom provider "odd": unsupported kind positai',
		);
		expect(
			registry.getClientForProviderOrKind(
				"my-gateway",
				{ type: "apikey", apiKey: "k", baseUrl: "https://gw.example/v1" },
				"openai-compatible",
			),
		).not.toBeNull();
	});
});
