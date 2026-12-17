---
title: ai-provider-bridge Architecture
description: Architecture of ai-provider-bridge -- entrypoints, invariants, code layout, credential system, VS Code LM integration, and client-side token usage estimation for vscode.lm providers (e.g. Copilot) that report no usage.
package: ai-provider-bridge
---

# Package Architecture

## Overview

`ai-provider-bridge` is a platform-neutral package that owns the provider infrastructure: the plugin registry, model clients, provider registration modules, and credential access abstractions. It decouples LLM provider integration from both Node platform layers and the VS Code extension host.

## Entrypoints

| Entrypoint                              | What it exports                                                                                                                                                                                                                                                                                                                                                                                                                                                   | vscode dependency? |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `ai-provider-bridge`                    | `ProviderRegistry`, `ModelClient` interface, `StepLogger` interface, `CredentialProvider` interface, `createCachedModelFetcher`, `PROVIDER_MAP`, `MAPPED_PROVIDER_IDS`; re-exports the model capability helpers (`getAnthropicModelCapabilities`, `getGeminiModelCapabilities`, `getOpenAIModelCapabilities`, `openaiMaxInputTokens`, `getPositAiModelCapabilities`) from `ai-config`, plus its own `getGeminiInteractionsProfile`/`hasGeminiInteractionsProfile` | No                 |
| `ai-provider-bridge/providers`          | `register*Provider()` functions (14), all model client classes, AI SDK helpers, `openai-compat-fetch`, provider test utilities                                                                                                                                                                                                                                                                                                                                    | No                 |
| `ai-provider-bridge/positron`           | `VscodeLmClient`, `listVscodeLmModels()`, `fromAiMessages2()`, LM helpers, `isProviderId()`, `toProviderId()`, `CONFIG_KEY_OVERRIDES` (**no** `PositronCredentialProvider` — removed in Phase 7; the VS Code auth backend is `createPositronBackend` from `ai-credentials/positron`)                                                                                                                                                                              | **Yes**            |
| `ai-provider-bridge/credential-shaping` | `shapeCredentials()`, `CredentialConfig`, `CONFIG_KEY_OVERRIDES` -- pure credential shaping, browser-safe (no vscode, AI SDK, or node builtins); consumed by Positron's renderer facade                                                                                                                                                                                                                                                                           | No                 |
| `ai-provider-bridge/headless`           | `createHeadlessProviders({ logger, userAgent, catalog: { envVars, configPath? } })` -- loads and watches the provider catalog as plain data, reports auth mappings, lists models from a raw session token with model policy applied (`{ credentialed, models }`), streams chat with cancellation; credential shaping is internal                                                                                                                                  | No                 |

## Invariants

- Root entrypoint **must not** import `vscode`
- Root entrypoint **must not** import any consumer package
- `/positron` entrypoint may import `vscode`
- Consumer packages (host applications) depend on `ai-provider-bridge`, **never** the reverse

## Package Charter

The bridge owns **wire protocols, transport quirks, credentials, and model discovery**. It does
not own host policy: cache placement, model-capability eligibility rules, and pricing decisions
belong to consumers. Capabilities arrive as **explicit per-request chat params**
(`supportsImages`, `usesExplicitPromptCaching`, …), never inferred from model IDs inside a
client. Exception: `PositAiClient` reads ai-config's Model APIs table
(`getModelApisModelCapabilities`) to decide how to send thinking "off" (Baseten's
`reasoning_effort: "none"`), because that table is the same source that decides whether "off"
is offered. Do not extend this to other capabilities without revisiting the charter. A client
acts only on the params it is handed; when a param is absent the provider's
default behavior applies, so a client that ignores a capability param is correct by default.
Clients may still veto a host instruction on transport grounds (e.g. `BedrockClient` honors the
explicit prompt-caching opt-in only on its Mantle Responses route) — that is wire knowledge, not
policy. Whenever the effective decision is "no explicit caching", `openai.promptCacheBreakpoint`
markers are defensively stripped from the request-local message copy so a marker can never reach
an endpoint that was not opted in.

That behavior lives in one seam, `prepareExplicitOpenAIRequest`
(`src/model-clients/openai-prompt-caching.ts`), which returns the request-local messages **and**
the `promptCacheKey` to send. The OpenAI and Bedrock clients call it **unconditionally**, handing
it their already-resolved `enabled` decision (host opt-in plus any transport veto) rather than
branching on it; the strip helper is private to the module, so there is no way to take the
"no caching" path without going through the seam. Three wire invariants it owns:

- **`prompt_cache_key` is bounded to 64 characters** — OpenAI rejects anything longer with an
  HTTP 400. The seam projects `metadata.sessionId` into that space: verbatim at ≤ 64 chars,
  SHA-256 hex digest (exactly 64) otherwise, so a conversation keeps a stable key across turns.
  Hosts may send arbitrarily long session IDs (Posit Assistant's subagent lineage IDs are
  colon-joined UUIDs, well past 64); **clients must never pass a raw session ID as a cache key**,
  and the projection is deliberately private to the seam.
- **Key presence and breakpoint eligibility cannot drift** — no session ID means no key _and_ a
  full marker strip, decided in one place rather than re-derived per client.
- **No breakpoint on an empty block** — Bedrock Mantle rejects `prompt_cache_breakpoint` on an
  exactly empty `input_text` with an HTTP 400 (direct OpenAI accepts it). On the Responses path the
  seam strips the marker from empty scalar tool output (which `@ai-sdk/openai` would otherwise wrap
  as one empty block), moves a `content` output's wrapper marker onto its last block with content
  (non-empty text, or any image/file part, including ID-backed `file-id`/`image-file-id`), and
  strips markers placed directly on empty text parts, whatever placed them. Whitespace counts as
  content. Non-empty marked scalar output passes through; the SDK (≥ 3.0.106) wraps it.

Discovery may report prices a server states as facts on `ModelInfo.reportedTokenRates`, as it
reports `capabilityFacts`, because only discovery knows each model's route. Posit Connect's
discovery reads its AI Gateway's default prices and admin overrides
(`fetchConnectGatewayRates`) and stamps the effective rates on models that pass a usage-parity
rule (`GATEWAY_RATE_PARITY`, empty until live checks record passing models). Pricing policy
(how cost is computed, what an unknown price means, precedence over static tables) stays with
consumers.

