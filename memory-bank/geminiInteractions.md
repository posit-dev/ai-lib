---
title: Gemini Interactions API
description: >-
  Gemini client design. Read for Interactions stateful chaining, expired
  interaction retry, unsigned reasoning filtering, thinkingLevel profiles,
  hosted Gemma, model discovery, Google Search grounding, raw usage
  metadata, or the stateless generateContent client used by gateways.
package: ai-provider-bridge
---

# Gemini Interactions API

`GeminiClient` sends all direct Gemini API chat through the Interactions API
(`provider.interactions(modelId)`, `POST /v1beta/interactions`).

## Two Gemini clients

`GeminiGenerateContentClient` speaks the plain `generateContent` surface
(`POST {baseURL}/models/{model}:generateContent` and its streaming form) for
gateways that pass Gemini through without the Interactions API (Databricks and
OpenCode). It is a separate class rather than a mode flag because `GeminiClient`
is deeply Interactions-specific (interaction IDs, delta history, expired-ID
retry) and one bimodal class would blur that.

|                  | `GeminiClient`                                                    | `GeminiGenerateContentClient`                                                                                                    |
| ---------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| State            | Chains with `previousInteractionId`, sends deltas                 | Sends full history; nothing can expire, so no expired-ID replay                                                                  |
| Signature        | `google.signature`                                                | `google.thoughtSignature`                                                                                                        |
| Thinking         | `thinkingLevel` from a per-model profile; unknown efforts omitted | `thinkingConfig`, numeric budget (2.5) or level (3.x), from `getGeminiGenerateContentProfile`; unknown efforts clamped           |
| Auth             | SDK native                                                        | native `x-goog-api-key`, or for bearer gateways a fetch middleware that sets `Authorization: Bearer` and strips `x-goog-api-key` |
| Search grounding | Yes                                                               | No, local tools only                                                                                                             |

`sanitizeGenerateContentHistory()` is deliberately **not** a reuse of
`filterUnsignedReasoning()`. The two APIs key signed reasoning on different
`providerOptions.google` fields, so applying one filter to the other's history
would discard every valid thought. The generateContent path also keeps tool-call
signatures, which Gemini 3 validates on replay.

## Stateful chaining

Every request sets `store: true`, so the server keeps the interaction state.

- `extractPreviousInteractionId()` scans history backwards for the newest
  assistant response carrying a Google `interactionId`.
- When chaining, only the messages after that response are sent.
- Otherwise the full history is sent with unsigned reasoning filtered out.
- A compaction summary (an assistant message marked
  `positai.isCompactionSummary`) is a hard stop. The client never chains across
  it.

## `filterUnsignedReasoning()`

Google rejects unsigned thought steps in the Interactions API, so reasoning
parts without a Google signature are removed from full history, such as
reasoning from another provider. The guard requires a **non-empty string**, not
just a defined value: Google returns `signature: ""` for summarized thoughts,
and the SDK's input converter only checks `signature != null`.

## `buildInteractionsOptions()`

Builds `providerOptions.google`: `store: true`, `previousInteractionId` when
chaining, and, for profiled models, `thinkingLevel` and
`thinkingSummaries: "auto"`.

