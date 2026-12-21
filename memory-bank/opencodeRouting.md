---
title: OpenCode Protocol Routing
description: >-
  OpenCode Go and Zen model to wire-protocol routing. Covers mapping
  ownership in ai-config, product-aware inference, bridge dispatch,
  per-route auth headers, Gemini profile gating, and the procedure for
  adding future OpenCode models. Consult when a model uses the wrong
  protocol or OpenCode adds models.
package: ai-config
---

# OpenCode Protocol Routing

The built-in `opencode` provider (one provider ID, `openai` client kind) covers
both hosted OpenCode products, Go (`https://opencode.ai/zen/go/v1`) and Zen
(`https://opencode.ai/zen/v1`). Their catalogs mix many upstream vendors behind
OpenCode's own model ids. Each model must be reached over its **documented**
wire protocol. This document owns the routing description and the maintenance
procedure.

Canonical documentation sources:

- https://opencode.ai/docs/go.md
- https://opencode.ai/docs/zen.md

Keep these Markdown links even if a particular fetch fails. The corresponding
HTML pages are a fallback, not a replacement. `/models` on both products is
publicly readable but carries only id, object, created, and owner. It has no
protocol or endpoint metadata, so the docs tables are the routing authority.

## Mapping ownership and precedence

`ai-config/src/model-capabilities/opencode-routing.ts` is the single owner of
the model-id to protocol mapping: `inferOpencodeProtocol(modelId, baseUrl)` and
`opencodeProductForBaseUrl(baseUrl)`. Three consumers share it, so the mapping
cannot drift:

1. The bridge's OpenCode discovery `enrichModels` pass stamps each parsed model
   with the provider-default inferred protocol. The parse itself stays
   payload-only.
2. `resolveModels` recomputes the low-priority inferred stamp under the full
   routing context when called with `ModelResolutionContext { providerId:
"opencode" }`. Both hosts pass it. Only this seam sees a configured
   model-level URL override, which can point at the other product and change the
   documented route. MiniMax is the case: Messages on Go, Chat Completions on
   Zen.
3. The bridge's client factory infers a protocol for direct chat calls that
   arrive without one, because the registry permits chat without prior
   discovery.

Precedence follows the shared resolution ladder:

- **Protocol:** explicit model override or declared-model `protocol`, then
  provider `protocol`, then inferred OpenCode routing, then the discovered
  stamp. A discovered stamp is not user intent and is always recomputed at final
  resolution.
- **Endpoint:** explicit model `baseUrl`, then provider
  `endpoints[resolvedProtocol]`, then discovered model URL, then provider
  `baseUrl`, then the client default. Protocol-keyed endpoints are destinations
  for an already-selected protocol and never select one, so there is no feedback
  loop.

Within inference the order is an exact product/model exception, then a family
rule, then the Chat Completions fallback. Matching is anchored and lowercase
against the catalog id. The id sent to OpenCode is never rewritten.

- An absent URL means the built-in default product (`OPENCODE_DEFAULT_PRODUCT`).
- An unrecognized explicit URL (a proxy or gateway alias) classifies as no
  product and gets Chat Completions. It must never be silently classified as
  either product, and a product is never guessed.

The family rules generalize the documented tables, though OpenCode does not
promise that prefixes hold for future ids. They are keyed by product because a
shared prefix can differ (MiniMax). A family the docs don't list for a product
(Claude and Gemini on Go) falls through to Chat Completions, and inference must
never add it to that product's catalog.

## Capabilities stay separate

Routing is a documented service contract, independent of capability probes.
`opencode-helpers.ts` (`getOpencodeModelCapabilities`) holds only probe-verified
capability overrides (context limits, vision, tools) and stamps **no protocol**.
It has no product context, so an id-only protocol answer would be invented, not
derived. Selecting Responses does not grant direct-OpenAI capabilities, and
Messages does not grant Claude capabilities to Qwen or MiniMax.

Never derive routing defaults from free-tier probes. A failure on a free model
(`/responses` returns 500 for some) says nothing about the documented route, so
protocol selection follows the docs tables.

## Bridge dispatch and per-route auth