### Default product User-Agent

`ProviderRegistry` owns the host's product identity. `registerAllProviders()` passes the one
`userAgent` from its config to the Posit AI Pass client and sets the same value as the registry default,
and all three credential handoff methods (`getModelsForProvider`, `getClientForProvider`, and
`getClientForProviderOrKind`) add it to `customHeaders` immediately before invoking a fetcher or
factory. The value is late-bound: a host may call `setDefaultUserAgent()` again, and subsequent
requests use the latest value without rebuilding registrations. A non-empty case-insensitive
`User-Agent` already present in `customHeaders` wins over the default.

The gate is type-driven: every `HeaderCarryingCredentials` variant
(`Exclude<ProviderCredentials, OAuthCredentials>`, in `src/custom-headers.ts`) carries
`customHeaders` and receives the default — API key, Azure Entra, AWS, Google Cloud, and local.
Only OAuth passes through unchanged (Posit AI Pass gets the identity directly). A new credential variant is header-carrying by default,
and the compiler flags every `customHeaders` read if it lacks the field. The injected credentials
are built per call and never written back; the credential store projects AWS fields explicitly so
an enriched value passed to a `replace` mutation cannot persist headers.

How each transport delivers it:

- **Direct AI SDK clients** (Anthropic, OpenAI, Gemini, Bedrock, Vertex, LM Studio via
  `OpenAIClient`) pass the identity through the SDK's `headers` option; the SDK appends its
  library tokens.
- **Fetch middleware** sees the SDK's existing User-Agent later, so `additiveHeaders` and
  `additiveHeaderRecord` prepend the product identity there; the merge is idempotent.
- **Ollama chat**: ollama-js discards any supplied header that matches one of its defaults and
  restores `User-Agent: ollama-js/...`, so `OllamaClient` wraps the `fetch` it hands to
  `createOllama` and merges with `additiveHeaders` after ollama-js has built its headers.
- **Bedrock model listing** (`@aws-sdk/client-bedrock`) takes no arbitrary headers; the provider
  sets `customUserAgent`, which the SDK appends after its own tokens with spaces and parentheses
  escaped (`PositAssistant/1.4.1-posit_positron/2026.10.0--linux-`).
- **Raw discovery fetches** (cached fetcher, Vertex publisher listing, Ollama `/api/show`, Mantle
  `/v1/models` via the SigV4 signer) send the product token alone.

The wire matrix in `default-user-agent-wire.test.ts` asserts the captured outgoing request for
every route; see providerGuide.md for why that is the only proof.

### `{env:NAME}` header references

The registry's credential handoff (above) first expands `{env:NAME}` references in `customHeaders` values
(`expandHeaderReferences` in `src/custom-headers.ts`), then applies the default User-Agent, so a
templated `User-Agent` still beats the default. `registerAllProviders()` requires a synchronous
`headerReferenceLookup` from the host and installs it with `setHeaderReferenceLookup()`; the
host decides which variables are readable (Posit Assistant: `process.env` minus built-in
exclusions; headless: plain `process.env`). A registry with no lookup treats every reference as
unavailable. An unavailable reference throws a value-free error naming provider, header, and
variable: client getters let it propagate to the chat request, and `discoverModels` logs a warning
and returns no models for that provider only. The catalog and credential store keep the
template; only the per-call credentials carry expanded values. Raw HTTP logs redact every request
header value except a protocol allowlist (`LOGGED_REQUEST_HEADER_PATTERN` in
`raw-http-logging.ts`, minus credential-looking names), so expanded values reach them only under
an allowlisted, non-credential custom header name; response headers keep name-based redaction.

### Endpoint-required transport headers (OpenCode)

Host-supplied capability params are one kind of input; a distinct kind is **endpoint-required
transport headers** — headers a specific service demands of every client, which the bridge owns
because transport quirks are its charter. OpenCode's hosted services require every inference
request to carry a stable conversation identity in `x-opencode-session`, and the owner of that
policy is the built-in `opencode` provider itself (`src/providers/opencode-provider.ts`): each
chat request builds its protocol delegate with the header already in `customHeaders`, via
`withOpencodeSessionHeader` — a copy of the credential headers with any case-variant of
`x-opencode-session` replaced by `metadata.rootConversationId` (the host-owned root conversation
identity; the bridge never derives, splits, or falls back when it is absent, and with no root
identity a static workaround header survives untouched). Per-request delegate construction is
free: each delegate holds only config and builds its SDK connection inside `chat()`. Because the
header rides on the provider rather than a URL matcher, a per-request `baseUrl` override keeps it
(harmless on a non-OpenCode destination), and a hand-configured custom provider pointed AT an
OpenCode endpoint does not receive it — the built-in provider is the supported path. The endpoint
literals themselves live in ai-config (`OPENCODE_GO_BASE_URL` / `OPENCODE_ZEN_BASE_URL` in
`base-url.ts`) as the catalog's connection defaults.
`ChatRequestMetadata` (`src/model-clients/ModelClient.ts`, root-exported) is the runtime metadata
contract: `sessionId` remains the full structured identity consumed by the Posit AI Pass
`Session-Id` header and the `prompt_cache_key` projection, while `rootConversationId` exists for
provider-owned routing headers like OpenCode's.

Model discovery belongs to no conversation, so the OpenCode provider never generates a session
header there. Its provider-generated header is only `Authorization: Bearer`; allowed credential
`customHeaders`, including the registry's default User-Agent, remain additive.

The built-in `opencode` provider builds one of three delegates per chat request against the
resolved API root — `OpenAIClient` (Chat Completions and Responses), `AnthropicClient`
(Messages), `GeminiGenerateContentClient` (generateContent) — selected by the normalized resolved
protocol, with `inferOpencodeProtocol` (ai-config) filling in a protocol only when the caller
omitted one. Authentication is per route and probe-verified (2026-09-11): the OpenAI routes read
`Authorization: Bearer`, while Messages and generateContent read the vendor-native key headers
(`x-api-key`, `x-goog-api-key`), so the native delegates run in their SDKs' native auth modes —
the opposite of Databricks, where every route is Bearer. The full mapping, precedence, Gemini
profile gating, and the future-model maintenance procedure live in
`memory-bank/opencodeRouting.md`.

