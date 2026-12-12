---
title: ai-config Architecture
description: Architecture of ai-config -- the providers.json schema, the load -> enforce -> build -> watch resolution pipeline, and the file I/O seams.
package: ai-config
---

# ai-config Architecture

## Overview

`ai-config` owns the full lifecycle of `~/.posit/ai/providers.json`: its JSONC
parsing, schema validation, defaults, the resolution pipeline that turns a raw file into
an effective provider catalog, and the filesystem seams that load, watch, and
mutate the file safely across processes.

It is a dependency-light leaf: it does **not** import `ai-provider-bridge`,
`ai-credentials`, or `vscode`. Compatibility with the bridge's vocabulary is
enforced at compile time by a shape guard (see [Shape Guard](#shape-guard)),
not by an import edge.

The richer consumer-facing narrative of how this config drives provider
enablement in Posit Assistant lives in the main monorepo's
`memory-bank/providerConfigFile.md`. This document covers the package itself.

## Entrypoints

The package has three code entrypoints, splitting pure (browser/test-safe) logic,
JSONC transformation, and filesystem I/O:

| Entrypoint                        | What it exports                                                                                                                                                                                                                                      | External deps?         |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `ai-config`                       | Vocabulary, schemas/types/defaults, `salvageProvidersConfig`, structured config issues, the pure report resolver (`resolveProviderCatalogReport` plus compatibility wrapper), resolution helpers, legacy translation, and model capability inference | `zod`                  |
| `ai-config/jsonc`                 | Pure validation-free JSONC diff-to-edits transformation and JSON serialization normalization                                                                                                                                                         | `jsonc-parser`         |
| `ai-config/node`                  | Re-exports the pure entry plus `loadProviderCatalogReport` / `loadResolvedProviderCatalog`, the strict raw user custom-entry reader, strict mutation, issue-aware watching, and path constants                                                       | Node FS + package deps |
| `ai-config/providers.schema.json` | The generated JSON Schema, exported so editors can validate/autocomplete `providers.json`                                                                                                                                                            | No                     |

Legacy Positron settings reach the loader through two independent options —
`legacyPositronSettings` (a two-method injected reader for the user-set
channel) and `legacyPositronEnforcedSettings` (a boolean for the
`POSITRON_ENFORCED_SETTINGS` admin channel) — so no entry imports `vscode` and
the map/translator live inside ai-config (see [Legacy Positron settings](#legacy-positron-settings-provider-settings-migration)).

### Pure entry (`ai-config`)

- **Vocabulary** (`src/vocabulary.ts`): `BUILTIN_PROVIDER_IDS`, `CLIENT_KIND_VALUES`, `PROTOCOL_VALUES`, `RESERVED_PROVIDER_KEYS`, `isBuiltinProviderId()`, and the `BuiltinProviderId` / `ClientKind` / `Protocol` / `ReservedProviderKey` types.
- **Schemas** (`src/schema.ts`): `providersConfigSchema` (full, strict) and `providersConfigFragmentSchema` (relaxed — custom-entry `type` optional; the fragment shape every catalog config source carries).
- **Types** (`src/types.ts`): types inferred from the Zod schemas (`ProvidersConfig`, `ProvidersMap`, `BuiltinProviderBlock`, `CustomProviderEntry`, `ModelsBlock`, `ModelOverride`, `CustomModel`, …) plus resolution outputs (`ResolvedProvider`, `ResolvedConnection`, `ResolvedConnectionProvenance`, `ResolvedModelInfo`) and the branded `CustomProviderId`. `mintCustomProviderId()` is the **only** way to produce a `CustomProviderId`.
- **Defaults** (`src/defaults.ts`): per-provider connection defaults and the `PROVIDER_CONNECTION_DEFAULTS` map. **Bedrock deliberately carries no entry**: `BEDROCK_DEFAULTS` (`us-east-1`) is exported but absent from `PROVIDER_CONNECTION_DEFAULTS`, because layering it into the resolved connection made the baked-in default outrank a user's stored credential region downstream (posit-dev/assistant#2002). `BEDROCK_DEFAULTS` remains exported only as the standalone configure form's default region; credential synthesis no longer applies the fallback (synthesis is gated on catalog auth readiness, which requires deliberate region config). Do not "fix" the omission by adding Bedrock to the defaults map — a default-layer region would now pass readiness and make every install fetch Bedrock models.
- **Resolution helpers**: `resolveModels()` and `mergeEnforced()` are pure and exported; `resolveEnabled()` / connection resolution are internal helpers used by the catalog builder.
- **Config-source contracts** (`src/config-source.ts`): `ProviderConfigSource` (public — the resolver's input) and the internal `ProviderConfigSourceProvider` (loader machinery, not exported). `Disposable` stays public as the return type of `LegacySettingsReader.watch`.
- **Structured diagnostics** (`src/config-issue.ts`): `ConfigIssue` is source-agnostic; `SourcedConfigIssue` adds a required normalized `{ kind, label }` identity. Its source kind reuses `ProviderConfigSourceKind` and widens only for the resolver-private `"env"` source.
- **Tolerant validation** (`src/salvage-config.ts`): `salvageProvidersConfig()` takes the healthy full-schema fast path, otherwise drops malformed values at whole root/provider/custom-entry granularity and seals the reconstruction with `providersConfigSchema` before returning.
- **Constant**: `PROVIDERS_CONFIG_VERSION = 1` — the on-disk format version.

### JSONC entry (`ai-config/jsonc`)

- **JSONC transformer** (`src/edit-jsonc.ts`): `editJsonc(originalText, intendedValue)` is a pure,
  validation-policy-free diff-to-edits seam shared by provider and application settings writers.
  It normalizes the intended value through a JSON serialization round trip, rejects touched
  duplicate-key paths, applies maximal changed subtrees sequentially, and preserves unrelated
  comments and formatting. `normalizeJsonValue()` exposes the exact normalization step to callers
  that must verify a domain-validated persisted shape. Keeping this dependency behind a focused
  subpath prevents unrelated `ai-config` consumers from bundling `jsonc-parser`.

### Node entry (`ai-config/node`)

Re-exports the pure entry, plus:

- **Paths**: `AI_CONFIG_DIR` (`~/.posit/ai`) and `PROVIDERS_CONFIG_PATH`.
- **Read seams**: `loadProviderCatalogReport(opts)` is the canonical report-first entry point
  (it returns the catalog, `agentEngines` with provenance, and the complete `issues` snapshot);
  `loadResolvedProviderCatalog(opts)` is its bare-catalog compatibility wrapper.
  `explainProviderCatalog(opts)` explains the same sources on request (see Explaining the
  catalog).
  `readUserCustomProviderEntry(providerId, opts)` is the intentionally narrow edit seam: it
  returns one full custom entry exactly as authored in the user file, before overlays or
  derivation. A missing file/entry returns `undefined`; a non-custom id raises
  `NonCustomProviderIdError`; a present invalid or unreadable file rejects under strict mutation
  discipline rather than being salvaged. It stays on the Node entry because the full raw entry
  may include advanced fields that must be preserved server-side and never projected to a browser.
- **Write seam**: `mutateProvidersConfig(mutator, opts)` — cross-process-safe mutation;
  resolves `true` iff it wrote (value-identical results write nothing and resolve `false`).
  Invalid content rejects with `ProvidersConfigInvalidError` (see File I/O Seams).
- **Watch seam**: `watchResolvedProviderCatalog(handler, opts)` — emits typed `ProviderCatalogChange` events.
- **Catalog diff**: `diffProviderCatalogs(previous, current)` — the watcher's per-provider classifier (added/removed/updated + enabled/connection/models flags); the watcher's aggregate flags are its OR. Exported for hosts that install catalogs themselves.
- **Types**: `LoadCatalogOptions` (including the transitional `legacyPositronSettings` / `legacyPositronEnforcedSettings` options), `MutateConfigOptions`, `WatchCatalogOptions`, `ProviderCatalogChange`, `ProviderCatalogEntryDiff`, `LoggerLike`, `Disposable`.

## Schema Structure (`src/schema.ts`)

The `providers` map is tightened along two axes so a block rejects connection
sub-sections that don't apply to it — in both the Zod schema and the generated
JSON Schema:

- **Built-in providers are per-key, not a union.** Each built-in id
  (`providers.anthropic`, `providers.bedrock`, …) is a distinct object key, and
  the key **is** the discriminator (built-in blocks carry **no `type` field** —
  the client kind comes from the bridge registry). Each key gets its own
  tailored strict block via `connectionBlockSchema(sections)`, composed from
  `baseConnectionFields` + only the capability sub-sections that provider
  carries.
- **Custom providers are a genuine discriminated union** on `type`
  (`z.discriminatedUnion("type", […])`), one variant per supported client kind,
  each carrying only its relevant sub-sections.

**Capability maps (single source of truth).** `BUILTIN_CONNECTION_SECTIONS`
(keyed by built-in id) and `CUSTOM_CONNECTION_SECTIONS` (keyed by supported
custom `type`) name which of `aws` / `azure` / `googleCloud` / `snowflake` /
`positaiLogin` each provider carries. Both are `satisfies Record<…>` so a
missing key is a compile error (exhaustiveness). Only five built-ins carry a
section — `bedrock` (`aws`), `ms-foundry` (`azure`), `google-vertex`
(`googleCloud`), `snowflake-cortex` (`snowflake`), `positai` (`positaiLogin`);
of the custom kinds only `aws` / `google-vertex` / `snowflake` do.
`positaiLogin` attaches to the built-in `positai` key **only** — no custom
variant carries it. Likewise `azure` attaches to the built-in `ms-foundry`
key only: custom `ms-foundry` providers stay required-API-key.

**Supported custom kinds ⊂ client kinds.** `providers.custom` entries are
restricted to `SUPPORTED_CUSTOM_CLIENT_KIND_VALUES`, a local mirror of
`ai-credentials/types`' list (no import edge; kept equal by the shape guard).
Custom `anthropic`, `openai`, and `gemini` are supported base-only variants and
use required API-key auth. Product-bound kinds (`positai`, `copilot`, and
`databricks`) are **excluded** because their login flows cannot be represented
by generic custom-provider auth. An unsupported `type` is now an upfront schema
error rather than a silent catalog-time drop. `portkey` is a supported base-only variant: it
accepts the shared connection/model fields but none of the provider-specific
`aws`, `googleCloud`, `snowflake`, `databricks`, or `positaiLogin` sections.

**`positaiLogin` (formerly `oauth`).** The Posit-login connection sub-section
was renamed from `oauth` to `positaiLogin` — it is Posit-login-specific config:
the store backend derives Posit's device-authorization and token endpoints from
the bare `host` when it adapts that config into a device-code grant, rather than
representing generic OAuth. The rename spans the disk field, the runtime
`ResolvedConnection.positaiLogin`, `POSIT_AI_DEFAULTS.positaiLogin`, and the env
overlay. It does **not** touch the auth-method / storage-key / status vocabulary,
which stays `oauth` (a genuinely different concept — mapped at the
`getPositaiAuthConfig` seam in `@assistant/node`).

**`azure` (Microsoft Foundry Entra ID).** The built-in `ms-foundry` key carries an
`azure` sub-section (`authMode` `"apikey" | "entra"`, `scope`, `tenantId` — all
optional, all non-secret). `MS_FOUNDRY_DEFAULTS` resolves an absent `authMode`
to `"apikey"` (back-compat) and an absent `scope` to
`MS_FOUNDRY_DEFAULT_SCOPE` (`https://cognitiveservices.azure.com/.default`;
newer Foundry-scoped endpoints may want `https://ai.azure.com/.default`), so the
resolved catalog always carries both. Env overlays: `MS_FOUNDRY_AUTH_MODE` /
`MS_FOUNDRY_ENTRA_SCOPE` / `MS_FOUNDRY_TENANT_ID`. Entra tokens are acquired at
runtime by `@azure/identity` in the bridge — nothing secret is stored, and a
fresh entra configuration writes nothing to the credential store.

**Scalar connection fields.** `BUILTIN_SCALAR_CONNECTION_FIELDS` is the one
definition for per-provider scalar fields the section machinery can't express.
It feeds both the strict per-key blocks and the permissive superset (an
intersection of every provider's scalar shape). Two fields today:

- `opencode.product` (`"go" | "zen"`) resolves to a base URL at catalog build
  and never reaches the bridge.
- `portkey.keyType` (`"portkey" | "upstream"`, env `PORTKEY_KEY_TYPE`) says what
  the stored API key is. It is carried onto `ResolvedConnection.keyType` and
  reaches the bridge as data. Absent means "infer from `baseUrl`" (canonical
  hosted origin → `portkey`, anything else → `upstream`), so older configs keep
  their behavior. An invalid `PORTKEY_KEY_TYPE` (e.g. `Portkey`) fails the
  whole env source's strict schema, so every env connection setting —
  including `PORTKEY_BASE_URL` and other providers' env vars — is dropped and
  an issue is reported, matching `MS_FOUNDRY_AUTH_MODE`. The schema declares
  only the enum: cross-field rules (URL required, `upstream` + hosted URL is an
  error, a Portkey key must be present,
  hosted hostname only on the exact HTTPS origin) live in the pure
  `checkPortkeyConnection({ baseUrl, keyType, apiKeyPresent })`
  (`src/portkey-connection.ts`), so a bad combination never makes the file
  invalid. The bridge resolver runs it on effective values; forms and mutators
  run it before writing. `inferredPortkeyKeyType(baseUrl)` lets writers omit a
  `keyType` equal to what the URL implies, so older strict readers (which drop a
  block carrying an unknown field) keep the block.

**`apiKeyHelper` (command-supplied API key).** A provider block may name a
command that prints its API key: `{ command, args?, timeoutMs?, refreshIntervalMs? }`
(strict, all non-secret). `args` present means exec without a shell; absent
means `command` is one shell line. It is a capability section in both maps,
attached to the API-key built-ins (`anthropic`, `openai`, `gemini`,
`openrouter`, `deepseek`, `openai-compatible`, `ms-foundry`, `litellm`,
`portkey`, `opencode`) and the matching custom kinds — not to `snowflake-cortex`
/ custom `snowflake` (TOML selection outranks a key), nor to the non-key
providers. ai-config only parses and carries it on
`ResolvedConnection.apiKeyHelper` (copied in both `resolveConnectionFromBlock`
and the built-in-defaults branch of `resolveConnection`; never merged with
defaults). Running it is a host concern (`@assistant/node`'s
`apiKeyHelper.ts`). A helper edit changes `connection`, so the catalog diff
reports it as a connection change with no watcher-specific code.

**Strict validation vs. permissive working type.** Strictness is a parse-time
property. The inferred `ProvidersMap` built-in blocks and `ResolvedConnection`
stay a permissive **superset** (all sub-sections optional), so reader/writer code
(`resolveConnectionFromBlock`, `authentication-fragment.ts`) is union-agnostic.
The **enforced** schemas stay loose too: built-in keys use the superset block and
custom `type` is optional (though still constrained to the supported kinds when
present) — a discriminated union requires its discriminator, so full validation
runs on the **merged** result, and `recoverValidStack()` drops any relaxed
overlay that becomes invalid after merge.

### `agentEngines` (preview)

A root key next to `providers` configuring Posit Assistant's external agent
engines: a master `enabled` switch, `idleSessionMinutes`, `maxLiveSessions`,
`downloadBinaries`, the `claude` / `copilot` / `codex` blocks, and
`acp.<agent-id>` entries (agent id `^[a-z][a-z0-9-]{0,31}$`). ai-config owns
only the shape and the layer merge; the meaning (defaults such as master-on
and engines-off, the gate, path resolution, engine ids) belongs to the host
(`resolveEngineSettings` in `@assistant/node`).

- **No defaults in the schema.** Every field is optional and unset stays
  unset through the merge, so the host can apply its own defaults.
- **One schema for every layer.** The user file and the env fragments use
  the same `agentEnginesSchema`; nothing needs relaxing because every field is
  already optional — except an ACP entry's `command`.
- **An ACP agent is a unit.** `deepMerge` replaces `agentEngines.acp.<id>`
  wholesale (a path check next to `apiKeyHelper`), so an admin's command never
  runs with a user's `args`/`env`. Hence `command` is required in every layer;
  a command-less entry is dropped by salvage at read time.
- **Salvaged field by field.** `salvageAgentEngines` keeps or drops each
  scalar, each engine block and each ACP agent on its own, with a warning; an
  unknown key under `agentEngines` drops just that key.
- **Resolved outside provider recovery, in both directions.**
  `resolveAgentEngines` folds every read source's block (not just the sources
  `recoverValidStack` kept), so an enforced master switch survives an
  unrelated provider problem in the same overlay; `mergeAndValidate` leaves
  `agentEngines` out, so an engine problem never drops an overlay's provider
  policy. The fold salvages each block itself, so a source a caller of the
  pure resolver built without salvage still merges validly (a single strict
  parse for an already-salvaged one). The result is `agentEngines` on the
  report (`{}` when no layer sets one).
- **Provenance.** The same fold records which source decided the master
  switch and each built-in engine's `enabled` (engine blocks derived from the
  schema as `AgentEngineFlagBlock`; `ResolvedAgentEngineFlagSource`:
  `enforced` / `user` / `default` / `unset`), and in `provenance.acp[<id>]`
  which layer's entry won each resolved ACP agent (`enforced` / `user` /
  `default`; never `unset`). It is reported as `agentEnginesProvenance` on the
  report, the loaded report and each watch event. Hosts read it to decide
  whether a user write can change a flag or edit an agent, since an enforced
  `true` and a user `true` look the same as values.
- **ACP `enabled`.** An ACP entry may carry `enabled` (default on; `false`
  keeps it configured but off). It is part of the whole-entry unit: a higher
  layer's entry replaces it, `enabled` included. ai-config only carries the
  value; the host applies the gate.
- **Watcher.** A rebuild whose resolved `agentEngines` or its provenance
  differs emits a change with `agentEnginesChanged: true`, even when no
  provider changed, as per-provider provenance does. With env layers fixed
  for a process, the reachable provenance-only change is user ↔ default
  (deleting a user `true` that a defaults layer also sets).
- **Published as a preview** in `providers.schema.json`. A writer whose
  ai-config predates the key refuses every edit to a file containing it
  (the root schema is strict).

## Resolution Pipeline

Config flows through three stages: **assemble sources → resolve → watch**. Precedence lives entirely inside the pure `resolveProviderCatalog({ sources })` seam (`src/resolve-catalog.ts`); the node entry only assembles sources.

1. **Assemble sources** (`src/node/load-config.ts`): read the user-editable file as JSONC
   (comments and trailing commas accepted; missing → `{}`; malformed blocks
   salvaged tolerantly into a full-schema-valid source), the enforced fragment from
   `POSIT_AI_PROVIDERS_ENFORCED`, and the defaults fragment from
   `POSIT_AI_PROVIDERS_DEFAULT` (both are parsed with strict `JSON.parse` and then salvaged by the
   fragment profile described under Read salvage), plus the legacy Positron layers the
   loader opted into (`legacyPositronSettings` → `legacy-positron`,
   `legacyPositronEnforcedSettings` → `legacy-positron-enforced`), and the
   host's `hostDefaults` fragment when the loader passes one (also `default`,
   read after `POSIT_AI_PROVIDERS_DEFAULT`, for host-specific values such as
   the OAuth client id the host is registered under). Each
   reader returns `{ source?, issues }`; present sources are tagged with their
   `kind` (`enforced` / `legacy-positron-enforced` / `user` /
   `legacy-positron` / `default`).
2. **Resolve** (`src/resolve-catalog.ts`, `resolveProviderCatalog()`): rank the
   sources by kind (`enforced` > `legacy-positron-enforced` > `user` >
   `legacy-positron` > `default`), fold them low → high so the sealed `enforced`
   overlay can never be overwritten, and
   build `ResolvedProvider[]` via `build-catalog.ts`. Objects deep-merge per
   leaf-key (`mergeConfigFragments`), `allow`/`deny` arrays wholesale-replace.
   Connection env vars are a resolver-owned source ranked below `enforced` and
   `legacy-positron-enforced` but above `user`/`legacy-positron`/`default` — not
   a post-resolution overlay. The resolver also retains narrow semantic
   provenance for connection values whose source changes consumer behavior.
   `loadProviderCatalogReport()` (`src/node/load-catalog.ts`) is the canonical
   public read seam and returns `{ catalog, agentEngines, agentEnginesProvenance, issues }`;
   `loadResolvedProviderCatalog()` is its bare-catalog compatibility wrapper. (`mergeEnforced` — the
   two-layer merge — remains exported as a low-level primitive, but the layered
   resolver is the seam consumers should use.)
3. **Watch** (`src/node/watch-catalog.ts`, `watchResolvedProviderCatalog()`):
   source-aware — watches the file via `fs.watch` and subscribes to the legacy
   reader's change signal; **any** source change re-resolves the catalog and
   emits a typed `ProviderCatalogChange` when a resolved value, retained
   connection provenance, the resolved `agentEngines` block or its enablement
   provenance, or complete issue snapshot changes. Issue snapshots
   compare order-insensitively by source/path/severity/message, so issue-only
   additions and empty clears emit while identical rebuilds remain quiet.

### Read salvage and report invariant

User-file reads are deliberately tolerant, while mutations are deliberately strict. The tolerant
parser shares JSONC syntax parsing with the strict parser, then calls `salvageProvidersConfig`.
Unknown root/provider keys, wrong-typed `$schema`, invalid built-in blocks, and invalid custom
entries are dropped one whole block at a time with one issue; valid siblings survive. Non-object
roots/providers and unsupported versions degrade to `{}` because their semantics are not safe to
reconstruct. The final full-schema parse is a runtime seal: downstream recovery may rely on the
user source being valid alone. A seal failure degrades to `{}` with an error issue rather than
throwing.

**Env fragments use the fragment profile.** `src/salvage-config.ts` has one internal walker with
two profiles. The user file uses the full profile (`salvageProvidersConfig`): whole blocks are
kept or dropped and nothing is pruned. Admin env fragments use the fragment profile
(`salvageProvidersConfigFragment`, called by `readEnvFragment`), which keeps every rule the
reader understands. For each provider block, in order: (1) the raw block is scanned with
`unsafeObjectKeyPaths`, and a block holding a `__proto__` key is dropped with a warning; (2)
`pruneUnknownKeys` (`src/prune-unknown-keys.ts`) removes keys absent from the schema at any depth,
one warning per key with its full path, keeps record data keys (model ids, header names, custom
provider names), and removes only record keys the key schema rejects (e.g. an unknown `endpoints`
protocol); (3) the pruned block is validated against the fragment block schema, and a wrong type,
an unrecognized enum value, or a wrong container shape drops that block with a warning. Custom
provider names are checked before their entries are copied. Last, the reconstructed fragment is
sealed with `providersConfigFragmentSchema`. Only an unusable payload is ignored whole, as an error
that names the env var: a non-object root or `providers`, a `version` other than 1, or a seal
failure (bad JSON is handled by the reader before the walker runs). A new allowed enum value for an
existing setting (a new custom `type`, a `protocol` value, an OpenCode product) counts as a bad
value, so that provider's block is dropped while siblings survive; this is a known
forward-compatibility gap.

Every source reader returns the same `{ source?, issues }` report and never logs. Internal legacy
Positron providers report their current invalid keys on every read (including recurrence after a
fix); the exported `translateLegacyPositronSettings(reader, logger?, warnedKeys?)` compatibility
function retains its historical warn-once behavior. `resolveProviderCatalogReport` is silent and
carries overlay-drop issues; `resolveProviderCatalog` renders those issues for compatibility. The
one-shot node load renders its complete report once, while the watcher renders only newly
added/changed issues after snapshot comparison.

### Explaining the catalog (`explainProviderCatalog`)

`explainProviderCatalog(opts)` (node entry; options are `LoadCatalogOptions` without `logger`)
returns a `ProviderCatalogExplanation` for a settings report: `layers` (every layer read, highest
precedence first, including the connection env vars, each a `ConfigLayerRef` `{ tag, label,
detail, state }`), `entries` (one `ConfigValueTrace` `{ path, effective, rule: "highest-wins",
note?, layers: { layer, value, status }[] }` per key some layer sets) and `issues` (read +
resolve issues, each an `ExplainedConfigIssue` whose `scope` is `"source"` for read-stage issues
and `"providers"` for resolve-stage recovery drops that discarded only an overlay's provider
configuration; it has no `message`, since parser text can quote the input, so callers word issues
from severity, scope, path and source). It is read-only and silent, and shares the loader's one source assembly
(`readCatalogLayers` in `load-catalog.ts`, which both `loadProviderCatalogReport` and
`explainProviderCatalog` call), so it sees exactly the sources a load resolves.

- **Read state.** Each reader's report carries a `layer` (`ProviderConfigLayer`, the ref plus its
  source `kind`). The user file is `missing` (ENOENT), `invalid` (unreadable, bad JSONC, or a
  whole-file salvage failure; a comment-only file is invalid), `empty` (sets no
  `providers`/`agentEngines` key, or is blank: zero bytes or whitespace only, with no issue) or
  `found`; env payloads and legacy layers are `not set` when absent. `parseProvidersConfig` and
  `parseProvidersConfigTolerant` own the blank rule, so every reader and the mutation path agree.
- **No second copy of precedence.** `resolveProviderCatalogReport` and the explainer both run
  `foldProviderCatalog` (rank, recover, enablement layers, `agentEngines` fold). The explainer
  replays the same merge step (`foldConfigLayers`, also used by `mergeAndValidate` and the
  engine fold) with an observer: a leaf's winner is the layer holding it after the last step,
  so Snowflake's endpoint yield and whole-object replacement (`isReplacedWholePath`, shared with
  `deepMerge`) come out of the fold itself. Enablement uses `resolveEnabledDecision` /
  `layerEnablement`, which `resolveEnabled` delegates to. `agentEngines` traces use the engine
  fold's layers, so an engine setting survives an overlay recovery dropped.
