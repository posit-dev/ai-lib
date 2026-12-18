/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Posit Connect OAuth discovery and dynamic client registration.
 *
 * Before the Assistant can start a device flow against a Connect server it
 * needs that server's endpoint URLs and a `client_id`. Both come from Connect
 * without any admin configuration: RFC 8414 discovery at
 * `/.well-known/oauth-authorization-server` returns the endpoints, and
 * RFC 7591 registration at the advertised `registration_endpoint` is
 * unauthenticated and idempotent for a given (name, redirect URIs) pair.
 *
 * Hosts resolve the grant from the stored `oauth-device` source's `serverUrl`,
 * so a token is only ever refreshed against, and sent to, the server stored
 * with it.
 */

import {
	createMemoizedGrantResolver,
	discoverOAuthEndpoints,
	hasStringProperty,
	normalizeOAuthServerUrl,
	type DeviceCodeGrant,
	type DeviceCodeGrantResolver,
	type DiscoveredOAuthEndpoints,
	type OAuthServerNames,
} from "./oauth-discovery.js";

/** The device-code grant a Connect server issues its API keys through. */
export type ConnectDeviceCodeGrant = DeviceCodeGrant & { clientId: string; scope: string };

const CONNECT_NAMES: OAuthServerNames = {
	url: "Posit Connect server URL",
	oauth: "Connect OAuth",
};
const CLIENT_NAME = "Posit Assistant";
const REDIRECT_URI = "http://127.0.0.1/oauth/callback";

/**
 * Canonicalize the server root used for discovery, grant caching, credential
 * shaping, and gateway requests.
 */
export function normalizeConnectBaseUrl(raw: string): string {
	return normalizeOAuthServerUrl(raw, CONNECT_NAMES);
}

/**
 * RFC 7591 registration. Registration is idempotent for a given
 * (client_name, redirect_uris) pair, so this is safe to call on every sign-in
 * and needs no persisted client id.
 */
async function registerConnectClient(
	endpoints: DiscoveredOAuthEndpoints,
	clientName: string,
	signal?: AbortSignal,
): Promise<string> {
	if (!endpoints.registrationEndpoint) {
		throw new Error("Connect OAuth discovery did not advertise a registration_endpoint");
	}
	const response = await fetch(endpoints.registrationEndpoint, {
		method: "POST",
		signal,
		redirect: "manual",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: clientName,
			redirect_uris: [REDIRECT_URI],
		}),
	});
	if (!response.ok) {
		throw new Error(
			`Connect OAuth client registration at ${endpoints.registrationEndpoint} failed with status ${response.status}`,
		);
	}
	const document: unknown = await response.json();
	if (!hasStringProperty(document, "client_id")) {
		throw new Error("Connect OAuth registration response is missing client_id");
	}
	return document.client_id;
}

/**
 * Resolves the device-code grant for a Connect server URL.
 *
 * `forget` drops the memoized grant for a server, so the next resolution
 * discovers and registers again. Call it when the server rejects the grant's
 * client (`invalid_client`), e.g. because an administrator deleted the
 * registration; otherwise every later sign-in would reuse the dead
 * `client_id` until restart.
 */
export type ConnectDeviceCodeGrantResolver = DeviceCodeGrantResolver<ConnectDeviceCodeGrant>;

/**
 * Create a resolver for Connect device-code grants: discovery plus client
 * registration, memoized per normalized server URL until a setup fails or
 * {@link ConnectDeviceCodeGrantResolver.forget} drops it.
 *
 * The grant's `credentialBaseUrl` is the normalized server URL, so the shaped
 * credential's `baseUrl` is always the server the token was issued by.
 */
export function createConnectDeviceCodeGrantResolver(): ConnectDeviceCodeGrantResolver {
	return createMemoizedGrantResolver<ConnectDeviceCodeGrant>(
		CONNECT_NAMES,
		async (baseUrl, signal) => {
			const endpoints = await discoverOAuthEndpoints(baseUrl, CONNECT_NAMES, signal);
			const clientId = await registerConnectClient(endpoints, CLIENT_NAME, signal);
			return {
				grantType: "device-code",
				clientId,
				scope: "",
				deviceAuthorizationEndpoint: endpoints.deviceAuthorizationEndpoint,
				tokenEndpoint: endpoints.tokenEndpoint,
				credentialBaseUrl: baseUrl,
			};
		},
	);
}