## Code Layout

| Location                                         | What it does                                                                                                                                                                                                                                                                                  | VS Code deps? |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `src/types.ts`                                   | `PROVIDER_IDS` tuple (14 internal-build IDs) and `ProviderId` type -- single source of truth for valid provider IDs                                                                                                                                                                           | No            |
| `src/providers/`                                 | Provider registry, model fetchers, client factories (14 internal-build providers)                                                                                                                                                                                                             | No            |
| `src/model-clients/`                             | Chat API clients (Anthropic, OpenAI, two Gemini clients -- `GeminiClient` (Interactions) and `GeminiGenerateContentClient` (plain `generateContent`) --, Bedrock, Snowflake, DeepSeek, etc.) via AI SDK                                                                                       | No            |
| `src/model-capabilities/gemini-interactions.ts`  | Gemini Interactions API thinking profiles (`getGeminiInteractionsProfile`, `hasGeminiInteractionsProfile`) -- bridge SDK-routing logic; the per-provider capability tables themselves live in `ai-config` (moved in ai-lib#9) and are re-exported from the bridge root for existing consumers | No            |
| `src/provider-map.ts`                            | `PROVIDER_MAP` and `MAPPED_PROVIDER_IDS` -- maps logical provider IDs to the auth session their credentials come from                                                                                                                                                                         | No            |
| `src/credential-shaping.ts`                      | `shapeCredentials()` -- pure token-to-`ProviderCredentials` shaping over an injected `CredentialConfig`                                                                                                                                                                                       | No            |
| `src/headless.ts`, `src/headless/`               | `/headless` entrypoint: `createHeadlessProviders()`, its types, and `HEADLESS_CONTRACT_VERSION`                                                                                                                                                                                               | No            |
| `src/custom-headers.ts`                          | Header merging/filtering utilities for custom HTTP headers                                                                                                                                                                                                                                    | No            |
| `src/providers/request-coalescer.ts`             | Registry-owned in-flight-only request coalescer for model discovery (single-flight join over one decoded immutable payload)                                                                                                                                                                   | No            |
| `ai-credentials/src/positron/PositronBackend.ts` | `createPositronBackend` -- VS Code auth backend (in `ai-credentials`, not the bridge; replaces the removed `PositronCredentialProvider`)                                                                                                                                                      | **Yes**       |
| `src/positron/VscodeLmClient.ts`                 | `VscodeLmClient` -- `ModelClient` implementation wrapping `vscode.LanguageModelChat`                                                                                                                                                                                                          | **Yes**       |
| `src/positron/vscode-lm-models.ts`               | `listVscodeLmModels()`, `toProviderId()`, `isProviderId()`, vendor-to-provider mapping                                                                                                                                                                                                        | **Yes**       |
| `src/positron/message-formats.ts`                | `fromAiMessages2()` (AI SDK to VS Code direction), cache control helpers                                                                                                                                                                                                                      | **Yes**       |
| `src/positron/lm-helpers.ts`                     | Type guards and cache breakpoint helpers for VS Code LM parts                                                                                                                                                                                                                                 | **Yes**       |
| `src/positron/utils.ts`                          | `ensureUint8Array()` -- binary data normalization for cross-process data                                                                                                                                                                                                                      | No            |
| `src/local-providers.ts`                         | `LocalProviderManager` class, `LOCAL_PROVIDER_IDS`, DI-based endpoint management (no vscode/node deps)                                                                                                                                                                                        | No            |

## Provider Inventory

- `PROVIDER_IDS` (in `src/types.ts`) is the single source of truth for valid provider IDs; a `register*Provider()` function exists for every entry except `copilot`.
- `copilot` has no bridge client, registrar, or `PROVIDER_MAP` entry: Copilot models are reached only through the `vscode.lm` path in Positron. It stays a `ProviderId` (and an `ai-config` catalog id) because vscode.lm model IDs, persisted model selections, and `providers.json` use it.

Positron's direct path uses two derived sets, so the counts stay correct as providers are added:

- `MAPPED_PROVIDER_IDS` -- every provider that has a `PROVIDER_MAP` auth mapping (computed from `PROVIDER_MAP`)
- `LOCAL_PROVIDER_IDS` -- the local, endpoint-based providers

Positron's direct providers are the union of those two sets. Currently:

- Mapped auth providers: `anthropic`, `positai`, `openai`, `gemini`, `litellm`, `portkey`, `opencode`, `posit-connect`, `openai-compatible`, `bedrock`, `ms-foundry`, `snowflake-cortex`, `deepseek`, `databricks`, `google-vertex`
- Local providers: `ollama`, `lmstudio`

## Base URLs

Model clients (`AnthropicClient`, `OpenAIClient`, `GeminiClient`, `GeminiGenerateContentClient`) **trust the base URL they are given** — `params.baseUrl ?? this.baseURL`, used raw, with no chat-time correction. There used to be a `normalizeConfiguredBaseUrl` workaround inside the clients that patched a bare host (e.g. `https://api.anthropic.com`) to its versioned form at request time; that has been removed in favor of fixing the value once, upstream, at the config-read seam.

The correction policy itself lives in one public helper, `normalizeBaseUrlForProvider(providerId, url)` (`src/base-url.ts`, exported from the root entrypoint): it corrects a bare known host (anthropic/openai/gemini, tolerant of whitespace and trailing slashes) to `host/version`, and returns **any other input byte-for-byte unchanged** — so `result !== url` means precisely "bare-host fix applied." Consumers (Positron's `authentication-source.ts` and `fix-base-url-settings.ts`) use that identity check as their write-back/notification criterion. `normalizeProviderBaseUrl` (used by the model-discovery fetchers) is unrelated: it only fills in a host/version when the URL is unset and trims whitespace/trailing slashes for composition — it does not correct a configured bare host.

`ModelInfo.baseUrl` is also a provider-discovered routing default. It supports
providers whose models live on different endpoints and is resolved below
model overrides and protocol endpoints, but above provider-wide `baseUrl`.
The full ladder is: model override/custom model → protocol endpoint →
discovered model → provider-wide URL → client default.

Clients preserve the supplied URL unchanged on the wire. The OpenCode provider's
session-header policy does not inspect or rewrite the destination: an OpenCode
client keeps the header when a per-model endpoint override routes elsewhere,
while a generic/custom client pointed at an OpenCode URL does not gain it.

## Model discovery deadline

`createCachedModelFetcher` owns one configurable discovery deadline
(`discoveryDeadlineMs`, default `DEFAULT_DISCOVERY_DEADLINE_MS` = 15 seconds)
covering the complete fresh-discovery operation: the base request (or
provider-owned `fetchFresh`) plus the optional `enrichModels` pass. The
deadline aborts a per-call `AbortController` whose signal is handed to the
request `fetch` and to both callbacks — provider-owned fetchers (Portkey's
paginated catalog) and enrichers (Ollama's `/api/show`) must thread it through
every nested request — and the operation is raced against the deadline so a
callback that ignores cancellation still cannot hold the caller. A timeout
takes the same fresh → stale-cache → static-fallback path as a failure, and a
timed-out or `clearCache()`-spanning operation never writes the cache (a
generation guard covers the latter). The 15-second default preserves the
per-provider envelope Node surfaces already apply around discovery, so the
fetcher's deadline fires first and serves the stale/fallback result itself;
surfaces may configure a shorter deadline only as an explicit policy.
Discovery sources that do not use `createCachedModelFetcher` (Posit AI
Pass, Bedrock/Mantle, Google Vertex) own their transport and are not
bounded by it — Vertex bounds each request with its own
`AbortSignal.timeout(15000)`.

## In-flight request coalescing (model discovery)

When the same backend is configured under two provider ids (the built-in
`litellm` plus a custom `type: "litellm"` gateway entry), a discovery pass
launches both providers' fetches concurrently, producing identical duplicate
HTTP requests. `ProviderRegistry` owns an in-flight-ONLY coalescer
(`src/providers/request-coalescer.ts`): every provider whose discovery is a
single GET opts in via the `requestCoalescer` config of
`createCachedModelFetcher` (litellm, openai-compatible, openai, ollama,
lmstudio, openrouter, anthropic, deepseek, gemini) and calls the narrow
registry method `coalesceModelRequest(providerId, identity, callerSignal,
execute)`; a concurrent identical request joins the in-flight flight instead
of issuing a second request. Providers that own their whole fetch
(`fetchFresh`: portkey, databricks) have no base request to coalesce, and
singleton-only providers (opencode) have no duplicate-entry scenario. Only
the base request joins — a provider's `enrichModels` pass (e.g. Ollama's
per-model `/api/show`) still runs per provider afterward.

Key contract points:

- Request identity = operation namespace (`"model-discovery"`) + HTTP method +
  normalized URL + a SHA-256 fingerprint of the effective headers (lowercased
  and sorted; raw secrets are never retained as map keys or logged). Providers
  that carry a credential in the request URL (Gemini's `?key=`) keep it out of
  the retained identity key via the fetcher's `identityUrl` hook (strips the
  query parameter) and `identityHeaders` hook (folds the key into the hashed
  fingerprint). The hash is a local pure-TS implementation
  (`src/providers/sha256.ts`), not
  `node:crypto`: the coalescer is reachable from `@assistant/core`'s
  browser-facing public entry, which must bundle with esbuild
  `platform: "browser"` (guarded by `scripts/tests/core-browser-public-entry.test.ts`
  in the parent repo), and WebCrypto's async digest would force an async
  fingerprint through identity construction.
- The shared value is ONE decoded immutable (deep-frozen) payload — the
  `Response` is one-shot and cannot be shared — and each provider runs its
  own `parseResponse`/provider-id stamping over it.
- The executor receives only a coalescer-owned `AbortSignal`; no individual
  joiner owns cancellation. Once EVERY attached caller has detached, the
  flight's map entry is removed and its signal aborted, which bounds a shared
  request to roughly the last caller's existing fetcher deadline (no second
  caller-owned timer). Removal happens before aborting so an abort-
  insensitive executor that never settles cannot leave the aborted flight
  joinable, dooming later calls to join it and time out.
- In-flight only: completed results stay in each fetcher's own TTL cache;
  failure/timeout is never retained, and settlement removes the entry
  identity-safely (a barred flight's cleanup never removes a newer flight).
- Clear/join (monotonic invalidation barriers): each flight is stamped with
  a creation sequence; `clearModelCache(providerId)` or re-registration
  records the current sequence as that provider's barrier (clear-all records
  a shared barrier), and a provider joins only flights newer than its
  barrier. A post-clear call therefore never joins a pre-clear flight — even
  one the cleared provider had no caller on — while joiners attached before
  the clear finish and answer their callers, and clearing one provider never
  cancels another provider's caller on a shared flight.
- No disposal API: each registry owns its coalescer, so a replaced registry
  cannot join an old registry's flights.

## Credentials

`ProviderCredentials` is a discriminated union (`apikey`, `oauth`, `local`, `aws-credentials`, `google-cloud`) produced by `CredentialProvider` implementations. Client factories receive the resolved credential object and use it to authenticate every model-discovery and chat request.

Credential resolution is split in two halves: session lookup (vscode-bound, `src/positron/auth.ts`) obtains the raw auth token, and shaping (pure, `src/credential-shaping.ts`) turns that token plus `authentication.*` settings (read through an injected `CredentialConfig`) into `ProviderCredentials`. Positron's headless language-model facade reuses the shaping half with its own config adapter.

Bedrock's manual-key and `fromNodeProviderChain` branches converge in
`createAwsCredentialProvider()`. Converse, Anthropic Messages, Mantle
inference, and both discovery clients consume the same provider-function
shape, keeping credential precedence identical across protocols. When
`AWS_WEB_IDENTITY_TOKEN_FILE` is set, the chain's STS token exchange uses the
configured Bedrock region; otherwise the region is left unset so an SSO profile's
own `sso_region` applies, matching Positron's authentication extension.

`AnthropicClient`'s auth parameter is a discriminated union,
`AnthropicClientAuth = { apiKey: string } | { authToken: string }` — the two
schemes are mutually exclusive on the wire (`x-api-key` vs
`Authorization: Bearer`), and the SDK rejects being given both at once. Direct
Anthropic credentials pass `{ apiKey }`; gateways that front the Messages API
with bearer tokens (Databricks' native passthrough) pass `{ authToken }`. This
is a breaking constructor change from the former positional `apiKey` string —
every call site in the repo was updated in the same change.

Bedrock endpoint selection is owned by the async internal
`resolveBedrockTransport()` seam. It resolves once per operation (never in a
process-global memo, so edits to the AWS shared config remain observable) and
returns the runtime base URL, the control-plane SDK's FIPS decision, and
whether Mantle is usable. `AWS_USE_FIPS_ENDPOINT` takes precedence over the
selected profile's `use_fips_endpoint`, including an explicit environment
value of `false`. Chat passes the resolved standard or FIPS runtime URL to both
the Converse and Anthropic factories; model discovery passes the same
`useFipsEndpoint` decision to the Bedrock listing client. The resolver logs the
runtime, listing, and Mantle host decision at debug level for endpoint audits.

### Bedrock's three protocols

The Bedrock client routes Anthropic model IDs through Anthropic Messages,
ordinary Bedrock models through Converse, and OpenAI families through Mantle.
Mantle has one independently cached discovery source,
`GET https://bedrock-mantle.{region}.api.aws/v1/models`, signed for the
`bedrock-mantle` service. A Mantle discovery failure never clears or replaces
the Converse cache. `listMantleModels()` returns `[]` only for answers a retry
won't change (a 404, or an access-denied body), and those are cached for the
TTL. Every other failure (expired credentials, signature rejections, 5xx,
unexpected bodies) returns `null`, lists no Mantle models, and is not cached,
so the next listing retries it, for example after `aws sso login`.

AWS publishes no FIPS endpoint for Mantle. When the standard AWS FIPS setting
is enabled, the shared transport policy suppresses Mantle discovery and the
client rejects both Mantle protocols rather than sending non-FIPS traffic.
Mantle availability otherwise remains probe-discovered per region; there is no
hard-coded partition or region availability table.

gpt-oss uses Mantle Chat Completions at `/v1`; GPT-5.x uses Responses at
`/openai/v1`. Responses requests set `store: false`, force the AI SDK's
reasoning-model behavior, map UI `"off"` to wire `"none"`, and retain native
tool-result images. The Mantle provider receives `apiKey: ""` so a stale
`AWS_BEARER_TOKEN_BEDROCK` cannot override configured SigV4 credentials.

Converse accepts tool-result images only from some models (Claude and Nova), so
on the Converse route `BedrockClient` moves them out of the tool result when the
request's `supportsToolResultImages` is explicitly `false` (into a follow-up user
message, or a text note for a text-only model), as the Mantle Chat route does. An absent flag
keeps them native, as before. Only inline `image-data` parts move; MCP `file-data` images
are sent as they are.

Mantle uses SigV4 AWS credentials; Bedrock bearer API keys do not enable the
route. It also has its own IAM namespace: discovery needs
`bedrock-mantle:ListModels`, while inference needs
`bedrock-mantle:CreateInference`. First use of a model may additionally require
`aws-marketplace:Subscribe` and `aws-marketplace:ViewSubscriptions` through
Mantle, unless an administrator has already enabled it; those Marketplace
permissions are not needed after subscription. AWS's
`AmazonBedrockMantleInferenceAccess` managed policy includes this bootstrap.

`store: false` disables retrievable Responses storage but is not a
zero-retention guarantee: AWS account/project retention policy is configured
separately and may still retain data according to that policy.

### Configured endpoints for direct Bedrock

`resolveConfiguredBedrockEndpoints({ profile })` (`bedrock-transport.ts`) returns
`{ runtime, listing }`, mirroring the AWS SDK's configured-endpoint lookup (Smithy's helper is not
exported) on `loadConfig` from `@smithy/core/config`. `profile` is the one selected in the host's
Bedrock settings (`credentials.profile`), not the ambient `AWS_PROFILE`. Every lookup passes
`ignoreCache: true`, so `~/.aws/config` edits are seen per operation, as the FIPS lookup does.

