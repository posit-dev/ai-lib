/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Watch the provider config sources and emit typed change events.
 *
 * This is the **single, source-aware watch seam**. `watchProviderConfigSources`
 * only signals; `watchResolvedProviderCatalog` also resolves and diffs. It watches the built-in
 * sources (the `providers.json` file + the enforced/default env fragments)
 * and the legacy Positron settings layers the loader opted into (the
 * `legacyPositronSettings` reader and/or the `legacyPositronEnforcedSettings`
 * flag). Any source change — file edit, legacy settings change, etc. —
 * triggers a debounced rebuild of the whole catalog and complete issue
 * snapshot. Consumers receive the snapshots (catalog, `agentEngines` and its
 * enablement provenance, issues) and typed change categories
 * (`enabled`/`connection`/`models`/`issues`/`agentEngines`) on each emitted
 * event.
 */

import { formatConfigIssue } from "../config-issue.js";
import type { SourcedConfigIssue } from "../config-issue.js";
import { createHostDefaultsSourceProviders } from "../config-source.js";
import type {
	ProviderConfigSourceProvider,
	ProviderConfigSourceReadReport,
} from "../config-source.js";
import { createLegacyPositronSourceProviders } from "../legacy-positron-settings/sources.js";
import { resolveProviderCatalogReport } from "../resolve-catalog.js";
import type {
	AgentEnginesConfig,
	LoggerLike,
	ResolvedAgentEnginesProvenance,
	ResolvedProvider,
} from "../types.js";
import { readEnvFragment, readFileConfig } from "./load-config.js";
import { DEFAULT_ENV_VAR, ENFORCED_ENV_VAR, PROVIDERS_CONFIG_PATH } from "./paths.js";
import type {
	Disposable,
	ProviderCatalogChange,
	ProviderCatalogEntryDiff,
	WatchCatalogHandle,
	WatchCatalogOptions,
} from "./types.js";
import { watchConfigFile } from "./watch-file.js";

/**
 * Call `onChange` when any provider config source may have changed, without
 * reading the sources or saying what changed. For hosts that install catalogs
 * they load themselves: subscribe, then load, then load again on each call.
 * Comparing with the installed catalog is the host's job, because a second
 * snapshot here could disagree with it and hide a change.
 *
 * The file is watched with {@link watchConfigFile}. Env sources are static.
 */
export function watchProviderConfigSources(
	onChange: () => void,
	opts: WatchCatalogOptions,
): Disposable {
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	const debounced = () => {
		clearTimeout(debounceTimer);
		debounceTimer = setTimeout(onChange, 300);
	};

	// The file's watcher debounces its own events.
	const subscriptions = [
		watchConfigFile(opts.configPath ?? PROVIDERS_CONFIG_PATH, onChange, opts.logger),
	];
	// PROVIDER-SETTINGS-MIGRATION(legacy-positron)
	for (const provider of createLegacyPositronSourceProviders(opts, opts.envVars)) {
		if (provider.watch) subscriptions.push(provider.watch(debounced));
	}

	return {
		dispose: () => {
			for (const subscription of subscriptions) subscription.dispose();
			clearTimeout(debounceTimer);
		},
	};
}

/**
 * Watch the provider config sources for changes and emit typed
 * `ProviderCatalogChange` events.
 *
 * @param handler - Called with the change event whenever any source changes.
 * @param opts - Required environment, optional path overrides and legacy opt-ins
 *   (`legacyPositronSettings` reader, `legacyPositronEnforcedSettings` flag).
 * @returns Watch handle whose `ready` resolves with the initial catalog, which
 * the first change event is relative to.
 */
