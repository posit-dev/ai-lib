/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";

import { isGeminiWebSearchEligible } from "../gemini-api-helpers.js";

describe("isGeminiWebSearchEligible", () => {
	it.each([
		// 2.x models are ineligible (reject Search combined with function tools)
		{ id: "gemini-2.5-flash", expected: false },
		{ id: "gemini-2.5-pro", expected: false },
		{ id: "gemini-2.0-flash", expected: false },
		// 3.x models are eligible
		{ id: "gemini-3-pro-preview", expected: true },
		{ id: "gemini-3.8-flash", expected: true },
		// Gemini 4 models are eligible
		{ id: "gemini-4-neon", expected: true },
		{ id: "gemini-4-hydrogen", expected: true },
		// Future major versions are eligible without code changes
		{ id: "gemini-5-xenon", expected: true },
		// Non-matching IDs (Gemma, -latest aliases, non-version digit tokens)
		{ id: "gemma-3-27b-it", expected: false },
		{ id: "gemini-flash-latest", expected: false },
		{ id: "gemini-pro-latest", expected: false },
		{ id: "gemini-30b", expected: false },
	])("returns $expected for $id", ({ id, expected }) => {
		expect(isGeminiWebSearchEligible(id)).toBe(expected);
	});
});
