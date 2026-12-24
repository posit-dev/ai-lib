/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";

import { getOpenAIModelName } from "../openai-model-names.js";

describe("getOpenAIModelName", () => {
	it.each([
		["gpt-6.3-sol", "GPT-6.3 Sol"],
		["gpt-7-mini-pro", "GPT-7 Mini Pro"],
		["gpt-6.3-sol-2027-01-05", "GPT-6.3 Sol (Jan 5, 2027)"],
		["gpt-6.2-astra-2026-11-18", "GPT-6.2 Astra (Nov 18, 2026)"],
		["gpt-5.4-mini-2026-03-17", "GPT-5.4 Mini (Mar 17, 2026)"],
	])("names %s as %s", (id, name) => {
		expect(getOpenAIModelName(id)).toBe(name);
	});

	it.each([
		// Only GPT-6 and later are derived; older and custom routes stay raw.
		"gpt-5.4-mini-local",
		"gpt-5.9-sol",
		"gpt-4.2-custom",
		// A dated snapshot whose base has no name must not title-case the date.
		"gpt-6.3-2027-01-05",
		"gpt-6.3",
		"gpt-6.3-Sol",
	])("leaves %s as the raw ID", (id) => {
		expect(getOpenAIModelName(id)).toBe(id);
	});
});
