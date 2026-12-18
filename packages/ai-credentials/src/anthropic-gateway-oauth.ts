/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Claude apps gateway sign-in for the Anthropic provider.
 *
 * The user names the gateway by its OAuth issuer URL. The device-code grant
 * comes from RFC 8414 discovery at that URL alone: the gateway takes no
 * `client_id` and offers no client registration, so the grant carries
 * neither a client id nor a scope, and acquisition sends neither.
 *
 * This module is also the one place that relates the issuer to the API base
 * Messages and model-listing requests go to (`<issuer>/v1`), in both
 * directions, so hosts never derive one from the other themselves.
 */

import {
	createMemoizedGrantResolver,
	discoverOAuthEndpoints,
	normalizeOAuthServerUrl,
	type DeviceCodeGrantResolver,
	type OAuthServerNames,
} from "./oauth-discovery.js";

const GATEWAY_NAMES: OAuthServerNames = {
	url: "Claude apps gateway URL",
	oauth: "Claude apps gateway OAuth",
};

/** Path of the API base below the issuer. */
const API_BASE_SUFFIX = "/v1";

/**
 * Canonicalize a gateway issuer URL (trimmed, https unless loopback, no
 * userinfo, query, fragment or trailing slash). Throws for an invalid URL.
 * Hosts store the result as the `oauth-device` source's `serverUrl`.
 */
export function normalizeAnthropicGatewayUrl(raw: string): string {
	return normalizeOAuthServerUrl(raw, GATEWAY_NAMES);
}

/**
 * The API base a gateway serves the Messages API and `/models` under, for
 * its issuer URL. Throws for an invalid issuer.
 */
export function anthropicGatewayApiBaseUrl(issuerUrl: string): string {
	return `${normalizeAnthropicGatewayUrl(issuerUrl)}${API_BASE_SUFFIX}`;
}

/**
 * The issuer whose API base is `apiBaseUrl` (e.g. a pinned
 * `providers.anthropic.baseUrl`), or `undefined` when no valid issuer has
 * that API base. An issuer matches a pinned API base exactly when this
 * returns its normalized form.
 */
export function anthropicGatewayIssuerForApiBase(apiBaseUrl: string): string | undefined {
	let normalized: string;
	try {
		normalized = normalizeAnthropicGatewayUrl(apiBaseUrl);
	} catch {
		return undefined;
	}
	if (!normalized.endsWith(API_BASE_SUFFIX)) return undefined;
	const issuer = normalized.slice(0, -API_BASE_SUFFIX.length);
	try {
		return anthropicGatewayApiBaseUrl(issuer) === normalized ? issuer : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolves the device-code grant for a gateway issuer URL. `forget` drops
 * the memoized grant, so the next resolution discovers again.
 */
export type AnthropicGatewayDeviceCodeGrantResolver = DeviceCodeGrantResolver;

/**
 * Create a resolver for gateway device-code grants: discovery only (no
 * `client_id`, no registration), memoized per normalized issuer until a setup
 * fails or `forget` drops it.
 *
 * The grant's `credentialBaseUrl` is the normalized issuer, matching the
 * stored source's `serverUrl`. Derive the credential's API base from it with
 * {@link anthropicGatewayApiBaseUrl}.
 */
export function createAnthropicGatewayDeviceCodeGrantResolver(): AnthropicGatewayDeviceCodeGrantResolver {
	return createMemoizedGrantResolver(GATEWAY_NAMES, async (issuerUrl, signal) => {
		const endpoints = await discoverOAuthEndpoints(issuerUrl, GATEWAY_NAMES, signal);
		return {
			grantType: "device-code",
			deviceAuthorizationEndpoint: endpoints.deviceAuthorizationEndpoint,
			tokenEndpoint: endpoints.tokenEndpoint,
			credentialBaseUrl: issuerUrl,
		};
	});
}
