#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Internal-consistency check for this repository's pnpm-lock.yaml.
 *
 * The AI SDK packages `ai`, `@ai-sdk/provider`, and `@ai-sdk/provider-utils`
 * declare types branded with a `unique symbol` (e.g. Schema's
 * `schemaSymbol`), so two physical copies — even of compatible versions —
 * produce incompatible types and the provider bridge fails to compile. The
 * AI SDK provider packages pin these exactly, so updating one family member
 * without the others re-splits them into separate copies.
 *
 * In pnpm-lock.yaml every distinct `snapshots:` key is one physical copy.
 * Keys look like `name@version` or `name@version(peer@x)(peer2@y)`; copies
 * that differ only by resolved peers are still separate copies. More than
 * one key for a brand package is a split.
 *
 * This checks only this repository's own lockfile; it knows nothing about
 * consumers. Fix: update the whole AI SDK family together, then dedupe.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const AI_SDK_BRAND_PACKAGES = ["ai", "@ai-sdk/provider", "@ai-sdk/provider-utils"];

const lockfileDocs = YAML.parseAllDocuments(
	readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8"),
).map((doc) => doc.toJS());
// The file starts with a boot document recording the pnpm version (it has its
// own `snapshots`); the real lockfile is the last document with `snapshots`.
const lockfile = lockfileDocs.findLast(
	(doc) => doc && typeof doc === "object" && "snapshots" in doc,
);
if (!lockfile) {
	console.error("✗ No document with a `snapshots` key found in pnpm-lock.yaml");
	process.exit(1);
}

/** Splits `name@version(peers)` at the '@' after the first character. */
function packageName(key) {
	return key.slice(0, key.indexOf("@", 1));
}

const splits = [];
for (const pkg of AI_SDK_BRAND_PACKAGES) {
	const keys = Object.keys(lockfile.snapshots ?? {}).filter((key) => packageName(key) === pkg);
	if (keys.length > 1) {
		splits.push({ pkg, keys });
	}
}

if (splits.length === 0) {
	console.log("✓ AI SDK brand packages resolve to a single copy");
	process.exit(0);
}

console.error("✗ Multiple copies of nominally-branded AI SDK packages in pnpm-lock.yaml:\n");
for (const { pkg, keys } of splits) {
	console.error(`  ${pkg}:`);
	for (const key of keys) {
		console.error(`    - ${key}`);
	}
}
console.error(
	"\nTwo physical copies of these packages produce incompatible types (the Schema" +
		"\nbrand is a unique symbol), so the provider bridge fails to compile." +
		"\nFix: update the AI SDK family together and dedupe:" +
		"\n  pnpm update ai @ai-sdk/provider @ai-sdk/provider-utils @ai-sdk/anthropic \\" +
		"\n    @ai-sdk/google @ai-sdk/google-vertex \\" +
		"\n    @ai-sdk/openai @ai-sdk/openai-compatible @ai-sdk/amazon-bedrock \\" +
		"\n    @ai-sdk/deepseek @openrouter/ai-sdk-provider" +
		"\n  pnpm dedupe",
);
process.exit(1);