- **Statuses.** `effective`; `overridden` (a higher layer won); `no-effect` (an enforced layer
  won); `dropped` (its source was dropped by recovery, or nothing holds the leaf after the fold).
  Env values are tagged with their variable (`$OPENAI_BASE_URL`, from `connectionEnvVarFor`,
  which reads the same mapping table as the env reader).
- **Masking.** `providers-config-safe-fields.ts` declares, typed against the schema's inferred
  types, which fields are shown (`safe`), shown without userinfo/query/fragment (`url`), or shown
  as `"<configured>"` (`apiKeyHelper`). `stripUrlSecrets` reads a URL with a host through
  `new URL` (so lenient spellings like `https:/user:pw@host` lose their userinfo) and otherwise
  keeps only the text after the last `@`. Everything else renders `"<masked>"` with keys kept, so a
  new schema field starts masked; `customHeaders.*` and every `agentEngines.acp.*` field are
  deliberately undeclared. Issue text never quotes parser or OS messages (an unreadable file
  names only its errno code).

### Connection provenance

`ResolvedProvider.connectionProvenance` is deliberately separate from runtime
`connection` values so consumers cannot accidentally spread metadata into SDK
options. It currently records the semantic origin of Bedrock's effective
`aws.region`: `environment` means ambient `AWS_REGION` is the only source of
that value, while `configuration` means a user, legacy, admin, or default source
also deliberately declares it. An equal explicit value therefore remains
distinguishable from ambient-only state. This lets auth-readiness policy stay
conservative without forcing consumers to reconstruct ai-config's precedence
stack.