`opencode-provider.ts`'s client factory returns a dispatcher over three
delegates that share the resolved API root. The SDKs append only their operation
paths (`/responses`, `/chat/completions`, `/messages`,
`/models/{model}:generateContent`):

- `openai-chat` and `openai-responses` go to one `OpenAIClient` (constructor
  `apiMode: "completions"`; a stamped or params protocol picks the mode per
  request).
- `anthropic-messages` goes to `AnthropicClient`.
- `google-generative` goes to `GeminiGenerateContentClient`.
- Anything else is a clear local error, never silent coercion into Chat
  Completions.

Authentication is **per route**, verified on both products with dummy-key header
probes ("Invalid API key." versus "Missing API key." distinguishes a read header
from an ignored one):

- OpenAI routes (`/responses`, `/chat/completions`, `/models`): `Authorization:
Bearer <key>`.
- Messages route: the Anthropic-native `x-api-key` header, **not** Bearer.
- generateContent route: the Google-native `x-goog-api-key` header, **not**
  Bearer.

Each delegate therefore runs in its SDK's native auth mode (`{ apiKey }` for
Anthropic and Gemini). This matches the docs' per-model "AI SDK Package" column:
the vendor SDK, native auth, OpenCode base URL.

The provider also adds `x-opencode-session` to each chat request that carries a
root conversation ID; that policy is in
[architecture.md](architecture.md#endpoint-required-transport-headers-opencode).
The discovery cache is partitioned by the resolved credential base URL, so a
product switch refetches.

## Gemini profile gating

`GeminiGenerateContentClient` requires
`getGeminiGenerateContentProfile(modelId)` to build the wire `thinkingConfig`.
The 3.x rules are exact per documented variant, because level sets differ per
variant (3.7 and 3.8 Flash accept `low`, `medium`, and `high`, with no
`minimal`). The profile table follows
https://ai.google.dev/gemini-api/docs/thinking. Gemini 4 Argon and Carbon accept
`low`, `medium`, `high`. Hydrogen and Neon add `xhigh`. `@ai-sdk/google` before
4.0.119 rejects `xhigh` in provider options without sending a request, so the
SDK must not drop below that version.

OpenCode discovery **excludes** a Gemini-stamped model with no verified profile
(with an actionable `logger.warn`) instead of advertising an unusable model. An
explicitly configured model with such an id surfaces the client's
unsupported-variant error. There is no silent Chat Completions fallback for an
unprofiled Gemini model, because its compatibility is unproven.

## Updating future models

When OpenCode's catalogs change:

1. **Check availability and the service contract separately.** Compare both
   products' `/models` with their endpoint tables. Don't assume a shared id uses
   the same protocol on both.
2. **Existing family, same route:** no mapping change. Check that native client
   prerequisites, especially Gemini profiles, support the new id. Add capability
   facts only with separate evidence.
3. **One model breaks a family rule:** add an exact product/model exception with
   a source link, verification date and short reason. Don't weaken the family.
4. **New family:** add a family rule only when the documented entries support a
   consistent route, and use exact rules until then. The unknown-model Chat
   Completions fallback is a compatibility assumption, not verified support.
5. **A product changes a family's route:** update the product-aware rule, verify
   both products and remove exceptions that became redundant. Review
   product-switch and override behavior.
6. **New wire protocol:** add a delegate and vocabulary only when the client can
   actually speak it, updating both vocabulary mirrors (see
   [Shape Guard](aiConfig.md#shape-guard)). Don't map an unknown API to the
   nearest familiar protocol. Explain unsupported models clearly.
7. **Gemini variant:** verify or add its generateContent profile. Don't guess
   thinking parameters or use Interactions.
8. **Validate proportionately.** Existing table tests cover simple new rows. Add
   a test only for new behavior, a regression or a protocol shape. Run a
   targeted live probe when accessible and record its limits.
9. **Refresh the evidence.** Update the source links and review dates in
   `opencode-routing.ts`, and any capability evidence the change affects.

If OpenCode later adds authoritative routing metadata to `/models`, consume
validated metadata as an inferred default below user configuration and keep the
family mapping for older responses.
