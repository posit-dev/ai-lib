/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Types specific to the node (filesystem) entry of ai-config.
 */

import type { SourcedConfigIssue } from "../config-issue.js";
import type { Disposable as ConfigDisposable } from "../config-source.js";
import type { LegacySettingsReader } from "../legacy-positron-settings/translate.js";
import type { ProviderConfigSource } from "../resolve-catalog.js";
import type {
	AgentEnginesConfig,
	LoggerLike,
	ProvidersConfigFragment,
	ResolvedAgentEnginesProvenance,
	ResolvedProvider,
	ResolvedProviderId,
} from "../types.js";

// Re-export the pure logger type so node consumers can import it from here.
export type { LoggerLike } from "../types.js";

// Re-export so existing `ai-config/node` consumers keep importing it from here.
export type { Disposable } from "../config-source.js";

// ---------------------------------------------------------------------------
// Load options
// ---------------------------------------------------------------------------

/**
 * Options for `loadResolvedProviderCatalog()`.
 */
export interface LoadCatalogOptions {
	/**
	 * Override the config file path (defaults to ~/.posit/ai/providers.json).
	 * Useful for testing.
	 */
	readonly configPath?: string;

	/**
	 * Override the enforced env-var name (defaults to POSIT_AI_PROVIDERS_ENFORCED).
	 * Useful for testing.
	 */
	readonly enforcedEnvVar?: string;

	/**
	 * Override the default env-var name (defaults to POSIT_AI_PROVIDERS_DEFAULT).
	 * Useful for testing.
	 */
	readonly defaultEnvVar?: string;

	/** Optional logger for diagnostics and validation warnings. */
	readonly logger?: LoggerLike;

	/**
	 * Environment the loader reads. It supplies:
	 *
	 * - The admin tiers: `POSIT_AI_PROVIDERS_ENFORCED` and
	 *   `POSIT_AI_PROVIDERS_DEFAULT` (renamed by `enforcedEnvVar` and
	 *   `defaultEnvVar`), and `POSITRON_ENFORCED_SETTINGS` when
	 *   `legacyPositronEnforcedSettings` is set.
	 * - Non-secret connection fields such as `ANTHROPIC_BASE_URL` or
	 *   `AWS_REGION`. They rank below `enforced` and above `user`,
	 *   `legacy-positron` and `default`.
	 *
	 * There is no `process.env` fallback. Hosts that delete their control
	 * variables from `process.env` at startup must pass the snapshot they took
	 * beforehand. A fallback would read the scrubbed environment and drop the
	 * admin tiers without any error. Hosts that don't scrub pass `process.env`.
	 */
	readonly envVars: Record<string, string | undefined>;

	/**
	 * PROVIDER-SETTINGS-MIGRATION(legacy-positron): opt in to the user-set
	 * legacy Positron settings channel. Delete when the migration window
	 * closes.
	 *
	 * Presence enables the `legacy-positron` layer only: user-set legacy
	 * settings via this reader, below `user`, above `default`. The
	 * admin-enforced channel is a separate opt-in — see
	 * {@link legacyPositronEnforcedSettings}.
	 *
	 * The layer folds into BOTH the load and watch paths internally — the
	 * watch's initial rebuild does not emit, so a load-path miss would drop
	 * legacy settings until the first change.
	 */
	readonly legacyPositronSettings?: LegacySettingsReader;

	/**
	 * PROVIDER-SETTINGS-MIGRATION(legacy-positron): opt in to the legacy
	 * Workbench admin-enforcement channel. Delete when the migration window
	 * closes.
	 *
	 * `true` enables the `legacy-positron-enforced` layer:
	 * `POSITRON_ENFORCED_SETTINGS`, read from the loader's `envVars` and ranked
	 * above `user` and below `enforced`. Unset or `false`
	 * disables it.
	 *
	 * Independent of {@link legacyPositronSettings} so hosts on Positron
	 * versions that migrate settings into providers.json (>= 2026.08) can keep
	 * admin enforcement without the user-settings fallback: with the fallback,
	 * clearing a migrated providers.json value would silently resurrect the
	 * stale legacy setting the migration copied it from.
	 */
	readonly legacyPositronEnforcedSettings?: boolean;