- **Off switch first:** `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS` or the profile's
  `ignore_configured_endpoint_urls` disables every source.
- **Precedence, first match wins:** `AWS_ENDPOINT_URL_<SERVICE>`, `AWS_ENDPOINT_URL`, the profile's
  `[services <name>]` entry `<service> = endpoint_url`, the profile's `endpoint_url`. Services are
  "Bedrock Runtime" (chat, `runtime`) and "Bedrock" (model listing, `listing`). A missing
  referenced `services` section falls through to no endpoint.
- **Ownership:** a model's own `baseUrl` (Connect gateway, custom provider) beats a configured
  endpoint, which beats the Amazon host. The lookup runs only for direct-Bedrock chat without a
  per-model `baseUrl` and for the direct listing client, never for Connect or Mantle.
- **Mantle is excluded.** AWS defines no configured-endpoint name for it, so Mantle keeps Amazon's
  address even when Runtime requests are redirected.
- **Listing client:** after constructing it, `bedrock-provider.ts` assigns
  `client.config.serviceConfiguredEndpoint = async () => listing` (including `undefined`).
  Otherwise `@smithy/middleware-endpoint` runs its own lookup, which ignores the off switch and
  uses the ambient profile. Construction overwrites the field, hence the assignment afterwards. The
  field is SDK-internal; the listing-path destination test catches an SDK change.
