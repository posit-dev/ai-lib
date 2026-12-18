/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * RFC 8414 discovery for authorization servers the user names by URL (Posit
 * Connect, a Claude apps gateway).
 *
 * Owns the URL policy (https or loopback, no userinfo, query or fragment),
 * the discovery request (no redirects followed), the issuer check, and the
 * same-origin check on every advertised endpoint, so a hostile or
 * misconfigured server cannot send the device flow, and the token it yields,
 * to another origin. Each caller supplies the names its errors use.
 */

import type { OAuthGrantConfig } from "./Backend.js";

/** The device-code variant of {@link OAuthGrantConfig}. */
export type DeviceCodeGrant = Extract<OAuthGrantConfig, { grantType: "device-code" }>;

/** How errors name the server and its OAuth setup. */
export interface OAuthServerNames {
	/** The URL the user entered, e.g. "Posit Connect server URL". */
	readonly url: string;
	/** Prefix for discovery and setup errors, e.g. "Connect OAuth". */
	readonly oauth: string;
}

export interface DiscoveredOAuthEndpoints {
	readonly deviceAuthorizationEndpoint: string;
	readonly tokenEndpoint: string;
	readonly registrationEndpoint?: string;
}

const OAUTH_SETUP_TIMEOUT_MS = 30_000;

/**
 * Canonicalize a server URL: trimmed, http(s) only, https unless loopback,
 * no userinfo, query or fragment, and no trailing slash.
 */
export function normalizeOAuthServerUrl(raw: string, names: OAuthServerNames): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error(`Not a valid ${names.url}: ${raw}`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error(`${names.url} must be http or https, got ${url.protocol}`);
	}
	// Plaintext only on loopback: a developer can point at
	// `http://localhost:3939` without opening OAuth over a network.
	if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) {
		throw new Error(
			`${names.oauth} requires https (or a loopback host), got ${url.protocol}//${url.hostname}`,
		);
	}
	if (url.username || url.password) {
		throw new Error(`${names.url} must not contain a username or password`);
	}
	if (url.href.includes("?") || url.href.includes("#")) {
		throw new Error(`${names.url} must not contain a query or fragment`);
	}
	return url.toString().replace(/\/+$/, "");
}

/**
 * RFC 8414 discovery at a normalized server URL, which must also be the
 * document's issuer. Every endpoint must share the server's origin.
 */
export async function discoverOAuthEndpoints(
	serverUrl: string,
	names: OAuthServerNames,
	signal?: AbortSignal,
): Promise<DiscoveredOAuthEndpoints> {
	const base = new URL(normalizeOAuthServerUrl(serverUrl, names));

	const discoveryUrl = discoveryUrlFor(base);
	const response = await fetch(discoveryUrl, { signal, redirect: "manual" });
	if (!response.ok) {
		throw new Error(
			`${names.oauth} discovery at ${discoveryUrl.href} failed with status ${response.status}`,
		);
	}
	const document: unknown = await response.json();

	if (!hasStringProperty(document, "issuer") || !sameUrl(document.issuer, base)) {
		throw new Error(
			`${names.oauth} discovery document issuer does not match the requested server (${serverUrl})`,
		);
	}
	if (!hasStringProperty(document, "device_authorization_endpoint")) {
		throw new Error(`${names.oauth} discovery document is missing device_authorization_endpoint`);
	}
	if (!hasStringProperty(document, "token_endpoint")) {
		throw new Error(`${names.oauth} discovery document is missing token_endpoint`);
	}

	const deviceAuthorizationEndpoint = sameOriginEndpoint(
		base,
		document.device_authorization_endpoint,
		names,
	);
	const tokenEndpoint = sameOriginEndpoint(base, document.token_endpoint, names);
	const registrationEndpoint = hasStringProperty(document, "registration_endpoint")
		? sameOriginEndpoint(base, document.registration_endpoint, names)
		: undefined;

	return {
		deviceAuthorizationEndpoint,
		tokenEndpoint,
		...(registrationEndpoint ? { registrationEndpoint } : {}),
	};
}

