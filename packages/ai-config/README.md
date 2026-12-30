# ai-config

Owns the full lifecycle of `~/.posit/ai/providers.json`: JSONC parsing, schema validation, defaults, the resolution pipeline that turns a raw file into an effective provider catalog, and the filesystem seams that load, watch, and mutate the file safely across processes. The file accepts `//` and `/* ... */` comments plus trailing commas. Reads skip unknown or invalid provider blocks with a warning while preserving valid siblings; mutations remain strict and abort without rewriting an invalid file.

This package is part of the [`ai-lib`](../../README.md) monorepo. It is a dependency-light leaf: it does **not** import `ai-provider-bridge` or `ai-credentials`. Compatibility with the bridge's vocabulary (provider IDs, protocols, client kinds) is enforced at compile time by a [shape guard](../../typechecks), not by an import edge.

## Entrypoints

The package splits pure (browser/test-safe) logic from filesystem I/O:

| Entrypoint                        | What it provides                                                                                                                                                                                                                                                                                                             | Node FS dep? |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `ai-config`                       | Vocabulary (`BUILTIN_PROVIDER_IDS`, `PROTOCOL_VALUES`, `CLIENT_KIND_VALUES`, …), Zod schemas, inferred types, defaults, the `resolveProviderCatalog({ sources })` seam, pure helpers, bare-host base URL correction, the legacy Positron settings map/translator, and the model capability tables + `inferModelCapabilities` | No           |
| `ai-config/jsonc`                 | Pure comment-preserving JSONC editing and JSON serialization normalization                                                                                                                                                                                                                                                   | No           |
| `ai-config/node`                  | The pure entry plus the three filesystem seams and path constants                                                                                                                                                                                                                                                            | Yes          |
| `ai-config/providers.schema.json` | The generated JSON Schema, for editor validation/autocomplete of `providers.json`                                                                                                                                                                                                                                            | No           |

No entry imports `vscode`. Legacy Positron settings reach the loader through the `legacyPositronSettings` option's injected reader and the `legacyPositronEnforcedSettings` boolean (see `LoadCatalogOptions` below).

The three filesystem seams (`ai-config/node`):

- **`loadProviderCatalogReport(opts)`** — canonical read entry point; returns `{ catalog, agentEngines, agentEnginesProvenance, issues }`.
- **`loadResolvedProviderCatalog(opts)`** — compatibility wrapper returning the report's bare catalog.
- **`mutateProvidersConfig(mutator, opts)`** — cross-process-safe read-modify-write.
- **`watchResolvedProviderCatalog(handler, opts)`** — emits typed `ProviderCatalogChange` events (`enabledChanged`, `connectionChanged`, `modelsChanged`, `agentEnginesChanged`, `issuesChanged`).

## API Reference

### JSONC entry (`ai-config/jsonc`)

No filesystem access — safe in browsers, tests, and any JS runtime.

`editJsonc(originalText, intendedValue)` is a validation-policy-free transformer that preserves
comments and formatting outside changed paths. It normalizes the intended value through
`JSON.stringify`/`JSON.parse`, applies maximal changed subtrees sequentially, and rejects writes
that touch duplicate-key paths. `normalizeJsonValue(value)` exposes the same serialization
normalization for domain-specific post-write verification.

### Pure entry (`ai-config`)

No filesystem access — safe in browsers, tests, and any JS runtime.

#### Vocabulary

```ts
import {
  BUILTIN_PROVIDER_IDS, // readonly tuple of built-in provider ids
  PROTOCOL_VALUES, // readonly tuple of wire protocols
  CLIENT_KIND_VALUES, // readonly tuple of client implementation kinds
  RESERVED_PROVIDER_KEYS, // ["default", "custom"]
  isBuiltinProviderId, // (value: string) => value is BuiltinProviderId
} from "ai-config";

import type { BuiltinProviderId, Protocol, ClientKind, ReservedProviderKey } from "ai-config";
```

`isBuiltinProviderId(value)` is a type guard that narrows an arbitrary string to `BuiltinProviderId`. These constants are the shared vocabulary kept in sync with `ai-provider-bridge` by the [shape guard](../../typechecks).

#### Schemas & validation

