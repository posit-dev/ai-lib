/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";

import { positAiProtocol } from "../PositAiClient.js";

describe("positAiProtocol", () => {
	it("picks the default route when the protocol is unset or empty", () => {
		for (const protocol of [undefined, ""]) {
			expect(positAiProtocol(protocol, "claude-haiku-5-5")).toBe("anthropic-messages");
			expect(positAiProtocol(protocol, "gpt-5")).toBe("openai-chat");
		}
	});

	it("keeps an explicit protocol and rejects one Posit AI can't send", () => {
		expect(positAiProtocol("anthropic", "gpt-5")).toBe("anthropic-messages");
		expect(() => positAiProtocol("openai-responses", "gpt-5")).toThrow(
			"Unsupported protocol for Posit AI Pass: openai-responses",
		);
	});
});
