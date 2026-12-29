/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * ai-config/node — Filesystem Entry
 *
 * Load, watch, and write ~/.posit/ai/providers.json with cross-process
 * locking, atomic writes, and typed change events. Imports the pure entry
 * for schema/validation; adds Node-specific I/O.
 *
 * Re-exports everything from the pure entry so consumers that need both
 * the types and the I/O can import from a single specifier.
 *
 * ## Public API surface (narrow — deep module principle)
 *
 * ### Read seam
 * - `loadProviderCatalogReport(opts)` — the **canonical deep read seam**.
 *   Folds enablement + connection + model policy + client kind into a
 *   uniform `ResolvedProvider[]` and returns the complete current issue
 *   snapshot. `loadResolvedProviderCatalog(opts)` remains as the historical
 *   bare-catalog compatibility wrapper.
 * - `readUserCustomProviderEntry(providerId, opts)` — strict raw user-layer
 *   read for the custom-provider edit transaction.
 *
 * ### Write seam
 * - `mutateProvidersConfig(mutator)` — cross-process-safe mutation. Invalid
 *   existing or proposed config rejects with the secret-safe
 *   `ProvidersConfigInvalidError` (path, syntax position, or schema issues).
 * - `migrateProvidersSchemaReference()` — one-shot startup migration of the
 *   legacy `$schema` sidecar literal to the hosted schema URL.
 *
 * ### Watch seam
 * - `watchResolvedProviderCatalog(handler, opts)` — the **single watch seam**.
 *   Emits the resolved catalog and complete issue snapshot with typed change
 *   flags (enabled / connection / models / issues).
 * - `watchProviderConfigSources(onChange, opts)` — the same sources as a bare
 *   change signal, for hosts that load and diff catalogs themselves.
 * - `diffProviderCatalogs(previous, current)` — the per-provider classifier
 *   behind those flags, for hosts that diff catalogs they install.
 * - `watchConfigFile(filePath, onChange, logger)` — reports edits to any one
 *   config file even when their `fs.watch` events are lost. Hosts use it for
 *   their own settings files.
 *
 * ### Model resolution
 * - `resolveModels(...)` — stays public because it genuinely needs
 *   runtime-discovered models the catalog cannot hold.
 *
 * ### Paths
 * - `PROVIDERS_CONFIG_PATH`, `AI_CONFIG_DIR` — centralized for one-edit
 *   changes.
 * - `PROVIDERS_SCHEMA_URL` — the hosted schema URL seeded as `$schema` and
 *   written by the startup migration.
 */

// Re-export everything from the pure entry
export * from "../index.js";

// --- Paths -----------------------------------------------------------------
export { AI_CONFIG_DIR, PROVIDERS_CONFIG_PATH, PROVIDERS_SCHEMA_URL } from "./paths.js";

// --- Read seam (canonical report + bare-catalog compatibility wrapper) -----
export {
	explainProviderCatalog,
	loadProviderCatalogReport,
	loadResolvedProviderCatalog,
} from "./load-catalog.js";
export type { ExplainProviderCatalogOptions, LoadedProviderCatalogReport } from "./load-catalog.js";
export {
	NonCustomProviderIdError,
	readUserCustomProviderEntry,
} from "./read-user-custom-provider-entry.js";
export type { ReadUserCustomProviderEntryOptions } from "./read-user-custom-provider-entry.js";
export { readUserCustomProviderEntries } from "./read-user-custom-provider-entries.js";
export type { ReadUserCustomProviderEntriesOptions } from "./read-user-custom-provider-entries.js";

// --- Source-assembly compatibility seam (file + env → sources) -----------
// Canonical host reads use `loadProviderCatalogReport`; `loadConfigSources`
// retains the historical bare-source contract. Raw file/env readers stay
// internal so callers can't recreate source-assembly or fallback policy.
export { loadConfigSources } from "./load-config.js";
export type { LoadConfigSourcesOptions } from "./load-config.js";

// --- Write seam ------------------------------------------------------------
export { migrateProvidersSchemaReference, mutateProvidersConfig } from "./mutate-config.js";
export { ProvidersConfigInvalidError } from "./providers-config-invalid-error.js";

// --- Watch seam (the single, source-aware watch seam) ----------------------
// `diffProviderCatalogs` is the watcher's per-provider classifier, exported so
// hosts that install catalogs themselves share one classification.
export {
	diffProviderCatalogs,
	watchProviderConfigSources,
	watchResolvedProviderCatalog,
} from "./watch-catalog.js";
export { watchConfigFile } from "./watch-file.js";

// --- Types -----------------------------------------------------------------
export type {
	Disposable,
	LoadCatalogOptions,
	LoggerLike,
	MutateConfigOptions,
	ProviderCatalogChange,
	ProviderCatalogEntryDiff,
	WatchCatalogOptions,
} from "./types.js";
