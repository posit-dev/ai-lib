---
title: Provider Implementation Guide
description: Step-by-step guide for adding new LLM providers to ai-provider-bridge.
package: ai-provider-bridge
---

# Provider Implementation Guide

Guide for adding new LLM providers to the ai-provider-bridge package.

## Overview

To add a provider, create:

1. **Client class** - Implements `ModelClient` interface
2. **Model fetcher** - Returns available models
3. **Provider module** - Registers client factory + model fetcher

**Reference implementations**: `src/providers/` and `src/model-clients/`

## Step 1: Add Provider ID

**File**: `src/types.ts`

Add the new ID to the `PROVIDER_IDS` array (single source of truth for valid IDs):

```typescript
export const PROVIDER_IDS = [..., "newprovider"] as const;
```

## Step 2: Choose Implementation Pattern

| Pattern               | When to Use                        | Example                                             |
| --------------------- | ---------------------------------- | --------------------------------------------------- |
| **AI SDK**            | Vercel AI SDK has provider package | `AnthropicClient`, `GeminiClient`, `DeepSeekClient` |
| **OpenAI-Compatible** | Provider implements OpenAI API     | `OpenAIClient`, `LMStudioClient`                    |
| **Custom**            | Unique API or auth requirements    | `PositAiClient`                                     |

## Step 3: Implement Client

**File**: `src/model-clients/NewProviderClient.ts`

Implement `ModelClient` interface with `chat()` method that returns `AsyncIterable<LMStreamPart>`.

**Key requirements**:

- Wire up `cancellationToken` to `AbortController`
- Convert provider stream format to `LMStreamPart`
- Handle errors gracefully
- Act only on the capability params the host hands you (`supportsImages`,
  `usesExplicitPromptCaching`, …) — never infer capabilities from model IDs. A client that
  never reads `usesExplicitPromptCaching` is correct by default: absent means "emit no explicit
  cache fields", which is every provider's default behavior.

**Reference**: See `AnthropicClient.ts` (AI SDK pattern) or `OpenAIClient.ts` / `OllamaClient.ts` for wrapper-based implementations. `AnthropicClient`'s constructor takes a discriminated auth config as its first argument (`new AnthropicClient(auth: { apiKey: string } | { authToken: string }, baseURL?, customHeaders?, logger?)`) rather than a bare API key string, so gateways that front the Messages API with bearer tokens (e.g. Databricks) pass `{ authToken }` instead of `{ apiKey }`.

## Step 3b: Add Capability Helpers (Optional)

**File**: `packages/ai-config/src/model-capabilities/newprovider-helpers.ts`

