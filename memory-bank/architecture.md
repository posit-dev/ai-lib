---
title: ai-provider-bridge Architecture
description: >-
  Bridge entrypoints and charter, User-Agent, custom headers, base URLs,
  discovery deadline and coalescing, credentials, provider transport
  quirks (Bedrock, web search, strict tools, Vertex, Databricks), the Claude tool ledger
  and deferred tools (toolLedger, deferred), vscode.lm, estimated token usage and registration. Read
  before changing request shaping, headers, routing or discovery.
package: ai-provider-bridge
---

# Package Architecture

## Overview

`ai-provider-bridge` is the platform-neutral provider layer: the plugin
registry, model clients, provider registration modules and credential access
abstractions. It decouples LLM provider integration from both Node platform
layers and the VS Code extension host.

### Entrypoints

- The root has the registry, the `ModelClient` contract, model discovery helpers
  and the provider-to-auth-session map. It re-exports the model capability
  helpers from `ai-config` and owns only the Gemini Interactions thinking
  profiles, which are SDK routing logic.
- `/providers` has the `register*Provider()` functions, the model client classes
  and the AI SDK helpers.
- `/positron` has the `vscode.lm` client machinery and is the only entrypoint
  that needs `vscode`. The VS Code auth backend is `createPositronBackend` in
  `ai-credentials/positron`.
- `/credential-shaping` is pure and browser-safe (no `vscode`, AI SDK or Node
  builtins), so Positron's renderer can use it.
- `/headless` (`createHeadlessProviders`) serves hosts without a registry of
  their own. It loads and watches the provider catalog as plain data, reports
  auth mappings, lists models from a raw session token with model policy
  applied, and streams chat with cancellation. Credential shaping stays
  internal.

### Providers

`PROVIDER_IDS` in `src/types.ts` is the source of truth for provider IDs. Every
entry except `copilot` has a registrar. `copilot` has no bridge client,
registrar or `PROVIDER_MAP` entry because Copilot models are reached only
through `vscode.lm` in Positron. It remains a `ProviderId` (and an `ai-config`
catalog ID) because `vscode.lm` model IDs, persisted model selections and
`providers.json` use it.

Positron's direct providers are the union of `MAPPED_PROVIDER_IDS` (computed
from `PROVIDER_MAP`, the providers whose credentials come from an auth session)
and `LOCAL_PROVIDER_IDS` (local endpoints, which need no credentials).

## Package Charter

The bridge owns
**wire protocols, transport quirks, credentials and model discovery**. Consumers
own host policy: cache placement, model capability eligibility and pricing.
Capabilities arrive as **explicit per-request chat params** (`supportsImages`,
`usesExplicitPromptCaching`, …), never inferred from model IDs inside a client.
When a param is absent the provider's default behavior applies, so a client that
ignores a capability param is correct by default. A client may still veto a host
instruction on transport grounds: `BedrockClient` honors the explicit
prompt-caching opt-in only on its Mantle Responses route. That is wire
knowledge, not policy.

### Charter exception

`PositAiClient` reads ai-config's Model APIs table
(`getModelApisModelCapabilities`) to decide how to send thinking "off". Where
the table offers "off" beside named effort levels, the client sends Baseten's
`reasoning_effort: "none"`, because omitting the field would leave Baseten's
default effort in place. The same table decides whether "off" is offered, so the
two cannot disagree. Do not extend this to other capabilities without revisiting
the charter.

### Explicit OpenAI prompt caching

`prepareExplicitOpenAIRequest` (`src/model-clients/openai-prompt-caching.ts`)
returns both the request-local messages and the `promptCacheKey` to send. The
OpenAI and Bedrock clients call it unconditionally, passing their resolved
`enabled` decision (host opt-in plus any transport veto) instead of branching on
it. The strip helper is private, so there is no way to take the "no caching"
path around the seam. Whenever caching is not explicit, every
`openai.promptCacheBreakpoint` marker is stripped from the request-local copy,
so a marker never reaches an endpoint that was not opted in.

The seam owns these wire invariants:

