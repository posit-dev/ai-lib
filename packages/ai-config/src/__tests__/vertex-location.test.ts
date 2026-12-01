/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";

import { isVertexLocation } from "../index.js";

describe("isVertexLocation", () => {
	it.each(["global", "us", "eu", "us-central1", "europe-southwest1", "a", "1", "a".repeat(63)])(
		"accepts valid DNS label %j",
		(location) => {
			expect(isVertexLocation(location)).toBe(true);
		},
	);

	it.each([
		"",
		"a".repeat(64),
		"-us",
		"us-",
		"-",
		"US",
		"Global",
		"us-Central1",
		" us-central1",
		"us-central1 ",
		"us central1",
		"us-central1.evil.com",
		"bad/loc",
		"us-central1?x=1",
		"us-central1#frag",
		"user@host",
		"us-central1\n",
	])("rejects invalid location %j", (location) => {
		expect(isVertexLocation(location)).toBe(false);
	});
});