For the built-in `ms-foundry` provider it additionally records a per-field
`ResolvedConnectionFieldSource` (`user` / `enforced` / `environment` /
`default`) for every UI-managed field — `azure.authMode`, `azure.scope`,
`azure.tenantId`, and `baseUrl` — so a configure form can disable each
individually pinned control without re-deriving precedence from resolved
values. The source is the highest-precedence kept source that sets the field;
`authMode`/`scope` fall back to `"default"` (built-in defaults) when no source
sets them, while `baseUrl`/`tenantId` are absent until some layer sets them.

For the built-in `portkey` provider it records `portkey.keyType` and
`portkey.baseUrl` sources the same way (absent when no layer sets them), so
forms render env- or admin-owned fields read-only and saves can pin them
(`isPinnedConnectionFieldSource` is the shared "environment or enforced"
predicate). It also records `portkey.keyTypeAfterUserClear`: the key type the
kept stack yields with the user layer removed (an admin default or a pin;
absent when only the URL would decide). Like Snowflake's `valueAfterUserClear`,
it stays visible while a user value hides it, so a save can tell whether
omitting the user's `keyType` keeps its meaning.

For `ollama` and `lmstudio` it records the source of `endpoint` the same way,
falling back to `"default"`. Hosts that store their own local endpoint let an
`"enforced"` or `"environment"` source override it, even when its value equals
the built-in one; a `"user"` or `"default"` source yields to the stored endpoint.

### Model selection (`resolveModels`)

`resolveModels(modelsBlock, discovered, providerConnection, context?)` runs the
per-provider model pipeline: discovery gate (`discovery: "auto" | "off"`) → merge
discovered + `custom` models → apply `overrides` → `allow` filter (exclusive
allowlist) → `deny` filter (always wins) → attach routing (protocol/baseUrl) →
finalize web-search capability (when a serving context is passed; see below). It
is pure and reusable independent of the catalog builder.

