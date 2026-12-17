/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApiKeyCredentials, Logger, ModelInfo } from "../../types";
import {
	fetchConnectGatewayRates,
	registerConnectProvider,
	stampConnectGatewayRates,
	type GatewayRateParity,
	type GatewayRateParityList,
} from "../connect-provider";
import { ProviderRegistry } from "../ProviderRegistry";

const CONNECT_URL = "https://connect.example.com";
const INTEGRATIONS_URL = `${CONNECT_URL}/__api__/v1/oauth/integrations`;
const PRICING_URL = `${CONNECT_URL}/__api__/v1/system/gateway/pricing`;
const OVERRIDES_URL = `${CONNECT_URL}/__api__/v1/system/gateway/models`;
const ANTHROPIC_GUID = "aaaa1111-1111-1111-1111-111111111111";
const AWS_GUID = "bbbb2222-2222-2222-2222-222222222222";
const ANTHROPIC_GATEWAY = `${CONNECT_URL}/__gateway__/anthropic/${ANTHROPIC_GUID}/v1`;
const BEDROCK_GATEWAY = `${CONNECT_URL}/__gateway__/bedrock/${AWS_GUID}`;
const ANTHROPIC_PREFIX = `posit-connect-anthropic-${ANTHROPIC_GUID}`;
const AWS_PREFIX = `posit-connect-bedrock-${AWS_GUID}`;
const SONNET = "claude-sonnet-4-5-20250929";
const EU_SONNET = "eu.anthropic.claude-sonnet-4-5-20250929-v1:0";

const credentials: ApiKeyCredentials = { type: "apikey", apiKey: "tok", baseUrl: CONNECT_URL };

const pricingFixture: unknown = JSON.parse(
	readFileSync(
		fileURLToPath(new URL("./fixtures/connect-gateway-pricing.json", import.meta.url)),
		"utf8",
	),
);

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

function model(id: string, baseUrl: string): ModelInfo {
	return {
		id,
		name: id,
		providerId: "posit-connect",
		vendor: "anthropic",
		supportsTools: true,
		supportsImages: true,
		supportsToolResultImages: true,
		supportsWebSearch: false,
		maxContextLength: 200_000,
		baseUrl,
	};
}

const anthropicSonnet = model(`${ANTHROPIC_PREFIX}/${SONNET}`, ANTHROPIC_GATEWAY);
const bedrockEuSonnet = model(`${AWS_PREFIX}/${EU_SONNET}`, BEDROCK_GATEWAY);

function rates(input: number, output: number, cacheWrite: number, cacheRead: number) {
	return {
		inputPerMillion: input,
		outputPerMillion: output,
		cacheWritePerMillion: cacheWrite,
		cacheReadPerMillion: cacheRead,
	};
}