```ts
import { providersConfigSchema, providersConfigFragmentSchema } from "ai-config";

// Validate a parsed providers.json object:
const config = providersConfigSchema.parse(rawJson);

// The fragment variant relaxes custom-entry `type` to optional:
const fragment = providersConfigFragmentSchema.parse(rawFragment);
```

Both are Zod schemas. `providersConfigSchema` is the source of truth for the on-disk format and for the generated `providers.schema.json`. `providersConfigFragmentSchema` is the relaxed shape every catalog config source carries — it validates partial fragments (e.g. the `POSIT_AI_PROVIDERS_ENFORCED` / `POSIT_AI_PROVIDERS_DEFAULT` env fragments) before merging.

#### Types

| Type                                               | Description                                                                                              |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `ProvidersConfig`                                  | Root config — the complete `providers.json` file.                                                        |
| `ProvidersMap`                                     | The `providers` map inside the config.                                                                   |
| `BuiltinProviderBlock`                             | A built-in provider block (no `type` field).                                                             |
| `CustomProviderEntry`                              | A user-defined provider entry (`type` required).                                                         |
| `DefaultBlock`                                     | The `providers.default` baseline block.                                                                  |
| `ModelsBlock`                                      | Per-provider model-selection block (`discovery`/`allow`/`deny`/`overrides`/`custom`).                    |
| `ModelOverride`                                    | Partial model-metadata patch (for `overrides`).                                                          |
| `CustomModel`                                      | Complete custom-model definition (for the `custom` array).                                               |
| `ProvidersConfigFragment` / `ProvidersMapFragment` | Relaxed fragment variants (the shape every config source carries) where custom-entry `type` is optional. |
| `ResolvedProvider`                                 | A uniform resolved catalog entry (see below).                                                            |
| `ResolvedConnection`                               | Non-secret connection config resolved from a provider block.                                             |
| `ResolvedConnectionProvenance`                     | Semantic origin metadata retained for connection fields whose source affects consumers.                  |
| `ResolvedProviderId`                               | `BuiltinProviderId \| CustomProviderId`.                                                                 |
| `CustomProviderId`                                 | A branded custom id, produced only by `mintCustomProviderId()`.                                          |
| `ModelInfoLike` / `ResolvedModelInfo`              | Input/output shapes for `resolveModels()`.                                                               |

```ts
interface ResolvedProvider {
  readonly id: ResolvedProviderId;
  readonly clientKind: ClientKind; // client implementation to instantiate
  readonly enabled: boolean; // after all precedence layers
  readonly connection: ResolvedConnection;
  readonly connectionProvenance: ResolvedConnectionProvenance;
  readonly models: ModelsBlock | undefined;
}
```

`connectionProvenance` is deliberately narrower than the resolver's internal source stack. It currently records whether `aws.region` is ambient-environment-only or has deliberate configuration evidence; a non-environment source declaring the effective value counts as configuration even when `AWS_REGION` supplies the same string. `ResolvedProvider` deliberately does **not** carry discovered models — those need credentials and a runtime fetcher that `ai-config` cannot hold. Use `resolveModels()` for that step.

#### `mintCustomProviderId(id: string): CustomProviderId`

The one sanctioned producer of the branded `CustomProviderId`. Validates the id against built-in, reserved-key, and unsafe-object-key collisions; **throws** if the id is empty, collides with a built-in id, is a reserved key (`default`, `custom`), or is the unsafe object key `__proto__`.

#### `resolveProviderCatalogReport(opts): ProviderCatalogReport`

The **deep resolver seam** — the one place that owns the entire precedence stack. It takes an ordered list of `ProviderConfigSource`s and returns a fully resolved catalog together with structured issues for any relaxed overlay dropped during merged-result recovery. Hosts only _contribute sources_; precedence knowledge lives here. The reconstructed merged config is sealed by the full runtime schema before catalog construction.

```ts
function resolveProviderCatalogReport(opts: {
  sources: readonly ProviderConfigSource[]; // any order — ranked by `kind`
  envVars?: Record<string, string | undefined>; // non-secret connection source ranked below enforced (default {})
}): {
  catalog: readonly ResolvedProvider[];
  agentEngines: AgentEnginesConfig; // merged by precedence; {} when no layer sets one
  agentEnginesProvenance: ResolvedAgentEnginesProvenance; // which layer decided each `enabled` and ACP agent
  issues: readonly SourcedConfigIssue[];
};
```