	/**
	 * Optional transform applied to every loaded source (file, env fragments,
	 * legacy) before resolution. Supports counterfactual ("what-if") queries —
	 * e.g. a clear-confirmation flow re-resolving the catalog without the
	 * user-layer leaves a disconnect would remove — while reusing the exact
	 * source options (paths, env vars, legacy channels) of the live load.
	 * Load-path only; watch paths never apply it.
	 */
	readonly transformSource?: (source: ProviderConfigSource) => ProviderConfigSource;

	/**
	 * Config the host supplies beneath the user's file: ranked `default`, after
	 * the POSIT_AI_PROVIDERS_DEFAULT fragment. For host-specific values such as
	 * the OAuth client id a host is registered under.
	 */
	readonly hostDefaults?: ProvidersConfigFragment;
}

/**
 * Options for `mutateProvidersConfig()`.
 */
export interface MutateConfigOptions {
	/**
	 * Override the config file path (defaults to ~/.posit/ai/providers.json).
	 */
	readonly configPath?: string;

	/** Optional logger for diagnostics. */
	readonly logger?: LoggerLike;
}

/**
 * Options for `watchResolvedProviderCatalog()`.
 *
 * Inherits the legacy opt-ins (`legacyPositronSettings`,
 * `legacyPositronEnforcedSettings`) from {@link LoadCatalogOptions} so the
 * same legacy layers are folded into both the load and watch paths.
 */
export type WatchCatalogOptions = LoadCatalogOptions;

/**
 * Handle returned by `watchResolvedProviderCatalog()`.
 *
 * Use `ready` for the initial catalog rather than loading it separately: change
 * events are relative to it, so a catalog from another load could stay stale.
 *
 * It covers the providers only. Initial issues and `agentEngines` are never
 * reported, so a host that needs them must load and diff for itself, with
 * `watchProviderConfigSources()` as its signal.
 */
export interface WatchCatalogHandle extends ConfigDisposable {
	/**
	 * Resolves with the initial catalog, or undefined if it failed to load or the
	 * watcher was disposed first. Never rejects.
	 */
	readonly ready: Promise<readonly ResolvedProvider[] | undefined>;
}

// ---------------------------------------------------------------------------
// Watch events
// ---------------------------------------------------------------------------

/**
 * Typed change categories emitted by `watchResolvedProviderCatalog`.
 *
 * Consumers can check these flags to decide which subsystems need updating
 * (e.g. `enabledChanged` → re-register providers, `connectionChanged` →
 * invalidate model caches, `modelsChanged` → refresh model lists,
 * `issuesChanged` → replace displayed configuration diagnostics). Each
 * event also carries the complete current catalog and issue snapshots.
 */
export interface ProviderCatalogChange {
	/** The full new catalog. */
	readonly catalog: readonly ResolvedProvider[];

	/** The complete current issue snapshot, including an empty recovery. */
	readonly issues: readonly SourcedConfigIssue[];

	/** The current resolved `agentEngines` block. */
	readonly agentEngines: AgentEnginesConfig;

	/** Which layer currently decides the master switch and each engine's `enabled`. */
	readonly agentEnginesProvenance: ResolvedAgentEnginesProvenance;

	/** Whether the resolved `agentEngines` block or its provenance changed. */
	readonly agentEnginesChanged: boolean;

	/** Whether any provider's `enabled` state changed. */
	readonly enabledChanged: boolean;

	/** Whether any provider's connection config changed. */
	readonly connectionChanged: boolean;

	/** Whether any provider's model policy/custom declarations changed. */
	readonly modelsChanged: boolean;

	/** Whether the issue snapshot changed structurally. */
	readonly issuesChanged: boolean;
}

/**
 * How one provider differs between two catalogs, as classified by
 * `diffProviderCatalogs`. The aggregate flags on {@link ProviderCatalogChange}
 * are the OR of these per-provider flags.
 */
export interface ProviderCatalogEntryDiff {
	readonly id: ResolvedProviderId;
	/** `added`/`removed` entries have every category flag set. */
	readonly change: "added" | "removed" | "updated";
	/** The provider's `enabled` state changed. */
	readonly enabled: boolean;
	/** Client kind, connection, provenance, auth policy, or product changed. */
	readonly connection: boolean;
	/** Model policy or custom declarations changed. */
	readonly models: boolean;
}