The optional fourth argument, `ModelResolutionContext`, supplies provider-level
context `ResolvedConnection` deliberately lacks:

- `providerId` — the built-in `opencode` provider uses it to recompute its
  product-dependent inferred protocol under the full routing context — the
  discovery-time stamp knew only the provider URL, while a canonical model-level
  URL override can point at the other OpenCode product and change the documented
  route (see the OpenCode Protocol Routing section below).
- `webSearchServing` — the provider's web-search serving context (from
  `resolveWebSearchServing`). When present, each surviving model's final
  `supportsWebSearch` is computed after overrides and routing are resolved.

Capacity overrides (`maxContextLength`, `maxInputTokens`, and
`maxOutputTokens`) replace the corresponding values in both the resolved flat
model and its runtime-only `capabilityFacts`. Policy consumers therefore see
the effective administrator limits rather than the original discovery facts.

### Precedence ladders

- **Enablement** (`resolveEnabled`): config layers are checked highest to lowest
  (`enforced` > `legacy-positron-enforced` > `user` > `legacy-positron` >
  `default`), with a provider-specific value winning over that layer's default.
  A provider no layer mentions is enabled.
- **Connection**: enforced > legacy-positron-enforced > connection env vars >
  user file > legacy-positron (legacy Positron settings via the
  `legacyPositronSettings` reader) > built-in defaults. Object keys deep-merge
  across layers, except a provider block's `apiKeyHelper`, which the highest
  layer replaces wholesale like an array (`isApiKeyHelperPath` in `enforce.ts`,
  matched by position so a custom provider or model id named `apiKeyHelper` is
  unaffected). An enforced `{ command }` therefore never inherits a user
  layer's `args` or `timeoutMs`. Snowflake's endpoint is the other exception:
  `snowflake-cortex`'s `baseUrl`, `snowflake.account` and `snowflake.host`
  resolve as one setting, decided by the highest layer (any kind, legacy
  included) that sets any of them; lower layers' values for all three are
  dropped (`yieldSnowflakeEndpoint` in `resolve-catalog.ts`). A per-key merge
  would let a lower `baseUrl` or `host`, which downstream URL derivation
  prefers, beat an env- or admin-pinned `account`. Within one layer the fields
  coexist and downstream prefers `baseUrl`. Other `snowflake` keys (`home`,
  `connectionName`) still merge per key; custom `snowflake` entries are not
  covered.
- **Model protocol**: user config (override/custom) > provider protocol >
  inferred routing (OpenCode: recomputed per model from the effective routing
  URL) > discovered model inference.
- **Model endpoint**: model override/custom model > provider
  `endpoints[resolvedProtocol]` > discovered model `baseUrl` > provider-wide
  `baseUrl` > client default.

## Legacy Positron settings (PROVIDER-SETTINGS-MIGRATION)

`src/legacy-positron-settings/` is the fenced migration-window module — every
piece is tagged `PROVIDER-SETTINGS-MIGRATION(legacy-positron)` and deletes
together when the legacy channels retire.

- **`map.ts`** — the single source of truth for the legacy Positron settings →
  providers.json map: connection rows (`authentication.<configKey>.*` →
  provider blocks, including the runtime-only `github` → `copilot` row and the
  migration-only `googleVertex` row), credential-section keys (aws / snowflake
  / googleVertex / databricks), enablement rows (old
  `positron.assistant.provider.*.enable` and new `assistant.provider.*.enabled`
  generations; new wins), and model-override rows
  (`positron.assistant.models.overrides.*`). `legacySettingKeys()` lists every
  key the map consumes (Positron's migration uses it as its
  something-to-migrate check).