export function watchResolvedProviderCatalog(
	handler: (change: ProviderCatalogChange) => void,
	opts: WatchCatalogOptions,
): WatchCatalogHandle {
	const configPath = opts.configPath ?? PROVIDERS_CONFIG_PATH;
	const env = opts.envVars;
	const logger = opts.logger;

	// Assemble the sources: file + env fragments (static) + the legacy Positron
	// layers the loader opted into.
	const sourceProviders: ProviderConfigSourceProvider[] = [
		{ read: () => readFileConfig(configPath) },
		createEnvSourceProvider("enforced", opts.enforcedEnvVar ?? ENFORCED_ENV_VAR, env),
		createEnvSourceProvider("default", opts.defaultEnvVar ?? DEFAULT_ENV_VAR, env),
		// PROVIDER-SETTINGS-MIGRATION(legacy-positron)
		...createLegacyPositronSourceProviders(opts, env),
		...createHostDefaultsSourceProviders(opts.hostDefaults),
	];

	let disposed = false;
	let previous: CatalogSnapshot | undefined;

	// ----- Load and diff -----

	async function rebuild(): Promise<void> {
		if (disposed) return;
		try {
			const reports = await Promise.all(sourceProviders.map((provider) => provider.read()));
			const sources = reports.flatMap((report) => (report.source ? [report.source] : []));

			const resolver = resolveProviderCatalogReport({
				sources,
				// The pure resolver cannot read Node globals.
				envVars: env,
			});
			const current: CatalogSnapshot = {
				catalog: resolver.catalog,
				agentEngines: resolver.agentEngines,
				agentEnginesProvenance: resolver.agentEnginesProvenance,
				issues: [...reports.flatMap((report) => report.issues), ...resolver.issues],
			};

			for (const issue of addedIssues(previous?.issues, current.issues)) {
				logger?.warn(formatConfigIssue(issue));
			}

			const change = diffSnapshots(previous, current);
			previous = current;

			// Only fire on actual changes (skip initial load).
			if (change) {
				handler(change);
			}
		} catch (error) {
			logger?.warn(
				`[ai-config] Failed to reload provider catalog: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// One rebuild at a time, so a slow read can't replace a newer snapshot.
	let rebuilds: Promise<void> = Promise.resolve();
	const queueRebuild = (): Promise<void> => {
		rebuilds = rebuilds.then(rebuild);
		return rebuilds;
	};

	// Subscribe before the initial load, so no edit falls between the two.
	const subscription = watchProviderConfigSources(() => void queueRebuild(), opts);
	const ready = queueRebuild().then(() => previous?.catalog);

	return {
		ready,
		dispose: () => {
			disposed = true;
			subscription.dispose();
		},
	};
}

// ---------------------------------------------------------------------------
// Built-in source providers
// ---------------------------------------------------------------------------

/**
 * An env fragment (`enforced` or `default`) as a static source. Env vars do
 * not change within a process, so there is no `watch()` — the value is read
 * fresh on each rebuild triggered by another source.
 */
function createEnvSourceProvider(
	kind: "enforced" | "default",
	envVarName: string,
	env: Record<string, string | undefined>,
): ProviderConfigSourceProvider {
	return {
		read(): ProviderConfigSourceReadReport {
			return readEnvFragment(kind, envVarName, env);
		},
	};
}

// ---------------------------------------------------------------------------
// Diffing
// ---------------------------------------------------------------------------

/**
 * Compact comparison record for a single provider entry.
 * Grouping the four fields into one record lets us diff additions, removals,
 * and per-field changes in a single pass with no special-case branches.
 */
interface ProviderSignature {
	enabled: boolean;
	clientKind: string;
	connection: string; // JSON-serialized for comparison
	connectionProvenance: string; // JSON-serialized for comparison
	authPolicy: string; // JSON-serialized for comparison
	opencodeProduct: string; // JSON-serialized for comparison
	models: string; // JSON-serialized for comparison
}

function toSignature(p: ResolvedProvider): ProviderSignature {
	return {
		enabled: p.enabled,
		clientKind: p.clientKind,
		connection: JSON.stringify(p.connection),
		connectionProvenance: JSON.stringify(p.connectionProvenance),
		authPolicy: JSON.stringify(p.authPolicy),
		// The effective-product projection is value-bearing: a product-only
		// edit beneath a fixed baseUrl changes no connection field, so without
		// it live hosts would show a stale selector until restart.
		opencodeProduct: JSON.stringify(p.opencodeProduct),
		models: JSON.stringify(p.models),
	};
}

/**
 * Classify, per provider ID, how `current` differs from `previous`.
 *
 * This is the single source of truth for catalog change classification: the
 * watcher's aggregate flags are derived from it, and hosts that install
 * catalogs themselves use it to scope their own effects. Unchanged providers
 * are omitted, so an empty result means the catalogs are equivalent.
 *
 * An added or removed provider is reported with every category set. An
 * auth-policy-only change (e.g. toggling a custom entry's `apiKeyOptional`)
 * is activation-relevant — credentials must be re-synthesized — so it lands
 * in the connection category, as do client-kind, provenance, and
 * effective-product changes.
 *
 * Result order is stable: providers in `previous` order, then providers only
 * in `current`.
 */
export function diffProviderCatalogs(
	previous: readonly ResolvedProvider[],
	current: readonly ResolvedProvider[],
): readonly ProviderCatalogEntryDiff[] {
	const prevById = new Map(previous.map((p) => [p.id, toSignature(p)]));
	const currById = new Map(current.map((p) => [p.id, toSignature(p)]));
	const allIds = new Set([...prevById.keys(), ...currById.keys()]);
	const diffs: ProviderCatalogEntryDiff[] = [];

	for (const id of allIds) {
		const prev = prevById.get(id);
		const curr = currById.get(id);

		if (!prev || !curr) {
			diffs.push({
				id,
				change: prev ? "removed" : "added",
				enabled: true,
				connection: true,
				models: true,
			});
			continue;
		}

		const enabled = prev.enabled !== curr.enabled;
		const connection =
			prev.clientKind !== curr.clientKind ||
			prev.connection !== curr.connection ||
			prev.connectionProvenance !== curr.connectionProvenance ||
			prev.authPolicy !== curr.authPolicy ||
			prev.opencodeProduct !== curr.opencodeProduct;
		const models = prev.models !== curr.models;
		if (enabled || connection || models) {
			diffs.push({ id, change: "updated", enabled, connection, models });
		}
	}

	return diffs;
}

/** One rebuild's resolved state, diffed against the previous rebuild's. */
interface CatalogSnapshot {
	readonly catalog: readonly ResolvedProvider[];
	readonly agentEngines: AgentEnginesConfig;
	readonly agentEnginesProvenance: ResolvedAgentEnginesProvenance;
	readonly issues: readonly SourcedConfigIssue[];
}

/**
 * Diff two snapshots and return change flags. Returns `undefined` if the
 * previous snapshot is unknown (initial load — no diff possible) or nothing
 * changed.
 */
function diffSnapshots(
	previous: CatalogSnapshot | undefined,
	current: CatalogSnapshot,
): ProviderCatalogChange | undefined {
	if (!previous) {
		// Initial load — no previous to diff against
		return undefined;
	}

	const diffs = diffProviderCatalogs(previous.catalog, current.catalog);
	const issuesChanged = !issueSetsEqual(previous.issues, current.issues);
	// Same sources yield the same key order, so serialized equality is exact.
	// A provenance-only change counts, as per-provider provenance does above.
	const agentEnginesChanged =
		JSON.stringify(previous.agentEngines) !== JSON.stringify(current.agentEngines) ||
		JSON.stringify(previous.agentEnginesProvenance) !==
			JSON.stringify(current.agentEnginesProvenance);

	// If nothing changed, don't fire
	if (diffs.length === 0 && !issuesChanged && !agentEnginesChanged) {
		return undefined;
	}

	return {
		catalog: current.catalog,
		issues: current.issues,
		agentEngines: current.agentEngines,
		agentEnginesProvenance: current.agentEnginesProvenance,
		agentEnginesChanged,
		enabledChanged: diffs.some((d) => d.enabled),
		connectionChanged: diffs.some((d) => d.connection),
		modelsChanged: diffs.some((d) => d.models),
		issuesChanged,
	};
}

function issueKey(issue: SourcedConfigIssue): string {
	return JSON.stringify({
		source: issue.source,
		path: issue.path,
		severity: issue.severity,
		message: issue.message,
	});
}

function issueSetsEqual(
	left: readonly SourcedConfigIssue[],
	right: readonly SourcedConfigIssue[],
): boolean {
	if (left.length !== right.length) return false;
	const leftKeys = left.map(issueKey).sort();
	const rightKeys = right.map(issueKey).sort();
	return leftKeys.every((key, index) => key === rightKeys[index]);
}

function addedIssues(
	previous: readonly SourcedConfigIssue[] | undefined,
	current: readonly SourcedConfigIssue[],
): readonly SourcedConfigIssue[] {
	const previousKeys = new Set((previous ?? []).map(issueKey));
	return current.filter((issue) => !previousKeys.has(issueKey(issue)));
}
