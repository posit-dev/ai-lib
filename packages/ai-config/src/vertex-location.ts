/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

const VERTEX_LOCATION_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Return true when `value` is a single lowercase DNS label (1–63 ASCII lowercase
 * letters, digits, or hyphens, with no leading or trailing hyphen), such as
 * `global`, `us`, `eu`, or `us-central1`.
 *
 * Shared by the bridge (before interpolating a location into a Vertex hostname)
 * and UI forms. Mirrors `@ai-sdk/google-vertex`'s hostname-part guard while
 * requiring lowercase so `global`, `us`, and `eu` match their endpoint mappings
 * unambiguously.
 */
export function isVertexLocation(value: string): boolean {
	return VERTEX_LOCATION_RE.test(value);
}