- **`translate.ts`** — `translateLegacyPositronSettings(reader, logger?,
warnedKeys?)`: the compatibility translator from a `LegacySettingsReader` (`get` +
  required `watch`) to `{ config, migrations }`. Omit-empty everywhere; per-key
  shape validation with warn-once drop; bare-host base URL correction applied
  internally via `normalizeBaseUrlForProvider`; model overrides synthesized
  into full custom models with `inferModelCapabilities` (user token limits
  win; `maxContextLength` floors at the user's `maxInputTokens`); `migrations`
  records `{ source, destination, value }` per written value with header
  values redacted to names. The internal report sibling applies the same map
  silently and returns current per-key issues for source snapshots.
- **`sources.ts`** — internal (never exported from the entries) builders for
  the two runtime layers, assembled by both the load and watch seams from the
  loader options — each layer is an independent opt-in: `legacy-positron`
  (reader-backed, watchable, below `user`) requires the
  `legacyPositronSettings` reader; `legacy-positron-enforced` (the
  `POSITRON_ENFORCED_SETTINGS` env payload, payload-only reads, above `user`,
  below `enforced`) requires `legacyPositronEnforcedSettings: true`. Neither
  option means neither layer, even if the env var is set; the reader never
  smuggles the enforced layer in. Each `read()` returns `{ source?, issues }`
  without logging or process-lifetime deduplication.

The two layers split because Positron ≥ 2026.08 migrates legacy settings into
providers.json without clearing them (old builds and settings sync still read
the legacy channel), so keeping the `legacy-positron` fallback there means a
cleared providers.json value silently resurrects its stale legacy source.
Migrated hosts therefore pass only `legacyPositronEnforcedSettings: true`
(admin enforcement keeps working); the assistant extension passes the reader
only on pre-migration Positron (< 2026.08). Retiring either layer later is
loader-internal (zero consumer edits; expected trigger
posit-dev/positron#14709).

## File I/O Seams

All three filesystem operations are deep modules — callers get safety guarantees
without managing locking, atomicity, or watch lifecycle themselves.

- **Load** splits syntax parsing from schema policy. `parseProvidersConfigTolerant` parses JSONC
  then salvages blocks; syntax/fs failures become sourced issues and `{}`. Readers are silent;
  `loadProviderCatalogReport` renders the completed snapshot once. Severity policy: whole-source
  failures (user-file syntax/read errors, whole-file salvage degrades — non-object
  root/`providers` or unsupported `version` — env-fragment parse failures and unusable env payloads
  (non-object root/`providers`, unsupported `version`, seal failure), and
  malformed legacy enforced settings, resolver overlay drops from `recoverValidStack`) are
  error-severity with an **empty path** (the source was
  discarded whole; offending key paths stay in the message prose); per-key salvage drops are
  warnings with the dropped key's path. Env fragments add only warnings for partial drops:
  pruned unknown keys, blocks dropped for invalid values or unsafe keys, and rejected custom
  names. `ConfigIssue` is a discriminated union encoding this contract (the error branch's path is
  `readonly []`), and the whole-source shape is
  constructed only via `wholeSourceIssue` / `sourcedWholeSourceIssue` (`src/config-issue.ts`),
  so the error-with-a-path combination is unrepresentable. Hosts surface only error-severity
  issues in the UI; warning-severity drops are log-only because the file is shared across
  consumers with different provider vocabularies. `parseJsonc` reports syntax errors as
  1-based `line L, column C` (computed from the text, since `jsonc-parser` only carries offsets),
  and whole-source failure messages are source-agnostic (`Invalid JSONC: …`) so hosts compose the
  user-facing "Failed to load \<path\>" prefix from source identity.
- **Watch** (`src/node/watch-catalog.ts`) debounces ~300ms to coalesce rapid
  edits, is ancestor-aware (watches the nearest existing parent dir until the
  config dir appears), reloads + diffs catalog and issues, and emits a typed
  `ProviderCatalogChange` with category flags plus `issues`/`issuesChanged`.
  The returned disposable handle also exposes `ready`, which settles after the
  initial non-emitting snapshot has loaded so callers can safely coordinate a
  subsequent mutation. It logs only issue-set additions; clear-then-recur logs
  again. The initial load does not emit.
- **Mutate failures are typed.** When the existing file fails to parse or
  validate, or the mutator's result fails validation, `mutateProvidersConfig`
  rejects with `ProvidersConfigInvalidError` (`src/node/providers-config-invalid-error.ts`):
  `configPath`, `phase` (`existing-file` | `proposed-result`), and `detail`
  (`syntax` with jsonc code/line/column, or `schema` with Zod issue paths and
  messages). These fields are secret-safe — `invalid_type` messages are rebuilt
  from the expected type (Zod's own can print a file-controlled
  `constructor.name`), other built-in messages name only schema values or key
  names, and custom messages name keys only — so hosts may show them. The
  detail/phase types are browser-safe and exported from the pure entry
  (`src/providers-config-invalid.ts`); the class is node-only. Read failures
  (e.g. EACCES) stay plain errors. `parseJsonc` throws `JsoncSyntaxError` (a
  `SyntaxError` carrying the position).
- **Mutate** (`src/node/mutate-config.ts`) takes cross-process safety seriously:
  a `proper-lockfile` lock (with retries and stale detection), an in-process
  serialization queue per config path, race-safe first-creation via the
  exclusive `wx` flag, atomic write (temp file + rename), and seed-metadata
  injection (`$schema`, `version`) on first creation. Creation opens the file
  and writes the seed before the lock, so the file can be blank in between (or
  for good, if the writer stops there); a mutation that finds it blank seeds it
  as if it had created it, writes through `atomicWrite`, and returns `true`.
  `$schema` is seeded with
  `PROVIDERS_SCHEMA_URL` (`node/paths.ts`), the hosted
  `providers.schema.json` at `assistant.posit.co/schemas/providers.schema.json`
  — editors resolve and cache that URL natively, so no local sidecar file or
  runtime-bundled schema bytes are needed. A locked migration in
  `performLockedMutation` rewrites `$schema` from the pre-hosting seed literal
  (`./providers.schema.json`) to `PROVIDERS_SCHEMA_URL` whenever it survives a
  mutation unchanged; a missing `$schema` stays missing and any other custom
  value (including a mutator's own removal or replacement of the legacy value)
  is left untouched. The mutation-time migration only fires on the next
  successful mutation for a given file — it's lazy and best-effort, not a
  proactive rewrite. The proactive half is `migrateProvidersSchemaReference()`
  (same module, exported from `ai-config/node`): a one-shot startup migration
  whose unlocked pre-check reads the root `$schema` and returns silently on
  anything but an exact legacy match (missing file, read failure, invalid
  JSONC, non-object root), so startups after the first cost a single
  `readFile`. Only a match takes the queue and lock, re-reads, re-checks, and
  rewrites via `editJsonc`; it never rejects (failures past the pre-check log
  one warning), so hosts call it unguarded once before the initial catalog
  load. After
  ensuring the file exists, strict `parseProvidersConfig` makes every read,
  JSONC syntax, unknown key, or schema-validation failure abort without
  rewriting the file; validation errors name offending paths. Existing files are transformed by
  `editJsonc`: intended values first inherit the previous whole-file writer's exact
  `JSON.stringify` semantics, then only maximal changed paths are edited sequentially against the
  evolving text. Unrelated comments, indentation, and line endings survive. A write touching an
  ambiguous duplicate-key path rejects without fallback, and a same-object or value-identical
  mutator result performs no write. First creation remains a whole-file serialization because no
  user-authored text exists to preserve. The edited bytes are reparsed, schema-validated, and
  compared with the same normalized intended shape before the atomic rename.

The internal `src/node/parse-jsonc.ts` helper centralizes Node-side JSONC parsing through
the dependency-free, browser-safe `jsonc-parser` package. It materializes the parse tree
with null-prototype objects so raw keys such as `__proto__` survive unchanged for schema
validation rather than mutating an intermediate object's prototype. `parse-providers-config.ts`
exposes named internal siblings: strict `parseProvidersConfig` for mutation and tolerant
`parseProvidersConfigTolerant` for reads; both share `parseJsonc`, with no mode flag.
Both helpers are internal to `src/node/` and are not exported from either entrypoint. The
browser-safe `ai-config/jsonc` entry separately exports `editJsonc` and `normalizeJsonValue`
without adding filesystem imports or a JSONC runtime dependency to the main pure entry.
Machine-supplied environment fragments continue to use strict `JSON.parse`.

## Model Capability Inference (`src/model-capabilities/`)

`ai-config` also owns the shared model-metadata charter: per-provider capability
tables and `inferModelCapabilities(providerId, modelId)`, the single function
that turns a bare provider + model id into both provider facts and a complete
operational capability set. This
moved here from `ai-provider-bridge` (ai-lib#9) so any `ai-config` consumer —
Positron's authentication extension, the assistant, future core — can
synthesize model capabilities without taking the bridge's dependency tree
(SDKs, `vscode` peer, etc.). The bridge re-exports the helpers it used to own
(`getAnthropicModelCapabilities`, `getGeminiModelCapabilities`,
`getOpenAIModelCapabilities`, `openaiMaxInputTokens`,
`getPositAiModelCapabilities`) from `ai-config` so none of its existing
consumers broke; its own `getGeminiInteractionsProfile` /
`hasGeminiInteractionsProfile` stayed behind as `gemini-interactions.ts`,
since that profile table is bridge SDK-routing logic (which wire API
`GeminiClient` speaks), not a dependency-free capability table.

**The tables** (`anthropic-helpers.ts`, `deepseek-helpers.ts`,
`gemini-helpers.ts`, `gemma-helpers.ts`, `openai-helpers.ts`) are pure
regex-driven lookups from a provider-specific model id to a partial capability
set — no imports beyond `InferredModelCapabilities` (a projection of
`ModelInfoLike` with identity/routing fields dropped and `protocol` narrowed to
the canonical `Protocol` union) and private sibling modules. `positai-helpers.ts`
composes the Anthropic and Gemma tables, since Posit AI Pass routes both
families.

**Future-model fallbacks.** The Anthropic, OpenAI, and Gemini tables answer ids newer
than their rows with the newest known model, so every provider reusing them
benefits without an update. Anthropic parses modern ids
(`claude-<tier>-<major>[-<minor>]`, a date is never a minor) and takes the
tier's entry with the greatest version at or below the requested one:
`claude-sonnet-5-7` → Sonnet 5.5, `claude-opus-6` → Opus 5.5. Adding a model is
one entry, which becomes its tier's new fallback. Ids with no entry at or below
their version (Sonnet/Opus 4.5 and earlier) and pre-tier shapes
(`claude-3-5-…`) use the legacy regex rules; an unknown tier gets 200k / 64k
with no `family`. OpenAI maps a generation above `NEWEST_KNOWN_GPT_GENERATION`
to a donor id (`-mini`/`-nano` → the newest of that variant, otherwise the
newest named flagship) and recurses, so the result is the donor's by
construction; bump the constants when a newer flagship or mini ships. Within a
known generation, the existing GPT-5.x and GPT-6 catch-alls still apply.
Gemini (`gemini-helpers.ts`) keys its entries by a representative id per
variant and version (`gemini-3.7-flash`, `gemini-3-pro`); the exported
`findGeminiVariantDonor` (`gemini-variant.ts`) parses
`gemini-<major>[.<minor>]-<variant>` (`pro`, `flash`, `flash-lite`, and the
Gemini 4 names `argon`, `carbon`, `hydrogen`, `neon`) and returns the
same-variant known id with the greatest version at or below the requested
one, plus whether it is the variant's newest: `gemini-3.9-flash` → 3.7/3.8
Flash, `gemini-4-pro` → 3 Pro. The table ignores the newest flag; the
bridge's Interactions profiles reuse the function and inherit only from the
newest (see `geminiInteractions.md`). Ids with no recognized variant or no
entry at or below their version use the version-family regex rules.
Inherited values are reported as ordinary table values (no "inferred" marker),
so they drive context budgeting. Accepted cost: a new model that shrinks a
limit or drops a thinking level fails requests until a row is added.

**Shared GPT-6 traits** live in the private `gpt6-model-profile.ts`
(`getGpt6ModelProfile`, not exported from the package). It takes a canonical,
unprefixed ID and owns the traits that hold on every endpoint: family, tools,
image/PDF input, tool-result images, and reasoning levels. `openai-helpers.ts`
and `bedrock-mantle-helpers.ts` both consume it (Bedrock strips `openai.` first)
and layer their own endpoint policy on top: token limits, protocol, web search.
The profile must never carry limits, routes, or eligibility — a published
OpenAI capacity is not an assumed Bedrock capacity. A provider overrides a
shared trait only for an evidenced endpoint difference. GPT-5 and gpt-oss rules
stay per-provider because their reasoning lists and routing already differ.

`off` is the exception among GPT-6 reasoning levels: only GPT-6 Sol, GPT-6
Luna, and GPT-6.1 Terra (the models whose OpenAI pages document `none`) keep
it, for the bare ID and dated snapshots (`GPT6_NONE_EFFORT_MODEL`). Every other
GPT-6 ID, including suffixed (`gpt-6-solar`, `gpt-6-sol-preview`) and unknown
future ones, drops `off`. When `off` is offered, direct OpenAI omits the effort
and Mantle Responses sends `none`. A wrong guess toward no `off` costs little:
with built-in metadata, the host maps a stored `off` to the lowest level (`low`)
rather than sending the unsupported `none`, so the model still spends some
reasoning tokens.

Display names live in the bridge, not here: `getOpenAIModelName` derives names
for GPT-6+ IDs missing from the curated `OPENAI_MODEL_NAMES`
(`gpt-6.3-sol` → "GPT-6.3 Sol").

**`inferModelCapabilities(providerId, modelId)`** (`src/model-capabilities/infer.ts`)
first preserves the partial provider-family result as `facts`, then merges a
conservative `GENERIC_BASELINE` (128k context, tools on, no images, no web
search) under those facts as `operational`. The return value also exposes the
completed fields at top level for source compatibility with older consumers;
new policy code must choose `facts` or `operational` explicitly rather than
interpreting a fallback number as published metadata.

The policy for every provider case: mirror the static caps the bridge's
provider builder declares for that provider. Where a builder derives values
from live API responses (e.g. Vertex token limits), inference approximates
with the family table and keeps feature flags conservative — understating a
capability degrades gracefully, overstating it breaks requests.

Per-provider cases:

- `anthropic` → the Anthropic table.
- `bedrock` → the Mantle OpenAI-family table first, then the Bedrock Runtime
  lookup (`getBedrockRuntimeModelCapabilities`, `bedrock-runtime-helpers.ts`).
  The Runtime lookup is the one source that direct discovery, inference, and
  the Connect gateway (`getConnectBedrockModelCapabilities`) all use for
  Runtime models: Claude ids take the Anthropic table, Amazon Ergo has its own
  row (1M context, 131,072 output, text only), and image flags are always
  answered — Claude and Nova (except Nova Micro) accept images in user
  messages and tool results, every other id accepts neither. Ids are matched
  by containment, so `us.`, `global.`, and ARN forms containing the id match.
  Where the lookup gives no limits, each caller applies its own fallback. The Mantle rules deliberately exclude safeguard and unknown IDs; gpt-oss
  uses Chat Completions while GPT-5.x uses Responses. Verified GPT-5.6
  bare and Sol/Terra/Luna IDs, including dated named variants, carry the
  published 1M combined context fact while input and output remain unknown;
  known older GPT-5.4/5.5 IDs retain the prior 272K rule, and unknown future
  GPT-5.x IDs default to the 1M family window. GPT-6 uses Responses with the
  shared GPT-6 profile; only bare and dated IDs with a published AWS card
  carry its limits (Astra, 6.1 Terra, 6.2 Sol, and 6.2 Astra: 1.05M/128K; 6.1 Sol: 1M/131,072),
  and other GPT-6 IDs (including a new release whose card isn't published yet,
  such as GPT-6.3 Astra) get `GPT6_UNPUBLISHED_LIMITS`: 1M/128K, the smallest
  window and output ceiling on any published card. Without an output fact the
  host would send its generic 16,384, which high-effort reasoning can exhaust.
  Add a `GPT6_PUBLISHED_LIMITS` row only from an AWS model card.
- `openai` → the OpenAI table, with `maxInputTokens` re-derived via
  `openaiMaxInputTokens()` (context window minus reserved output budget) —
  the table itself doesn't set it. GPT-5.6 Sol/Terra/Luna/bare/snapshot IDs
  carry the published 1.05M combined window and 128K output facts, producing a
  922K derived input fact. GPT-6 IDs take the shared GPT-6 profile with the
  same 1.05M/128K facts. Future generations (`gpt-7`) resolve as their donor
  (see "Future-model fallbacks").
- `positai` → the combined Anthropic/Gemma lookup.
- `gemini` → the Gemini-API endpoint composition
  (`getGeminiApiModelCapabilities`, `gemini-api-helpers.ts`): hosted-Gemma
  rules (`gemma-4-*`: 256K context, 32K output, product levels `["off",
"high"]`, image+PDF input, tool-result images) layered over the shared
  Gemini-family table. The shared table (`gemini-helpers.ts`) deliberately
  rejects bare `gemma-*` IDs — it is also consumed by provider-agnostic core
  inference and VS Code LM discovery, where hosted-endpoint semantics don't
  apply. The Posit AI Pass/vLLM Gemma contract stays in `gemma-helpers.ts`.
- `deepseek` → the DeepSeek table, mapped specially: DeepSeek publishes no
  separate context-window figure, so `maxContextLength` is set equal to the
  table's `maxInputTokens` (mirroring how `deepseek-provider.ts` in the bridge
  already treats the input limit as the window).
- `google-vertex` → strips Vertex resource prefixes
  (`publishers/<publisher>/models/...`), then routes Gemini ids to the Gemini
  table and Anthropic partner ids to the Anthropic table (mirroring
  `google-vertex-provider.ts`; the builder's live-API token limits match the
  Gemini table's 1M/65k values).
- `snowflake-cortex` → membership is not decided here. The bridge lists the
  rows of `SHOW CORTEX BASE MODELS` that `isRecognizedSnowflakeCortexModel`
  accepts and whose lifecycle is not `EOL`/`LEGACY`/`INTERNAL`, in the
  API's row order; `SNOWFLAKE_CORTEX_CATALOG` (13 ids) is only the static
  fallback list for when that query can't run or lists nothing, and the set
  the Cortex rate card must price. "Recognized" is defined by the upstream
  tables: a Claude id an Anthropic entry or legacy rule matches (`family` set),
  or an `openai-` id the OpenAI table knows once stripped, so widening those
  tables widens discovery; future same-tier Claude versions and future GPT
  generations are recognized through the future-model fallbacks. Display names come from `snowflakeCortexModelName(id)`
  (`claude-opus-4-8` → "Claude Opus 4.8", `openai-gpt-6.1-sol` → "GPT-6.1
  Sol"). Context windows and output limits always come from the upstream
  Anthropic/OpenAI tables, for listed ids and `models.custom` ids alike.
  Unrecognized ids get conservative fallbacks: 200k window (Claude) / 128k
  (OpenAI), and a 16,384 output limit
  (the Anthropic helper's own optimistic 64k default for unknown Claude tiers is
  deliberately rejected; output is adopted only for a recognized id). No
  output-vs-window guard exists: every upstream rule leaves a positive input
  budget (output limits are <= 128k against windows >= 200k,
  or 128k for the generic OpenAI fallback). Accepted cost: if Cortex caps a
  window below upstream (as it once did for GPT-5: 272k vs 400k), a long
  conversation hits a request error instead of being trimmed earlier. Claude
  ids get the Anthropic Messages API shape (tool-result images on); anything else strips a
  leading `openai-` prefix, consults the OpenAI table, and gets the Chat
  Completions shape (tool-result images off, image support only when the
  upstream table lists image media types). `family` and
  `thinkingEffortLevels` are likewise borrowed from the upstream tables
  (mirroring `snowflake-cortex-provider.ts`). Both branches set `protocol`
  (`"anthropic-messages"` or `"openai-chat"`).
- `opencode` → the probe-verified OpenCode capability table
  (`opencode-helpers.ts`) over conservative defaults, with `maxContextLength`
  set equal to `maxInputTokens`. It deliberately stamps **no protocol**:
  OpenCode routing is product-dependent (`opencode-routing.ts`), and this
  entrypoint has no product context, so an id-only answer would be invented,
  not derived.
- Protocol inference is intentionally limited to Snowflake and Bedrock Mantle;
  other provider families leave it `undefined`.
- Anything else (`ms-foundry`, `openai-compatible`, custom provider ids) stays
  at the generic baseline — those are unknown endpoints.

One derivation sits above the per-family lookup: the Anthropic and Gemini
tables list `supportedInputMediaTypes` (image MIME types) but never set
`supportsImages` directly, so `inferProviderDefaults()` lifts `supportsImages`
to `true` whenever a table leaves it unset AND lists an `image/*` media type —
otherwise the baseline `false` would win for models that plainly accept
images. A table's explicit value (e.g. GPT-3.5's `supportsImages: false`) is
never overridden.

`inferModelCapabilities` is the intended delegation target for
posit-dev/positron#14708 Task 8 and for the assistant's
`model-override.ts` (its `GENERIC_BASELINE` + inference chain is mirrored
here, with three improvements over that copy: the `openai` case now derives
`maxInputTokens` instead of leaving the 128k baseline, a `deepseek` case uses
the DeepSeek table, and `supportsImages` is derived from media types as
described above).

### Web-search capability finalization (`web-search.ts`)

Discovery and the capability tables report _intrinsic_ model metadata (e.g.
the Mantle family rule marks documented GPT-5.4/5.5/5.6 IDs
`supportsWebSearch: true`). Whether a model may actually advertise the hosted
web-search toggle depends on the resolved serving context — effective route,
effective endpoint, provider kind, AWS region, FIPS policy — which only
exists after `resolveModels()` has applied overrides and routing.
`web-search.ts` owns that final step so every host computes the same final
`supportsWebSearch` from the same inputs:

- `resolveWebSearchServing(provider, facts)` builds the serving context
  (`openai-builtin`/`gemini-builtin` with the client base URL,
  `openai-custom`, `gemini-custom`, `google-vertex`, or `bedrock-mantle` with
  region and FIPS flag), or `undefined` for providers outside the policy,
  whose models keep their already-resolved capability unchanged. `facts`
  (`WebSearchServingFacts`) must come from the host's _effective_
  credentials — the catalog connection overlaid on the stored credential,
  exactly what the client is built with — because a stored base URL, AWS
  region, or profile the catalog lacks still changes where requests go. The
  finalizer checks the endpoint as `model.resolvedBaseUrl ?? clientBaseUrl`,
  matching send-time precedence. The async AWS FIPS read is the host's job
  (the bridge's `resolveBedrockTransport`); an unknown FIPS flag fails
  closed.
- `finalizeWebSearchCapability(model, explicit, serving)` computes the final
  value. The explicit `supportsWebSearch` override is kept separate from the
  discovered value until this step, so a deliberate opt-in or opt-out
  survives finalization.

The policy rules, in order:

1. A non-Responses effective route never has hosted search on OpenAI or
   Bedrock, regardless of any override. (OpenAI client kinds treat an
   unresolved protocol as the Responses route — the provider factory builds
   `OpenAIClient` in Responses mode; Bedrock treats it as the
   Converse/Anthropic heuristic route, no search.)
2. Built-in OpenAI on its canonical Responses endpoint defaults to `true`;
   an explicit `false` wins.
3. A redirected built-in OpenAI endpoint defaults to `false`; an explicit
   `true` may opt in when the gateway genuinely serves Responses search.
4. A custom OpenAI provider defaults to `false` and requires explicit `true`
   plus Responses routing.
5. Bedrock requires a documented Mantle GPT family (re-derived from the
   model ID via `getBedrockMantleModelCapabilities`, so an explicit `true`
   cannot manufacture eligibility for gpt-oss or unknown families), the
   Mantle Responses route, a web-search-enabled region (`us-east-1`,
   `us-east-2`, `us-west-2` — deliberately narrower than Mantle inference
   availability), and no FIPS veto. An explicit `false` disables it; an
   explicit `true` cannot bypass the service gates.
6. Gemini API (`gemini-builtin` / `gemini-custom`): search grounding is
   implemented only by `GeminiClient` against Google's hosted Interactions
   endpoint, so only the built-in `gemini` provider on its canonical endpoint
   may advertise it, and only for a Gemini 3+ model ID (re-derived from the
   model ID via `isGeminiWebSearchEligible` in `gemini-api-helpers.ts`,
   matching `/^gemini-(\d+)(?:[.-]|$)/` with `major >= 3` — Gemini 2.x is
   excluded because 2.5 rejects Search combined with function tools, while
   Gemini 4 and future major versions are eligible without code changes). An
   explicit `false` disables it; a redirected built-in endpoint, every custom
   Gemini provider, and any ineligible ID resolve to `false`, regardless of
   any override.
7. Google Vertex (`google-vertex`, for both built-in and custom
   `clientKind === "google-vertex"` providers): Vertex has no base URL
   (requests always go to Google), so built-in and custom Vertex providers
   share one rule. An explicit `false` disables it; otherwise finalization
   re-derives `isGeminiWebSearchEligible(model.id)`, so an explicit `true`
   cannot enable ineligible IDs such as Claude or Gemini 2.5. No protocol
   rule is needed because Claude IDs fail the predicate under any protocol
   and Gemini IDs on non-Gemini protocols already fail to chat.
8. Providers outside this policy keep their already-resolved capability
   unchanged (`resolveWebSearchServing` returns `undefined`).

### Databricks Native Routing (`databricks-helpers.ts`, `gemini-generate-content.ts`)

Databricks fronts many vendors behind one workspace and exposes native
passthrough APIs (Anthropic Messages, OpenAI Responses, Gemini
generateContent) alongside the universal OpenAI-compatible chat surface, on
either of two surfaces (classic Model Serving or the Unity AI Gateway). Unlike
`inferModelCapabilities`, routing here is genuinely provider-specific enough
to need its own entry point, `inferDatabricksModelProfile(input)`
(`src/model-capabilities/databricks-helpers.ts`) — it is **not** routed
through `inferModelCapabilities(providerId, modelId)`. `ai-provider-bridge`'s
`databricks-provider.ts` is its only caller; the equivalent bridge-side helper
this replaced (`model-capabilities/databricks-helpers.ts` in the bridge) was
deleted.

The input is the endpoint **structure** for every configured served entity
(not just the first), plus `surface: "serving" | "gateway"` — the pinned
decision from `ensureSurface` (see `memory-bank/architecture.md`). The output
is a Databricks-specific profile:

```ts
type DatabricksModelProfile =
  | { excluded: true }
  | {
      excluded: false;
      protocol: Protocol;
      vendor: string;
      capabilities: CompleteInferredModelCapabilities;
    };
```

`vendor` rides explicitly in the profile rather than in the capability types,
which deliberately omit identity metadata (the LiteLLM profile's `family`
field is the precedent). `{ excluded: true }` is a first-class outcome, not a
bad stamp: on the gateway surface, an endpoint whose entities cannot all serve
any supported native, unified Responses, or chat route has no route at all and
must not be listed. Unified Responses and chat are independent fallbacks: every
entity need advertise only the selected route's `api_types` entry (and gateway
v2 support), not both.

Classification rules, in order:

- **Structural + identity + (on gateway) advertised-surface eligibility.**
  Provider type alone is never sufficient: a Claude model on a
  provisioned-throughput or custom endpoint (no `foundation_model`, no
  eligible `external_model`) is not native-eligible; OpenAI Responses
  requires a recognized compatible family (`gpt-5*`, `gpt-4o*`); an
  unrecognized identity falls back to chat. On the gateway surface, every
  aggregated entity must additionally advertise the exact native `api_types`
  string for the selected protocol (`NATIVE_API_TYPES`); missing or unknown
  `api_types` also falls back to chat.
- **Gemini family rule**: `google-generative` is stamped only when the
  thinking variant is positively reconstructable from the **endpoint name** —
  the only identity `ModelClientChatParams` carries at chat time — **and** the
  served entity's own identity resolves to the same variant. Hosted
  pay-per-token names (`databricks-gemini-2-5-pro`, …) qualify (there the
  foundation-model name _is_ the endpoint name, so the two agree trivially);
  arbitrarily-named external Gemini endpoints fall back to `openai-chat`, as
  does a Gemini-named endpoint fronting something else (a Vertex Llama) or a
  different Gemini variant than its name suggests — either would be stamped
  with the wrong wire mapping. This reconstruction is
  `getGeminiGenerateContentProfile` (`src/model-capabilities/gemini-generate-content.ts`),
  a shared helper the classifier and `GeminiGenerateContentClient` both call
  — the same function decides whether a model may be stamped
  `google-generative` and how to build the wire `thinkingConfig`, so the
  stamp and the wire choice cannot disagree. It normalizes bare Gemini ids,
  OpenRouter-style prefixes, and Databricks naming (both pay-per-token
  `databricks-gemini-2-5-pro` and Unity Catalog `system.ai.gemini-2-5-flash`)
  to one rule table, and returns a **variant-granular** profile — not just
  the coarse 2.5/3.x family — because validity differs within 2.5 itself (Pro
  cannot disable thinking; Flash/Flash-Lite can; budget ranges and defaults
  differ per tier) and 3.x variants differ in which `thinkingLevel` values
  they accept.
- **Multi-entity rules**: endpoints can traffic-split across served entities.
  Every _configured_ entity participates (`traffic_config` is deliberately
  not read — splits change independently of the configuration observed here);
  the native route requires every entity to resolve to the same protocol
  (mixed/empty/ambiguous prefers unified MLflow Responses when every entity
  advertises it and is eligible, then falls back to `openai-chat` when chat is
  unanimously advertised); capabilities aggregate conservatively across
  same-protocol entities (minimum numeric limits, intersection of
  media-type/effort-level sets, boolean AND, `vendor`/`family` only when
  unanimous); and the whole computation is entity-order invariant.
- **Fallback stamps are always explicit**, never `undefined`: a gateway endpoint
  gets `mlflow-responses` when every entity advertises it and can stream tool
  arguments on that route (unlike GPT OSS), otherwise `openai-chat` wherever
  chat exists. A custom service (unknown model) gets `openai-chat` whenever chat is advertised, since it may route to GPT OSS, and `mlflow-responses` only when that is its sole route.
  `undefined` stays reserved for providers that made no
  routing decision at all.

**Two documented limitations, not fixed here:**

1. **Protocol-override capability staleness.** If a user overrides a model's
   protocol, the capabilities stay whatever was stamped for the _original_
   inferred protocol — `resolveModels` merges user capability overrides into
   the flat model object before `attachRouting`, so nothing downstream can
   tell a user-supplied capability value apart from an inferred one once
   merged, and no safe protocol-keyed mask can be built after that point.
   This is the same pre-existing limitation LiteLLM has, not a new one
   introduced for Databricks. A real fix needs a provenance/profile seam
   through the resolution pipeline and is tracked as follow-up work, not part
   of this feature.
2. **`vendor` scope.** The profile's `vendor` feeds bridge
   `ModelInfo.vendor` — a required field, consumed directly by Notebooks. The
   assistant monorepo overwrites `vendor` with the provider display name for
   _every_ provider (`NodeModelService.applyModelResolution`), so this
   profile's `vendor` never reaches assistant-side pricing/display logic
   today; preserving upstream vendor there is explicitly out of scope for
   this work and confined to `ai-lib`.

**Media types are masked on every route.** No Databricks route documents PDF
input: the OpenAI-compatible chat surface does not accept it, and the
[provider-native API matrix](https://docs.databricks.com/aws/en/machine-learning/model-serving/provider-native-apis)
documents native input as text + image for Anthropic Messages and OpenAI
Responses, and text + image + video + audio for Gemini generateContent. Both
the chat fallback and every native route therefore advertise the image set
only (`DATABRICKS_IMAGE_MEDIA_TYPES`), dropping the vendor tables'
`application/pdf`; Gemini's video/audio input is outside our capability
surface and is not advertised either.

**Hosted pay-per-token Responses endpoints advertise no thinking controls.**
Databricks documents `store` and `previous_response_id` as
[unsupported on pay-per-token foundation models](https://docs.databricks.com/aws/en/machine-learning/model-serving/query-openai-responses#limitations),
returning a 400 if specified, and our responses thinking mode sends
`store: false` plus an encrypted-reasoning round-trip whenever thinking is on.
External endpoints support the full Responses parameter set and keep the
table's levels.

**Non-native endpoints prefer the unified MLflow Responses API over chat
completions.** The gateway exposes `/ai-gateway/mlflow/v1/responses` alongside
`/ai-gateway/mlflow/v1/chat/completions`. It is a different API from the
`openai/v1/responses` **native passthrough**, which Databricks refuses for
models it does not proxy natively. When every served entity advertises
`mlflow/v1/responses` and can stream tool arguments on it, the endpoint is
stamped `mlflow-responses`. This routes to `{host}/ai-gateway/mlflow/v1` in the
SDK's Responses mode. The chat surface loses on all three counts that matter:
it rejects `store` and `max_completion_tokens`, and streams reasoning as a
`delta.content` block array that the OpenAI chunk schema cannot represent,
while Responses accepts those thinking controls and carries reasoning as
first-class items. On the chat
surface the OpenAI-compatible fetch (transform 7) collapses that array to its
text parts: the AI SDK otherwise rejects the whole chunk, and Databricks can
send tool call arguments in the same chunk as reasoning (GPT OSS on classic
serving completed every tool call with `{}`). With that transform in place the
block array no longer breaks tool calls, so the remaining reason to prefer
Responses here is reasoning fidelity: chat still discards the reasoning.

**GPT OSS is the exception: it stays on chat completions on the gateway.** Its
streamed `mlflow/v1/responses` output carries `function_call` items with
`arguments: ""` in every event (including `response.completed`) and no
argument deltas, so every tool call reaches the client as `{}`; the same
request non-streamed carries the arguments, and other hosted families (Qwen,
Llama) stream them fine. The classifier therefore withholds the
`mlflow-responses` stamp from `gpt-oss*` identities, and from custom services that also advertise chat (their name can't tell us whether GPT OSS is behind them, directly or as a fallback), and they fall back to
`openai-chat` (which they advertise). Chat completions is the better of two
imperfect routes rather than a clean one: it streams the arguments, but it has
also been observed to drop GPT OSS output entirely on large, tool-heavy
requests (observed 2026-09, on both surfaces; re-test before relaxing the
rule).

The stamp is **gateway-only**: classic serving has no unified Responses route
(`/serving-endpoints/responses` is native passthrough and refuses
non-passthrough models), so serving keeps `openai-chat`. The advertised
api_type is an exact gate — on a live workspace, every endpoint advertising it
answered 200 and the one that did not (`databricks-meta-llama-3-3-70b-instruct`)
answered 400.

Verified against a live gateway-enabled workspace: `"anthropic/v1/messages"` is
correct, and Anthropic Messages works on `/ai-gateway/anthropic/v1`,
`/serving-endpoints/anthropic/v1`, and the per-endpoint `ai_gateway_url` host
alike. Note that `api_types` itself is **undocumented** — it appears in
discovery responses but in neither the REST docs nor the SDK's
`FoundationModel` dataclass — so an observed roll-up is its only source of
truth.

The OpenAI and Gemini gateway `api_types` strings are confirmed from a captured
Unity Catalog model-services response (2026-11): `openai/v1/responses` and
`gemini/v1/streamGenerateContent`. Gemini lists unary (`generateContent`) and
streaming separately, and chat always streams, so the streaming type is the
one required. Do **not** "correct" `openai/v1/responses` to the `mlflow/v1/responses`
seen in a roll-up — they are different APIs, and the same model answers 200 on
one and 400 on the other. Gemini's Bearer auth is effectively settled by
Databricks' own example, which passes a dummy `api_key` and supplies
`Authorization: Bearer` through `http_options`. If Databricks renames them, routing degrades safely —
the native gate simply never passes, so those models stay on a working route
rather than a broken one.

### OpenCode Protocol Routing (`opencode-routing.ts`)

Like Databricks, OpenCode routing has its own entry point and is **not** routed
through `inferModelCapabilities`: `inferOpencodeProtocol(modelId, baseUrl)`
(`src/model-capabilities/opencode-routing.ts`) maps a catalog id plus the
resolved connection URL (which selects the Go or Zen product) to the documented
wire protocol, using exact product/model exceptions (none today) → anchored,
lowercase family rules → a Chat Completions fallback. The full mapping,
precedence, per-route authentication evidence, Gemini profile gating, and the
future-model maintenance procedure live in `memory-bank/opencodeRouting.md`;
the canonical sources are https://opencode.ai/docs/go.md and
https://opencode.ai/docs/zen.md (endpoint tables reviewed 2026-09-11 UTC).

Two separations are deliberate:

- **Routing vs. capabilities.** The protocol comes from OpenCode's documented
  endpoint tables; `opencode-helpers.ts` holds only probe-verified capability
  overrides and stamps no protocol (see the per-provider case above).
- **Product context vs. id-only inference.** `opencodeProductForBaseUrl`
  classifies only the two canonical API roots; an absent URL means the built-in
  default product, and an unrecognized proxy URL gets the conservative Chat
  Completions fallback rather than a guessed product.

## Shape Guard

`typechecks/shape-guard.typecheck.ts` holds compile-time assertions (type-checked
on every build, never emitted) that keep `ai-config`'s vocabulary compatible with
`ai-provider-bridge` **without an import edge**:

- `BUILTIN_PROVIDER_IDS` exactly matches the bridge's `PROVIDER_IDS`.
- Model-override metadata field names are a subset of the bridge's `ModelInfo` keys.
- `PROTOCOL_VALUES` is a subset of the bridge's `Protocol`.
- `CLIENT_KIND_VALUES` maps onto provider IDs, allowing for the non-identity
  mappings (`aws` → `bedrock`, `snowflake` → `snowflake-cortex`).
- `ai-config`'s `SUPPORTED_CUSTOM_CLIENT_KIND_VALUES` **equals**
  `ai-credentials/types`' list (the schema's custom discriminated union and the
  credential resolver must offer the same set of custom `type` values). The guard
  also asserts that list ⊆ `CLIENT_KIND_VALUES`.

One legacy assertion lives as a **runtime** test instead:
`ai-provider-bridge/src/__tests__/legacy-map-guard.test.ts` pins ai-config's
`LEGACY_CONNECTION_ROWS` against the derivation from `PROVIDER_MAP` +
`CONFIG_KEY_OVERRIDES` (every `apikey` provider except the snowflake/databricks
special cases, with `googleVertex` → `google-vertex` as the one declared
extra). `PROVIDER_MAP`'s declared type is deliberately non-literal, so this
cannot be a compile-time guard.

If the bridge adds a provider, the guard fails until `ai-config` is updated, and
vice versa. `ai-config` types like `ModelInfoLike` are satisfied structurally by
the bridge's `ModelInfo` — compatible by contract, not by import.

## Code Layout

| Location                                     | What it does                                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/vocabulary.ts`                          | Provider-ID / protocol / client-kind / reserved-key value tuples + type guards                                                                   |
| `src/schema.ts`                              | Zod schemas (full + enforced variants) for `providers.json`                                                                                      |
| `src/types.ts`                               | Types inferred from Zod + resolution outputs + branded `CustomProviderId` / `mintCustomProviderId`                                               |
| `src/defaults.ts`                            | Built-in provider connection defaults; `PROVIDER_CONNECTION_DEFAULTS`                                                                            |
| `src/enforce.ts`                             | `mergeEnforced()` deep-merge of enforced over user config                                                                                        |
| `src/resolve-enabled.ts`                     | `resolveEnabled()` enablement precedence ladder                                                                                                  |
| `src/resolve-connection.ts`                  | Internal baseUrl/endpoint resolution precedence                                                                                                  |
| `src/resolve-models.ts`                      | `resolveModels()` model selection + routing pipeline                                                                                             |
| `src/model-capabilities/*-helpers.ts`        | Per-provider capability tables (moved from the bridge, ai-lib#9); `gpt6-model-profile.ts` holds shared GPT-6 traits                              |
| `src/model-capabilities/infer.ts`            | `inferModelCapabilities()` — baseline + provider-family merge, Snowflake protocol rule                                                           |
| `src/model-capabilities/web-search.ts`       | `resolveWebSearchServing()` / `finalizeWebSearchCapability()` — hosted web-search capability finalization over the resolved serving context      |
| `src/index.ts`                               | Pure entrypoint exports                                                                                                                          |
| `src/node/paths.ts`                          | `AI_CONFIG_DIR`, `PROVIDERS_CONFIG_PATH`, enforced env-var name, lockfile path                                                                   |
| `src/node/types.ts`                          | Node seam option/result types (`LoadCatalogOptions`, `ProviderCatalogChange`, `Disposable`, …)                                                   |
| `src/resolve-catalog.ts`                     | `resolveProviderCatalog()` — pure deep resolver seam; owns the precedence stack + sealed-enforced invariant                                      |
| `src/explain-catalog.ts`                     | Internal explainer: per-key traces from the resolver's own fold, replayed with an observer                                                       |
| `src/config-trace.ts`                        | `ConfigLayerRef` / `ConfigLayerValue` / `ConfigValueTrace` / `ProviderCatalogExplanation`                                                        |
| `src/providers-config-safe-fields.ts`        | Schema-typed safe-field declarations; `maskProvidersConfigValue()` masks everything else                                                         |
| `src/portkey-connection.ts`                  | Portkey key-type vocabulary, `checkPortkeyConnection()`, `inferredPortkeyKeyType()` — the one owner of Portkey cross-field rules                 |
| `src/providers-config-invalid.ts`            | Browser-safe detail/phase types for invalid providers.json mutation failures                                                                     |
| `src/node/providers-config-invalid-error.ts` | `ProvidersConfigInvalidError` thrown by `mutateProvidersConfig()`                                                                                |
| `src/base-url.ts`                            | Legacy bare-host correction plus `normalizeOpenRouterBaseUrl()` / `OPENROUTER_DEFAULT_BASE_URL`, shared by OpenRouter discovery, chat, and forms |
| `src/edit-jsonc.ts`                          | Pure validation-free JSONC diff-to-edits transformer + JSON serialization normalization                                                          |
| `src/config-source.ts`                       | `ProviderConfigSource` + internal `ProviderConfigSourceProvider` loader machinery                                                                |
| `src/legacy-positron-settings/`              | PROVIDER-SETTINGS-MIGRATION: legacy settings map, translator, and internal source builders                                                       |
| `src/build-catalog.ts`                       | `buildCatalog()` — assemble `ResolvedProvider[]` from merged config + enablement layers (pure entry)                                             |
| `src/node/load-config.ts`                    | `loadConfigSourceReports()` / readers — silently assemble `{ source?, issues }` reports; compatibility wrapper renders and returns sources       |
| `src/node/parse-jsonc.ts`                    | Internal JSONC parser; comments/trailing commas, null-prototype object materialization, `SyntaxError` on invalid input                           |
| `src/node/parse-providers-config.ts`         | Internal strict `parseProvidersConfig()` mutation seam + tolerant `parseProvidersConfigTolerant()` read seam                                     |
| `src/node/load-catalog.ts`                   | Canonical `loadProviderCatalogReport()` seam, `explainProviderCatalog()`, and the bare-catalog `loadResolvedProviderCatalog()` wrapper           |
| `src/node/mutate-config.ts`                  | `mutateProvidersConfig()` — locked, atomic, serialized mutation                                                                                  |
| `src/node/watch-catalog.ts`                  | `watchResolvedProviderCatalog()` — watch, reload, diff, emit typed changes                                                                       |
| `src/node/index.ts`                          | Node entrypoint; re-exports pure entry + filesystem seams                                                                                        |
| `providers.schema.json`                      | Generated JSON Schema, exported for editor validation                                                                                            |
| `scripts/generate-schema.ts`                 | Regenerates `providers.schema.json` from the Zod schemas                                                                                         |

## Invariants & Design Decisions

- **Two entrypoints, clean boundaries**: pure logic (schema, vocabulary,
  resolution, the legacy settings translator) stays free of Node FS APIs so it
  runs in the browser and tests; only `ai-config/node` touches the filesystem.
  Nothing imports `vscode` — hosts inject a `LegacySettingsReader` instead.
- **No import edge to the bridge or credential store** — vocabulary
  compatibility is guaranteed by the shape guard instead.
- **Graceful degradation on load/watch reads** — a malformed or missing
  file never throws; silent readers return recoverable sources plus structured
  issues, and load/watch orchestrators own issue rendering.
- **Mutations never rewrite unreadable input** — filesystem, JSONC syntax, and
  schema-validation failures all reject before the mutator or writer runs.
- **Mutations preserve unrelated JSONC text** — path-local edits retain comments and formatting;
  touched duplicate keys reject, and value-identical results do not write.
- **`CustomProviderId` is branded** and only mintable through
  `mintCustomProviderId()`, after collision checks.
- **External builds** pass `external: true` to `buildCatalog()`, which skips
  `providers.custom` entries (the bundler aliases non-positai client code away,
  so custom providers would have no runtime client).
- **Cross-process write safety** is owned entirely inside `mutateProvidersConfig`
  (lockfile + serialization queue + atomic write); callers just supply a mutator.