`resolveProviderCatalog(opts)` remains the bare-catalog compatibility wrapper and preserves its
existing warning logging. The report seam is silent so an orchestrator can compare complete issue
snapshots before deciding what to render.

A `ProviderConfigSource` declares _what it is_ via `kind`, not _where it sits_. The resolver maps each kind to a fixed rank, highest → lowest: **`enforced` > `legacy-positron-enforced` > connection env > `user` > `legacy-positron` > `default`**. The two `legacy-positron*` kinds are the transitional legacy Positron settings channels, split by whether they must beat or yield to `providers.json`. The `enforced` layer is a **sealed overlay** — no lower source can overwrite an enforced key (a correctness invariant). Connection env vars (from `envVars`) are converted into a resolver-owned source ranked below `enforced` but above `user`, so admin pins always win while env vars still override file-based config. Object fields deep-merge per leaf-key; `allow`/`deny` arrays wholesale-replace. A provider that no config layer enables or disables is enabled by default.

`mergeEnforced` (two-layer) and `mergeConfigFragments` (layered) remain exported as the low-level merge primitives, but consumers should assemble sources and call `resolveProviderCatalog` rather than merging by hand.

#### `resolveModels(modelsBlock, discovered, providerConnection?, context?): ResolvedModelInfo[]`

The one resolver that stays public because it needs runtime-discovered models.

```ts
function resolveModels(
  modelsBlock: ModelsBlock | undefined,
  discovered: readonly ModelInfoLike[],
  providerConnection?: ResolvedConnection,
  context?: ModelResolutionContext, // { providerId?: string }
): ResolvedModelInfo[];
```

Pipeline: start from discovered + custom models → apply `overrides` by id → filter to `allow` (exclusive allowlist, when non-empty) → subtract `deny` (always wins) → resolve each survivor's protocol and base URL. Routing precedence is user-configured (override/custom) → provider config → provider-aware inferred protocol (needs `context.providerId`) → discovered-model inference. Each result gains `resolvedProtocol` and `resolvedBaseUrl`.

Pass `context.providerId` whenever the provider's inferred protocol depends on the effective destination. The built-in `opencode` provider is the case that requires it: the discovery-time protocol stamp knows only the provider's base URL, so a model-level `baseUrl` override that crosses OpenCode products (Go ↔ Zen) can change the documented wire route (e.g. MiniMax is Chat Completions on Zen but Anthropic Messages on Go). Without `{ providerId: "opencode" }`, the stale discovery stamp is trusted and the request goes out over the wrong protocol.

```ts
resolveModels(modelsBlock, discovered, connection, { providerId: "opencode" });
```

Omitting `context` preserves the pre-context behavior of trusting discovered stamps as-is, which is fine for single-endpoint providers.

#### Defaults

```ts
import {
  PROVIDER_CONNECTION_DEFAULTS, // map: provider id -> default connection
  POSIT_AI_DEFAULTS,
  OLLAMA_DEFAULTS,
  LMSTUDIO_DEFAULTS,
  BEDROCK_DEFAULTS,
  GOOGLE_VERTEX_DEFAULTS,
} from "ai-config";
```

Built-in default connection config (base URLs, endpoints) applied as the lowest precedence layer beneath the file and env-var overlays.

#### Model capability inference

```ts
import {
  getAnthropicModelCapabilities,
  getDeepSeekModelCapabilities,
  getGeminiModelCapabilities,
  getGemmaModelCapabilities,
  getModelApisModelCapabilities,
  getOpenAIModelCapabilities,
  openaiMaxInputTokens,
  getPositAiModelCapabilities,
  inferModelCapabilities,
} from "ai-config";

import type { InferredModelCapabilities } from "ai-config";
```

The per-provider `get*ModelCapabilities(modelId)` helpers are pure, regex-driven lookups that map a provider-specific model id to a `Partial<InferredModelCapabilities>` (or `undefined`/a default object when the id doesn't match that provider's family). `openaiMaxInputTokens(caps)` derives the OpenAI input-token ceiling from a capability object's context window and output-token reservation.

