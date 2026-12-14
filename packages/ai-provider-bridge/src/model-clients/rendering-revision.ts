/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Claude transports: the Anthropic Messages route of each client that has
 * one, named by provider ID. `"anthropic"` is `AnthropicClient`, which also
 * serves every gateway that delegates to it (LiteLLM, Portkey, Databricks,
 * Connect).
 */
export type ClaudeTransport =
	| "anthropic"
	| "bedrock"
	| "google-vertex"
	| "positai"
	| "snowflake-cortex";

/**
 * Bump a transport's revision whenever the request body it sends for the same
 * chat params changes (a rendering change in this package or an SDK upgrade).
 * Hosts fold it into what they compare, so an unchanged revision promises
 * unchanged bytes. The golden bodies in `anthropic-tool-changes-wire.test.ts`
 * fail when a sampled request drifts from its golden without a bump, but a
 * golden regenerated or edited under the same revision passes, so reviewers
 * check that a changed golden comes with a bump.
 */
const RENDERING_REVISIONS: Record<ClaudeTransport, string> = {
	anthropic: "anthropic-1",
	bedrock: "bedrock-1",
	"google-vertex": "google-vertex-1",
	positai: "positai-1",
	"snowflake-cortex": "snowflake-cortex-1",
};

/** The current rendering revision of a Claude transport's request bodies. */
export function renderingRevision(transport: ClaudeTransport): string {
	return RENDERING_REVISIONS[transport];
}