- **FIPS:** `refuseConfiguredEndpointUnderFips()` throws for chat or listing when FIPS is enabled
  and an endpoint is configured, as the SDK refuses FIPS with a custom endpoint. No allowlist.

### Bedrock through the Posit Connect gateway

The `posit-connect` provider lists and chats with Bedrock models for each `aws`-template Connect
integration. The host supplies `ConnectProviderCallbacks.getAwsCredentials()`, which mints
short-lived keys per request; the bridge never stores them. Requests go to the integration's
gateway route, signed in the integration's own `sts_region` (Connect checks SigV4 against it, so
the region never comes from local config).

Discovery (`listGatewayModels()` in `connect-bedrock-models.ts`) calls the gateway's control plane:

- `ListInferenceProfiles` gives the invokable profile id for each model. It is the same helper the
  direct provider uses (`listInferenceProfileIds()`), which already drops `openai.*` models.
- `ListFoundationModels` with `byOutputModality: "TEXT"` names the models and drops embedding and
  image models. A model without a summary is not listed.
- There is no fixed model list and no curation: admins restrict models through the integration's
  IAM role and Connect's controls.
- An unavailable profile listing returns `null`, so the host can say which permissions are missing.
  A `ListFoundationModels` failure propagates, as in the direct provider, and the provider lists no
  Runtime models.