`inferModelCapabilities(providerId, modelId)` is the single entry point that ties the tables together: it merges a conservative generic baseline (128k context, tools on, no images, no web search) under whichever provider-family table applies, with the table's values winning per field. It also derives `supportsImages` from a table's `supportedInputMediaTypes` when the table sets media types but leaves the flag itself unset, and resolves `protocol` for `snowflake-cortex` ids (Claude ids → `"anthropic-messages"`, everything else → `"openai-chat"` after stripping a leading `openai-` prefix). The result is shaped to spread straight into a `models.custom` entry, so it omits `requiresChatTemplateKwargs` (a runtime-only flag the strict custom-model schema rejects). It's the intended delegation target for any consumer that needs model capabilities without the bridge's dependency tree.

`ai-provider-bridge` re-exports the per-provider `get*ModelCapabilities` helpers and `openaiMaxInputTokens` from its own root for existing consumers, but not `inferModelCapabilities` — import that from `ai-config` directly.

---

### Node entry (`ai-config/node`)

Re-exports everything above, and adds the filesystem seams. Requires Node.

#### Paths

```ts
import { AI_CONFIG_DIR, PROVIDERS_CONFIG_PATH } from "ai-config/node";
// ~/.posit/ai  and  ~/.posit/ai/providers.json
```

#### `loadProviderCatalogReport(opts): Promise<LoadedProviderCatalogReport>`

The canonical read seam. Assembles source-read reports (each shaped as `{ source?, issues }`), delegates precedence to `resolveProviderCatalogReport`, and returns its result: the catalog, the resolved `agentEngines` with their provenance, and one complete issue snapshot. Source readers never log; this one-shot orchestrator renders the completed report once. The JSONC user-file reader salvages valid siblings at whole-provider-block granularity. Admin env fragments (parsed as strict JSON) are salvaged too: unrecognized keys are removed and invalid blocks dropped, each with a warning; only an unusable payload is ignored whole. Legacy Positron readers reconstruct their current issues on every read, so a fixed-then-rebroken setting can recur correctly.

```ts
const { catalog, agentEngines, agentEnginesProvenance, issues } = await loadProviderCatalogReport({
  envVars: process.env,
});
```

`loadResolvedProviderCatalog(opts)` remains a compatibility wrapper returning `.catalog`.

`LoadCatalogOptions`:

| Field                             | Description                                                                                                                                                                                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `configPath?`                     | Override the file path (testing).                                                                                                                                                                                                                                                            |
| `enforcedEnvVar?`                 | Override the enforced env-var name (defaults to `POSIT_AI_PROVIDERS_ENFORCED`; testing).                                                                                                                                                                                                     |
| `defaultEnvVar?`                  | Override the defaults env-var name (defaults to `POSIT_AI_PROVIDERS_DEFAULT`; testing).                                                                                                                                                                                                      |
| `envVars`                         | Required environment for non-secret connection fields (ranked below `enforced`) and enforced/default fragments. Hosts that delete fragment variables from `process.env` must pass an environment that retains their values. There is no ambient fallback. Pass `process.env` for live reads. |
| `legacyPositronSettings?`         | A `LegacySettingsReader` (`get`/`watch`) over the legacy Positron settings. Its presence enables the `legacy-positron` layer (user-set channel) in both the load and watch paths.                                                                                                            |
| `legacyPositronEnforcedSettings?` | `true` enables the `legacy-positron-enforced` layer (the `POSITRON_ENFORCED_SETTINGS` admin channel) in both the load and watch paths. Independent of `legacyPositronSettings`.                                                                                                              |
| `hostDefaults?`                   | Config the host supplies beneath the user's file, ranked `default` after the `POSIT_AI_PROVIDERS_DEFAULT` fragment. For host-specific values such as an OAuth client id.                                                                                                                     |
| `transformSource?`                | Transform applied to every loaded source before resolution, for "what-if" queries. Load path only; the watcher ignores it.                                                                                                                                                                   |
| `logger?`                         | `LoggerLike` for diagnostics/validation warnings.                                                                                                                                                                                                                                            |

#### `mutateProvidersConfig(mutator, opts?): Promise<boolean>`

Cross-process-safe read-modify-write. Unlike tolerant reads, mutation parses the entire file strictly: unknown or invalid keys abort with the offending path named, and the original bytes remain untouched. The `mutator` receives the current validated config and returns the new one. Existing comments and formatting outside changed paths are preserved. A same-object or value-identical result performs no write, avoiding spurious watch events. Resolves `true` when it wrote new content and `false` when nothing changed. A mutation that touches an ambiguously duplicated JSON key is rejected without a whole-file fallback. The seam owns locking, serialization, race-safe creation, atomic writes, and seed metadata.