If the provider has model-specific capabilities (vision, thinking, embeddings), add a helper that maps model IDs to `ModelCapabilities`. This is used by the model fetcher to annotate each model. The capability tables live in `ai-config` (moved there in ai-lib#9 so any `ai-config` consumer can call `inferModelCapabilities` without the bridge's dependency tree); the bridge imports the helper from `ai-config` at its call sites.

**Reference**: See `deepseek-helpers.ts`, `gemini-helpers.ts`, or `anthropic-helpers.ts` in `packages/ai-config/src/model-capabilities/`.

If the provider serves Claude or OpenAI models, reuse `getAnthropicModelCapabilities` / `getOpenAIModelCapabilities` rather than copying rows: those tables answer ids newer than their rows with the newest known model in the same tier (Claude) or variant (GPT), so new models get current limits before a row exists, and adding a row makes it the new fallback. See "Future-model fallbacks" in `aiConfig.md`.

## Step 4: Implement Model Fetcher

Create a function returning `ModelInfo[]`. Two approaches:

| Approach                 | When to Use                   |
| ------------------------ | ----------------------------- |
| **Static list**          | Few models, rarely changes    |
| **Dynamic with caching** | Many models, has API endpoint |

**Reference**: See `anthropic-provider.ts` for dynamic fetching with TTL cache and fallback.

## Step 5: Create Provider Module

**File**: `src/providers/newprovider-provider.ts`

```typescript
export function registerNewProviderProvider(registry: ProviderRegistry, logger: Logger): void {
  registry.registerModelFetcher("newprovider", createModelFetcher(logger));
  registry.registerClientFactory("newprovider", (creds) => new NewProviderClient(creds.apiKey));
}
```

### Providers with per-model endpoints

Discovery may set `ModelInfo.baseUrl` when one provider serves model families
from different endpoints. Treat it as a discovered default, not a user
override. `resolveModels()` applies this precedence:

1. model override/custom-model `baseUrl`
2. provider `endpoints[resolvedProtocol]`
3. discovered model `baseUrl`
4. provider-wide `baseUrl`
5. client default

Bedrock is the reference: Mantle discovery lists all models at `/v1/models`,
while gpt-oss inference uses `/v1` and GPT-5.x Responses inference uses
`/openai/v1`. The provider assigns the inference endpoint from its family
capability rule rather than assuming the listing path is callable.

### Custom-provider registrars (kind-keyed factory)

When a provider kind can also back `providers.custom` entries (OpenAI-compatible,
LiteLLM, and Portkey expose `registerCustomOpenAICompatibleProvider`,
`registerCustomLitellmProvider`, and `registerCustomPortkeyProvider`), the module exports a second registrar that
consumers call once per custom entry:

- The **model fetcher** is registered under the custom provider id, with its
  own `createCachedModelFetcher` instance (independent per-gateway cache) and
  the custom id stamped into each discovered `ModelInfo`.
- Custom endpoint discovery is authoritative. Hosted-only supplemental or
  fallback model lists must be an explicit built-in fetcher policy, not shared
  with the custom registrar; users declare non-discoverable custom models in
  configuration.
- The **client factory** is registered under the kind key only (e.g.
  `"litellm"`), never under the custom id. Chat resolution reaches it through
  `getClientForProviderOrKind`'s `clientKind` fallback, which reads the
  _current_ catalog kind. `ProviderRegistry` has no unregister, and consumers
  re-run registration against the same registry on live providers.json
  reloads — an id-keyed factory would keep serving the old client after an
  entry's `type` changes. Per-id fetchers are safe because every pass
  re-registers something for each current custom id (`Map.set` overwrites).

All wire knowledge (URL normalization, discovery parsing, header schemes)
stays inside the provider module; callers supply only an id.

A kind-keyed factory does **not** mean every custom kind discovers models.
OpenAI-compatible reuses its `/models` discovery and LiteLLM fetches
`/v1/model/info`; both stamp the caller's custom ID and own an independent cache per
entry. Ordinary self-hosted custom
Portkey resolves its shared connection policy and deliberately returns no
fetched models; the consuming catalog merges bare-ID `models.custom`
declarations later. Portkey's canonical hosted fetcher remains shared for a
securely stored key, but is not the keyless custom v1 contract.

### Protocol-dispatching clients (gateway providers)

When one provider fronts upstreams that speak different wire protocols
(LiteLLM is the reference), the client factory returns a small dispatching
client that owns one delegate per protocol family and routes each `chat()`
call on `normalizeProtocol(params.protocol)`:

- LiteLLM owns exactly two delegates: an `AnthropicClient` (`/v1/messages`)
  and one `OpenAIClient` — the OpenAI client already selects
  `/chat/completions` vs `/responses` per request from `params.protocol`, so
  it is not split in two.
- `undefined` protocol takes the provider's default route (for LiteLLM:
  Anthropic-shaped — declared `models.custom` entries may omit `protocol`).
  Protocols with no route are rejected with an error naming the model.
- The **fetcher stamps the per-alias default protocol** on each `ModelInfo`;
  family detection is single-sourced in ai-config (`classifyLitellmModel`)
  and shared with capability inference so routing and capabilities agree.
  The catalog resolver applies the standard precedence on top (user override
  > connection `protocol` > fetcher stamp).
- Both delegates get the same normalized base URL and credentials
  (`customHeaders` must flow to every delegate — gateway tenancy headers are
  route-independent; auth headers stay delegate-owned).

