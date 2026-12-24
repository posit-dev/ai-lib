/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	streamText,
	createAmazonBedrock,
	createBedrockAnthropic,
	createBedrockMantle,
	resolveBedrockTransport,
} = vi.hoisted(() => ({
	streamText: vi.fn(() => ({ stream: {} })),
	createAmazonBedrock: vi.fn(() => vi.fn(() => ({ route: "converse" }))),
	createBedrockAnthropic: vi.fn(() => vi.fn(() => ({ route: "anthropic" }))),
	createBedrockMantle: vi.fn(() => ({
		chat: vi.fn(() => ({ route: "mantle-chat" })),
		responses: vi.fn(() => ({ route: "mantle-responses" })),
	})),
	resolveBedrockTransport: vi.fn(),
}));

vi.mock("ai", () => ({ streamText }));
vi.mock("@ai-sdk/amazon-bedrock", () => ({ createAmazonBedrock }));
vi.mock("@ai-sdk/amazon-bedrock/anthropic", () => ({ createBedrockAnthropic }));
vi.mock("@ai-sdk/amazon-bedrock/mantle", () => ({ createBedrockMantle }));
// No AWS configured endpoint, whatever the ambient environment holds.
vi.mock("../../providers/bedrock-transport.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../providers/bedrock-transport.js")>()),
	resolveBedrockTransport,
	resolveConfiguredBedrockEndpoints: async () => ({ runtime: undefined, listing: undefined }),
}));
vi.mock("@aws-sdk/credential-providers", () => ({
	fromNodeProviderChain: vi.fn(() => vi.fn()),
}));
vi.mock("../ai-sdk-helpers.js", () => ({
	convertAiSdkStreamToPlatform: vi.fn(() => (async function* () {})()),
	createAbortControllerFromToken: vi.fn(() => ({
		abortController: new AbortController(),
		cleanup: vi.fn(),
	})),
	stepLoggingOptions: vi.fn(() => ({})),
}));

import { registerBedrockProvider } from "../../providers/bedrock-provider.js";
import type { ProviderRegistry } from "../../providers/ProviderRegistry.js";
import type { CancellationToken } from "../../types.js";
import { BedrockClient, bedrockProtocol } from "../BedrockClient.js";
import type { ModelClientChatParams } from "../ModelClient.js";

const cancellationToken: CancellationToken = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
};

function params(overrides: Partial<ModelClientChatParams>): ModelClientChatParams {
	return {
		model: "openai.gpt-5.5",
		messages: [],
		cancellationToken,
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	resolveBedrockTransport.mockResolvedValue({
		useFipsEndpoint: false,
		runtimeBaseUrl: "https://bedrock-runtime.us-east-2.amazonaws.com",
		mantleEnabled: true,
	});
});