Each model is stamped with its integration prefix (`<idPrefix>/<profileId>`), a display name with
the integration label, and `baseName`, the bare name hosts use to match capabilities. Anthropic
models use `anthropic-messages`; other vendors use `bedrock-converse`.

`openai.*` models appear once, through the gateway's separate Mantle route
(`/__gateway__/bedrock-mantle/{guid}`, `/v1` for Chat Completions and `/openai/v1` for
Responses), listed with the same `listMantleModels()` as the direct provider. Mantle is hidden
under AWS FIPS, as for direct Bedrock. A Mantle listing failure never removes the Runtime models.

After each integrations listing the bridge calls `reportDiscovery()` (`ready`, `no-integrations`, or
`unreachable`) so a host can show status. Capability defaults are shared with the direct provider
through `getConnectBedrockModelCapabilities()`, which builds on the same Bedrock Runtime lookup
(`getBedrockRuntimeModelCapabilities()` in `ai-config`).

### Hosted web search on the OpenAI Responses transports

Direct OpenAI Responses and Bedrock Mantle Responses share one hosted-tool
seam: `mergeOpenAIWebSearchTool()` (`src/model-clients/provider-tools.ts`)
attaches the SDK's `openai.tools.webSearch(...)` provider tool under the
fixed `web_search` key, merging through `mergeProviderTools()` so a local
tool occupying that key rejects the request instead of being silently
overwritten. Both routes run the AI SDK's `OpenAIResponsesLanguageModel`, so
the same provider tool serializes correctly on either, and callers derive
`toolChoice` from the single merged record the helper returns. (The SDK
factory's return type is re-wrapped into this repo's `ai.Tool` because
`@ai-sdk/openai` and `ai` pin different `@ai-sdk/provider-utils` copies whose
unique-symbol schema brands are nominally incompatible; provider tools
serialize from `id`/`args` alone, so the re-wrap loses nothing.)

Each client vetoes an incompatible route before any network call —
`OpenAIClient` rejects `webSearchEnabled` unless the effective mode is
Responses, and `BedrockClient` rejects it unless the resolved protocol is
`openai-responses` (Mantle Chat, Converse, and Anthropic Messages carry no
hosted search). The veto is defense in depth for non-host consumers; whether
a model may advertise the toggle at all is decided upstream, at ai-config's
capability finalization seam (see `memory-bank/aiConfig.md` → "Web-search
capability finalization").

Mantle search has its own IAM namespace and egress boundary:

- Retrieval needs `bedrock-websearch:InvokeSearch` and
  `bedrock-websearch:InvokeFetch` in addition to the Mantle inference
  permissions above. The commonly used `AmazonBedrockFullAccess` policy
  grants Search and Fetch but **not** external access. PA never probes these
  actions during discovery — permission varies by identity and the invocation
  error is authoritative.
- `external_web_access` controls whether a cache-miss Fetch may reach the
  live external page; when off, retrieval is restricted to AWS's own web
  index and cache. AWS defaults an omitted flag to `true`, which would widen
  the egress boundary, so `BedrockClient` always serializes an explicit
  boolean from the optional `ModelClientChatParams.bedrockExternalWebAccess`
  (omission defaults to `false`). Enabling it additionally requires the
  `bedrock-websearch:ExternalWebAccess` IAM action. Direct OpenAI omits the
  option and keeps OpenAI's own defaults.
- AWS documents web search only for specific Mantle GPT model families and a
  region allowlist narrower than Mantle inference availability; both gates
  are applied at capability finalization, and FIPS vetoes the route entirely
  (AWS publishes no Mantle FIPS endpoint).

### Hosted web search on Google Vertex

`GoogleVertexClient` (`src/model-clients/GoogleVertexClient.ts`) honors
`webSearchEnabled` on its Gemini route by attaching the SDK's static
`vertex.tools.googleSearch({})` provider tool under the fixed `google_search`
key through `mergeProviderTools()`, so a local tool occupying that key throws
rather than being silently overwritten.

Protocol validation, the Anthropic-route check, and the tool merge all run
before `createModel()` and `createAbortControllerFromToken()` — matching
`OpenAIClient` and `BedrockClient` — so an explicit `webSearchEnabled` on the
Anthropic partner route (whether matched by model ID or explicit
`anthropic-messages` protocol) or a `google_search` tool-name collision
throws before any network call or cancellation-listener registration.
Discovery (`google-vertex-provider.ts`) sets `supportsWebSearch` on Gemini
models from ai-config's `isGeminiWebSearchEligible(id)` (Claude partner
models stay `false`), and final advertisement is gated upstream by ai-config's
`finalizeWebSearchCapability` (`google-vertex` serving kind; see
`memory-bank/aiConfig.md` → "Web-search capability finalization").

On the wire, `@ai-sdk/google-vertex` sends `googleSearch` alongside
`functionDeclarations` (with `functionCallingConfig: VALIDATED`) through
`generateContent` and omits `includeServerSideToolInvocations`. Verified live
on `gemini-4-neon` and `gemini-3.8-flash`, Vertex streams no
`providerExecuted` `tool-call` or `tool-result` parts for Search: all
`text-delta` chunks arrive first, then all `source` parts built from
`groundingMetadata` arrive together at the end right before a trailing 0-char
`text-delta` and `text-end` (so downstream UIs show no "searching" indicator,
and citation badges land together at the end of the reply).

### Databricks: pinned surface + native protocol dispatch

