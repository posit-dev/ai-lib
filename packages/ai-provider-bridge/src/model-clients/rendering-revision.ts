/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { rejectsEagerInputStreaming } from "../utils.js";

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

/**
 * The rendering revision of a Claude transport's request bodies for a model,
 * named by the model ID as sent. Models that render the same params to
 * different `tools`, `system` or `messages` get different revisions; models
 * that share one may continue each other's requests. Snowflake Cortex drops
 * `eager_input_streaming` from tool declarations for some models, so they get
 * a suffixed revision. Every other transport renders those fields alike for
 * every model (Bedrock moves the same difference into `anthropic_beta`).
 *
 * The revision guard in `anthropic-tool-changes-wire.test.ts` renders a signed
 * tool-change sequence for listed models on each transport and fails when two
 * models sharing a revision differ in those three fields. It misses a
 * difference elsewhere in the body or in fields a host hashes instead (PA
 * hashes logical request fields), sets neither effort nor thinking-block
 * binding, and compares the listed models with each other on one build, so an
 * SDK change that alters every suffixed model the same way passes; the bump
 * rule above still covers that. The listed models are regression evidence,
 * not a guarantee for unlisted ones.
 */
export function renderingRevision(transport: ClaudeTransport, modelId: string): string {
	const base = RENDERING_REVISIONS[transport];
	if (transport === "snowflake-cortex" && rejectsEagerInputStreaming(modelId)) {
		return `${base}+no-eager-input-streaming`;
	}
	return base;
}
