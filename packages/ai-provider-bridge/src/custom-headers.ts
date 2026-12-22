/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type { OAuthCredentials, ProviderCredentials } from "./types.js";

/**
 * Credential variants whose requests our own transports send, and which
 * therefore carry `customHeaders` (the product User-Agent plus any additive
 * gateway headers). OAuth is excluded: Posit AI Pass receives the product
 * identity directly. A new credential variant is header-carrying by default,
 * and the compiler flags every `customHeaders` read if it lacks the field.
 */
export type HeaderCarryingCredentials = Exclude<ProviderCredentials, OAuthCredentials>;

export function isHeaderCarrying(
	credentials: ProviderCredentials,
): credentials is HeaderCarryingCredentials {
	return credentials.type !== "oauth";
}

const SDK_MANAGED_HEADER_NAMES = new Set([
	"accept",
	"anthropic-version",
	"authorization",
	"content-type",
	"x-api-key",
	"x-goog-api-key",
]);
const USER_AGENT_HEADER_NAME = "user-agent";

type HeaderSource = ConstructorParameters<typeof Headers>[0];

function isCustomHeaderAllowed(name: string, value: string): boolean {
	return value.length > 0 && !SDK_MANAGED_HEADER_NAMES.has(name.toLowerCase());
}

function mergeUserAgent(existing: string | undefined, custom: string): string {
	if (!existing) return custom;
	if (existing === custom || existing.startsWith(`${custom} `)) return existing;
	return `${custom} ${existing}`;
}

/**
 * Return a Headers object with user-supplied custom headers added only when
 * they are non-empty and not SDK-managed. Existing provider headers win on
 * collision, except User-Agent: the custom product identity is prepended to
 * the SDK's library tokens and repeated application is a no-op.
 *
 * Use this for fetch wrappers where the incoming headers may already include
 * provider/SDK-managed values such as Authorization or Content-Type.
 */
export function additiveHeaders(
	baseHeaders: HeaderSource,
	customHeaders: Record<string, string> | undefined,
): Headers {
	const headers = new Headers(baseHeaders);

	for (const [name, value] of Object.entries(customHeaders ?? {})) {
		if (!isCustomHeaderAllowed(name, value)) continue;
		if (name.toLowerCase() === USER_AGENT_HEADER_NAME) {
			headers.set(name, mergeUserAgent(headers.get(name) ?? undefined, value));
		} else if (!headers.has(name)) {
			headers.set(name, value);
		}
	}

	return headers;
}

/**
 * Return a plain header record with additive custom headers merged beneath
 * provider-created headers.
 *
 * This mirrors additiveHeaders but preserves the plain-object shape expected by
 * the cached model fetcher tests and call sites. User-Agent is the one
 * non-additive exception: a custom product identity is prepended to an existing
 * SDK value rather than discarded.
 */
export function additiveHeaderRecord(
	baseHeaders: Record<string, string>,
	customHeaders: Record<string, string> | undefined,
): Record<string, string> {
	let result = baseHeaders;

	for (const [name, value] of Object.entries(customHeaders ?? {})) {
		if (!isCustomHeaderAllowed(name, value)) continue;

		const lowerName = name.toLowerCase();
		const existingName = Object.keys(result).find(
			(candidate) => candidate.toLowerCase() === lowerName,
		);
		if (lowerName === USER_AGENT_HEADER_NAME) {
			const merged = mergeUserAgent(
				existingName === undefined ? undefined : result[existingName],
				value,
			);
			if (existingName !== undefined && result[existingName] === merged) continue;
			if (result === baseHeaders) result = { ...baseHeaders };
			result[existingName ?? name] = merged;
		} else if (existingName === undefined) {
			if (result === baseHeaders) result = { ...baseHeaders };
			result[name] = value;
		}
	}

	return result;
}

/**
 * Reads one environment variable for a `{env:NAME}` reference in a custom
 * header value. Returns `undefined` when the variable is unavailable, whether
 * unset or withheld by the host, so callers cannot tell the two apart.
 */
export type HeaderReferenceLookup = (name: string) => string | undefined;

/**
 * `{env:NAME}` reference syntax. Posit Assistant's `env.set` values and MCP
 * definitions use the same syntax (`packages/node/src/launch/references.ts` in
 * the assistant repository, which cannot be imported here); keep them in step.
 */
const ENV_REFERENCE = /\{env:([^}]+)\}/g;

/**
 * Expand `{env:NAME}` references in custom header values. Headers without a
 * reference are returned unchanged, and the input record is returned as-is
 * when none has one.
 *
 * Throws when a referenced variable is unavailable, rather than sending the
 * header empty or unexpanded. The message names the provider, header, and
 * variables, never a value.
 */
export function expandHeaderReferences(
	providerId: string,
	customHeaders: Record<string, string> | undefined,
	lookup: HeaderReferenceLookup,
): Record<string, string> | undefined {
	if (!customHeaders) return customHeaders;
	let result = customHeaders;
	for (const [name, value] of Object.entries(customHeaders)) {
		const missing = new Set<string>();
		const expanded = value.replace(ENV_REFERENCE, (match, variable: string) => {
			const resolved = lookup(variable);
			if (resolved === undefined) missing.add(variable);
			return resolved ?? match;
		});
		if (missing.size > 0) {
			const names = [...missing];
			throw new Error(
				`Provider "${providerId}": header "${name}" references ${names.join(", ")}, which ${names.length === 1 ? "is" : "are"} not set.`,
			);
		}
		if (expanded !== value) {
			if (result === customHeaders) result = { ...customHeaders };
			result[name] = expanded;
		}
	}
	return result;
}

/**
 * The non-empty `User-Agent` value among custom headers (matched
 * case-insensitively), for transports that take the identity as a dedicated
 * option rather than a header (e.g. the AWS SDK's `customUserAgent`).
 */
export function userAgentHeaderValue(
	customHeaders: Record<string, string> | undefined,
): string | undefined {
	for (const [name, value] of Object.entries(customHeaders ?? {})) {
		if (name.toLowerCase() === USER_AGENT_HEADER_NAME && value.length > 0) return value;
	}
	return undefined;
}

/**
 * Filter custom headers before passing them to an AI SDK provider's `headers`
 * option.
 *
 * Direct SDK clients do not expose their final provider-managed headers at this
 * point, so this removes known SDK-managed names and returns only safe additive
 * gateway headers. Returns undefined when no custom header remains. User-Agent
 * is retained so the SDK can append its own library tokens.
 */
export function safeSdkCustomHeaders(
	customHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	const entries = Object.entries(customHeaders ?? {}).filter(([name, value]) =>
		isCustomHeaderAllowed(name, value),
	);

	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