Databricks fronts many vendors behind one workspace on one of two surfaces —
classic Model Serving or the Unity AI Gateway — and, on both, exposes native
passthrough APIs (Anthropic Messages, OpenAI Responses, Gemini
generateContent) alongside the universal OpenAI-compatible chat surface.
`registerDatabricksProvider` (`src/providers/databricks-provider.ts`) decides,
once per registration via a single-flight `ensureSurface`, which surface a
workspace host is on: whichever caller — discovery or a direct `chat()` call,
since the registry contract allows chat without prior discovery — arrives
first probes `GET {host}/api/ai-gateway/v2/endpoints` and pins the answer (a
probe failure pins `serving`), so stamping and routing can never disagree
about which surface backs a request. The pin is released together with the
model cache by `clearCache()`.

Discovery classification is delegated entirely to `ai-config`'s
`inferDatabricksModelProfile` (see `memory-bank/aiConfig.md`), which stamps
each endpoint's `protocol` plus the capabilities that protocol offers, or
excludes the endpoint outright when the pinned surface offers it no route. The
client factory holds three delegates against the same workspace —
`AnthropicClient` (Bearer via `authToken`), one `OpenAIClient` (it already
selects `/chat/completions` vs `/responses` from `params.protocol`), and
`GeminiGenerateContentClient` — and dispatches each `chat()` call on
`normalizeProtocol(params.protocol)`. A single route seam,
`databricksBaseUrl(surface, protocol, host)`, maps the pinned surface and
resolved protocol to an AI-SDK base URL (the version segment, `/v1` or
`/v1beta`, lives in the base because the Vercel SDKs append only their
operation path); `params.baseUrl`, when the pipeline already supplied one, is
trusted verbatim and skips the route seam entirely.

On the gateway surface, discovery lists models from the Unity Catalog
model-services API (`GET /api/2.1/unity-catalog/model-services`, no `parent`,
`view=FULL`, paged), with display names from the foundation-models list where
the bare name matches. If the model-services list fails, discovery lists the
foundation-models list instead (no custom services). System services (`system.ai.<model>`) are listed under
their legacy id `databricks-<model>`, so saved selections and model rules from
earlier releases keep matching; the client sends `system.ai.<model>` on the
built-in gateway route and on an override URL under this workspace's
`/ai-gateway/`, because newer models reject the legacy name. Any other override
URL (a proxy) gets the id as listed. Custom services keep their
`catalog.schema.service` name, which is never translated, and are classified
with no model identity, so they get only unified routes and default limits.
They use chat completions whenever it is advertised, since a custom route may send traffic to GPT OSS, which streams empty tool arguments on unified Responses; Responses is used only when it is the sole route.

The gateway `api_types` strings (`anthropic/v1/messages`,
`openai/v1/responses`, `gemini/v1/streamGenerateContent`) are confirmed from a
captured model-services response. Tolerance of a stripped `x-goog-api-key` is
still flagged `PHASE0-VERIFY` in code. Hosted pay-per-token Responses endpoints are no longer in
that bucket: Databricks documents `store`/`previous_response_id` as unsupported
there (400 if specified), which is why those endpoints advertise no thinking
controls (see `memory-bank/aiConfig.md`).

**`ApiKeyCredentials.customHeaders`** -- Optional `Record<string, string>` of extra HTTP headers attached to every request for the provider. Intended for additive enterprise-gateway markers (e.g. Databricks `x-databricks-use-coding-agent-mode`, tenancy/routing headers). Precedence varies:

| Path                                                                                                          | Behavior                                                                                                         |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Model discovery (`cached-model-fetcher.ts`)                                                                   | Additive only. Provider-built headers win on collision.                                                          |
| OpenAI-compatible chat via `createOpenAICompatibleFetchMiddleware`                                            | Additive only. SDK-set headers win on collision.                                                                 |
| Direct-SDK chat (Anthropic, OpenAI, Gemini, DeepSeek, OpenRouter, Snowflake-Anthropic, OpenAI-compatible-SDK) | Passed to AI SDK's `headers` option; spread **after** SDK headers, so `customHeaders` **clobbers** on collision. |

Because the direct-SDK path clobbers, SDK-managed names (`Authorization`, `x-api-key`, `anthropic-version`, `Content-Type`) must NOT appear in `customHeaders` or auth/version negotiation breaks. The canonical contract lives at the `ApiKeyCredentials` JSDoc in `src/types.ts`.

## VS Code Language Model (vscode.lm) Integration

The `/positron` entrypoint exposes `VscodeLmClient` and `listVscodeLmModels()` -- shared `vscode.lm` client machinery. Any VS Code extension can send requests to `vscode.lm` models through the standard `ModelClient.chat()` interface, without needing `ProviderRegistry` or credentials (`vscode.lm` models are authenticated by the VS Code host).

### Components

| Component                     | What it does                                                              |
| ----------------------------- | ------------------------------------------------------------------------- |
| `VscodeLmClient`              | `ModelClient` implementation wrapping `vscode.LanguageModelChat`          |
| `listVscodeLmModels()`        | Discovers models via `vscode.lm` and enriches with capability metadata    |
| Vendor-to-ProviderId mapping  | Maps `vscode.lm` vendor strings to provider IDs                           |
| `fromAiMessages2()` + helpers | Converts AI SDK `ModelMessage[]` to VS Code `LanguageModelChatMessage2[]` |
| `lm-helpers.ts`               | Type guards and cache breakpoint helpers for VS Code LM parts             |

### Design decisions

- **No caching** -- `vscode.lm` path is uncached; `selectChatModels()` is called fresh each time.
- **No ProviderRegistry** -- `vscode.lm` models are host-authenticated; no `ProviderCredentials` needed. Consumers use `VscodeLmClient` + `listVscodeLmModels()` directly.
- **Positron compat shim** -- `fromAiMessages2()` accepts `{ supportsToolResultImages: boolean }` option. Host extensions inject platform version checks at the call site.

### Client-side token usage estimation

Neither the `vscode.lm` consumer API nor the provider-side `LanguageModelChatProvider` API has a
usage channel -- providers can only stream text, tool-call, data, and thinking parts. Positron
works around this for **its own** LM providers by emitting a side-channel
`LanguageModelDataPart` (`mimeType: "text/x-json"`, payload `{type: "usage", data: {...}}`) at
end of stream, which `VscodeLmClient.convertResponseStream()` parses into a `finish-step` with
real usage. The GitHub Copilot Chat extension's provider never emits that data part, so Copilot
requests (and any other third-party `vscode.lm` vendor) otherwise end with **no usage event at
all**.