**Product efforts and wire values are separate vocabularies.** The consumer owns
the product levels; each entry in `INTERACTIONS_PROFILES` translates them to
wire `thinkingLevel`, mostly as identity. An effort with no mapping (including
`off` on models that can't disable thinking) omits `thinkingLevel`, leaving the
model default. Unrecognized efforts are deliberately **not** clamped. A
default-on model without an `off` mapping keeps thinking, so it must not offer
`off`.

## Hosted Gemma

The Gemini API also serves Gemma 4.

- **Thinking is binary.** Wire `thinkingLevel` accepts only `minimal` (off) and
  `high` (on); anything else is HTTP 400. Omitted means **ON**, so product `off`
  maps to an explicit `minimal`. Product levels are `off` and `high`.
- Function calling, image input, PDF input (SDK file parts become `document`
  inputs) and images in tool results all work, and thought summaries and
  signatures are emitted.
- Capabilities come from `ai-config`'s `getGeminiApiModelCapabilities`, not
  `gemma-helpers.ts`, which is the Posit AI Pass/vLLM contract (`off`/`on`
  through `chat_template_kwargs`).

## Discovery is fail-open, thinking is fail-closed

**Discovery** (`isGeminiApiChatModel`) lets any chat-shaped model that `/models`
lists into the picker, so a new model works without an allowlist edit. It
requires a versioned `gemini-N` or `gemma-N` ID, excludes image, TTS and
computer-use suffixes, and, when `supportedGenerationMethods` is reported,
requires `generateContent` (which excludes live/audio and embedding models).
`-latest` aliases fail the version check, avoiding duplicate picker entries. The
worst case of a bad inclusion is a visible, retryable error on the first turn.

**Thinking** (`INTERACTIONS_PROFILES`) is profiled per model because valid
levels aren't monotone across versions: gemini-3.7-flash rejects `minimal` while
3.6-flash accepts it, 3 Pro documents only `low`/`high`, and hosted Gemma takes
only `minimal`/`high`. An unprofiled model advertises no thinking levels and is
sent no `thinkingLevel` or `thinkingSummaries`.

**Future versions inherit.** After an exact miss, `getGeminiInteractionsProfile`
uses `ai-config`'s `findGeminiVariantDonor`: a Gemini chat ID whose version is
at or above the newest profiled ID of its variant (`pro`, `flash`, `flash-lite`,
a Gemini 4 name) takes that profile.

- An older or intermediate ID gets nothing. "Nearest older" is wrong: it would
  hand `gemini-3-pro-preview` 2.5 Pro's `medium`.
- The chat gate applies here too, because `GeminiClient` looks up whatever ID it
  is given and an `-image` model must not inherit its text sibling's levels.
- The picker, the fallback-row filter and the wire mapping all use this one
  lookup. Gemma profiles stay exact.
- Accepted cost: if a new model rejects an inherited level, that request fails
  until a profile is added.

To profile a model, verify its accepted levels on the live API.

## Google Search grounding

With `webSearchEnabled`, the client attaches the SDK's provider-defined
`provider.tools.googleSearch({})` under the key `google_search`. The key is a
tool _type_ to the API, so it can't be renamed.

- The merge goes through `mergeProviderTools()`, which rejects a local tool
  already using the key rather than overwriting it.
- `ModelClientChatParams.tools` stays limited to local JSON-schema tools; the
  wider merged record stays inside the client and is reused by the retry.
- The client trusts the per-request flag and does not re-check model IDs.
  Advertisement belongs to the catalog. `isGeminiWebSearchEligible`
  (`ai-config`) is one rule, Gemini major version 3 or higher, so new majors
  need no code change. Discovery (Gemini API and Vertex) and
  `finalizeWebSearchCapability` share it, and the latter re-derives it from the
  ID so a `supportsWebSearch: true` override can't enable an ineligible model.
  On the Gemini API it also requires Google's canonical endpoint; custom Gemini
  endpoints are never eligible. For Vertex, see
  [architecture.md](architecture.md#hosted-web-search-on-google-vertex).
- Gemini 2.x is excluded deliberately. Gemini 2.5 grounding bills per _prompt_
  (about $35 versus $14 per 1,000), and it rejects built-in Search combined with
  function tools.
- `tool_choice`: the API rejects it when there are no function tools, so the SDK
  drops it and a search-only request sends none. With local tools the client
  sends `"auto"`.
- Stream shape: a `google_search` tool call with `providerExecuted: true`, its
  result, then reasoning and text. URL `source` parts can come from the result
  (before text) and from text citations (after). The consumer owns rendering:
  ownership follows `providerExecuted`, not the tool name, and pre-text sources
  need buffering until text starts.
- **Known limitation:** `@ai-sdk/google` records `is_error` on a built-in result
  but omits it from the tool-result stream part, so a failed Search looks like
  an empty success. The bridge only sees AI SDK parts and can't recover it; the
  fix has to be upstream.

## Raw Usage Metadata Hoist

The SDK's Interactions provider puts the raw Gemini usage only in `usage.raw` on
finish parts, not in `providerMetadata.google`. Hosts persist finish-step
`providerMetadata` on the assistant message, so the raw Gemini usage would be
lost.

`hoistRawUsageMetadata()` copies `usage.raw` to
`providerMetadata.google.usageMetadata` on finish-step parts, never overwriting
an existing value. `withRawUsageMetadata()` applies it to every part, wrapping
_outside_ `withExpiredIdRetry()` so the retry attempt is covered.

Gemini token counts are then under one key for both API surfaces, but in
different casing: camelCase (`promptTokenCount`, …) from generateContent and
snake_case (`total_input_tokens`, …) from Interactions. Consumers must read both
(Posit Assistant's `extractDetailedUsage` does, and falls back to `usage.raw`).

## Expired-interaction retry

`withExpiredIdRetry()` retries an expired-interaction rejection exactly once, as
a fresh interaction with the full signature-filtered history. The replacement
`interactionId` persists through the normal finish metadata.

- **The rejection arrives as an in-stream `error` part, not a throw.** When
  `doStream` rejects with an `APICallError`, the AI SDK emits `start` and then
  `error`. A thrown error is handled the same way.
- **Only while chaining and before content.** Nothing but `start` may have been
  yielded. A later error passes through, so the consumer never sees spliced
  output.
- The error must be a 400 or 404 that mentions "interaction". The SDK's
  `isRetryable` is too broad.
- Both attempts are built in `chat()` from the same `streamArgs` (only
  `messages` and `providerOptions` differ), so tools, system prompt, abort
  signal and the rest can't drift. The retry's duplicate `start` is dropped.
- `onError: suppressAiSdkDefaultErrorLogging` keeps a recovered rejection off
  stderr; diagnostics go through the logger.

## Diagnostics

Errors arrive in two shapes, a thrown or pre-stream `APICallError` and a
streamed `{ code, message }` part with no status; `serializeGeminiError()`
handles both. Chaining decisions log at `debug`, errors at `info`.