/** Fetch the given price bodies and stamp `models`, passing every model by default. */
async function stamp(
	models: readonly ModelInfo[],
	bodies: { pricing?: unknown; overrides?: readonly unknown[] },
	hasParity: GatewayRateParity = () => true,
) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			if (url === PRICING_URL) return json(bodies.pricing ?? pricingFixture);
			if (url === OVERRIDES_URL) return json({ overrides: bodies.overrides ?? [] });
			throw new Error(`Unexpected fetch: ${url}`);
		}),
	);
	const gatewayRates = await fetchConnectGatewayRates(
		CONNECT_URL,
		credentials,
		new AbortController().signal,
	);
	return stampConnectGatewayRates(models, gatewayRates, hasParity).map(
		(stamped) => stamped.reportedTokenRates,
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("Connect gateway rates", () => {
	it("prices each model by its route's provider and exact model ID", async () => {
		// The bare Anthropic ID has no row under aws.bedrock, so the route decides.
		const bedrockBareSonnet = model(`${AWS_PREFIX}/${SONNET}`, BEDROCK_GATEWAY);

		await expect(stamp([anthropicSonnet, bedrockEuSonnet, bedrockBareSonnet], {})).resolves.toEqual(
			[rates(3, 15, 3.75, 0.3), rates(3.3, 16.5, 4.125, 0.33), undefined],
		);
	});

	it("applies an override over the default field by field, and allows one with no default", async () => {
		const custom = model(`${ANTHROPIC_PREFIX}/claude-custom`, ANTHROPIC_GATEWAY);
		const overrides = [
			{ provider: "anthropic", model: SONNET, output_usd_per_million_tokens: 12 },
			{
				provider: "aws.bedrock",
				model: EU_SONNET,
				input_usd_per_million_tokens: 1,
				output_usd_per_million_tokens: 2,
				cache_creation_usd_per_million_tokens: 3,
				cache_read_usd_per_million_tokens: 4,
			},
			{
				provider: "anthropic",
				model: "claude-custom",
				input_usd_per_million_tokens: 5,
				output_usd_per_million_tokens: 6,
				cache_creation_usd_per_million_tokens: 7,
				cache_read_usd_per_million_tokens: 0,
			},
		];

		await expect(stamp([anthropicSonnet, bedrockEuSonnet, custom], { overrides })).resolves.toEqual(
			[rates(3, 12, 3.75, 0.3), rates(1, 2, 3, 4), rates(5, 6, 7, 0)],
		);
	});

	it("reports no rates for a model whose merged row lacks a valid rate", async () => {
		const pricing = {
			providers: [
				{
					provider: "anthropic",
					models: [
						{
							model: "claude-no-cache-read",
							input_usd_per_million_tokens: 1,
							output_usd_per_million_tokens: 2,
							cache_creation_usd_per_million_tokens: 3,
						},
						{
							model: "claude-negative",
							input_usd_per_million_tokens: -1,
							output_usd_per_million_tokens: 2,
							cache_creation_usd_per_million_tokens: 3,
							cache_read_usd_per_million_tokens: 4,
						},
					],
				},
			],
		};
		const overrides = [
			{ provider: "anthropic", model: "claude-sparse-only", input_usd_per_million_tokens: 1 },
		];
		const models = ["claude-no-cache-read", "claude-negative", "claude-sparse-only"].map((id) =>
			model(`${ANTHROPIC_PREFIX}/${id}`, ANTHROPIC_GATEWAY),
		);

		await expect(stamp(models, { pricing, overrides })).resolves.toEqual([
			undefined,
			undefined,
			undefined,
		]);
	});

	it("stamps only models that pass the parity rule, asked by Connect provider and wire ID", async () => {
		const hasParity = vi.fn<GatewayRateParity>((provider) => provider === "aws.bedrock");

		await expect(stamp([anthropicSonnet, bedrockEuSonnet], {}, hasParity)).resolves.toEqual([
			undefined,
			rates(3.3, 16.5, 4.125, 0.33),
		]);
		expect(hasParity).toHaveBeenCalledWith("anthropic", SONNET);
		expect(hasParity).toHaveBeenCalledWith("aws.bedrock", EU_SONNET);
	});
});

describe("Connect discovery with gateway prices", () => {
	const logger: Logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		trace: vi.fn(),
	};

	/** Serve one Anthropic integration listing Sonnet, with `prices` answering the price endpoints. */
	function stubDiscovery(prices: (url: string, init?: RequestInit) => Promise<Response>) {
		const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
			if (url === INTEGRATIONS_URL) {
				return json([{ guid: ANTHROPIC_GUID, template: "anthropic", name: "Anthropic" }]);
			}
			if (url === `${ANTHROPIC_GATEWAY}/models`) {
				return json({ data: [{ id: SONNET, display_name: "Claude Sonnet 4.5" }] });
			}
			if (url === PRICING_URL || url === OVERRIDES_URL) return prices(url, init);
			throw new Error(`Unexpected fetch: ${url}`);
		});
		vi.stubGlobal("fetch", fetchMock);
		return fetchMock;
	}

	/** Discover with `rateParity`; by default, Anthropic models have passed. */
	function discover(rateParity: GatewayRateParityList = [{ provider: "anthropic", model: /./ }]) {
		vi.mocked(logger.debug).mockClear();
		const registry = new ProviderRegistry(logger);
		registerConnectProvider(registry, logger, undefined, process.env, rateParity);
		return registry.getModelsForProvider("posit-connect", credentials);
	}

	const servePrices = async (url: string) =>
		json(url === PRICING_URL ? pricingFixture : { overrides: [] });

	it("requests no prices while no model has passed a parity check", async () => {
		const fetchMock = stubDiscovery(servePrices);

		const models = await discover([]);

		expect(fetchMock).not.toHaveBeenCalledWith(PRICING_URL, expect.anything());
		expect(fetchMock).not.toHaveBeenCalledWith(OVERRIDES_URL, expect.anything());
		expect(models.map((discovered) => discovered.id)).toEqual([`${ANTHROPIC_PREFIX}/${SONNET}`]);
		expect(models[0].reportedTokenRates).toBeUndefined();
	});

	it.each([
		["a role without gateway:read-pricing", PRICING_URL, () => json({ code: 3 }, 403)],
		["a disabled gateway", OVERRIDES_URL, () => json({ code: 4 }, 404)],
		["a malformed body", PRICING_URL, () => json({ unexpected: true })],
	])("keeps the models for %s", async (_name, failingUrl, failure) => {
		stubDiscovery(async (url) => (url === failingUrl ? failure() : servePrices(url)));

		const models = await discover();

		expect(models.map((discovered) => discovered.id)).toEqual([`${ANTHROPIC_PREFIX}/${SONNET}`]);
		expect(logger.debug).toHaveBeenCalledWith(
			expect.stringContaining("[posit-connect] Gateway prices unavailable"),
		);
	});

	it("returns the models at the price timeout when a price endpoint hangs", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const pricingRequested = Promise.withResolvers<void>();
		stubDiscovery((url, init) => {
			if (url === OVERRIDES_URL) return Promise.resolve(json({ overrides: [] }));
			pricingRequested.resolve();
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			});
		});

		const discovery = discover();
		await pricingRequested.promise;
		// The price timeout (5 s), not the 15 s discovery deadline, releases the list.
		await vi.advanceTimersByTimeAsync(5_000);

		const models = await discovery;
		expect(models.map((discovered) => discovered.id)).toEqual([`${ANTHROPIC_PREFIX}/${SONNET}`]);
		expect(models[0].reportedTokenRates).toBeUndefined();
	});
});