```ts
await mutateProvidersConfig((current) => ({
  ...current,
  providers: {
    ...current.providers,
    anthropic: { ...current.providers?.anthropic, enabled: true },
  },
}));
```

`MutateConfigOptions`: `configPath?`, `logger?`.

#### `watchResolvedProviderCatalog(handler, opts): WatchCatalogHandle`

The catalog watch seam. Debounced (~300ms) file watch (`fs.watch` plus a metadata poll that catches edits whose events are lost) that reloads and compares the catalog, the resolved `agentEngines` and their provenance, and the complete issue snapshot. Issue comparison is order-insensitive and structural. The watcher emits issue-only add and clear transitions, and logs only newly added/changed issues; a persistent identical issue is quiet until it clears and recurs. The initial load doesn't emit. Returns a handle: `ready` resolves with the initial catalog, which change events are relative to, so use it instead of loading separately. It resolves `undefined` if the load fails or the watcher is disposed first. `.dispose()` stops watching.

The initial issues and `agentEngines` aren't reported anywhere, so this suits hosts that only need those as they change. A host that needs their initial values should load and diff for itself, signalled by `watchProviderConfigSources()`.

```ts
const sub = watchResolvedProviderCatalog(
  (change) => {
    if (change.enabledChanged) reregisterProviders(change.catalog);
    if (change.connectionChanged) invalidateModelCaches(change.catalog);
    if (change.modelsChanged) refreshModelLists(change.catalog);
    if (change.agentEnginesChanged) updateAgentEngines(change.agentEngines);
    if (change.issuesChanged) replaceConfigIssues(change.issues);
  },
  { envVars: process.env },
);
const initialCatalog = await sub.ready;
if (initialCatalog) reregisterProviders(initialCatalog);
// later:
sub.dispose();
```

`WatchCatalogOptions` extends `LoadCatalogOptions`. The `ProviderCatalogChange` event carries the full new `catalog`, `agentEngines`, `agentEnginesProvenance`, complete `issues`, and five flags: `enabledChanged`, `connectionChanged`, `modelsChanged`, `agentEnginesChanged`, and `issuesChanged`.

#### `watchProviderConfigSources(onChange, opts): Disposable`

The same sources as a bare change signal. For hosts that load, diff and install catalogs themselves: subscribe, load once, then load again on each call.

#### `watchConfigFile(filePath, onChange, logger): Disposable`

The file watch behind both, for a host's own settings files. The file and its directory needn't exist yet. Read the file after calling it, so no edit falls between the two.

#### `diffProviderCatalogs(previous, current): readonly ProviderCatalogEntryDiff[]`

The per-provider classifier behind the watcher's category flags. Returns one entry per changed provider (`change: "added" | "removed" | "updated"` plus `enabled`/`connection`/`models` flags; additions and removals set every flag) and omits unchanged providers. Hosts that install catalogs themselves use it so classification has one source of truth.

#### Node-only types

`LoadCatalogOptions`, `MutateConfigOptions`, `WatchCatalogOptions`, `ProviderCatalogChange`, `ProviderCatalogEntryDiff`, `Disposable`, `LoggerLike`.

## `providers.json` shape

`providers.json` is JSONC: line comments, block comments, and trailing commas are supported. A
healthy file takes the strict fast path. If schema validation fails, tolerant reads drop an
unknown/invalid root key, built-in block, or custom-provider entry as one unit and preserve valid
siblings; unsupported versions and non-object roots/providers still degrade to `{}`. VS
Code still associates the `.json` extension with strict JSON by default, so it may show comments
as errors unless you map the file to JSONC, for example with
`"files.associations": { "**/.posit/ai/providers.json": "jsonc" }`. The `$schema` hint provides
validation and autocomplete whether the editor language mode is JSON or JSONC.