**Trigger rule**: rather than keying on vendor, `VscodeLmClient` synthesizes estimated usage
whenever the stream ends without having seen a usage data part. This covers Copilot today,
automatically steps aside if a provider starts reporting real usage, and needs no vendor
allowlist. Positron's own providers are unaffected since they always emit the data part first.

**Mechanics** (`src/positron/token-estimation.ts`):

- **Input**: counted once, in `chat()`, over the _final post-transform_ `vscodeMessages` array
  (after system-prompt extraction, the Copilot system-as-user-message special case, and the
  tool-result-image transform) plus serialized tool definitions and the `system` parameter where
  it isn't already folded into messages -- counting "logical messages + system" separately would
  double-count Copilot's prepended system message. Because `convertResponseStream()` only sees
  the response stream (no messages/tools/system), `chat()` builds a lazy, **never-rejecting**
  thunk (`.catch()` attached at creation, resolving to `number | undefined`) and passes it plus
  the `LanguageModelChat` reference into the converter as a typed estimation context; the
  converter only awaits it at stream end, so providers that report real usage never pay the
  `countTokens()` cost.
- Per-message counts are memoized in a **module-level bounded LRU** (~500 entries) keyed by
  `model.id` + a hash of the serialized final message (role + all content parts), plus a small
  constant added per message for framing overhead. Module-level because `VscodeLmClient`
  instances are per-request -- a per-instance cache would never hit.
- **Output**: accumulated from streamed text deltas and tool-call inputs during
  `convertResponseStream()`; one `countTokens()` call on the accumulated text after the provider
  stream ends. Steady state is ~2 `countTokens()` calls per turn.
- **Emission**: the synthesized `finish-step` uses the same shape as the real usage-data-part
  path (`inputTokenDetails.noCacheTokens = inputTokens`, no cache fields) plus a marker,
  `providerMetadata.positai.usage.isEstimated = true` -- see `messageArchitecture.md` in the main
  monorepo for how core/UI consume that marker.
- **Failure policy**: estimation must never fail the request. Errors are caught and logged as a
  warning; the stream ends with no usage, matching pre-estimation behavior.

**Why `countTokens()` is cheap enough to call inline**: for Copilot models it's backed by a local
tiktoken BPE tokenizer (`cl100k_base`/`o200k_base` vocabularies bundled in the Copilot Chat
extension, tokenized in a worker thread) -- no network request, ~1-2ms of IPC per call (extension
host -> VS Code main -> Copilot Chat's provider -> its tokenizer worker). Counts are exact for
OpenAI-family models and an approximation for Anthropic/Gemini models served through Copilot
(same tokenizer, different real vocabulary). Message-framing and tool-schema overhead outside
`messages` is approximated with constants, and there is no cache-read/write breakdown to report
-- all input is counted as uncached. All of this is why results are estimates, not exact counts,
and why consumers must present them as such.

**Why VS Code's own cost/usage UI can't be reused**: it isn't built on `vscode.lm` at all. The
Copilot Chat extension is simultaneously the LM provider, the chat participant, and the HTTP
client, so it reads usage from first-party channels unavailable to LM consumers: the raw
OpenAI-style `usage` block in the `api.githubcopilot.com` response body, `x-quota-snapshot-*`
response headers for credit/quota state, and (once adopted) the proposed
`vscode.proposed.languageModelPricing` API for per-model credit rates
(`inputCost`/`outputCost`/`cacheCost` per `LanguageModelChatInformation`). Even VS Code's generic
context-window indicator hardcodes "0 tokens used" for third-party LM providers today
([microsoft/vscode#309207](https://github.com/microsoft/vscode/issues/309207)) -- there is no
provider-to-consumer usage channel for anyone, which is why estimation is the only option until
that gap closes. `languageModelPricing` is the future hook for a real Copilot cost figure once
Positron's VS Code base includes it.

## Provider Registration

`register-all-providers.ts` registers every provider into a caller-owned `ProviderRegistry`, honoring `config.allowedProviders`. Its private registrar map is compile-time exhaustive over `PROVIDER_IDS` except `copilot` (typed `satisfies Record<Exclude<ProviderId, "copilot">, …>`; the registration loop skips `copilot`), while the public `ProviderRegistrationConfig` remains colocated with the orchestrator. Consumers that want to restrict the available provider set pass `allowedProviders`; there is no build-time provider filtering. `config.customProviders` lists `providers.custom` entries as `{ id, clientKind }`; each registers after the built-ins through a registrar table that is exhaustive over `SupportedCustomClientKind`, independent of `allowedProviders`, with its client factory keyed by kind (look it up with `ProviderRegistry.getClientForProviderOrKind`).

## Dependencies

The bridge owns its provider SDKs: all of them are regular `dependencies`, so a consumer installs them transitively and only needs to declare `ai-provider-bridge` in its own `package.json`. The `ai` types in the public API (e.g. `ModelMessage` on `ModelClient.chat`) are re-exported from the root entrypoint for the same reason, so consumers do not import `ai` directly either. The build coordinator marks the SDKs as external so they resolve from `node_modules` rather than being inlined -- several (`@aws-sdk/*`, `google-auth-library`) bundle poorly. `vscode` is the only optional peer dependency (host-provided; imported solely by `/positron`).

## Guidance for New Code

- **New provider modules and model clients** go in `src/providers/` and `src/model-clients/`; **new capability helpers** go in `ai-config`'s `src/model-capabilities/` (see `memory-bank/aiConfig.md`), not the bridge's
- **New provider IDs** are added to `PROVIDER_IDS` in `src/types.ts`
- **Auth session mappings** are added to `PROVIDER_MAP` in `src/provider-map.ts`; the VS Code auth backend that consumes them is `createPositronBackend` in `ai-credentials/positron`
- **Avoid adding new `vscode` dependencies** to the root entrypoint -- the `/positron` entrypoint is the correct place for VS Code integration