- **`prompt_cache_key` is at most 64 characters.** OpenAI rejects a longer one
  with HTTP 400. `metadata.sessionId` is sent verbatim up to 64 characters and
  as its SHA-256 hex digest (exactly 64) beyond that, so a conversation keeps a
  stable key across turns. Hosts may send arbitrarily long session IDs (Posit
  Assistant's subagent lineage IDs are colon-joined UUIDs).
  **Clients must never pass a raw session ID as a cache key**, and the
  projection is private to the seam.
- **Key presence and breakpoint eligibility cannot drift.** No session ID means
  no key and a full marker strip.
- **No breakpoint on an empty block.** Bedrock Mantle rejects
  `prompt_cache_breakpoint` on an exactly empty `input_text` with HTTP 400
  (direct OpenAI accepts it). On the Responses path the seam strips the marker
  from empty scalar tool output, which the SDK would otherwise wrap as one empty
  block. It moves the wrapper marker of a `content` output to the last block
  with content (non-empty text, or any image or file part, including ID-backed
  ones), and strips markers placed directly on empty text parts, whoever placed
  them. Whitespace counts as content. Non-empty marked scalar output passes
  through for the SDK to wrap.

### Default product User-Agent

`ProviderRegistry` owns the host's product identity. `registerAllProviders()`
passes its one `userAgent` to the Posit AI Pass client and sets it as the
registry default, which the registry adds to `customHeaders` immediately before
invoking any fetcher or client factory. The value is late-bound: a host may call
`setDefaultUserAgent()` again and later requests use it without rebuilding
registrations. A non-empty `User-Agent` in `customHeaders`, matched
case-insensitively, wins over the default.

The gate is type-driven. Every `HeaderCarryingCredentials` variant
(`Exclude<ProviderCredentials, OAuthCredentials>`) carries `customHeaders` and
receives the default. Only OAuth passes through unchanged, because Posit AI Pass
gets the identity directly. A new credential variant is header-carrying by
default, and the compiler flags every `customHeaders` read if it lacks the
field. The enriched credentials are built per call and never written back. The
credential store projects AWS fields explicitly, so an enriched value passed to
a `replace` mutation cannot persist headers.

Transports deliver the identity differently:

- Direct AI SDK clients pass it through the SDK's `headers` option, and the SDK
  appends its library tokens.
- Fetch middleware runs after the SDK has set its own `User-Agent`, so
  `additiveHeaders` and `additiveHeaderRecord` prepend the product identity. The
  merge is idempotent.
- ollama-js discards any supplied header that matches one of its defaults and
  restores `User-Agent: ollama-js/...`, so `OllamaClient` wraps the `fetch` it
  hands to `createOllama` and merges after ollama-js has built its headers.
- The AWS SDK takes no arbitrary headers, so Bedrock model listing sets
  `customUserAgent`. The SDK appends it after its own tokens with spaces and
  parentheses escaped.
- Raw discovery fetches send the product token alone.

Placing a header does not prove it is delivered. Only a test of the captured
outgoing request does; see [providerGuide.md](providerGuide.md).

### Custom headers

Every non-OAuth credential variant carries `customHeaders`, extra headers for
model discovery and chat. They are for additive enterprise gateway markers such
as tenancy, routing or Databricks `x-databricks-use-coding-agent-mode`. The
contract JSDoc is on `ApiKeyCredentials` in
`ai-credentials/src/types/credentials.ts`, and the merge helpers are in the
bridge's `src/custom-headers.ts`.

Every merge helper drops empty values and the SDK-managed names `accept`,
`anthropic-version`, `authorization`, `content-type`, `x-api-key` and
`x-goog-api-key`, which protects auth and version negotiation. `User-Agent`
composes as described above. For any other name, the path decides who wins a
collision:

| Path                                                          | Winner                    |
| ------------------------------------------------------------- | ------------------------- |
| Raw discovery fetches (`additiveHeaderRecord`)                | Provider-built header     |
| Fetch middleware, including OpenAI-compatible and Ollama chat | Header already on request |
| AI SDK `headers` option (`safeSdkCustomHeaders`)              | Usually the custom header |

On the SDK option path the SDK decides. The custom value normally replaces its
provider-level header (for example `OpenAI-Organization`), and a header set on
an individual call applies over both, but some headers are combined instead,
such as Anthropic's `anthropic-beta`. A provider that hands the same record to
both the SDK option and fetch middleware therefore gets SDK option precedence.
On the AWS SDK, the Connect gateway's Bedrock listing adds custom headers
through client middleware, where they overwrite a header of the same exact name.

### `{env:NAME}` header references

The registry expands `{env:NAME}` references in `customHeaders` values before
applying the default User-Agent, so a templated `User-Agent` still beats the
default. `registerAllProviders()` requires a synchronous `headerReferenceLookup`
from the host, and the host decides which variables are readable (Posit
Assistant uses `process.env` minus built-in exclusions, headless uses plain
`process.env`). A registry with no lookup treats every reference as unavailable.

An unavailable reference throws an error naming the provider, header and
variable but no value. Client getters let it propagate to the chat request.
`discoverModels` logs a warning and returns no models for that provider only.

The catalog and credential store keep the template; only per-call credentials
carry expanded values. Raw HTTP logs redact every request header value except a
protocol allowlist (`LOGGED_REQUEST_HEADER_PATTERN` in `raw-http-logging.ts`,
minus credential-looking names), so expanded values reach them only under an
allowlisted, non-credential custom header name. Response headers keep name-based
redaction.

### Endpoint-required transport headers (OpenCode)

Some headers are demanded by a service of every client. They are transport
quirks, so the bridge owns them rather than the host. OpenCode's hosted services
require a stable conversation identity in `x-opencode-session` on every
inference request. The built-in `opencode` provider owns that policy: it builds
each request's protocol delegate with the header already in `customHeaders`,
replacing any case variant with `metadata.rootConversationId`. The bridge never
derives, splits or substitutes that ID. Without one, a static workaround header
survives untouched. Per-request delegates are free because they hold only config
and build their SDK connection inside `chat()`.

The header rides on the provider, not a URL matcher. A per-request `baseUrl`
override keeps it (harmless on another destination), and a hand-configured
custom provider pointed at an OpenCode endpoint does not get it: the built-in
provider is the supported path. Discovery belongs to no conversation, so no
session header is generated there.

`ChatRequestMetadata` (root-exported) is the runtime metadata contract.
`sessionId` is the full structured identity used by the Posit AI Pass
`Session-Id` header and the `prompt_cache_key` projection, while
`rootConversationId` exists for provider-owned routing headers like this one.

The endpoint URLs are ai-config connection defaults. Protocol routing and
per-route auth are in
[opencodeRouting.md](opencodeRouting.md#bridge-dispatch-and-per-route-auth).

## Base URLs

Model clients **trust the base URL they are given**
(`params.baseUrl ?? this.baseURL`), with no chat-time correction. A wrong value
is fixed once, at the config-read seam, not patched on every request.

That correction is `normalizeBaseUrlForProvider(providerId, url)`, exported from
`ai-config`. It turns a bare known host (Anthropic, OpenAI, Gemini, tolerating
whitespace and trailing slashes) into `host/version` and returns any other input
byte for byte, so `result !== url` means exactly "bare-host fix applied".
Consumers in Positron use that identity check to decide whether to write the
setting back and notify. The bridge's `normalizeProviderBaseUrl`, used by
discovery fetchers, is unrelated: it supplies the default when the URL is unset
and trims a configured one for path joining, without correcting a bare host.

`ModelInfo.baseUrl` is a provider-discovered routing default for providers whose
models live on different endpoints. The full ladder is model override or custom
model → protocol endpoint → discovered model → provider-wide URL → client
default.

## Model discovery deadline

`createCachedModelFetcher` puts one deadline (`discoveryDeadlineMs`, default
`DEFAULT_DISCOVERY_DEADLINE_MS`) on the whole fresh discovery: the base request
or provider-owned `fetchFresh`, plus the optional `enrichModels` pass.

- The deadline aborts a per-call signal. `fetchFresh` and `enrichModels`
  callbacks must pass it to every nested request. The operation is also raced
  against the deadline, so a callback that ignores cancellation cannot hold the
  caller.
- A timeout falls back like a failure (stale cache, then static fallback). A
  timed-out operation, or one that spans `clearCache()`, never writes the cache.
- The default matches the per-provider timeout Node surfaces apply around
  discovery, so the fetcher fires first and serves the fallback itself. Surfaces
  should set a shorter one only as an explicit policy.
- Discovery that does not use the fetcher (Posit AI Pass, Bedrock and Mantle,
  Google Vertex) is not bounded by it and owns its own transport.

## In-flight request coalescing (model discovery)

When one backend is configured under two provider IDs (the built-in `litellm`
plus a custom `type: "litellm"` entry), discovery launches identical requests
concurrently. `ProviderRegistry` owns an in-flight-only coalescer
(`src/providers/request-coalescer.ts`) that lets the second join the first.

A provider opts in through the fetcher's `requestCoalescer` when its discovery
is a single base GET. `fetchFresh` providers have no base request to coalesce,
and singleton-only `opencode` has no duplicate-entry case. Only the base request
is shared; each provider still runs its own `enrichModels`.

- Identity is the operation namespace, method, normalized URL and a SHA-256
  fingerprint of the lowercased, sorted effective headers. Raw secrets are never
  kept in map keys or logged. A provider with a credential in the URL (Gemini's
  `?key=`) strips it with `identityUrl` and folds it into the fingerprint with
  `identityHeaders`.
- The hash is a local pure-TS SHA-256, not `node:crypto`, because the coalescer
  is reachable from `@assistant/core`'s browser-facing entry, which must bundle
  for esbuild `platform: "browser"`. WebCrypto would make identity construction
  async.
- Joiners share one decoded, deep-frozen payload (a `Response` can be read only
  once), and each parses and stamps it itself.
- The executor gets a coalescer-owned signal; no joiner owns cancellation. When
  every caller has detached, the entry is removed and then the signal aborted,
  which bounds the request to about the last caller's deadline without a second
  timer. Removal comes first so an executor that ignores abort and never settles
  cannot stay joinable and time out later callers.
- Nothing is retained after settlement: results live in each fetcher's TTL
  cache, failures are not kept, and a barred flight's cleanup never removes a
  newer flight.
- `clearModelCache(providerId)` or re-registration sets a monotonic barrier for
  that provider (clear-all sets a shared one), and a provider joins only newer
  flights. A call after a clear therefore never joins an earlier flight, while
  earlier joiners still get answers and other providers' callers are not
  cancelled.
- There is no disposal API. Each registry owns its coalescer, so a replacement
  cannot join the old one's flights.

## Credentials

`ProviderCredentials` is a discriminated union over API key, OAuth, local, AWS,
Google Cloud and Azure Entra credentials. `CredentialProvider` implementations
produce it. Client factories receive the resolved object and use it to
authenticate model discovery and chat.

Credential resolution has two halves:

- **Session lookup** obtains the raw auth token. It depends on the host
  (`ai-credentials/positron` on Positron).
- **Shaping** is pure and browser-safe. `shapeCredentials()` in
  `ai-credentials/types` (re-exported as
  `ai-provider-bridge/credential-shaping`) turns the token, plus
  `authentication.*` settings read through an injected `CredentialConfig`, into
  `ProviderCredentials`. Positron's headless language-model facade reuses it
  with its own config adapter.

Bedrock's manual keys and `fromNodeProviderChain` converge in
`createAwsCredentialProvider()`. Converse, Anthropic Messages, Mantle inference
and both discovery clients consume the same provider function, so credential
precedence is identical across protocols. When `AWS_WEB_IDENTITY_TOKEN_FILE` is
set, the chain's STS token exchange uses the configured Bedrock region.
Otherwise the region is left unset so an SSO profile's own `sso_region` applies,
matching Positron's authentication extension.

`AnthropicClient` takes `AnthropicClientAuth`, either `{ apiKey }` or
`{ authToken }`. The two schemes are exclusive on the wire (`x-api-key` or
`Authorization: Bearer`), and the SDK rejects both at once. Direct Anthropic
keys pass `apiKey`; gateways that front the Messages API with bearer tokens,
such as Databricks' native passthrough, pass `authToken`.

## Provider transport quirks

Wire behavior the bridge absorbs for particular providers and routes.

### Bedrock's three protocols

The Bedrock client routes Anthropic model IDs through Anthropic Messages,
ordinary Bedrock models through Converse, and OpenAI families through Mantle. An
explicit `protocol` wins over the model-ID rule (`bedrockProtocol()`).

**Endpoint selection** belongs to `resolveBedrockTransport()`. It resolves once
per operation, never in a process-global memo, so edits to the AWS shared config
stay observable. It decides the runtime base URL, the control-plane SDK's FIPS
setting and whether Mantle is usable, and logs those hosts at debug level for
endpoint audits. Chat and discovery use the same decision.
`AWS_USE_FIPS_ENDPOINT` takes precedence over the selected profile's
`use_fips_endpoint`, including an explicit `false`.

**Mantle discovery** is one independently cached source,
`GET https://bedrock-mantle.{region}.api.aws/v1/models`, signed for the
`bedrock-mantle` service. A Mantle failure never clears or replaces the Converse
cache. `listMantleModels()` returns `[]` only for answers a retry won't change
(a 404 or an access-denied body), and those are cached for the TTL. Every other
failure (expired credentials, signature rejections, 5xx, unexpected bodies)
returns `null`, lists no Mantle models and is not cached, so the next listing
retries, for example after `aws sso login`.

**FIPS.** AWS publishes no FIPS endpoint for Mantle. When the standard AWS FIPS
setting is enabled, discovery skips Mantle and the client rejects both Mantle
protocols rather than send non-FIPS traffic. Otherwise availability is probed
per region; there is no hard-coded partition or region table.

**Wire behavior.**

- gpt-oss uses Mantle Chat Completions at `/v1`; GPT-5.x uses Responses at
  `/openai/v1`.
- Responses requests set `store: false`, force the AI SDK's reasoning-model
  behavior and map UI `"off"` to wire `"none"`.
- Responses keeps tool-result images native only when the request sets
  `supportsToolResultImages`. Otherwise, as on the Chat route, they are moved
  out of the tool result.
- The Mantle provider receives `apiKey: ""` so a stale
  `AWS_BEARER_TOKEN_BEDROCK` can't override the configured SigV4 credentials.
  The Runtime routes do the same when explicit keys are configured.
- Converse accepts tool-result images only from some models (Claude and Nova).
  When `supportsToolResultImages` is explicitly `false`, `BedrockClient` moves
  them into a follow-up user message, or a text note for a text-only model. An
  absent flag keeps them native. Only inline `image-data` parts move; MCP
  `file-data` images are sent as they are.

**Auth and IAM.** Mantle uses SigV4 AWS credentials; Bedrock bearer API keys
don't enable the route. It has its own IAM namespace: discovery needs
`bedrock-mantle:ListModels` and inference needs
`bedrock-mantle:CreateInference`. First use of a model through Mantle may also
need `aws-marketplace:Subscribe` and `aws-marketplace:ViewSubscriptions`, unless
an administrator already enabled the model; they aren't needed after
subscription. AWS's `AmazonBedrockMantleInferenceAccess` managed policy includes
this bootstrap.

`store: false` disables retrievable Responses storage but is not a
zero-retention guarantee. The AWS account or project retention policy is
configured separately and may still retain data.

### Configured endpoints for direct Bedrock

`resolveConfiguredBedrockEndpoints()` (`bedrock-transport.ts`) returns the
`runtime` (chat) and `listing` (model listing) endpoints. It mirrors the AWS
SDK's configured-endpoint lookup, because Smithy's helper is not exported, on
`loadConfig` from `@smithy/core/config`. It uses the profile selected in the
host's Bedrock settings (`credentials.profile`), not the ambient `AWS_PROFILE`.
Every lookup passes `ignoreCache: true`, so `~/.aws/config` edits are seen per
operation, as with the FIPS lookup.

- **Off switch first:** `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS` or the profile's
  `ignore_configured_endpoint_urls` disables every source.
- **Precedence, first match wins:** `AWS_ENDPOINT_URL_<SERVICE>`,
  `AWS_ENDPOINT_URL`, the profile's `[services <name>]` entry
  `<service> = endpoint_url`, then the profile's `endpoint_url`. The services
  are "Bedrock Runtime" (`runtime`) and "Bedrock" (`listing`). A missing
  referenced `services` section means no endpoint.
- **Ownership:** a model's own `baseUrl` (Connect gateway, custom provider)
  beats a configured endpoint, which beats the Amazon host. The lookup runs only
  for direct-Bedrock chat without a per-model `baseUrl` and for the direct
  listing client, never for Connect or Mantle.
- **Mantle is excluded.** AWS defines no configured-endpoint name for it, so
  Mantle keeps Amazon's address even when Runtime requests are redirected.
- **Listing client:** after constructing it, `bedrock-provider.ts` assigns
  `client.config.serviceConfiguredEndpoint = async () => listing`, even when
  `listing` is `undefined`. Otherwise `@smithy/middleware-endpoint` runs its own
  lookup, which ignores the off switch and uses the ambient profile.
  Construction overwrites the field, hence the assignment afterwards. The field
  is SDK-internal; the listing-path destination test catches an SDK change.
- **FIPS:** `refuseConfiguredEndpointUnderFips()` throws for chat or listing
  when FIPS is enabled and an endpoint is configured, as the SDK refuses FIPS
  with a custom endpoint. There is no allowlist.

### Bedrock through the Posit Connect gateway

The `posit-connect` provider lists and chats with Bedrock models for each
`aws`-template Connect integration. The host supplies
`ConnectProviderCallbacks.getAwsCredentials()`, which mints short-lived keys per
request; the bridge never stores them. Requests go to the integration's gateway
route, signed for the integration's own `sts_region`. Connect checks SigV4
against it, so the region never comes from local config.

Discovery (`listGatewayModels()` in `connect-bedrock-models.ts`) calls the
gateway's control plane:

- `ListInferenceProfiles` gives the invokable profile ID for each model. It is
  the direct provider's `listInferenceProfileIds()`, which drops `openai.*`
  models.
- `ListFoundationModels` with `byOutputModality: "TEXT"` names the models and
  drops embedding and image models. A model without a summary is not listed.
- There is no fixed model list and no curation: admins restrict models through
  the integration's IAM role and Connect's controls.
- An unavailable profile listing returns `null`, so the provider can say which
  permissions are missing. A `ListFoundationModels` failure propagates, as in
  the direct provider, and the integration lists no Runtime models.

Each model is stamped with its integration prefix (`<idPrefix>/<profileId>`), a
display name carrying the integration label, and `baseName`, the bare name hosts
use to match capabilities. Models the Anthropic-on-Bedrock table recognizes use
`anthropic-messages`; other vendors use `bedrock-converse`.

`openai.*` models appear once, through the gateway's separate Mantle route
(`/__gateway__/bedrock-mantle/{guid}`, `/v1` for Chat Completions and
`/openai/v1` for Responses), listed with the direct provider's
`listMantleModels()`. Mantle is hidden under AWS FIPS, as for direct Bedrock. A
Mantle listing failure never removes the Runtime models.

After each integrations listing the bridge calls `reportDiscovery()` (`ready`,
`no-integrations` or `unreachable`) so a host can show status. Capability
defaults come from `getConnectBedrockModelCapabilities()` in `ai-config`, which
builds on the same Bedrock Runtime lookup as the direct provider.

### Hosted web search on the OpenAI Responses transports

Direct OpenAI Responses and Bedrock Mantle Responses share
`mergeOpenAIWebSearchTool()` (`src/model-clients/provider-tools.ts`). It
attaches the SDK's `openai.tools.webSearch(...)` under the fixed `web_search`
key through `mergeProviderTools()`, so a local tool with that name rejects the
request instead of being silently overwritten. Both routes run the AI SDK's
`OpenAIResponsesLanguageModel`, so the tool serializes the same way on either.

Each client vetoes an incompatible route before any network call. `OpenAIClient`
rejects `webSearchEnabled` unless the request uses OpenAI's own Responses route
(not Chat Completions or Databricks' MLflow Responses), and `BedrockClient`
rejects it unless the protocol is `openai-responses`. The veto is defense in
depth for non-host consumers. Whether a model may advertise the toggle is
decided upstream, at `ai-config`'s [capability finalization](aiConfig.md#web-search-capability-finalization-web-searchts).

Mantle search has its own IAM namespace and egress boundary:

- Retrieval needs `bedrock-websearch:InvokeSearch` and
  `bedrock-websearch:InvokeFetch` besides the Mantle inference permissions. The
  common `AmazonBedrockFullAccess` policy grants Search and Fetch but **not**
  external access. Discovery never probes these actions: permission varies by
  identity, and the invocation error is authoritative.
- `external_web_access` controls whether a cache-miss Fetch may reach the live
  external page; when off, retrieval stays in AWS's own web index and cache. AWS
  defaults an omitted flag to `true`, which would widen the egress boundary, so
  `BedrockClient` always sends an explicit boolean from
  `bedrockExternalWebAccess`, defaulting to `false`. Enabling it also needs the
  `bedrock-websearch:ExternalWebAccess` action. Direct OpenAI omits the flag and
  keeps OpenAI's defaults.
- AWS documents web search only for specific Mantle GPT families and a region
  allowlist narrower than Mantle inference. Both gates apply at capability
  finalization. FIPS rules the route out entirely.

### Strict function tools on the OpenAI Responses transports

`ModelClientChatParams.strictTools` names the tools whose arguments the host
wants constrained to their schema. `withStrictTools()`
(`src/model-clients/provider-tools.ts`) marks them `strict: true` on the two
routes known to enforce it: `OpenAIClient` on the Responses route when built
with `enforcesStrictTools` (only the OpenAI factory sets it, so the built-in
provider and custom `openai`-kind providers), and `BedrockClient` on Mantle
Responses (direct Bedrock, custom `aws`-kind providers and the Posit Connect
gateway). Every other client and route ignores the field.

The host names the tools and the bridge picks the routes. Setting the SDK's own
`tool.strict` instead would reach every provider: Google switches function
calling to `VALIDATED` mode, Anthropic sends `strict` to models that support
it, and DeepSeek rejects a request that mixes strict and non-strict tools.
OpenAI-compatible Chat servers get `strict` stripped by
`openai-compat-fetch.ts` because many reject the field.

A schema that doesn't meet strict mode's rules (every property in `required`,
`additionalProperties: false` on every object, no open-ended maps) fails the
whole request with HTTP 400 `invalid_function_parameters`, not just that tool.
The Responses SDK sends `strict: false` for every unnamed tool, so the field is
always on the wire.

Neither client checks where the request goes, so a base URL override (a custom
provider's URL, `OPENAI_BASE_URL`, a per-request `baseUrl`) also gets strict
tools. Gating on the destination would drop the mitigation for proxies in front
of OpenAI. The accepted risk is a proxy that takes `strict: false` but rejects
`strict: true`, which fails every request that names a strict tool.

Other routes stay off until their endpoint is checked. The runaway this guards
against is a GPT failure, so only routes that serve GPT models gain anything.
Azure OpenAI documents strict function tools, but `foundry-provider.ts` sends
Chat Completions through `openai-compat-fetch.ts`, which removes `strict`.
Enabling Foundry means keeping the field for its OpenAI models only, since it
also hosts models without strict mode. Snowflake Cortex doesn't document what it
does with the field, Posit AI depends on its backend, and a relay forwards to an
upstream the client can't see. A route is enabled after a live check that its
endpoint accepts `strict: true`. Sending strict everywhere and retrying without
it on rejection was rejected: it means matching provider-specific error text and
a round trip per rejection, for a failure one model family has.

### Hosted web search on Google Vertex

On its Gemini route, `GoogleVertexClient` honors `webSearchEnabled` by attaching
the SDK's `vertex.tools.googleSearch({})` under the fixed `google_search` key
through `mergeProviderTools()`, so a local tool with that name throws.

Protocol validation, the Anthropic-route check and the tool merge run before
model creation and cancellation registration. A request with `webSearchEnabled`
on the Anthropic partner route (matched by model ID or by an explicit
`anthropic-messages` protocol), or with a `google_search` name collision, throws
before any network call or listener registration.

Discovery sets `supportsWebSearch` on Gemini models from `ai-config`'s
`isGeminiWebSearchEligible()` (Claude partner models stay `false`), and final
advertisement is gated by the same [capability finalization](aiConfig.md#web-search-capability-finalization-web-searchts).

On the wire, `@ai-sdk/google-vertex` sends `googleSearch` beside
`functionDeclarations` (with `functionCallingConfig: VALIDATED`) through
`generateContent` and omits `includeServerSideToolInvocations`. Vertex streams
no `providerExecuted` `tool-call` or `tool-result` parts for Search: all
`text-delta` chunks arrive first, then all `source` parts built from
`groundingMetadata` arrive together, before an empty `text-delta` and
`text-end`. Downstream UIs therefore show no "searching" indicator, and citation
badges appear together at the end of the reply.

### Databricks: pinned surface + native protocol dispatch

Databricks fronts many vendors behind one workspace on one of two surfaces,
classic Model Serving or the Unity AI Gateway. Both expose native passthrough
APIs (Anthropic Messages, OpenAI Responses, Gemini generateContent) besides the
OpenAI-compatible chat surface.

**Surface pin.** `registerDatabricksProvider` decides the surface once per
registration and workspace host through a single-flight `ensureSurface`, shared
by discovery and chat. The registry allows chat without prior discovery, so
whichever comes first probes `GET {host}/api/ai-gateway/v2/endpoints` and pins
the answer. A probe failure pins `serving`. A retry-next-time fallback would let
discovery stamp protocols for one surface that a later chat routes down the
other. `clearCache()` releases the pin together with the model cache.

**Dispatch.** `ai-config`'s `inferDatabricksModelProfile` stamps each endpoint's
`protocol` and the capabilities that protocol offers, or excludes an endpoint
the pinned surface can't route. See [Databricks Native Routing](aiConfig.md#databricks-native-routing-databricks-helpersts-gemini-generate-contentts). The client factory holds three delegates for the workspace and picks one per
`chat()` call from `params.protocol`:

- `AnthropicClient`, with a bearer `authToken`
- one `OpenAIClient`, which itself chooses `/chat/completions` or `/responses`
  from the protocol, and also takes requests with no protocol
- `GeminiGenerateContentClient`, with a bearer `authToken`

The delegates are built without a base URL, because the surface may not be
pinned yet. `databricksBaseUrl(surface, protocol, host)` maps both to an AI SDK
base URL. The version segment (`/v1` or `/v1beta`) lives in the base because the
Vercel SDKs append only their operation path. A `params.baseUrl` already
supplied by the pipeline is trusted verbatim, with no probe.

The Gemini delegate removes `x-goog-api-key` in bearer mode. Whether Databricks'
passthrough accepts a request without that header is **unverified** (see
`GeminiGenerateContentClient.ts`).

**Gateway discovery** lists the Unity Catalog model-services API
(`GET /api/2.1/unity-catalog/model-services`, no `parent`, `view=FULL`, paged),
taking display names from the foundation-models list where the bare name
matches. If model services can't be listed, it lists the foundation models
instead, which have no custom services.

- System services (`system.ai.<model>`) are listed under the legacy ID
  `databricks-<model>`, so saved selections and model rules keep matching. The
  client sends `system.ai.<model>` on the built-in gateway route, and on an
  override URL under this workspace's `/ai-gateway/`, because newer models
  reject the legacy name. Any other override URL (a proxy) gets the ID as
  listed.
- Custom services keep their `catalog.schema.service` name, which is never
  translated. The name is user-chosen, so they are classified with no model
  identity and get only unified routes and default limits.
- Custom services use chat completions whenever it is advertised, because a
  custom route may send traffic to GPT OSS, which streams empty tool arguments
  on unified Responses. Responses is used only when it is the sole route.

The gateway `api_types` strings (`anthropic/v1/messages`, `openai/v1/responses`,
`gemini/v1/streamGenerateContent`) match a captured model-services response.
Databricks documents `store` and `previous_response_id` as unsupported on hosted
pay-per-token Responses endpoints (400 if sent), so those endpoints advertise no
thinking controls.

## Tool-Set Changes on Claude Routes (`toolLedger`)

Claude checks that a request's prefix (tools, system, earlier messages) matches
the one that earlier signed thinking was produced against. Adding or removing a
tool in `tools` breaks the match and drops the thinking.
`ModelClientChatParams.toolLedger` lets a host describe the tool history so
Claude routes render each change in place. The `ToolLedger` types in
`ModelClient.ts` document the fields. The host's obligations are:

- `declared` holds every tool the conversation ever declared, baseline first,
  then additions in first-declaration order. A withdrawn tool stays declared.
- `changes` holds every surviving change in ascending `messageIndex` order. A
  change goes before `messages[messageIndex]`, or at the end. It can add or
  remove names by reference, or `define` a replacement or re-offer of a declared
  function tool, or inline hosted web search.
- `tools` and `webSearchEnabled` stay the active state. The folded ledger must
  agree with both, excluding tools loaded via [`deferred`](#deferred-tools-on-claude-routes-deferred).
  This makes the ledger ignorable: other routes, and clients that never read
  it, stay correct.
- With a ledger, the rendered request declares hosted `web_search` iff
  `webSearchBaseline` is `true`, even after search is removed. It is never an
  entry in the host's `tools` param.

**Rendering.** `projectAnthropicTools` (`anthropic-tool-projection.ts`) is the
only renderer. It sends every declared tool in its declared wording (additions
with `deferLoading: true`), validated by the live `tools` entry of the same
name, including after an inline replacement; a withdrawn tool has no validator.
Wire order is baseline names, then hosted names, then additions. Each non-empty
change becomes an empty `system` message carrying the tool changes. The SDK adds
the `mid-conversation-system-2026-04-07` beta,
`mid-conversation-tool-changes-2026-07-01` for reference changes and
`inline-tools-2026-09-15` for `define` entries (in the body's `anthropic_beta`
on Bedrock).

Without a ledger it declares `web_search` iff `webSearchEnabled` is `true` on a
route with hosted search, and otherwise returns its inputs unchanged, so bodies
are byte-identical to those without the feature.

**Failures.** It throws before any network call when:

- the ledger's active tools or web search state contradict `tools` or
  `webSearchEnabled`
- a tool is declared twice, or changes are out of message order
- a change adds an undeclared or already active tool, or removes an inactive one
- a change defines an undeclared function tool, or defines one twice or
  alongside its `add` within the same change
- hosted `web_search` is added by reference when `webSearchBaseline` is `false`,
  or defined while already active
- hosted `web_search` is used on a route without it
- a `tools` entry has any set field besides a description, an input schema and
  `type: "function"`, since `execute`, `needsApproval`, `strict`, provider
  options or a provider tool type would be silently dropped
- a local declaration named `web_search`, withdrawn ones included, meets any
  hosted web search in the ledger or request
- `canPlaceToolChanges` rejects a position: not right after a user turn (tool
  results count and system messages are skipped, but an assistant turn never
  counts, even one paused on a server tool result), not followed by an assistant
  message or the end, or between a tool call and its result

The placement check counts only messages the SDK surely sends. An assistant
message needs text or a client tool call; one holding only reasoning or
provider-executed parts may produce no block. So a doubtful position costs the
host a fresh start, not a provider error. Hosts should call
`canPlaceToolChanges` before sending.

**Per transport.** Anthropic (including gateways that delegate to
`AnthropicClient`), Bedrock `anthropic-messages`, Google Vertex Anthropic, Posit
AI and Snowflake use the renderer. Only Anthropic and Posit AI have hosted
search (`anthropicHostedWebSearch()`, one definition for both baseline and
inline use). Clients call the renderer before subscribing to cancellation, so a
rejected request leaves no listener.

**`renderingRevision(transport, modelId)`** names a Claude transport's body
rendering, for hosts that compare what the provider received. Models that render
`tools`, `system` or `messages` differently get different revisions; models
sharing one may continue each other's requests.
**Bump a transport's revision whenever the body it sends for the same chat params changes**,
through a change here or an SDK upgrade. Golden bodies and a per-model revision
guard in `anthropic-tool-changes-wire.test.ts` catch drift, within limits
described in `rendering-revision.ts`. A golden regenerated or edited under the
same revision passes, so
**a changed golden without a revision bump is a review finding**. The goldens
and guard run in ai-lib's CI against its own lockfile, not in hosts' tests.

## Deferred Tools on Claude Routes (`deferred`)

A host can list some tools by name only and let the model load them with a tool
call. The ledger owns eager declarations; `deferred` owns every deferred
declaration, loaded or not, and maps loading results to their references.
Claude routes require a ledger when `deferred` is present. Other routes ignore
`deferred` and get the full callable set from `tools`, so they send loaded tools
eagerly and never offer unloaded tools.

Claude keys its cache on whether any deferred declaration exists (a flat 93 or
so input tokens), not on how many there are or what they say. Declaring loadable
tools up front means the first load doesn't add the conversation's first
deferred declaration and invalidate the cached prefix.

**Rendering.** `projectAnthropicTools` follows the host's order: loaded names
in first-load order, then the remaining names sorted by name. It appends the
deferred declarations after hosted search and ledger additions. A callable
tool's live entry supplies its validator, not its wording. A loaded tool whose
server is away keeps its declaration and references, without a validator.

A loading tool result contains only `tool_reference` blocks. Claude rejects a
result that mixes references with other content, so callers put nothing the
model needs in the result's replaced output. A cache breakpoint belongs on the
tool result part, not its output. A result with no names to reference stays
unchanged; the host omits it from `deferred.loads`.

No transport needs a beta for `defer_loading` or `tool_reference`, and the SDK
adds none.

**Failures.** It throws before any network call when:

- `deferred` is present without a ledger
- a name is defined twice, loaded twice, or also declared by the ledger
  (including withdrawn tools)
- a load references an undefined name, or a deferred tool in `tools` isn't
  loaded or carries fields the renderer cannot preserve
- a `toolCallId` is listed twice, lists no names, or doesn't identify exactly
  one successful client tool result. IDs pair by position elsewhere, so an
  ambiguous one is refused rather than guessed. Provider-executed results,
  errors and denials cannot load tools
- a deferred `web_search` meets hosted search anywhere in the ledger or request

## VS Code Language Model (vscode.lm) Integration

`VscodeLmClient` and `listVscodeLmModels()` in `/positron` let any VS Code
extension use `vscode.lm` models through the standard `ModelClient.chat()`
interface. The VS Code host authenticates these models, so they need no
`ProviderRegistry` or `ProviderCredentials`.

- Model listing is uncached: `selectChatModels()` is called each time.
- `fromAiMessages2()` takes `supportsToolResultImages` as a Positron
  compatibility shim. Host extensions make the platform version check and inject
  the result.

### Client-side token usage estimation

Neither the `vscode.lm` consumer API nor the `LanguageModelChatProvider` API has
a usage channel: providers can only stream text, tool call, data and thinking
parts. Positron's own LM providers work around this with a side-channel
`LanguageModelDataPart` (`mimeType: "text/x-json"`, payload
`{type: "usage", data: {...}}`) at the end of the stream, which `VscodeLmClient`
turns into a `finish-step` with real usage. GitHub Copilot Chat's provider and
other third-party vendors never emit it.

**The trigger is "the stream ended with no usage part"**, not a vendor
allowlist. It covers Copilot, steps aside if a provider starts reporting real
usage, and leaves Positron's providers unaffected.

Mechanics (`src/positron/token-estimation.ts`):

- Input is counted over the final post-transform messages passed to
  `sendRequest()`, plus tool definitions and the `system` parameter where it is
  not already folded into the messages. For Copilot it is prepended as a user
  message, so counting it separately would count it twice.
- The response converter sees only the stream, so `chat()` hands it the model
  and a lazy, never-rejecting thunk resolving to `number | undefined`. The
  converter calls it only at stream end, so providers with real usage never pay
  for `countTokens()`.
- Per-message counts are memoized in a bounded module-level LRU keyed by model
  ID and a hash of the serialized message, plus a constant per message for
  framing. It is module-level because `VscodeLmClient` instances are per
  request, so an instance cache would never hit.
- Output is accumulated from text deltas and tool call inputs and counted with
  one call at the end.
- The synthesized `finish-step` has the same shape as the real one (all input
  uncached, no cache fields) plus
  `providerMetadata.positai.usage.isEstimated = true`. In Posit Assistant,
  `messageArchitecture.md` describes how core and UI consume the marker.
- Estimation never fails a request. An error is logged as a warning and the
  stream ends with no usage.

Calling `countTokens()` inline is cheap for Copilot models: it is a local
tiktoken tokenizer (`cl100k_base`/`o200k_base`, bundled in Copilot Chat, run in
a worker thread) with no network request and about 1-2 ms of IPC per call.
Counts are exact for OpenAI-family models and approximate for Anthropic and
Gemini models served through Copilot, which use a different real vocabulary.
Framing and tool schema overhead are approximated, and there is no cache
read/write breakdown. Consumers must present these numbers as estimates.

VS Code's own cost and usage UI can't be reused because it is not built on
`vscode.lm`. Copilot Chat is at once the LM provider, chat participant and HTTP
client, so it reads first-party channels that LM consumers cannot: the `usage`
block in `api.githubcopilot.com` responses, `x-quota-snapshot-*` response
headers for quota, and potentially the proposed
`vscode.proposed.languageModelPricing` API for per-model credit rates. Even VS
Code's context window indicator shows "0 tokens used" for third-party LM
providers
([microsoft/vscode#309207](https://github.com/microsoft/vscode/issues/309207)).
With no provider-to-consumer usage channel, estimation is the only option.
`languageModelPricing` is the future hook for a real Copilot cost figure once
Positron's VS Code base includes it.

## Provider Registration

`registerAllProviders()` (`src/register-all-providers.ts`) registers into a
caller-owned `ProviderRegistry`. Its registrar tables are compile-time
exhaustive over the built-in IDs (except `copilot`) and the supported custom
client kinds.

- The host builds any provider callbacks and passes them in.
- `allowedProviders` restricts the built-ins. There is no build-time provider
  filtering.
- `customProviders` (`providers.custom` entries, as `{ id, clientKind }`)
  register after the built-ins, regardless of `allowedProviders`. Their client
  factories are keyed by kind, so look them up with
  `getClientForProviderOrKind`. An unsupported kind is skipped with a warning so
  one stale entry cannot block the rest.

## Dependencies

The bridge owns its provider SDKs as regular `dependencies`, so a consumer
declares only `ai-provider-bridge`. For the same reason the root re-exports the
`ai` types in the public API (such as `ModelMessage`), so consumers need not
import `ai`. `tsc` leaves every import in place, so the SDKs, `ai-config` and
`ai-credentials` resolve from `node_modules`. A host that bundles the bridge
should note that several SDKs (`@aws-sdk/*`, `google-auth-library`) bundle
poorly.
`vscode` is the only optional peer dependency, supplied by the host and imported
only by `/positron`.
