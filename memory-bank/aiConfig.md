---
title: ai-config Architecture
description: >-
  Design of ai-config, covering the providers.json schema, load, enforce,
  build and watch resolution pipeline, precedence ladders, read salvage
  and issues, legacy Positron settings, agentEngines, file I/O seams,
  shape guard, model capability inference, web-search finalization,
  Databricks and Gemini profiles, OpenCode routing. Consult before
  changing config or capabilities.
package: ai-config
---

# ai-config Architecture

## Overview

`ai-config` owns the full lifecycle of `~/.posit/ai/providers.json`: JSONC
parsing, schema validation, defaults, the resolution pipeline that turns a raw
file into an effective provider catalog, and the filesystem seams that load,
watch and mutate the file safely across processes. It also owns the shared model
capability tables (see Model Capability Inference below).

It is a dependency-light leaf. It does not import `ai-provider-bridge`,
`ai-credentials` or `vscode`. Vocabulary compatibility with the bridge is
enforced at compile time by a shape guard (see [Shape Guard](#shape-guard)), not
by an import edge. `packages/ai-config/README.md` owns the API reference
(entrypoints, exports, option types).

## Entrypoints

- `ai-config`: pure and browser-safe. Vocabulary, schemas, types, defaults,
  salvage, the pure report resolver, legacy translation and capability
  inference. Depends only on `zod`.
- `ai-config/jsonc`: `editJsonc` and `normalizeJsonValue`. Kept on its own
  subpath so unrelated consumers never bundle `jsonc-parser`.
- `ai-config/node`: re-exports the pure entry, plus the filesystem seams (load,
  explain, mutate, watch, path constants).
- `ai-config/providers.schema.json`: generated from the Zod schemas so editors
  can validate and autocomplete the file.

Legacy Positron settings reach the loader through two independent options,
`legacyPositronSettings` (an injected two-method reader for the user-set
channel) and `legacyPositronEnforcedSettings` (a boolean for the
`POSITRON_ENFORCED_SETTINGS` admin channel). No entry imports `vscode`, and the
map and translator live inside ai-config (see [Legacy Positron settings](#legacy-positron-settings-provider-settings-migration)).

Design points that are easy to miss:

- **`CustomProviderId` is branded.** `mintCustomProviderId()` is the only way to
  produce one, and it runs the collision checks.
- **`BEDROCK_DEFAULTS` is deliberately absent from `PROVIDER_CONNECTION_DEFAULTS`.**
  Layering a baked-in region into the resolved connection made it outrank a
  stored credential region downstream. A default-layer region would also pass
  auth readiness, so every install would fetch Bedrock models. Hosts still use
  it as a last resort when synthesizing credentials for a configured AWS
  profile. An AWS environment identity alone never makes Bedrock ready, though
  Positron applies the fallback when someone explicitly asks for a Bedrock
  session. The constant is exported for that and for the standalone configure
  form's default region. Do not "fix" the omission by adding Bedrock to the
  defaults map.
- **`readUserCustomProviderEntry`** is the narrow edit seam. It returns one full
  custom entry exactly as authored, before overlays or derivation. A missing
  file or entry returns `undefined`, a non-custom id raises
  `NonCustomProviderIdError`, and a present invalid or unreadable file rejects
  under strict mutation discipline instead of being salvaged. It stays on the
  Node entry because the raw entry can hold advanced fields that must be
  preserved server-side and never projected to a browser.

## Schema Structure

The `providers` map is tightened along two axes so a block rejects connection
sub-sections that don't apply to it, in both the Zod schema and the generated
JSON Schema:

- **Built-in providers are per-key, not a union.** Each built-in id is a
  distinct object key and the key is the discriminator. Built-in blocks carry no
  `type` field; the client kind comes from the bridge registry. Each key gets
  its own strict block, composed from the base connection fields plus only the
  capability sub-sections that provider carries.
- **Custom providers are a genuine discriminated union** on `type`, one variant
  per supported client kind, each carrying only its relevant sub-sections.

**Capability maps (single source of truth).** `BUILTIN_CONNECTION_SECTIONS` and
`CUSTOM_CONNECTION_SECTIONS` name which of `aws` / `azure` / `googleCloud` /
`snowflake` / `positaiLogin` each provider carries. Both are
`satisfies
Record<...>`, so a missing key is a compile error. `positaiLogin`
attaches to the built-in `positai` key only. `azure` attaches to the built-in
`ms-foundry` key only; custom `ms-foundry` providers stay required-API-key. Of
the custom kinds only `aws`, `google-vertex` and `snowflake` carry a cloud
section; the API-key kinds carry `apiKeyHelper` (below).

**Supported custom kinds are a subset of client kinds.** `providers.custom`
entries are restricted to `SUPPORTED_CUSTOM_CLIENT_KIND_VALUES`, a local mirror
of `ai-credentials/types`' list (no import edge; the shape guard keeps them
equal). Custom `anthropic`, `openai` and `gemini` are base-only variants with
required API-key auth. `portkey` is also base-only: shared connection and model
fields, none of the provider-specific sections. Product-bound kinds (`positai`,
`copilot`, `databricks`) are excluded because their login flows cannot be
represented by generic custom-provider auth. An unsupported `type` is an upfront
schema error, not a silent catalog-time drop.

**`positaiLogin`.** This sub-section is Posit-login-specific config, not generic
OAuth: the store backend derives Posit's device-authorization and token
endpoints from the bare `host` when it adapts the config into a device-code
grant. The auth-method, storage-key and status vocabulary stays `oauth`, a
different concept mapped at the host's Posit auth config seam.

**`azure` (Microsoft Foundry Entra ID).** All fields are optional and
non-secret. Defaults fill `authMode` and `scope`, so the resolved catalog always
carries both. Newer Foundry-scoped endpoints may want
`https://ai.azure.com/.default` instead of the default scope. Entra tokens are
acquired at runtime by `@azure/identity` in the bridge, so nothing secret is
stored.

**Scalar connection fields.** `BUILTIN_SCALAR_CONNECTION_FIELDS` is the one
definition of per-provider scalar fields the section machinery can't express. It
feeds both the strict per-key blocks and the permissive superset.

- `opencode.product` (`"go" | "zen"`) resolves to a base URL at catalog build
  and never reaches the bridge.
- `portkey.keyType` says what the stored API key is. `portkey` is a Portkey API
  key, for hosted Portkey, a proxy in front of it or a Portkey hybrid gateway.
  `upstream` is the upstream provider's own key, for a self-hosted open-source
  gateway that forwards it. Absent means "infer from `baseUrl`": the canonical
  hosted origin gives `portkey`, anything else `upstream`. It reaches the bridge
  as `ResolvedConnection.keyType`. The three connection modes this produces are
  in [providerGuide.md](providerGuide.md#protocol-dispatching-clients-gateway-providers).
  - An invalid `PORTKEY_KEY_TYPE` (for example `Portkey`) fails the whole env
    source's strict schema. Every env connection setting, including
    `PORTKEY_BASE_URL` and other providers' env vars, is dropped and an issue is
    reported, matching `MS_FOUNDRY_AUTH_MODE`.
  - The schema declares only the enum. Cross-field rules (URL required,
    `upstream` with a hosted URL is an error, a Portkey key must be present,
    hosted hostname only on the exact HTTPS origin) live in the pure
    `checkPortkeyConnection({ baseUrl, keyType, apiKeyPresent })`. They stay
    outside the strict schema so a bad combination never makes the file invalid.
    The bridge resolver runs the check on effective values; forms and mutators
    run it before writing.
  - `inferredPortkeyKeyType(baseUrl)` lets writers omit a `keyType` equal to
    what the URL implies, so older strict readers, which drop a block carrying
    an unknown field, keep the block.

**`apiKeyHelper` (command-supplied API key).** A provider block may name a
command that prints its key:
`{ command, args?, timeoutMs?, refreshIntervalMs?
}` (strict, non-secret).
`args` present means exec without a shell; absent means `command` is one shell
line. It is a capability section on the API-key built-ins and matching custom
kinds, but not on `snowflake-cortex` or custom `snowflake` (TOML selection
outranks a key) or the other non-key providers. ai-config only parses it and
carries it on `ResolvedConnection.apiKeyHelper`, never merged with defaults.
Running it is a host concern. A helper edit changes `connection`, so the catalog
diff reports it with no watcher-specific code.

**Strict validation vs. permissive working type.** Strictness is a parse-time
property. The inferred built-in blocks and `ResolvedConnection` stay a
permissive superset (all sub-sections optional), so reader and writer code is
union-agnostic. The enforced schemas stay loose too: built-in keys use the
superset block and custom `type` is optional (still constrained to supported
kinds when present). A discriminated union requires its discriminator, so full
validation runs on the merged result, and `recoverValidStack()` drops any
relaxed overlay that becomes invalid after merge.

### `agentEngines` (preview)

A root key next to `providers` configuring Posit Assistant's external agent
engines: a master `enabled` switch, `idleSessionMinutes`, `maxLiveSessions`,
`downloadBinaries`, the `claude` / `copilot` / `codex` blocks and
`acp.<agent-id>` entries (agent id `^[a-z][a-z0-9-]{0,31}$`). ai-config owns
only the shape and the layer merge. Meaning (defaults such as master-on and
engines-off, the gate, path resolution, engine ids) belongs to the host.

- **No defaults in the schema.** Every field is optional and unset stays unset
  through the merge, so the host applies its own defaults.
- **One schema for every layer.** The user file and env fragments share
  `agentEnginesSchema`; nothing needs relaxing except that an ACP entry's
  `command` is required in every layer (next point).
- **An ACP agent is a unit.** `deepMerge` replaces `agentEngines.acp.<id>`
  wholesale (a path check next to `apiKeyHelper`), so an admin's command never
  runs with a user's `args` or `env`. Hence `command` is required everywhere,
  and salvage drops a command-less entry at read time. `enabled` (default on;
  `false` keeps it configured but off) is part of the unit, so a higher layer's
  entry replaces it. The host applies the gate.
- **Salvaged field by field.** Each scalar, engine block and ACP agent is kept
  or dropped on its own, with a warning. An unknown key under `agentEngines`
  drops just that key.
- **Resolved outside provider recovery, in both directions.** The fold
  deliberately sits outside `recoverValidStack`. `resolveAgentEngines` folds
  every read source's block, not just the sources recovery kept, so an enforced
  master switch survives an unrelated provider problem in the same overlay.
  `mergeAndValidate` leaves `agentEngines` out, so an engine problem never drops
  an overlay's provider policy. The fold salvages each block itself, so a source
  built without salvage by a caller of the pure resolver still merges validly.
  The result is `agentEngines` on the report (`{}` when no layer sets one).
- **Provenance.** The same fold records which source decided the master switch
  and each built-in engine's `enabled` (`enforced` / `user` / `default` /
  `unset`), and which layer's entry won each resolved ACP agent (`enforced` /
  `user` / `default`, never `unset`). It is reported as `agentEnginesProvenance`
  on the report, the loaded report and each watch event. Hosts need it to decide
  whether a user write can change a flag or edit an agent, since an enforced
  `true` and a user `true` look identical as values.
- **Watcher.** A rebuild whose resolved `agentEngines` or provenance differs
  emits a change with `agentEnginesChanged: true`, even when no provider
  changed. With env layers fixed for a process, the reachable provenance-only
  change is user to default (deleting a user `true` that a defaults layer also
  sets).
- **Preview in the schema.** A writer whose ai-config predates the key refuses
  every edit to a file containing it, because the root schema is strict.

## Resolution Pipeline

Config flows through three stages: assemble sources, resolve, watch. Precedence
lives entirely inside the pure `resolveProviderCatalog({ sources })` seam; the
node entry only assembles sources.

1. **Assemble sources.** The sources are the user file (JSONC, salvaged into a
   full-schema-valid source), the `POSIT_AI_PROVIDERS_ENFORCED` and
   `POSIT_AI_PROVIDERS_DEFAULT` fragments (strict JSON, then the fragment
   salvage profile), the legacy Positron layers the loader opted into, and the
   host's `hostDefaults` fragment. `hostDefaults` is also kind `default`, read
   after the env defaults, for host-specific values such as the OAuth client id
   a host is registered under.
2. **Resolve.** Sources are ranked by kind and folded low to high, so the sealed
   enforced overlay can never be overwritten. Objects deep-merge per leaf key;
   `allow` and `deny` arrays wholesale-replace. Connection env vars are a
   resolver-owned source ranked below the two enforced kinds and above the rest,
   not a post-resolution overlay. `loadProviderCatalogReport()` is the canonical
   read seam and `loadResolvedProviderCatalog()` its bare-catalog wrapper.
3. **Watch.** The watcher follows the file and the legacy reader's change
   signal. It emits when a resolved value, connection provenance, `agentEngines`
   or its provenance, or the complete issue snapshot changes. Issue snapshots
   compare order-insensitively, so issue-only additions and empty clears emit
   while identical rebuilds stay quiet.

### Read salvage and report invariant

User-file reads are deliberately tolerant, while mutations are deliberately
strict. The tolerant parser shares JSONC syntax parsing with the strict parser,
then calls `salvageProvidersConfig`. Unknown root or provider keys, a
wrong-typed `$schema`, invalid built-in blocks and invalid custom entries are
dropped one whole block at a time with one issue; valid siblings survive.
Non-object roots or `providers` and unsupported versions degrade to `{}` because
their semantics are not safe to reconstruct. The final full-schema parse is a
runtime seal: downstream recovery may rely on the user source being valid on its
own. A seal failure degrades to `{}` with an error issue instead of throwing. A
malformed or missing file therefore never throws on load or watch; silent
readers return recoverable sources plus structured issues, and the load and
watch orchestrators own issue rendering.

**Env fragments use the fragment profile.** One internal walker has two
profiles. The user file uses the full profile: whole blocks are kept or dropped
and nothing is pruned. Admin env fragments use the fragment profile
(`salvageProvidersConfigFragment`), which keeps every rule the reader
understands. For each provider block, in order:

1. The raw block is scanned for unsafe keys, and a block holding a `__proto__`
   key is dropped with a warning.
2. `pruneUnknownKeys` removes keys absent from the schema at any depth, with one
   warning per key and its full path. It keeps record data keys (model ids,
   header names, custom provider names) and removes only record keys the key
   schema rejects (for example an unknown `endpoints` protocol).
3. The pruned block is validated against the fragment block schema. A wrong
   type, an unrecognized enum value or a wrong container shape drops that block
   with a warning.

Custom provider names are checked before their entries are copied. The
reconstructed fragment is then sealed with `providersConfigFragmentSchema`. Only
an unusable payload is ignored whole, as an error naming the env var: a
non-object root or `providers`, a `version` other than 1, or a seal failure (bad
JSON is handled by the reader first).

**Forward-compatibility gap.** A new allowed enum value for an existing setting
(a new custom `type`, a `protocol` value, an OpenCode product) counts as a bad
value to an older reader, so that provider's block is dropped while siblings
survive. This is a known, accepted gap.

**Reports and logging.** Every source reader returns the same
`{ source?, issues
}` report and never logs. Internal legacy Positron providers
report their current invalid keys on every read, including recurrence after a
fix; the exported `translateLegacyPositronSettings` compatibility function keeps
warn-once behavior. `resolveProviderCatalogReport` is silent and carries
overlay-drop issues; `resolveProviderCatalog` renders them for compatibility.
The one-shot node load renders its complete report once, while the watcher
renders only newly added or changed issues after snapshot comparison.

### Explaining the catalog (`explainProviderCatalog`)

`explainProviderCatalog(opts)` (node entry; `LoadCatalogOptions` without
`logger`) returns a `ProviderCatalogExplanation` for a settings report:

- `layers`: every layer read, highest precedence first, including the connection
  env vars.
- `entries`: one trace per key some layer sets, with the effective value, the
  rule (`highest-wins`) and each layer's value and status.
- `issues`: read and resolve issues. Each carries a `scope`, `"source"` for
  read-stage issues and `"providers"` for resolve-stage recovery drops that
  discarded only an overlay's provider configuration. It has no `message`, since
  parser text can quote the input; callers word issues from severity, scope,
  path and source.

It is read-only and silent, and shares the loader's single source assembly
(`readCatalogLayers`, called by both it and `loadProviderCatalogReport`), so it
sees exactly the sources a load resolves.

- **Read state.** The user file is `missing` (ENOENT), `invalid` (unreadable,
  bad JSONC or a whole-file salvage failure; a comment-only file is invalid),
  `empty` (sets no `providers` or `agentEngines` key, or is blank: zero bytes or
  whitespace only, with no issue) or `found`. Env payloads and legacy layers are
  `not set` when absent. `parseProvidersConfig` and
  `parseProvidersConfigTolerant` own the blank rule, so every reader and the
  mutation path agree.
- **No second copy of precedence.** `resolveProviderCatalogReport` and the
  explainer both run `foldProviderCatalog` (rank, recover, enablement layers,
  `agentEngines` fold). The explainer replays the same merge step
  (`foldConfigLayers`, also used by `mergeAndValidate` and the engine fold) with
  an observer: a leaf's winner is the layer holding it after the last step. So
  Snowflake's endpoint yield and whole-object replacement
  (`isReplacedWholePath`, shared with `deepMerge`) come out of the fold itself.
  Enablement uses `resolveEnabledDecision`, which `resolveEnabled` delegates to.
  `agentEngines` traces use the engine fold's layers, so an engine setting
  survives an overlay recovery dropped.
- **Statuses.** `effective`; `overridden` (a higher layer won); `no-effect` (an
  enforced layer won); `dropped` (its source was dropped by recovery, or nothing
  holds the leaf after the fold). Env values are tagged with their variable (for
  example `$OPENAI_BASE_URL`), read from the same mapping table as the env
  reader.
- **Masking.** `providers-config-safe-fields.ts` declares, typed against the
  schema's inferred types, which fields are shown (`safe`), shown without
  userinfo, query and fragment (`url`), or shown as `"<configured>"`
  (`apiKeyHelper`). `stripUrlSecrets` reads a URL with a host through `new URL`,
  so lenient spellings like `https:/user:pw@host` lose their userinfo, and
  otherwise keeps only the text after the last `@`. Everything else renders
  `"<masked>"` with keys kept, so a new schema field starts masked.
  `customHeaders.*` and every `agentEngines.acp.*` field are deliberately
  undeclared. Issue text never quotes parser or OS messages (an unreadable file
  names only its errno code).

### Connection provenance

`ResolvedProvider.connectionProvenance` is deliberately separate from runtime
`connection` values so consumers cannot spread metadata into SDK options.

- **Bedrock `aws.region`.** `environment` means ambient `AWS_REGION` is the only
  source; `configuration` means a user, legacy, admin or default source also
  declares it. An equal explicit value stays distinguishable from ambient-only
  state, so auth-readiness policy can stay conservative without reconstructing
  the precedence stack.
- **`ms-foundry`.** A per-field source (`user` / `enforced` / `environment` /
  `default`) for each UI-managed field: `azure.authMode`, `azure.scope`,
  `azure.tenantId` and `baseUrl`. It is the highest-precedence kept source that
  sets the field, so a form can disable each pinned control. `authMode` and
  `scope` fall back to `"default"`; `baseUrl` and `tenantId` are absent until a
  layer sets them.
- **`portkey`.** `keyType` and `baseUrl` sources the same way, so forms render
  env- or admin-owned fields read-only and saves can pin them
  (`isPinnedConnectionFieldSource` is the shared "environment or enforced"
  predicate). `portkey.keyTypeAfterUserClear` is the key type the kept stack
  yields with the user layer removed (absent when only the URL would decide).
  Like Snowflake's `valueAfterUserClear`, it stays visible while a user value
  hides it, so a save can tell whether omitting the user's `keyType` keeps its
  meaning.
- **`ollama` and `lmstudio`.** The source of `endpoint`, falling back to
  `"default"`. Hosts that store their own local endpoint let an `"enforced"` or
  `"environment"` source override it, even when its value equals the built-in
  one; a `"user"` or `"default"` source yields to the stored endpoint.

### Model selection (`resolveModels`)

`resolveModels(modelsBlock, discovered, providerConnection, context?)` is the
pure per-provider pipeline: discovery gate (`discovery: "auto" | "off"`), merge
discovered and `custom` models, apply `overrides`, `allow` filter (exclusive
allowlist), `deny` filter (always wins), attach routing (protocol and baseUrl),
then finalize web-search capability when a serving context is passed.

The optional `ModelResolutionContext` supplies provider-level context that
`ResolvedConnection` lacks:

- `providerId`: the built-in `opencode` provider recomputes its
  product-dependent inferred protocol under the full routing context. The
  discovery-time stamp knew only the provider URL, while a canonical model-level
  URL override can point at the other OpenCode product and change the documented
  route (see OpenCode Protocol Routing below).
- `webSearchServing`: the provider's web-search serving context. When present,
  each surviving model's final `supportsWebSearch` is computed after overrides
  and routing are resolved.

**Capacity overrides.** `maxContextLength`, `maxInputTokens` and
`maxOutputTokens` replace the corresponding values in both the resolved flat
model and its runtime-only `capabilityFacts`, so policy consumers see the
effective administrator limits rather than the original discovery facts.

### Precedence ladders

- **Enablement** (`resolveEnabled`): layers are checked highest to lowest
  (`enforced` > `legacy-positron-enforced` > `user` > `legacy-positron` >
  `default`), and a provider-specific value wins over that layer's default. A
  provider no layer mentions is enabled.
- **Connection**: enforced > legacy-positron-enforced > connection env vars >
  user file > legacy-positron > built-in defaults. Object keys deep-merge across
  layers, with two exceptions.
  - A provider block's `apiKeyHelper` is replaced wholesale by the highest layer
    (`isApiKeyHelperPath`, matched by position so a custom provider or model id
    named `apiKeyHelper` is unaffected). An enforced `{ command }` never
    inherits a user layer's `args` or `timeoutMs`.
  - Snowflake's endpoint: `snowflake-cortex`'s `baseUrl`, `snowflake.account`
    and `snowflake.host` resolve as one setting, decided by the highest layer
    (any kind, legacy included) that sets any of them. Lower layers' values for
    all three are dropped (`yieldSnowflakeEndpoint`). A per-key merge would let
    a lower `baseUrl` or `host`, which downstream URL derivation prefers, beat
    an env- or admin-pinned `account`. Within one layer the fields coexist and
    downstream prefers `baseUrl`. Other `snowflake` keys (`home`,
    `connectionName`) still merge per key, and custom `snowflake` entries are
    not covered.
- **Model protocol**: user config (override or custom) > provider protocol >
  inferred routing (OpenCode: recomputed per model from the effective routing
  URL) > discovered model inference.
- **Model endpoint**: model override or custom model > provider
  `endpoints[resolvedProtocol]` > discovered model `baseUrl` > provider-wide
  `baseUrl` > client default.

## Legacy Positron settings (PROVIDER-SETTINGS-MIGRATION)

`src/legacy-positron-settings/` is the fenced migration-window module. Every
piece is tagged `PROVIDER-SETTINGS-MIGRATION(legacy-positron)` and deletes
together when the legacy channels retire.

- `map.ts` is the single source of truth for which legacy setting maps to which
  providers.json key. Positron's migration uses its `legacySettingKeys()` as the
  something-to-migrate check, so a key missing there is never migrated. Where
  two generations of an enablement setting exist, the newer wins.
- `translate.ts` applies the map to a settings reader. It drops invalid values,
  corrects bare-host base URLs and turns model overrides into full custom models
  with `inferModelCapabilities` (user token limits win, and `maxContextLength`
  is at least the user's `maxInputTokens`). The migration records it returns
  redact header values to names.
- `sources.ts` builds the two runtime layers, each an independent opt-in used by
  both load and watch. `legacy-positron` (below `user`, watchable) needs the
  `legacyPositronSettings` reader. `legacy-positron-enforced` (the
  `POSITRON_ENFORCED_SETTINGS` payload, between `user` and `enforced`) needs
  `legacyPositronEnforcedSettings: true`. Without that option the env var is
  ignored even when set, and passing a reader never enables the enforced layer.

**Why there are two legacy layers.** Positron releases that migrate legacy
settings into providers.json do not clear them, because old builds and settings
sync still read the legacy channel. Keeping the `legacy-positron` fallback there
would silently resurrect a stale legacy value after a providers.json value is
cleared. Migrated hosts therefore pass only
`legacyPositronEnforcedSettings:
true` (admin enforcement keeps working), and
the assistant extension passes the reader only on pre-migration Positron.
Retiring either layer later is loader-internal, with no consumer edits.

## File I/O Seams

All three filesystem operations are deep modules: callers get safety guarantees
without managing locking, atomicity or watch lifecycle.

- **Load** splits syntax parsing from schema policy.
  `parseProvidersConfigTolerant` parses JSONC then salvages blocks; syntax and
  fs failures become sourced issues and `{}`. Readers are silent, and
  `loadProviderCatalogReport` renders the completed snapshot once.
  - **Severity policy.** Whole-source failures are errors with an empty path,
    because the source was discarded whole and offending key paths stay in the
    message prose. These are user-file syntax or read errors, whole-file salvage
    degrades (non-object root or `providers`, unsupported `version`),
    env-fragment parse failures and unusable env payloads, malformed legacy
    enforced settings, and resolver overlay drops from `recoverValidStack`.
    Per-key salvage drops are warnings carrying the dropped key's path. Env
    fragments add only warnings for partial drops: pruned unknown keys, blocks
    dropped for invalid values or unsafe keys, and rejected custom names.
  - `ConfigIssue` is a discriminated union encoding this contract (the error
    branch's path is `readonly []`). Whole-source issues are constructed only
    via `wholeSourceIssue` / `sourcedWholeSourceIssue`, so an error with a path
    is unrepresentable.
  - Hosts surface only error-severity issues in the UI. Warning drops are
    log-only because the file is shared across consumers with different provider
    vocabularies.
  - `parseJsonc` reports syntax errors as 1-based `line L, column C` (computed
    from the text, since `jsonc-parser` only carries offsets). Whole-source
    messages are source-agnostic (`Invalid JSONC: ...`) so hosts compose the
    user-facing "Failed to load \<path\>" prefix from source identity.
- **Watching a file.** `watchConfigFile` serves `providers.json` and hosts' own
  settings files, debouncing rapid edits. It pairs `fs.watch` with a poll of the
  file's metadata, because `fs.watch` can lose an edit for good: on macOS it
  returns before events flow, and libuv restarts the event stream shared by
  every directory watcher on a loop whenever one is added. A recheck after
  startup would therefore not be enough. A lasting change always arrives, at the
  next poll if its event was lost; intermediate states may not. Until the file's
  directory exists only the poll runs, so the first save there is a little
  slower. Watching a parent directory instead was rejected: that watcher has to
  be replaced on every change in the parent, which restarts the stream.
- **Watching the catalog.** Whoever installs the catalog must diff against what
  it installed. A second snapshot can disagree with it, for example when an edit
  is reverted between two reads, and then hides the change for good. So
  `watchProviderConfigSources` only signals, for hosts that load for themselves:
  subscribe, then load. `watchResolvedProviderCatalog` keeps the snapshot
  itself. Its `ready` resolves with the initial catalog, and its consumers must
  use that one rather than loading separately. It does not emit the initial
  load, and logs only newly added issues; clear-then-recur logs again.
- **Mutate failures are typed.** When the existing file fails to parse or
  validate, or the mutator's result fails validation, `mutateProvidersConfig`
  rejects with `ProvidersConfigInvalidError`: `configPath`, `phase`
  (`existing-file` | `proposed-result`) and `detail` (`syntax` with jsonc code,
  line and column, or `schema` with Zod issue paths and messages). These fields
  are secret-safe, so hosts may show them. `invalid_type` messages are rebuilt
  from the expected type, because Zod's own message can print a file-controlled
  `constructor.name`. Other built-in messages name only schema values or key
  names, and custom messages name keys only. The detail and phase types are
  browser-safe and exported from the pure entry; the class is node-only. Read
  failures (for example EACCES) stay plain errors. `parseJsonc` throws
  `JsoncSyntaxError`, a `SyntaxError` carrying the position.
- **Mutate** gives cross-process safety entirely inside `mutateProvidersConfig`
  (a file lock, an in-process queue per path, exclusive first creation and
  atomic rename), so callers just supply a mutator. It resolves `true` only if
  it wrote.
  - **Mutations never rewrite unreadable input.** After ensuring the file
    exists, strict `parseProvidersConfig` makes every read, JSONC syntax,
    unknown-key or schema failure abort before the mutator or writer runs;
    validation errors name offending paths.
  - **Blank-file seeding race.** Creation opens the file and writes the seed
    before taking the lock, so the file can be blank in between, or for good if
    the writer stops there. A mutation that finds it blank seeds it as if it had
    created it, writes through `atomicWrite` and returns `true`.
  - **Preserving text.** Existing files are edited through `editJsonc`, so
    unrelated comments, indentation and line endings survive. A write touching
    an ambiguous duplicate-key path rejects without fallback, and a
    value-identical result writes nothing. The edited bytes are reparsed,
    schema-validated and compared with the intended shape before the rename.
  - **`$schema`.** It is seeded with `PROVIDERS_SCHEMA_URL`, the hosted
    `providers.schema.json`. Editors resolve and cache that URL natively, so no
    local sidecar file or bundled schema bytes are needed. A locked migration in
    `performLockedMutation` rewrites the pre-hosting seed literal
    (`./providers.schema.json`) to the URL whenever it survives a mutation
    unchanged. A missing `$schema` stays missing, and any other value (including
    a mutator's own removal or replacement of the legacy value) is left alone.
    This migration is lazy and best-effort: it fires only on the next successful
    mutation of a given file.
  - **`migrateProvidersSchemaReference()`** is the proactive half, a one-shot
    startup migration exported from `ai-config/node`. Its unlocked pre-check
    reads the root `$schema` and returns silently on anything but an exact
    legacy match (missing file, read failure, invalid JSONC, non-object root),
    so later startups cost one `readFile`. Only a match takes the queue and
    lock, re-reads, re-checks and rewrites via `editJsonc`. It never rejects
    (failures past the pre-check log one warning), so hosts call it unguarded
    once before the initial catalog load.

**JSONC parsing.** The internal `src/node/parse-jsonc.ts` centralizes Node-side
JSONC parsing through the browser-safe `jsonc-parser`. It materializes the parse
tree with null-prototype objects so raw keys such as `__proto__` survive
unchanged for schema validation rather than mutating an intermediate object's
prototype. Strict parsing (mutation) and tolerant parsing (reads) are separate
named functions over it, with no mode flag. Machine-supplied environment
fragments keep strict `JSON.parse`.

## Model Capability Inference (`src/model-capabilities/`)

`ai-config` owns the per-provider capability tables and
`inferModelCapabilities(providerId, modelId)`, which turns a bare provider and
model id into provider facts and a complete operational capability set. They
live here so any consumer can synthesize capabilities without the bridge's
dependency tree (SDKs, the `vscode` peer). The bridge re-exports the table
helpers but keeps its Gemini Interactions profiles, which decide how
`GeminiClient` speaks one wire API and so are SDK routing logic. Display names
also live in the bridge.

Each table is a pure lookup from a provider-specific model id to a partial
capability set. The comments in each `*-helpers.ts` file own its rows, limits
and sources.

**Future-model fallbacks.** The Anthropic, OpenAI, and Gemini tables answer ids
newer than their rows with the newest known model, so every provider reusing
them benefits without an update.

- **Anthropic** takes the tier's entry with the greatest version at or below the
  requested one, so adding a model is one entry, which becomes its tier's new
  fallback. A date is never read as a minor version. Ids with no such entry, and
  pre-tier shapes (`claude-3-5-...`), use the legacy regex rules. An unknown
  tier gets the generic 200k window and the 64k default output, with no
  `family`.
- **OpenAI** maps a generation above `NEWEST_KNOWN_GPT_GENERATION` to a donor id
  (the newest `-mini` or `-nano` for those variants, otherwise the newest named
  flagship) and recurses, so the result is the donor's by construction. Bump the
  constants when a newer flagship or mini ships.
- **Gemini** uses `findGeminiVariantDonor` (`gemini-variant.ts`), which returns
  the same-variant known id with the greatest version at or below the requested
  one, plus whether that donor is the variant's **newest**. The table ignores
  the newest flag. The bridge's Interactions profiles inherit only from the
  newest donor (see [geminiInteractions.md](geminiInteractions.md)). Ids with no
  recognized variant or donor use the version-family regex rules.

Inherited values are reported as ordinary table values, with no "inferred"
marker, so they drive context budgeting. Accepted cost: a new model that shrinks
a limit or drops a thinking level fails requests until a row is added.

**Shared GPT-6 traits** live in the private `gpt6-model-profile.ts`. It owns the
traits that hold on every endpoint: family, tools, image and PDF input,
tool-result images and reasoning levels. The OpenAI and Bedrock Mantle tables
layer token limits, protocol and web search on top. The profile must never carry
limits, routes or eligibility, because a published OpenAI capacity is not an
assumed Bedrock capacity. A provider overrides a shared trait only for an
evidenced endpoint difference. GPT-5 and gpt-oss rules stay per-provider because
their reasoning lists and routing already differ.

Only GPT-6 models whose OpenAI pages document `none` offer `off`; every other
GPT-6 id, including unknown future ones, drops it. Guessing toward no `off`
costs little: with built-in metadata the host maps a stored `off` to the lowest
level, so the model spends some reasoning tokens. Guessing toward `off` would
make Mantle Responses send a `none` the endpoint rejects. (Direct OpenAI omits
the effort instead, leaving the model's default.)

### `inferModelCapabilities(providerId, modelId)`

The result has two views:

- `facts` are what the provider or table actually knows.
- `operational` is a complete set a host can act on, with a conservative
  `GENERIC_BASELINE` filling the gaps.

The completed fields also appear at the top level for older consumers. New
policy code must choose `facts` or `operational` explicitly instead of reading a
fallback number as published metadata.

Every provider case mirrors the static capabilities the bridge's provider
builder declares. Where a builder derives values from live API responses (Vertex
token limits, for example), inference approximates with the family table and
keeps feature flags conservative.
**Understating a capability degrades gracefully; overstating it breaks requests.**
Providers with no rule (`ms-foundry`, `openai-compatible`, custom ids) stay at
the baseline, because their endpoints are unknown.

Decisions behind the less obvious cases:

- **`bedrock`** tries the Mantle OpenAI-family table, then
  `getBedrockRuntimeModelCapabilities`. Direct discovery, inference and the
  Connect gateway all use that one Runtime lookup, so they agree on every fact
  it answers. Where it gives no limits, each caller applies its own fallback.
  Mantle rules exclude safeguard and unknown ids rather than guess. GPT-5.6
  publishes a combined context window but no input or output limit, so those
  stay unknown. A GPT-6 id without a published AWS model card gets
  `GPT6_UNPUBLISHED_LIMITS`, because without an output fact the host sends its
  generic output cap, which high-effort reasoning can exhaust. Add a
  `GPT6_PUBLISHED_LIMITS` row only from an AWS model card.
- **`openai`** derives `maxInputTokens` as the context window minus the reserved
  output budget (`openaiMaxInputTokens()`).
- **`gemini`** layers hosted-Gemma rules (`getGeminiApiModelCapabilities`) over
  the shared Gemini table. The shared table deliberately rejects bare `gemma-*`
  ids, because provider-agnostic core inference and VS Code LM discovery also
  use it and hosted-endpoint semantics don't apply there. The Posit AI Pass and
  vLLM Gemma contract is separate, in `gemma-helpers.ts`.
- **`deepseek`** publishes no separate context window, so `maxContextLength`
  equals `maxInputTokens`.
- **`google-vertex`** strips resource prefixes
  (`publishers/<publisher>/models/...`), then uses the Gemini or Anthropic
  table.
- **`snowflake-cortex`** membership is decided by discovery, not here. The
  bridge lists the rows of `SHOW CORTEX BASE MODELS` that the upstream Anthropic
  and OpenAI tables recognize and whose lifecycle isn't `EOL`, `LEGACY` or
  `INTERNAL`, so widening those tables widens discovery.
  `SNOWFLAKE_CORTEX_CATALOG` is only the fallback for when that query can't run
  or lists nothing, and the set the Cortex rate card must price.
  - Limits come from the upstream tables. An unrecognized id gets conservative
    fallbacks instead; the Anthropic helper's optimistic 64k output default for
    unknown tiers is deliberately not used.
  - There is no output-versus-window guard, because every upstream rule leaves a
    positive input budget. Accepted cost: if Cortex caps a window below the
    upstream figure, as it has for GPT-5, a long conversation hits a request
    error instead of being trimmed earlier.
- **`opencode`** stamps **no protocol**. The same model can be Messages on Go
  and Chat on Zen, as MiniMax is, and this entry point has no product context,
  so an answer from the id alone would be invented. See
  [opencodeRouting.md](opencodeRouting.md).

One derivation sits above the per-family lookup. The Anthropic and Gemini tables
list `supportedInputMediaTypes` (image MIME types) but never set
`supportsImages`, so `completeCapabilities()` lifts `supportsImages` to `true`
when a table leaves it unset and lists an `image/*` type. Otherwise the baseline
`false` would win for models that plainly accept images. A table's explicit
value (such as GPT-3.5's `false`) is never overridden.

### Web-search capability finalization (`web-search.ts`)

Discovery and the capability tables report _intrinsic_ model metadata. Whether a
model may advertise the hosted web-search toggle depends on the resolved serving
context: effective route and endpoint, provider kind, AWS region and FIPS
policy. That context exists only after `resolveModels()` has applied overrides
and routing. `web-search.ts` owns this final step so every host computes the
same `supportsWebSearch` from the same inputs. Its header comment lists the
policy rule by rule.

What hosts must supply:

- `resolveWebSearchServing(provider, facts)` builds the context, or returns
  `undefined` for a provider outside the policy, whose models keep their
  already-resolved capability.
- `facts` must come from the host's _effective_ credentials: the catalog
  connection overlaid on the stored credential, exactly what the client is built
  with. A stored base URL, AWS region or profile that the catalog lacks still
  changes where requests go.
- The async AWS FIPS read is the host's job (the bridge's
  `resolveBedrockTransport`). An unknown flag fails closed, because request-time
  transport resolution may still discover FIPS.
- The explicit `supportsWebSearch` override is passed to
  `finalizeWebSearchCapability` separately from the discovered value, so a
  deliberate opt-in or opt-out survives.

What the policy guarantees:

- An explicit `false` always wins.
- An explicit `true` can opt in only a redirected or custom OpenAI endpoint on
  the Responses route, where the gateway may genuinely serve search. On Bedrock,
  Gemini and Vertex it can't manufacture eligibility: family and version are
  re-derived from the model id, never read from the possibly overridden record.
- Bedrock's region list is deliberately narrower than Mantle inference
  availability. A new region needs AWS documentation.
- Gemini API search exists only on Google's hosted Interactions endpoint, so
  redirected and custom Gemini endpoints never advertise it. Why Gemini 2.x is
  excluded is in [geminiInteractions.md](geminiInteractions.md).

### Databricks Native Routing (`databricks-helpers.ts`, `gemini-generate-content.ts`)

Databricks fronts many vendors behind one workspace. It exposes native
passthrough APIs (Anthropic Messages, OpenAI Responses, Gemini generateContent)
next to the universal OpenAI-compatible chat surface, on either of two surfaces:
classic Model Serving or the Unity AI Gateway. Routing here is provider-specific
enough to need its own entry point, `inferDatabricksModelProfile(input)`, which
is **not** routed through `inferModelCapabilities`. The bridge's
`databricks-provider.ts` is its only caller. The surface pin, dispatch, and
discovery live in [architecture.md](architecture.md). This section owns the
classification.

The input is the endpoint **structure** of every configured served entity, plus
the pinned surface. The output is either `{ excluded: true }` or a protocol,
vendor and complete inferred capabilities.

`vendor` rides in the profile rather than in the capability types, which
deliberately omit identity metadata (the LiteLLM profile's `family` field is the
precedent). The profile's `vendor` feeds the bridge's required
`ModelInfo.vendor`. A host may later overwrite `vendor` with the provider
display name, as the Posit Assistant model service does for every provider.
Consumers that need the upstream vendor, such as Positron Notebooks, read the
bridge's value directly. Preserving it through a host's own display and pricing
is outside this contract.

`{ excluded: true }` is a first-class outcome, not a bad stamp. On the gateway
surface, an endpoint whose entities cannot all serve any supported native,
unified Responses, or chat route has no route at all and must not be listed.
Unified Responses and chat are independent fallbacks: every entity need
advertise only the selected route's `api_types` entry (and gateway v2 support),
not both.

Classification rules, in order:

- **Structural + identity + (on gateway) advertised-surface eligibility.**
  Provider type alone is never sufficient. A Claude model on a
  provisioned-throughput or custom endpoint (no `foundation_model`, no eligible
  `external_model`) is not native-eligible. OpenAI Responses requires a
  recognized compatible family (`gpt-5*`, `gpt-4o*`). An unrecognized identity
  falls back to chat. On the gateway surface, every aggregated entity must also
  advertise the exact native `api_types` string for the selected protocol
  (`NATIVE_API_TYPES`). Missing or unknown `api_types` also falls back to chat.
- **Gemini family rule.** `google-generative` is stamped only when the thinking
  variant is positively reconstructable from the **endpoint name** (the only
  identity `ModelClientChatParams` carries at chat time) **and** the served
  entity's own identity resolves to the same variant. Hosted pay-per-token names
  (`databricks-gemini-2-5-pro`) qualify, since the foundation-model name is the
  endpoint name and the two agree trivially. Arbitrarily named external Gemini
  endpoints fall back to `openai-chat`. So does a Gemini-named endpoint fronting
  something else (a Vertex Llama) or a different Gemini variant than its name
  suggests, because either would get the wrong wire mapping. One function,
  `getGeminiGenerateContentProfile` (`gemini-generate-content.ts`), decides both
  whether a model may be stamped `google-generative` and how
  `GeminiGenerateContentClient` builds the wire `thinkingConfig`, so the two
  can't disagree. Its profile is **per variant**, not per family, because 2.5
  tiers differ in budget range and whether thinking can be disabled, and 3.x
  variants differ in the levels they accept.
- **Multi-entity rules.** Endpoints can traffic-split across served entities.
  - Every _configured_ entity participates. `traffic_config` is deliberately not
    read, because splits change independently of the configuration observed
    here.
  - The native route requires every entity to resolve to the same protocol.
    Mixed, empty, or ambiguous results prefer unified MLflow Responses when
    every entity advertises it and is eligible, then fall back to `openai-chat`
    when chat is unanimously advertised.
  - Capabilities aggregate conservatively across same-protocol entities: minimum
    numeric limits, intersection of media-type and effort-level sets, boolean
    AND, and `vendor` or `family` only when unanimous.
  - The whole computation is entity-order invariant.
- **Fallback stamps are always explicit**, never `undefined`. A gateway endpoint
  gets `mlflow-responses` when every entity advertises it and can stream tool
  arguments on that route (unlike GPT OSS), otherwise `openai-chat` wherever
  chat exists. A custom service (unknown model) gets `openai-chat` whenever chat
  is advertised, since it may route to GPT OSS, and `mlflow-responses` only when
  that is its sole route. `undefined` stays reserved for providers that made no
  routing decision at all.

**Accepted limitation: protocol-override capability staleness.** If a user
overrides a model's protocol, the capabilities stay whatever was stamped for the
_original_ inferred protocol. `resolveModels` merges user capability overrides
into the flat model object before `attachRouting`, so nothing downstream can
tell a user-supplied capability value from an inferred one, and no safe
protocol-keyed mask can be built after that point. LiteLLM has the same
limitation. A real fix needs a provenance or profile seam through the resolution
pipeline.

**Media types are masked on every route.** No Databricks route accepts PDF
input. The OpenAI-compatible chat surface does not, and the
[provider-native API matrix](https://docs.databricks.com/aws/en/machine-learning/model-serving/provider-native-apis) documents native input as text and image for Anthropic Messages and OpenAI
Responses, and text, image, video, and audio for Gemini generateContent. The
chat fallback and every native route therefore advertise the image set only
(`DATABRICKS_IMAGE_MEDIA_TYPES`), dropping the vendor tables' `application/pdf`.
Gemini's video and audio input is outside the capability surface and is not
advertised either.

**Hosted pay-per-token Responses endpoints advertise no thinking controls.**
Databricks documents `store` and `previous_response_id` as
[unsupported on pay-per-token foundation models](https://docs.databricks.com/aws/en/machine-learning/model-serving/query-openai-responses#limitations), returning a 400 if specified. Responses thinking mode sends `store: false`
plus an encrypted-reasoning round-trip whenever thinking is on. External
endpoints support the full Responses parameter set and keep the table's levels.

**Non-native endpoints prefer the unified MLflow Responses API over chat completions.**
The gateway exposes `/ai-gateway/mlflow/v1/responses` next to
`/ai-gateway/mlflow/v1/chat/completions`. It is a different API from the
`openai/v1/responses` **native passthrough**, which Databricks refuses for
models it does not proxy natively. When every served entity advertises
`mlflow/v1/responses` and can stream tool arguments on it, the endpoint is
stamped `mlflow-responses`, which routes to `{host}/ai-gateway/mlflow/v1` in the
SDK's Responses mode. Chat loses on all three counts that matter:

- It rejects `store` and `max_completion_tokens`, while Responses accepts those
  thinking controls.
- It streams reasoning as a `delta.content` block array that the OpenAI chunk
  schema cannot represent, while Responses carries reasoning as first-class
  items.
- Databricks can send tool-call arguments in the same chunk as that reasoning
  (GPT OSS on classic serving completed every tool call with `{}`).

On the chat surface, the OpenAI-compatible fetch transform collapses the
reasoning block array to its text parts. Without it the AI SDK rejects the whole
chunk. With it, tool calls survive, so the remaining reason to prefer Responses
is reasoning fidelity: chat still discards the reasoning.

**GPT OSS is the exception: it stays on chat completions on the gateway.** Its
streamed `mlflow/v1/responses` output carries `function_call` items with
`arguments: ""` in every event (including `response.completed`) and no argument
deltas, so every tool call reaches the client as `{}`. The same request
non-streamed carries the arguments, and other hosted families (Qwen, Llama)
stream them fine. The classifier therefore withholds the `mlflow-responses`
stamp from `gpt-oss*` identities, and from custom services that also advertise
chat, since their name cannot tell us whether GPT OSS is behind them, directly
or as a fallback. They fall back to `openai-chat`. Chat is the better of two
imperfect routes, not a clean one: it streams the arguments, but it can drop GPT
OSS output entirely on large, tool-heavy requests (seen on both surfaces).
Re-test before relaxing the rule.

The `mlflow-responses` stamp is **gateway-only**. Classic serving has no unified
Responses route (`/serving-endpoints/responses` is native passthrough and
refuses non-passthrough models), so serving keeps `openai-chat`. The advertised
`api_type` is an exact gate: on a live workspace every endpoint advertising it
answered 200, and the one that did not
(`databricks-meta-llama-3-3-70b-instruct`) answered 400.

`api_types` itself is **undocumented**. It appears in discovery responses but in
neither the REST docs nor the SDK's `FoundationModel` dataclass, so an observed
roll-up is the only source of truth. Verified gateway strings:

- `anthropic/v1/messages`. Anthropic Messages works on
  `/ai-gateway/anthropic/v1`, `/serving-endpoints/anthropic/v1`, and the
  per-endpoint `ai_gateway_url` host alike.
- `openai/v1/responses` and `gemini/v1/streamGenerateContent`, from a captured
  Unity Catalog model-services response. Gemini lists unary (`generateContent`)
  and streaming separately, and chat always streams, so the streaming type is
  the one required.

Do **not** "correct" `openai/v1/responses` to the `mlflow/v1/responses` seen in
a roll-up. They are different APIs, and the same model answers 200 on one and
400 on the other. Gemini's Bearer auth is settled by Databricks' own example,
which passes a dummy `api_key` and supplies `Authorization: Bearer` through
`http_options`. If Databricks renames an `api_types` string, routing degrades
safely: the native gate never passes, so the endpoint drops to the next route it
advertises, or is excluded if there is none, instead of being sent to a broken
one.

### OpenCode Protocol Routing (`opencode-routing.ts`)

Like Databricks, OpenCode routing has its own entry point and is **not** routed
through `inferModelCapabilities`. `inferOpencodeProtocol(modelId, baseUrl)` maps
a catalog id plus the resolved connection URL (which selects the Go or Zen
product) to the documented wire protocol: exact product/model exceptions, then
anchored lowercase family rules, then a Chat Completions fallback. Precedence,
per-route authentication, Gemini profile gating and the future-model procedure
are in [opencodeRouting.md](opencodeRouting.md).

Two separations are deliberate:

- **Routing vs. capabilities.** The protocol comes from OpenCode's documented
  endpoint tables. `opencode-helpers.ts` holds only probe-verified capability
  overrides and stamps no protocol (see the `opencode` case above).
- **Product context vs. id-only inference.** `opencodeProductForBaseUrl`
  classifies only the two canonical API roots. An absent URL means the built-in
  default product, and an unrecognized proxy URL gets the conservative Chat
  Completions fallback instead of a guessed product.

## Shape Guard

`typechecks/shape-guard.typecheck.ts` holds compile-time assertions,
type-checked on every build and never emitted, that keep `ai-config`'s
vocabulary compatible with `ai-provider-bridge` without an import edge. If the
bridge adds a provider, the guard fails until `ai-config` is updated, and vice
versa. Types such as `ModelInfoLike` are satisfied structurally by the bridge's
`ModelInfo`: compatible by contract, not by import.

- `BUILTIN_PROVIDER_IDS` exactly matches the bridge's `PROVIDER_IDS`.
- Model-override metadata field names are a subset of the bridge's `ModelInfo`
  keys.
- `PROTOCOL_VALUES` is a subset of the bridge's `Protocol`.
- `CLIENT_KIND_VALUES` maps onto provider IDs, allowing the non-identity
  mappings (`aws` to `bedrock`, `snowflake` to `snowflake-cortex`).
- `SUPPORTED_CUSTOM_CLIENT_KIND_VALUES` equals `ai-credentials/types`' list, so
  the schema's custom discriminated union and the credential resolver offer the
  same custom `type` values. The guard also asserts that list is a subset of
  `CLIENT_KIND_VALUES`.

One legacy assertion is a runtime test instead:
`ai-provider-bridge/src/__tests__/legacy-map-guard.test.ts` pins ai-config's
`LEGACY_CONNECTION_ROWS` against the derivation from `PROVIDER_MAP` plus
`CONFIG_KEY_OVERRIDES` (every `apikey` provider except the snowflake and
databricks special cases, with `googleVertex` to `google-vertex` as the one
declared extra). `PROVIDER_MAP`'s declared type is deliberately non-literal, so
this cannot be a compile-time guard.