describe("Bedrock Mantle protocol routing", () => {
	const client = new BedrockClient({
		region: "us-east-2",
		accessKeyId: "key",
		secretAccessKey: "secret",
	});

	it("routes Responses with stateless forced reasoning and no invented token fallback", async () => {
		await client.chat(
			params({
				protocol: "openai-responses",
				baseUrl: "https://bedrock-mantle.us-east-2.api.aws/openai/v1",
				thinkingEffort: "off",
				supportsToolResultImages: true,
			}),
		);

		expect(createBedrockMantle).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://bedrock-mantle.us-east-2.api.aws/openai/v1",
				apiKey: "",
				credentialProvider: expect.any(Function),
			}),
		);
		expect(streamText).toHaveBeenCalledWith(
			expect.objectContaining({
				model: { route: "mantle-responses" },
				maxOutputTokens: undefined,
				providerOptions: {
					openai: {
						store: false,
						forceReasoning: true,
						reasoningEffort: "none",
						reasoningSummary: "detailed",
					},
				},
			}),
		);
		expect(createAmazonBedrock).not.toHaveBeenCalled();
	});

	it("routes gpt-oss through Chat without forceReasoning", async () => {
		await client.chat(
			params({
				model: "openai.gpt-oss-120b",
				protocol: "openai-chat",
				baseUrl: "https://bedrock-mantle.us-east-2.api.aws/v1",
				maxOutputTokens: 16_384,
				thinkingEffort: "high",
			}),
		);

		const options = streamText.mock.calls.at(-1)?.[0];
		expect(options).toEqual(
			expect.objectContaining({
				model: { route: "mantle-chat" },
				maxOutputTokens: 16_384,
				providerOptions: { openai: { reasoningEffort: "high" } },
			}),
		);
		expect(options?.providerOptions?.openai).not.toHaveProperty("forceReasoning");
	});

	it("keeps existing Converse and Anthropic routes off Mantle", async () => {
		await client.chat(params({ model: "amazon.nova-pro", protocol: "bedrock-converse" }));
		expect(createAmazonBedrock).toHaveBeenCalled();
		expect(createBedrockMantle).not.toHaveBeenCalled();

		vi.clearAllMocks();
		await client.chat(
			params({ model: "anthropic.claude-sonnet-4-6", protocol: "anthropic-messages" }),
		);
		expect(createBedrockAnthropic).toHaveBeenCalled();
		expect(createBedrockMantle).not.toHaveBeenCalled();
	});

	it("honors an explicit baseUrl on the Converse and Anthropic routes", async () => {
		await client.chat(
			params({
				model: "amazon.nova-pro",
				protocol: "bedrock-converse",
				baseUrl: "https://connect.example.com/__gateway__/bedrock/guid",
			}),
		);
		expect(createAmazonBedrock).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://connect.example.com/__gateway__/bedrock/guid",
			}),
		);

		vi.clearAllMocks();
		await client.chat(
			params({
				model: "anthropic.claude-sonnet-4-6",
				protocol: "anthropic-messages",
				baseUrl: "https://connect.example.com/__gateway__/bedrock/guid",
			}),
		);
		expect(createBedrockAnthropic).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://connect.example.com/__gateway__/bedrock/guid",
			}),
		);
	});

	it("routes both runtime factories through the resolved FIPS host", async () => {
		resolveBedrockTransport.mockResolvedValue({
			useFipsEndpoint: true,
			runtimeBaseUrl: "https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com",
			mantleEnabled: false,
		});
		const fipsClient = new BedrockClient({
			region: "us-gov-west-1",
			accessKeyId: "key",
			secretAccessKey: "secret",
		});

		await fipsClient.chat(params({ model: "amazon.nova-pro", protocol: "bedrock-converse" }));
		await fipsClient.chat(
			params({ model: "anthropic.claude-sonnet-4-6", protocol: "anthropic-messages" }),
		);

		expect(createAmazonBedrock).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com",
			}),
		);
		expect(createBedrockAnthropic).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com",
			}),
		);
	});

	it("rejects an explicit baseUrl override under FIPS by default", async () => {
		resolveBedrockTransport.mockResolvedValue({
			useFipsEndpoint: true,
			runtimeBaseUrl: "https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com",
			mantleEnabled: false,
		});
		const fipsClient = new BedrockClient({
			region: "us-gov-west-1",
			accessKeyId: "key",
			secretAccessKey: "secret",
		});

		await expect(
			fipsClient.chat(
				params({
					model: "amazon.nova-pro",
					protocol: "bedrock-converse",
					baseUrl: "https://connect.example.com/__gateway__/bedrock/guid",
				}),
			),
		).rejects.toThrow(/not permitted while AWS FIPS endpoints are enforced/);
		expect(createAmazonBedrock).not.toHaveBeenCalled();
	});

	it("warns but proceeds when an explicit baseUrl overrides FIPS with allowBaseUrlUnderFips", async () => {
		resolveBedrockTransport.mockResolvedValue({
			useFipsEndpoint: true,
			runtimeBaseUrl: "https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com",
			mantleEnabled: false,
		});
		const logger = {
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
			debug: vi.fn(),
			trace: vi.fn(),
		};
		const fipsClient = new BedrockClient(
			{
				region: "us-gov-west-1",
				accessKeyId: "key",
				secretAccessKey: "secret",
				allowBaseUrlUnderFips: true,
			},
			logger,
		);

		await fipsClient.chat(
			params({
				model: "amazon.nova-pro",
				protocol: "bedrock-converse",
				baseUrl: "https://connect.example.com/__gateway__/bedrock/guid",
			}),
		);

		expect(createAmazonBedrock).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://connect.example.com/__gateway__/bedrock/guid",
			}),
		);
		expect(logger.warn).toHaveBeenCalledWith(
			expect.stringContaining("overrides the FIPS runtime endpoint"),
		);
	});

	describe("client factory allowBaseUrlUnderFips", () => {
		const baseUrl = "https://connect.example.com/__gateway__/bedrock/guid";

		async function factoryChat(allowBaseUrlUnderFips: boolean | undefined) {
			resolveBedrockTransport.mockResolvedValue({
				useFipsEndpoint: true,
				runtimeBaseUrl: "https://bedrock-runtime-fips.us-east-1.amazonaws.com",
				mantleEnabled: false,
			});
			let factory: ((credentials: unknown) => BedrockClient) | undefined;
			const registry = {
				registerModelFetcher: vi.fn(),
				registerClientFactory: vi.fn((_id: string, f: typeof factory) => {
					factory = f;
				}),
			} as unknown as ProviderRegistry;
			registerBedrockProvider(registry, {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				debug: vi.fn(),
				trace: vi.fn(),
			});
			const built = factory!({
				type: "aws-credentials",
				region: "us-east-1",
				accessKeyId: "A",
				secretAccessKey: "S",
				allowBaseUrlUnderFips,
			});
			return built.chat(
				params({ model: "amazon.nova-pro", protocol: "bedrock-converse", baseUrl }),
			);
		}

		it("forwards allowBaseUrlUnderFips so the base URL is honored", async () => {
			await factoryChat(true);
			expect(createAmazonBedrock).toHaveBeenCalledWith(
				expect.objectContaining({ baseURL: baseUrl }),
			);
		});

		it("still vetoes the base URL without the allowance", async () => {
			await expect(factoryChat(undefined)).rejects.toThrow(
				/not permitted while AWS FIPS endpoints are enforced/,
			);
		});
	});

	it("forwards customHeaders to every factory route", async () => {
		const customHeaders = { "x-proxy-token": "t" };
		const headeredClient = new BedrockClient({
			region: "us-east-2",
			accessKeyId: "key",
			secretAccessKey: "secret",
			customHeaders,
		});

		await headeredClient.chat(params({ model: "amazon.nova-pro", protocol: "bedrock-converse" }));
		expect(createAmazonBedrock).toHaveBeenCalledWith(
			expect.objectContaining({ headers: customHeaders }),
		);

		await headeredClient.chat(
			params({ model: "anthropic.claude-sonnet-4-6", protocol: "anthropic-messages" }),
		);
		expect(createBedrockAnthropic).toHaveBeenCalledWith(
			expect.objectContaining({ headers: customHeaders }),
		);

		await headeredClient.chat(params({ model: "openai.gpt-5.5", protocol: "openai-chat" }));
		expect(createBedrockMantle).toHaveBeenCalledWith(
			expect.objectContaining({ headers: customHeaders }),
		);
	});

	it("strips SDK-managed header names out of customHeaders before they reach the factory", async () => {
		const headeredClient = new BedrockClient({
			region: "us-east-2",
			accessKeyId: "key",
			secretAccessKey: "secret",
			customHeaders: { Authorization: "should-not-leak", "x-proxy-token": "t" },
		});

		await headeredClient.chat(params({ model: "amazon.nova-pro", protocol: "bedrock-converse" }));

		expect(createAmazonBedrock).toHaveBeenCalledWith(
			expect.objectContaining({ headers: { "x-proxy-token": "t" } }),
		);
	});

	it("rejects Mantle protocols when FIPS endpoints are enabled", async () => {
		resolveBedrockTransport.mockResolvedValue({
			useFipsEndpoint: true,
			runtimeBaseUrl: "https://bedrock-runtime-fips.us-east-2.amazonaws.com",
			mantleEnabled: false,
		});

		await expect(
			client.chat(params({ model: "openai.gpt-5.5", protocol: "openai-responses" })),
		).rejects.toThrow(/openai-responses.*FIPS/);
		expect(createBedrockMantle).not.toHaveBeenCalled();
	});
});

describe("bedrockProtocol", () => {
	it("picks the default route when the protocol is unset or empty", () => {
		for (const protocol of [undefined, ""]) {
			expect(bedrockProtocol(protocol, "us.anthropic.claude-haiku-5-5")).toBe("anthropic-messages");
			expect(bedrockProtocol(protocol, "amazon.nova-pro-v1:0")).toBe("bedrock-converse");
		}
	});

	it("rejects a protocol Bedrock can't send", () => {
		expect(() => bedrockProtocol("google-generative", "amazon.nova-pro-v1:0")).toThrow(
			"Unsupported protocol for Bedrock: google-generative",
		);
	});
});
