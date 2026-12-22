---
title: Provider Implementation Guide
description: >-
  How to add an LLM provider to ai-provider-bridge. Read when writing a
  model client, fetcher or registrar, custom provider kinds
  (providers.custom), protocol-dispatching gateways (LiteLLM, Portkey
  modes), auth mapping, thinking levels, customHeaders or ambient cloud
  credentials (Vertex, Foundry Entra).
package: ai-provider-bridge
---

# Provider Implementation Guide

A provider is three things: a client that implements `ModelClient`, a model
fetcher that returns `ModelInfo[]`, and a provider module that registers both
with the `ProviderRegistry`. Existing ones are in `src/providers/` and
`src/model-clients/`. Paths below are relative to `ai-provider-bridge` unless
they name another package.

## 1. Add the provider ID

Add the ID to `PROVIDER_IDS` in `src/types.ts`, the bridge's source of truth,
and to `BUILTIN_PROVIDER_IDS` in `ai-config`, or the
[shape guard](aiConfig.md#shape-guard) fails.

## 2. Implement the client

Create `src/model-clients/NewProviderClient.ts`. Pick the narrowest pattern that
works:

- **AI SDK provider package** (`AnthropicClient`, `DeepSeekClient`) when one
  exists.
- **OpenAI-compatible** (`OpenAIClient`, `LMStudioClient`) when the service
  implements the OpenAI API.
- **Custom** (`PositAiClient`) for a unique API or auth scheme.

`chat()` returns an `AsyncIterable<LMStreamPart>`. It must:

- wire `cancellationToken` to an `AbortController` and pass its signal to the
  SDK or `fetch`;
- convert the provider's stream to `LMStreamPart` and handle errors;
- act only on the capability params the host passes (`supportsImages`,
  `usesExplicitPromptCaching`, …).

On a Claude route, use `projectAnthropicTools()` before subscribing to
cancellation. It enforces the [tool ledger contract](architecture.md#tool-set-changes-on-claude-routes-toolledger)
and the [deferred tools contract](architecture.md#deferred-tools-on-claude-routes-deferred),
including the requirement that `deferred` arrive with `toolLedger`.

## 3. Add capability helpers (optional)

If models differ in vision, thinking, embeddings and so on, add
`ai-config/src/model-capabilities/newprovider-helpers.ts`, wire it into
`inferModelCapabilities`, and have the fetcher annotate each model from it. The
tables live in `ai-config` so any consumer can infer capabilities without the
bridge's dependency tree.

If the provider serves Claude or OpenAI models, reuse
`getAnthropicModelCapabilities` / `getOpenAIModelCapabilities` rather than
copying rows. Those tables answer IDs newer than their rows with the newest
known model in the same tier (Claude) or variant (GPT), so new models get
current limits before a row exists, and adding a row makes it the new fallback.
See "Future-model fallbacks" in [aiConfig.md](aiConfig.md).

### Thinking and reasoning

- Advertise only the levels the endpoint accepts. Expose `"off"` only when the
  client maps it to a verified wire-level disable. Omitting a reasoning field
  usually means the provider default, not disabled.
- In `chat()`, check `isThinkingEnabled(params.thinkingEffort)` (`src/utils.ts`)
  and map the effort to the provider's API parameter.
- Emit `reasoning-start/delta/end` parts (AI SDK providers do). Consumers handle
  them generically.

## 4. Implement the model fetcher

Use a static list for a few stable models, or dynamic discovery with
`createCachedModelFetcher` when there is a listing endpoint
(`anthropic-provider.ts` shows the TTL cache and fallback). With missing
credentials or an unreachable service, return fallback models (possibly none)
rather than throwing, so the provider degrades gracefully offline. Test both
cases for the new provider.

### Providers with per-model endpoints

Discovery may set `ModelInfo.baseUrl` when one provider serves model families
from different endpoints. It is a discovered default, not a user override.
`resolveModels()` applies this precedence:

1. model override or custom-model `baseUrl`
2. provider `endpoints[resolvedProtocol]`
3. discovered model `baseUrl`
4. provider-wide `baseUrl`
5. client default

Bedrock shows why the listing path can't be assumed callable: Mantle lists all
models at `/v1/models`, but gpt-oss inference uses `/v1` and GPT-5.x Responses
inference uses `/openai/v1`. The provider assigns the inference endpoint from
its family capability rule.

## 5. Create and register the provider module

`src/providers/newprovider-provider.ts` exports a registrar that calls
`registry.registerModelFetcher()` and `registry.registerClientFactory()`. Extend
through those two calls; don't modify the registry class.

Then:

- add the registrar to `PROVIDER_REGISTRARS` in `src/register-all-providers.ts`
  (a missing entry is a compile error);
- export it from `src/providers.ts`, plus the client class if it is public API.

### Custom-provider registrars (kind-keyed factory)

When a provider kind can also back `providers.custom` entries, the module
exports a second `registerCustom*Provider` registrar, listed in
`CUSTOM_PROVIDER_REGISTRARS`, that runs once per custom entry:

- The **model fetcher** is registered under the custom provider ID, with its own
  `createCachedModelFetcher` instance (an independent per-gateway cache), and
  stamps that ID into each discovered `ModelInfo`.
- Custom endpoint discovery is authoritative. Hosted-only supplemental or
  fallback model lists must be an explicit built-in fetcher policy, not shared
  with the custom registrar. Users declare non-discoverable custom models in
  configuration.
- The **client factory** is registered under the kind key only
  (e.g. `"litellm"`), never the custom ID. Chat resolution reaches it through
  `getClientForProviderOrKind`'s `clientKind` fallback, which reads the
  _current_ catalog kind. `ProviderRegistry` has no unregister, and consumers
  re-run registration against the same registry on live `providers.json`
  reloads, so an ID-keyed factory would keep serving the old client after an
  entry's `type` changes. Per-ID fetchers are safe because every pass
  re-registers something for each current custom ID (`Map.set` overwrites).

All wire knowledge (URL normalization, discovery parsing, header schemes) stays
inside the provider module. Callers supply only an ID.

A kind-keyed factory does **not** mean every custom kind discovers models.
OpenAI-compatible reuses its `/models` discovery and LiteLLM fetches
`/v1/model/info`. An ordinary self-hosted custom Portkey entry resolves its
connection policy and returns no models; the consuming catalog merges bare-ID
`models.custom` declarations later. The hosted Portkey fetcher still runs for a
securely stored key, but that is not a promise for custom entries.

### Protocol-dispatching clients (gateway providers)

When one provider fronts upstreams that speak different wire protocols, the
factory returns a small client that owns one delegate per protocol family and
routes each `chat()` on `normalizeProtocol(params.protocol)`. LiteLLM is the
reference:

- It owns exactly two delegates, an `AnthropicClient` (`/v1/messages`) and one
  `OpenAIClient`. The OpenAI client already picks `/chat/completions` or
  `/responses` from `params.protocol`, so it isn't split in two.
- An `undefined` protocol takes the provider's default route (Anthropic-shaped
  for LiteLLM and Portkey), because declared `models.custom` entries may omit
  `protocol`. A protocol with no route is rejected with an error naming the
  model.
- The fetcher stamps a default protocol on each alias. Family detection is
  single-sourced in `ai-config` (`classifyLitellmModel`), shared with capability
  inference so routing and capabilities agree. The catalog resolver applies user
  override, then connection `protocol`, then the fetcher stamp.
- Both delegates get the same normalized base URL and credentials.
  `customHeaders` must reach every delegate, since gateway tenancy headers are
  route-independent. Auth headers stay delegate-owned.

Portkey **mirrors** this dispatcher rather than sharing an extraction, because
its credential wiring varies by mode. The key type
(`ApiKeyCredentials.portkey.keyType`, runtime-only, copied from
`providers.portkey.keyType` by the host's catalog merge, else inferred from the
URL) and the URL select one of three modes:

| Mode            | When                                                                                    | Auth on the delegates                         | Models                                                 |
| --------------- | --------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------ |
| Hosted          | URL is `https://api.portkey.ai`                                                         | `x-portkey-api-key`, dummy native credentials | `@provider-slug/model`, discovered from the catalog    |
| Portkey gateway | other URL, key type `portkey` (a proxy in front of hosted Portkey, or a hybrid gateway) | `x-portkey-api-key` only                      | either ID form, discovered from `<url>/models`         |
| Self-hosted OSS | other URL, key type `upstream` (the default)                                            | the upstream's key in each native scheme      | bare upstream IDs, declared by the user (no discovery) |

In Portkey gateway mode the delegates get `apiKey: ""`, whose anonymous paths
strip `x-api-key` and `Authorization`. The base URL is used verbatim (no `/v1`
appended) and no `x-portkey-provider` is injected. Connection validation is
`ai-config`'s `checkPortkeyConnection`, shared with configure forms; the rest of
the mode policy is in `resolvePortkeyConnection` in `portkey-provider.ts`. A
per-request `params.baseUrl` must pass the mode-aware `samePortkeyGateway`
check: delegates trust it over their constructor URL, so a foreign URL would
receive this connection's credentials. The same check ensures the raw provider
URL the catalog passes always matches its own connection.

Extract a shared `createProtocolDispatchingClient` only when a third gateway
like these two arrives and one credential parameterization proves clean across
all of them. Another protocol dispatcher is not enough on its own. Until then,
mirror this convention rather than force a shallow abstraction.

Databricks and OpenCode also dispatch by protocol, but with their own routing
and credential rules. See [Databricks](architecture.md#databricks-pinned-surface--native-protocol-dispatch) (pinned surface, three delegates) and
[opencodeRouting.md](opencodeRouting.md).

For a new gateway provider:

- Gate implementation on **empirical probes** of the real gateway (auth matrix
  per endpoint, tools plus streaming per upstream family, Responses stateless
  reasoning continuity, discovery and pagination shape, error and edge shapes).
- Define an **outcome matrix** up front, so each probe failure maps to a
  narrower ship (e.g. excluding that family from discovery) instead of blocking.
  Families whose probes never ran ship excluded with a reason; widening later is
  additive.
- Pin fixes with **repro-first tests** that fail on the unfixed code.

## 6. Map the auth session

Every provider has an auth session mapping except local ones, which have no
credentials, and `copilot`, which is reached only through vscode.lm.

1. Add an entry in `src/provider-map.ts` (exposed as `PROVIDER_MAP`). The auth
   provider ID defaults to the provider ID. Set `authProviderId` only when
   another extension already registers that ID.
2. Make sure an auth provider is registered under that ID. Unless Positron's
   auth extension registers it, declare it under `contributes.authentication` in
   Posit Assistant's `packages/positron/package.json`.
3. Only for a new `credentialType`, add a branch to `shapeCredentials` in
   `ai-credentials/src/types/credential-shaping.ts`. The Positron backend
   (`createPositronBackend`) reads any mapping without per-provider code.

A local endpoint provider instead goes in `LOCAL_PROVIDER_IDS` in
`src/local-providers.ts` and is wired through `LocalProviderManager`.

## 7. Forward custom headers

Every new provider must forward `customHeaders`, which every non-OAuth
credential variant carries, from its client factory
**and every discovery request**. That also delivers the host's
[default product User-Agent](architecture.md#default-product-user-agent), which
the registry adds to the credentials. Precedence and filtering are in
[Custom headers](architecture.md#custom-headers). Use the path that matches the
transport:

- **`createCachedModelFetcher` discovery** takes `credentials.customHeaders` and
  merges them.
- **Other raw discovery `fetch` calls** merge with
  `additiveHeaderRecord(providerHeaders, credentials.customHeaders)`, as
  `google-vertex-provider.ts` and Ollama's `/api/show` do.
- **Direct-SDK chat** passes `safeSdkCustomHeaders(customHeaders)` to the AI
  SDK's `headers` option.
- **OpenAI-compatible chat** passes `customHeaders` to
  `createOpenAICompatibleFetchMiddleware`, which prepends the product identity
  to the SDK's User-Agent.
- **SDKs without a headers option** use their own identity hook, e.g. the AWS
  SDK's `customUserAgent` with `userAgentHeaderValue(customHeaders)`.

**Placing a header is not delivering it.** Some SDKs rewrite headers after we
hand them over. ollama-js drops any supplied header whose name matches one of
its defaults (including `User-Agent`), so `OllamaClient` merges at a wrapped
`fetch` instead of through `headers`. The only proof that a transport delivers
the identity is a wire test that asserts on the request as it reached `fetch`
(or the SDK's request handler). Add every new route to
`default-user-agent-wire.test.ts`, obtaining the client through the registry.
Assert a library token only where the transport supplies one; never add one to
production requests to satisfy a test.

## Ambient cloud credentials (Vertex, Foundry Entra)

Providers that authenticate through a cloud CLI or ambient identity carry a
credential type with **no secret material** and let the cloud SDK own the token
lifecycle.

**Vertex** (`GoogleCloudCredentials`, `google-cloud`) chooses its source once,
in `resolveGoogleVertexCredentialSource`, with this precedence:

1. a brokered access token, when the host supplies one;
2. an inline service account from `GOOGLE_CLIENT_EMAIL` plus
   `GOOGLE_PRIVATE_KEY` (optional `GOOGLE_PRIVATE_KEY_ID`), when both are set;
3. Application Default Credentials (ADC) via google-auth-library.

Discovery token minting, the chat SDK's `googleAuthOptions` and auth-error
guidance all switch on that one source. A rejected inline service account is an
auth error and is not retried against ADC, since setting both variables signals
explicit intent. A transient token-service failure takes the network-error path.

**Foundry Entra** (`AzureEntraCredentials`, `azure-entra`) carries `baseUrl`, a
required `scope`, and optional `tenantId` and `customHeaders`.
`azure-entra-token.ts` caches the bearer token provider per scope and tenant.
The cache is required: the Azure SDK caches tokens per credential instance. It
also turns credential-chain failures into an actionable "run `az login`" error.
The client factory composes bearer injection **around**
`createOpenAICompatibleFetchMiddleware`, which keeps owning additive
`customHeaders` and request and stream normalization, instead of replacing it.

Hosts that scrub credential variables pass the captured environment through
`ProviderRegistrationConfig.credentialEnvironment`. The bridge never reads SDK
variable names directly: both providers call `readSdkCredentialEnvironment`
(`ai-credentials/store-backend`), which maps the `sdkCredentialEnvironment`
declaration to a typed struct. Capturing the declared provider environment
therefore covers them, and hosts don't maintain their own list of names such as
`GOOGLE_APPLICATION_CREDENTIALS` or `AZURE_*`. From captured values Foundry
builds a client-secret or client-certificate credential, and falls back to
`DefaultAzureCredential` (managed identity, CLI) when neither is complete. The
bridge never mutates the ambient environment or puts secret values in cache
keys.