/** Resolves the device-code grant for a server URL. */
export interface DeviceCodeGrantResolver<Grant extends DeviceCodeGrant = DeviceCodeGrant> {
	(serverUrl: string): Promise<Grant>;
	/** Drop the memoized grant for a server, so the next resolution sets up again. */
	forget(serverUrl: string): void;
}

/**
 * Memoize grant setup per normalized server URL, bounded by a setup
 * deadline. A failed setup is evicted so the next resolution retries.
 */
export function createMemoizedGrantResolver<Grant extends DeviceCodeGrant>(
	names: OAuthServerNames,
	setup: (serverUrl: string, signal: AbortSignal) => Promise<Grant>,
): DeviceCodeGrantResolver<Grant> {
	const grants = new Map<string, Promise<Grant>>();
	const forget = (serverUrl: string): void => {
		let normalized: string;
		try {
			normalized = normalizeOAuthServerUrl(serverUrl, names);
		} catch {
			return;
		}
		grants.delete(normalized);
	};
	const resolve = async (serverUrl: string): Promise<Grant> => {
		const normalized = normalizeOAuthServerUrl(serverUrl, names);
		const existing = grants.get(normalized);
		if (existing) return existing;
		const pending = withSetupDeadline(normalized, names, (signal) => setup(normalized, signal));
		grants.set(normalized, pending);
		void pending.catch(() => {
			if (grants.get(normalized) === pending) grants.delete(normalized);
		});
		return pending;
	};
	return Object.assign(resolve, { forget });
}

/** Bound pre-attempt network work so failed setup cannot wedge the resolver. */
async function withSetupDeadline<T>(
	serverUrl: string,
	names: OAuthServerNames,
	operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`${names.oauth} setup at ${serverUrl} timed out`));
		}, OAUTH_SETUP_TIMEOUT_MS);
	});
	try {
		return await Promise.race([operation(controller.signal), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export function isLoopbackHost(hostname: string): boolean {
	// URL.hostname keeps the brackets on a bracketed IPv6 literal (e.g. the
	// hostname of `http://[::1]:3939` is `"[::1]"`), so strip them before
	// comparing.
	const normalized =
		hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/** RFC 8414 §3: insert the well-known segment before an issuer path. */
function discoveryUrlFor(base: URL): URL {
	const path = stripTrailingSlash(base.pathname);
	const discovery = new URL(base.origin);
	discovery.pathname = `/.well-known/oauth-authorization-server${path === "/" ? "" : path}`;
	return discovery;
}

/** RFC 8414 §3.3: the discovery document's issuer must equal the URL that was asked. */
function sameUrl(candidate: string, expected: URL): boolean {
	let candidateUrl: URL;
	try {
		candidateUrl = new URL(candidate);
	} catch {
		return false;
	}
	return (
		candidateUrl.origin === expected.origin &&
		stripTrailingSlash(candidateUrl.pathname) === stripTrailingSlash(expected.pathname)
	);
}

function stripTrailingSlash(pathname: string): string {
	return pathname.replace(/\/+$/, "");
}

function sameOriginEndpoint(base: URL, raw: string, names: OAuthServerNames): string {
	let endpoint: URL;
	try {
		endpoint = new URL(raw, base);
	} catch {
		throw new Error(`${names.oauth} discovery returned an invalid endpoint URL: ${raw}`);
	}
	if (endpoint.origin !== base.origin) {
		throw new Error(`${names.oauth} discovery returned a cross-origin endpoint: ${raw}`);
	}
	return endpoint.toString();
}

export function hasStringProperty<Key extends string>(
	value: unknown,
	key: Key,
): value is Record<Key, string> {
	return (
		typeof value === "object" &&
		value !== null &&
		key in value &&
		typeof Reflect.get(value, key) === "string"
	);
}