```jsonc
{
  "$schema": "https://assistant.posit.co/schemas/providers.schema.json",
  "version": 1,
  "providers": {
    // built-in providers (one key per BUILTIN_PROVIDER_ID; no `type` field)
    "anthropic": {
      "enabled": true,
      "baseUrl": "https://api.anthropic.com/v1",
      "customHeaders": { "x-example": "value" },
      "models": {
        "discovery": "auto", // "auto" | "off"
        "allow": ["claude-..."], // exclusive allowlist
        "deny": [], // always wins over allow
        "overrides": { "claude-...": { "maxOutputTokens": 8192 } },
        "custom": [
          /* full CustomModel definitions discovery doesn't return */
        ],
      },
    },
    // reserved keys
    "default": { "enabled": false }, // baseline enablement
    "custom": {
      // user-defined providers (require `type`)
      "my-gateway": { "type": "openai-compatible", "baseUrl": "https://...", "enabled": true },
      // native-protocol custom entries are also supported and require API keys
      "anthropic-proxy": { "type": "anthropic", "baseUrl": "https://proxy.example.com/v1" },
    },
  },
}
```

Supported custom types are `openai-compatible`, `anthropic`, `openai`,
`gemini`, `aws`, `snowflake`, `google-vertex`, `ollama`, `lmstudio`,
`deepseek`, `openrouter`, `ms-foundry`, `litellm`, and `portkey`. The
product-bound `positai`, `copilot`, and `databricks` kinds are intentionally not
custom types. `normalizeOpenRouterBaseUrl()` accepts either a host or an
`/api/v1` root and returns the canonical API base; its default is
`https://openrouter.ai/api/v1`.

## Resolution pipeline

Config flows through **assemble sources → resolve → watch**:

1. **Assemble sources**: the node seam reads a report from each user/env/legacy layer. The user file is salvaged block-by-block; admin fragments are salvaged tolerantly (unknown keys removed, invalid blocks dropped, warnings only); an unusable payload is ignored whole.
2. **Resolve** (`resolveProviderCatalogReport`): rank the sources by kind (`enforced` > `legacy-positron-enforced` > connection env > `user` > `legacy-positron` > `default`), fold them low → high, runtime-validate the result, and return the catalog plus any overlay-drop issues.
3. **Watch** (`watchResolvedProviderCatalog`): debounced (~300ms) watch over every source that re-resolves and structurally diffs the catalog, `agentEngines` and issue snapshots.

The file read path parses JSONC and degrades gracefully: syntax failures become issues and `{}`;
schema failures salvage valid siblings. Serialized environment fragments remain strict JSON.

## File I/O guarantees

`mutateProvidersConfig` owns cross-process write safety so callers just supply a mutator: a `proper-lockfile` lock (with retries and stale detection), an in-process serialization queue per path, race-safe first creation (exclusive `wx` flag), atomic write (temp file + rename), and seed-metadata injection (`$schema`, `version`) on first creation. `$schema` is seeded with the hosted `providers.schema.json` at `assistant.posit.co/schemas/providers.schema.json`, and a locked migration rewrites any file whose `$schema` still exactly matches the pre-hosting seed literal (`./providers.schema.json`) forward to the hosted URL, leaving a missing or otherwise custom `$schema` untouched. Existing files are updated with the pure `editJsonc(originalText, intendedValue)` transformer, which round-trip-normalizes intended values with `JSON.stringify` semantics, applies sequential path edits, and preserves unrelated source text. First creation remains a whole-file serialization because no user-authored text exists yet. It never treats unreadable, syntax-invalid, unknown-key, schema-invalid, or ambiguously duplicated touched content as empty: any such failure names the offending path, aborts the mutation, and leaves the file byte-for-byte unchanged. Value-identical mutations also leave the file untouched.

## Development

Requires Node 24 and pnpm. Run from the package directory or use `pnpm --filter <name> run <script>` from the repo root.

```bash
pnpm install
pnpm run build           # tsc -b (prebuild regenerates providers.schema.json from the Zod schemas)
pnpm run generate-schema # regenerate providers.schema.json on demand
pnpm run check-types     # tsc --noEmit
pnpm run test            # vitest
pnpm run test:watch      # vitest watch mode
pnpm run clean           # remove dist/ and build artifacts
```

## Documentation

See [`memory-bank/aiConfig.md`](../../memory-bank/aiConfig.md) for the full architecture, and the main monorepo's `memory-bank/providerConfigFile.md` for the consumer-facing narrative of how this config drives provider enablement in Posit Assistant.