**Portkey is the second dispatcher, deliberately mirrored — not extracted**
(2026-08-08; decision comment in `portkey-provider.ts`). Its wrinkle is
per-mode credential wiring: LiteLLM sends the same key in each delegate's
native scheme, while hosted Portkey sends `x-portkey-api-key` on both
delegates with dummy native credentials, and OSS Portkey sends the upstream's
key. A third Portkey mode, the **Portkey gateway** (key type `portkey` on a
URL other than `https://api.portkey.ai` — a proxy in front of hosted Portkey
or a hybrid gateway), sends only `x-portkey-api-key`: its delegates get
`apiKey: ""`, so their anonymous paths strip `x-api-key` and `Authorization`.
It uses the base URL verbatim (no `/v1` appended), injects no
`x-portkey-provider`, accepts either model-id form, and discovers from
`<url>/models`. Mode selection reads the runtime-only
`ApiKeyCredentials.portkey.keyType` (copied from `providers.portkey.keyType`
by the host's catalog merge; absent → inferred from the URL), and validation
is ai-config's `checkPortkeyConnection`, shared with configure forms. The
chat same-gateway check uses the mode-aware `samePortkeyGateway`, so the raw
provider URL the catalog passes as `params.baseUrl` always matches its own
connection. The standing judgment: extract a shared
`createProtocolDispatchingClient` only when a **third** gateway provider
arrives and the credential parameterization proves clean across all three;
until then, mirror with the convention documented here rather than forcing a
shallow abstraction.

**Databricks is the second protocol-stamping provider** (LiteLLM is the
first): `inferDatabricksModelProfile`, in `ai-config`, stamps each discovered
endpoint's `protocol` the same way `classifyLitellmModel` does, so routing and
capabilities agree — but it adds two wrinkles LiteLLM doesn't have. First, the
workspace itself has two surfaces (classic Model Serving vs. the Unity AI
Gateway) that change which base URLs and which advertised `api_types` are
even eligible, so the provider module pins a `serving` vs `gateway` decision
once per registration (`ensureSurface`, single-flight, shared by discovery and
chat) before either stamping or routing can proceed. Second, Databricks
dispatches over **three** delegates instead of two — `AnthropicClient`
(`authToken`), one `OpenAIClient` (still picks `/chat/completions` vs
`/responses` from `params.protocol`), and `GeminiGenerateContentClient` — all
constructed without a base URL, since a shared route seam
(`databricksBaseUrl(surface, protocol, host)`) resolves it per request from
the pinned surface. See `memory-bank/architecture.md` (Databricks section) and
`memory-bank/aiConfig.md` (`inferDatabricksModelProfile`) for the full picture.

**Template for future gateway providers** (from the Portkey plan,
`plans/2026-08-08-1001-portkey-multiprotocol-provider.md` in the consuming
monorepo): gate implementation on **empirical probes** of the real gateway
(auth matrix per endpoint, tools + streaming per upstream family, Responses
stateless reasoning continuity, discovery/pagination shape, error/edge
shapes), define an **outcome matrix** up front so each probe failure maps to
a defined narrower ship (e.g. exclude that family from discovery) instead of
blocking, and pin fixes with **repro-first tests** (the repro must fail on
the unfixed code before the fix lands). Families whose probes never ran ship
excluded-with-reason, and widening later is additive.

## Step 6: Export from Package

**File**: `src/providers.ts`

Add an export for the new `register*Provider()` function. Also export the client class if it has public API.

## Step 7: Auth Session Mapping

Every provider has an auth session mapping except local ones, which have no credentials, and `copilot`, which is reached only through vscode.lm:

1. Add an entry to `PROVIDER_MAP` in `src/provider-map.ts`. The auth provider id defaults to the provider ID; set `authProviderId` only when another extension already registers that id
2. Make sure an auth provider is registered under that id. Unless Positron's auth extension already registers it, declare the id under `contributes.authentication` in Assistant's `packages/positron/package.json`
3. For a new `credentialType` only, add a branch to `shapeCredentials` in `ai-credentials/src/types/credential-shaping.ts`. The Positron backend (`createPositronBackend`) reads any mapping without per-provider code

If it is a local endpoint provider, add it to `LOCAL_PROVIDER_IDS` in `src/local-providers.ts` and wire through `LocalProviderManager`.

## Files Summary

| File                                                 | Change                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------- |
| `src/types.ts`                                       | Add to `PROVIDER_IDS`                                          |
| `src/model-clients/XyzClient.ts`                     | New client class                                               |
| `../ai-config/src/model-capabilities/xyz-helpers.ts` | Optional: capability inference helpers (lives in `ai-config`)  |
| `src/providers/xyz-provider.ts`                      | New provider module                                            |
| `src/providers.ts`                                   | Export new registration function + client                      |
| `src/provider-map.ts`                                | Add auth session mapping (all but local providers and copilot) |
| `../ai-credentials/src/types/credential-shaping.ts`  | Only for a new credential type: add shaping                    |

## Thinking/Reasoning Support

If the provider's models support thinking/reasoning:

1. **Declare capability** in model capabilities: Add the levels the endpoint
   actually accepts. Only expose `"off"` when the client maps it to a verified
   wire-level disable; omitting a reasoning field usually means provider
   default, not disabled.

2. **Map effort in client**: In the client's `chat()` method, check `isThinkingEnabled(params.thinkingEffort)` from `src/utils.ts`. If enabled, map the effort string to the provider's API parameter format.

3. **Stream handling**: The AI SDK provider should emit `reasoning-start/delta/end` events -- consumers handle these generically.

**Reference**: See `GeminiClient.ts` for a provider with model-specific thinking budgets, or `AnthropicClient.ts` for a simpler mapping.

## Tool-Set Changes on Claude Routes (`toolLedger`)

Claude checks that a request's prefix (tools, system, earlier messages) matches the one earlier
signed thinking was produced against. Adding or removing a tool in `tools` breaks that match and
drops the thinking. `ModelClientChatParams.toolLedger` lets a host describe the tool history so
Claude routes render each change in place instead:

- `declared`: every tool the conversation has declared, as wire data (name, description, JSON
  input schema), baseline first, then additions in first-declaration order. A withdrawn tool
  stays declared.
- `webSearchBaseline`: whether hosted web search (`web_search`) is declared in `tools`
  (non-deferred) from the baseline. With a ledger, `web_search` appears in `tools` iff
  `webSearchBaseline` is `true`, even if search was later removed.
- `changes`: every surviving change on the request, in ascending `messageIndex` order. A change
  goes before `messages[messageIndex]`, or at the end when `messageIndex === messages.length`.
  Each change has `add` (names by reference), `remove` (names by reference), and `define`
  (`ToolLedgerDefinition[]`: inline function definitions `{ kind: "function", name, description,
inputSchema }` replacing or re-offering a declared tool, or `{ kind: "web_search" }` enabling
  hosted web search inline when `webSearchBaseline` is `false`).
- `tools` and `webSearchEnabled` stay the active state, so the ledger is ignorable: other routes,
  and clients that never read it, are correct. The ledger's folded active local tools must equal
  `tools` by name (less any names `toolLoads` loads, see below), and its folded web-search active state must equal `Boolean(webSearchEnabled)`.

`projectAnthropicTools` (`src/model-clients/anthropic-tool-projection.ts`) is the single
renderer. It sends every declared tool in its declared wording (additions with
`deferLoading: true`), validated by the `tools` entry of the same name, so the live validator
decides (including after an inline function replacement, whose original declaration stays in
`tools`) and a withdrawn tool has none. It sets `toolOrder` to baseline names, then hosted names
(`web_search` when `webSearchBaseline` is `true`), then additions, and inserts each non-empty
change as an empty `role: "system"` message whose `providerOptions.anthropic.toolChanges` hold
reference `tool_addition`/`tool_removal` blocks and inline `tool_addition` definitions (`tool`).
The SDK adds `mid-conversation-system-2026-04-07`, plus `mid-conversation-tool-changes-2026-07-01`
when a change carries reference blocks and `inline-tools-2026-09-15` when a change contains a
`define` entry; a request with both kinds of change carries both (in the body's `anthropic_beta`
on Bedrock). Hosted web search attaches only on routes with hosted-search support (Anthropic and
Posit AI). Without a ledger it declares `web_search` iff `webSearchEnabled` is `true` on such a
route and otherwise returns its inputs unchanged, so bodies are
byte-identical to before. It throws before any network call for a ledger that contradicts `tools`
or `webSearchEnabled`, lists changes out of message order, defines an undeclared function tool,
adds `web_search` by reference when `webSearchBaseline` is `false`, defines `web_search` when
already active, uses hosted `web_search` on a route without it, sends a `tools` entry with any
field besides a description and an input schema (`execute`, `needsApproval`, `strict`, provider
options or a provider tool type would otherwise be dropped silently), or places a change that
`canPlaceToolChanges` rejects: not right after a user turn (tool results count, system messages
between are skipped, and an assistant turn never counts, even one paused on a server tool
result), not followed by an assistant message or the end, or between a tool call and its result.
That check counts only messages the SDK surely sends (an assistant message with text or a client
tool call, not one holding only reasoning or provider-executed tool calls and results, which the
SDK may have no block for), so a doubtful position costs the host a fresh start, not a provider
error.

The five Claude clients (Anthropic, Bedrock `anthropic-messages`, Google Vertex Anthropic,
Posit AI, Snowflake) pass it their hosted tool capability (`anthropicHostedWebSearch(provider)`
on Anthropic and Posit AI — one shared `webSearch_20250305` definition with `maxUses: 5` feeding
both baseline `tools` and inline `{ kind: "web_search" }` definitions — and `{}` on the others).
Hosted-name collision checking covers both `mergeProviderTools` and any web search in the ledger
or request (`webSearchBaseline`, inline `{ kind: "web_search" }`, or `webSearchEnabled`), so a
local declaration named `web_search` — withdrawn ones included — is rejected. Each client calls
it before subscribing to cancellation, so a rejected request leaves no listener. LiteLLM and the
other gateways reach it through `AnthropicClient`.

`renderingRevision(transport, modelId)` (`src/model-clients/rendering-revision.ts`) names the
body rendering of a Claude transport for a model, for hosts that compare what the provider
received. Models whose `tools`, `system` or `messages` render differently get different
revisions; models sharing one may continue each other's requests. Today only Snowflake Cortex
depends on the model: models in `rejectsEagerInputStreaming` get
`snowflake-cortex-1+no-eager-input-streaming`, since their tool declarations lack
`eager_input_streaming`. (Bedrock applies the same rule, but its SDK moves the field into
`anthropic_beta`, outside those three fields.) Golden bodies in
`anthropic-tool-changes-wire.test.ts` (fixtures under `__tests__/goldens/`) sample each
transport's requests and fail when a body or beta drifts from the golden of the current revision.
`UPDATE_RENDERING_GOLDENS=1` regenerates only goldens whose revision changed, and adds a new case
to a golden of the current revision without touching its stored cases. The check can't
prove a bump: a golden deleted and regenerated, or edited by hand, under the same revision passes,
so a changed golden without a revision bump is a review finding.

A revision guard in the same file sends a signed baseline, a first tool addition and a
withdrawal for listed models on each transport, by wire ID, and requires byte-identical `tools`,
`system` and `messages` for models that share a revision. Its limits: it compares only those
three wire fields, while PA's fingerprint hashes logical request fields, so a difference
elsewhere in the body isn't caught. The fixture sets neither effort nor thinking-block binding.
It compares the listed models with each other on one build, so an SDK change that alters every
suffixed model the same way passes; the manual base-revision bump rule still covers that. The
listed models are regression evidence, not a runtime guarantee for other models. The goldens and
the guard run in ai-lib's CI against its own lockfile, not in PA's test suite.

## Deferred tools (`toolLoads`, `deferredTools`)

A host that lists some tools by name only lets the model load them with a tool call. To keep a
load from changing the cached prefix, `ModelClientChatParams.toolLoads` names, per loading tool
result (`toolCallId`), the definitions it loaded (`ToolLoad` / `ToolLoadDefinition` in
`src/model-clients/ModelClient.ts`). `tools` stays the full callable set, loaded tools included,
so a client that ignores `toolLoads` sends them eagerly and is still correct.
`ModelClientChatParams.deferredTools` lists the tools that can still be loaded: declared, but not
callable, loaded or ledger-declared. Other clients ignore it, which is correct since those tools
aren't offered. Absent or empty fields add nothing, and the body is byte-identical to a request
without them.

Claude keys its cache on whether any deferred declaration exists (a flat 93 input tokens), not on
how many there are or what they say. Without `deferredTools`, the conversation's first load adds
the first deferred declaration and rewrites the whole cached prefix. Declaring the loadable tools
from the first request means a load only moves a name from `deferredTools` to `toolLoads` and adds
messages.

`projectAnthropicTools` renders both on the five Claude clients:

- Each loaded tool is declared in its loaded wording with `deferLoading: true`, validated by the
  `tools` entry of the same name if there is one (a tool whose server went away keeps its
  declaration and can't be validated). Loaded declarations come after every other declaration,
  hosted `web_search` and ledger additions included, in first-load order (`toolOrder` is set).
- The loading tool result becomes `content` output of one `custom` part per loaded tool with
  `providerOptions.anthropic = { type: "tool-reference", toolName }`, which the SDK sends as a
  `tool_reference` block. Its own output is not sent: Claude rejects a `tool_result` that mixes
  references with other content. Callers put nothing the model needs there, and a cache
  breakpoint goes on the tool result part, not its output.
- Each of `deferredTools` is declared with `deferLoading: true` after the loaded tools, in the
  given order, and nothing references it.
- With a ledger, the ledger owns eager tools and loads own loaded ones: the ledger's active set
  must equal `tools` less the loaded names, and a load may not name a tool the ledger declares,
  withdrawn ones included.

It throws before any network call when a name is loaded twice, a load names a ledger
declaration, a loaded tool's live entry carries fields beyond a description and an input schema,
a loaded `web_search` meets hosted search, or a `toolCallId` is listed twice, lists no tools,
matches no tool result or several (IDs pair by position elsewhere, so an ambiguous one is refused
rather than guessed), matches a provider-executed result, or names an error or denial output. It also throws
when a `deferredTools` name is listed twice, is in `tools`, is loaded, is declared by the ledger
(withdrawn included), or is `web_search` alongside hosted search.

The installed SDK adds no beta for `defer_loading` or `tool_reference` on any transport; a load
request carries the same betas as the request without it. Golden cases `loads`, `ledgerLoads`,
`deferred` and `ledgerDeferred` in `anthropic-tool-changes-wire.test.ts` record each transport's
body. Live checks on 2026-12-21 found no transport (Anthropic, Posit AI, Bedrock, Vertex,
Snowflake) needs a beta for either.

## Custom Headers Support

New providers must forward the `customHeaders` field that every non-OAuth credential variant
carries (`HeaderCarryingCredentials` in `src/custom-headers.ts`). The `ProviderRegistry` injects
the host's default product `User-Agent` into credentials before they reach a fetcher or client
factory, so a provider gets that identity for free when it forwards `customHeaders` from both its
client factory and every discovery request. An explicit non-empty `User-Agent` replaces the
default; the SDK's own library tokens remain appended after it.

The forwarding pattern is:

- **Model discovery** (via `createCachedModelFetcher`): Pass `credentials.customHeaders` -- the fetcher handles merging (additive only, provider headers win on collision except for User-Agent composition).
- **Other raw discovery `fetch` calls**: Merge with `additiveHeaderRecord(providerHeaders, credentials.customHeaders)`. See `google-vertex-provider.ts` and Ollama's `/api/show`.
- **Direct-SDK chat**: Pass `safeSdkCustomHeaders(customHeaders)` to the AI SDK's `headers` option. See `AnthropicClient.ts`, `OpenAIClient.ts`, `BedrockClient.ts`, or `GoogleVertexClient.ts`.
- **OpenAI-compatible chat** (via `createOpenAICompatibleFetchMiddleware`): Pass `customHeaders` -- the middleware prepends the product identity to the SDK's existing User-Agent.
- **SDKs without a headers option**: Use the SDK's own identity hook, e.g. the AWS SDK's `customUserAgent` with `userAgentHeaderValue(customHeaders)`.

**Placing a header is not delivering it.** Some SDKs rewrite headers after we hand them over:
ollama-js drops any supplied header whose name matches one of its defaults (including
`User-Agent`), so `OllamaClient` merges at a wrapped `fetch` instead of through `headers`. The
only proof that a transport delivers the identity is a wire test that asserts on the request as
it reached `fetch` (or the SDK's request handler). Add every new route to
`default-user-agent-wire.test.ts`, obtaining the client through the registry. Assert a library
token only where the transport supplies one; never add one to production requests to satisfy a
test.

See `src/custom-headers.ts` for the shared filtering/merging utilities.

## Ambient-Cloud-Credential Providers (Vertex, Foundry Entra)

Providers whose auth comes from a cloud CLI / ambient identity (no stored
secret) carry a credential type with **no secret material** and let the cloud
SDK own the token lifecycle:

- `GoogleCloudCredentials` (`google-cloud`) — a brokered access token when the
  host supplies one; otherwise an inline service account from
  `GOOGLE_CLIENT_EMAIL` + `GOOGLE_PRIVATE_KEY` (optional `GOOGLE_PRIVATE_KEY_ID`)
  when both are set; otherwise google-auth-library resolves ADC. Discovery and
  chat use the same order. A rejected inline service account is an auth error
  and is not retried against ADC; a transient token-service failure takes the
  network-error path.
- `AzureEntraCredentials` (`azure-entra`) — `baseUrl` + required `scope` +
  optional `tenantId`/`customHeaders`. `src/model-clients/azure-entra-token.ts`
  caches `getBearerTokenProvider(new DefaultAzureCredential(...), scope)` per
  scope+tenant (the SDK caches tokens per credential instance, so the cache is
  required, not optional) and normalizes chain failures into an actionable
  "run `az login`" error. The Foundry client factory composes the bearer
  injection **around** `createOpenAICompatibleFetchMiddleware` (which keeps
  owning additive `customHeaders` and request/stream normalization) rather
  than replacing it.

Hosts that scrub credential variables pass a captured credential environment
through `ProviderRegistrationConfig`. The bridge never reads SDK wire names
directly: both providers call `readSdkCredentialEnvironment` from
`ai-credentials/store-backend`, which maps the ai-credentials
`sdkCredentialEnvironment` declaration onto a typed struct. Vertex decides its
credential source once, in `resolveGoogleVertexCredentialSource`
(`src/google-vertex-credentials.ts`): a brokered token, else the captured
inline service account, else ADC with the captured
`googleApplicationCredentials` path. Model discovery's token minting, the chat
SDK's `googleAuthOptions` and the auth-error guidance all switch on that one
source. Foundry materializes a
`ClientSecretCredential` or `ClientCertificateCredential` from the captured
Azure values; when neither is complete it retains `DefaultAzureCredential`
for managed identity and CLI sources. Because the names come from the
ai-credentials declaration, hosts no longer curate ai-lib-consumed names
(`GOOGLE_APPLICATION_CREDENTIALS`, `AZURE_*`) themselves — capturing the
declared provider environment covers them. The bridge never mutates the
ambient environment and never places secret values in cache keys.

## Common Pitfalls

- **Don't modify the registry class** -- Use the plugin pattern (`registerModelFetcher` / `registerClientFactory`)
- **Always handle missing credentials** -- Return fallback models, don't throw
- **Wire up cancellation** -- Pass `AbortController` signal to fetch/SDK
- **Test offline** -- Graceful degradation with fallback models
