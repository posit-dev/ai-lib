---
title: Credential Resolver & Persisted Formats
description: The ai-credentials resolver surface (getCredentials / startAuthentication / mutateCredentials), host-selected backends, root-owned OAuth acquisition and refresh, the Databricks source/concurrency model, the StoredProviderCredentials on-disk format, the env resolver, and the storageKeyFor persisted-identifier scheme.
package: ai-credentials
---

# Credential Resolver & Persisted Formats

This document covers the resolver half of `ai-credentials`: how a provider ID
becomes usable token material, how acquisition attempts and stored records stay
consistent, and the contracts that are persisted to disk. The store primitive
itself (`SingleFileStore`), entrypoint purity invariants, and disk I/O
guarantees are covered in [aiCredentialStore.md](./aiCredentialStore.md).

## The credential resolver surface

The public seam separates interactive acquisition from the runtime credential
material consumed by model clients:

- `getCredentials(providerId)` is the resolution path for every source and
  returns only bridge-ready material.
- `startAuthentication(providerId)` returns a device-code or authorization-code
  challenge with an opaque attempt ID. A second process-local attempt for the
  same provider returns `already-in-progress`.
- `cancelAuthentication(attemptId)` is attempt-scoped.
- `getAuthenticationAttemptOutcome(attemptId)` reports `pending`, `succeeded`,
  `failed` (with its error), `cancelled`, or `superseded` for an attempt this
  process started (`undefined` when unknown; the last 100 settled outcomes are
  kept). Only the engine knows whether a commit was its own, so hosts settle
  attempt UI from this rather than provider status. A pending attempt is
  checked against the store (`holdsAuthentication`): once another process
  replaced, cleared, or completed its pending record, it stops polling without
  writing and reports `superseded`. An in-process `mutateCredentials` that
  cancels the attempt also reports `superseded`.
- Store-backed consumers receive `MutableCredentialProvider`, whose
  `mutateCredentials()` accepts replace/clear operations plus an atomic AWS
  update operation. The AWS operation updates region/profile while explicitly
  preserving, replacing, or clearing manual keys under the store lock;
  configuration UIs can therefore edit non-secret settings without receiving or
  accidentally erasing stored secrets. Disk records, generations, readiness,
  tombstones, and file locks do not escape that module.
- The backend injects grant configuration and an authorization-code receiver.
  The acquisition engine owns PKCE S256, state, polling, exchanges, token
  validation, proactive refresh, refresh-token rotation, and process-local M2M
  caching without provider-name branches.

The older `getAccessToken` and `startDeviceAuth` methods remain temporary
source-compatibility adapters while downstream consumers migrate; when
generalized acquisition hooks are present they route through that same
controller, so compatibility calls share its one-attempt and generation
guarantees.

`createCredentialProvider({ backend })` wraps any `Backend` into the full
`CredentialProvider` resolver surface, returning a `CredentialProviderHandle`:

```
getCredentials(providerId): Promise<ProviderCredentials | null>
getAccessToken(providerId): Promise<string | null>
startDeviceAuth(providerId): Promise<DeviceAuthInfo>
onDidChangeCredentials(cb: (providerIds: string[]) => void): Disposable
cancelDeviceAuth(providerId): void   // cancel in-flight polling, e.g. on logout
dispose(): Promise<void>             // durably terminalizes active attempts
```

Provider IDs are plain **strings** (`ResolvedProviderId`) so custom catalog
providers (branded `CustomProviderId` from `ai-config`) are first-class without
an `ai-credentials → ai-config` import edge.

Routing inside `createCredentialProvider`:

- `getCredentials` — providers the backend exposes acquisition hooks for
  route through the acquisition engine; everything else defers to
  `backend.getCredentials`.
- `getAccessToken` / `startDeviceAuth` — compatibility adapters over the
  acquisition engine; a backend without acquisition hooks has no OAuth
  support (null / rejection).

## Backends — the host-selected material seam

A `Backend` yields runtime credential _material_ for a provider and, for
device-flow OAuth providers, supplies OAuth _config_ + token _persistence_
hooks. **Host selection is a build-time choice** via conditional exports;
`vscode` never loads outside Positron.

```mermaid
flowchart TD
    root["createCredentialProvider({ backend })<br/>root-owned OAuth device-flow + refresh (RFC 8628)"]
    store["ai-credentials/store-backend<br/>createStoreBackend<br/>store → env → null · OAuth hooks"]
    pos["ai-credentials/positron<br/>createPositronBackend<br/>vscode.authentication · no OAuth hooks"]
    store -->|injected| root
    pos -->|injected| root
```

| Backend          | Used by                          | Behavior                                                                                                                                                                                                                                                                        |
| ---------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/store-backend` | Node hosts, standalone consumers | Resolves `store → env → null`, maps persisted → runtime credentials, and supplies the OAuth hooks (device-flow providers persist tokens through the injected `StoreBackendStorage`).                                                                                            |
| `/positron`      | Positron extension               | Wraps `vscode.authentication`; shapes the raw session token via `/types` `shapeCredentials`. **No** OAuth hooks — Positron's auth extension owns sign-in, so OAuth providers resolve through `getCredentials`. Also exposes `getCredentialsWithPrompt` (deliberate sign-in UX). |

The `/store-backend` needs neither the provider registry nor the catalog:
`resolveAuthMethod(providerId)` (which auth method a provider uses) and
`oauthConfigForProvider(providerId)` are **injected** by the consumer.

### Root-owned OAuth acquisition and refresh

The provider-agnostic acquisition engine lives in the root (`acquisition.ts`).
It supports RFC 8628 device code, authorization code with PKCE S256, client
credentials, and refresh grants. A per-provider mutex and a proactive-refresh
window prevent duplicate renewal in one process. The store
backend adds a provider-scoped transaction around stored refresh: check, lock,
re-read, adopt another process's result when possible, otherwise refresh and
persist the rotated token. The transaction notes the record's generation, and the
refreshed tokens or a refresh error persist only while the record still holds it,
so a refresh that another writer overtook writes nothing. Environment M2M tokens never enter that transaction
because their derived tokens live only in process memory.

**Renewal timing.** `isExpiring` is the one definition used by the ordinary
read check (jittered 4-6 min margin), the in-lock re-check (2 min), and the
client-credentials cache. The effective margin is the smaller of the fixed
margin and half the life the token had left when this engine first saw it.
The engine keeps one in-memory record per token key (`stored:<providerId>` or
`client:<cacheKey>`): the access token and exact `expiresAt` string (the
identity) plus the first-seen time. Without the half-life bound, a token whose
whole lifetime is under the margin is "expiring" the moment it is minted, and
every credential-change event's re-read refreshes again (a burst of refreshes
at network speed). Keying on first observation, not on tokens this engine
minted, covers tokens another window wrote, tokens loaded after a restart,
and the first read after sign-in alike. The access token is part of the
identity because a server capping rotating tokens at a session end reissues
new tokens with the same `expiresAt`; `expiresAt` is compared exactly because
it is computed to the millisecond at commit. Costs: a token first seen near
expiry renews at half its remaining life rather than at once, and renewals
tighten near a capped expiry. The record is in memory only, so the stored
credential shape is unchanged. Zero-margin checks (offline serving, the
re-read after a failed refresh) use plain expiry.

### Refresh failure policy — terminal vs. transient

Stored refresh follows one rule: **only a definitive server rejection may
delete the stored tokens.** `postForm` throws an `OAuthHttpError` carrying the
HTTP status and the bounded RFC 6749 `error` code (parsed even when
`error_description` is present; the human-readable message format
`oauth_http_<status>: <detail>` is unchanged). A refresh failure is _terminal_
only when the status is 400/401 and the code is exactly `invalid_grant` or
`invalid_client`; classification and the `refresh_failed` tombstone stay inside
the `withRefreshTransaction` callback so a concurrent refresher cannot
overwrite the terminal record. Every other failure is _transient_ — network
errors, the 30s `AbortSignal.timeout` on the refresh exchange (so a hung fetch
cannot hold the cross-process file lock), 429/5xx, unknown 4xx codes, malformed
bodies, a rejected token commit, or the transaction itself failing
(lock/IO) — and leaves the stored record untouched, starting a ~60s in-memory
per-provider cooldown so status polling cannot hammer the token endpoint
during an outage. After a failed refresh (including cooldown reads), the
resolver re-reads the current record against the resolved grant: a still-valid,
server-matching access token remains usable until its actual expiry; an
expired, cleared, or server-switched token does not. Terminal rejections remove
the tokens and cannot take this fallback. An expired cooldown is removed before
the retry. The cooldown is process-local; the file lock already serializes
actual refreshes across processes.

**Refresh logging.** Every stored refresh that reaches the token endpoint logs
the refresh token it sent, and on success the one it received, as
hashes (`#` + the first 8 hex digits of SHA-256, computed with
`globalThis.crypto.subtle`), plus the token endpoint's hostname and the process
id (`globalThis.process?.pid`, so the pure root still imports nothing from
Node). The hostname distinguishes issuers such as `login.staging.posit.cloud`
and `login.posit.cloud`. A stored commit logs
`refreshed <provider>: token-sha256 #sent -> #received, expires <ISO>, server <host>, pid <n>`
at info; the terminal, transient, superseded, and failed-to-persist lines carry
the same `sent token-sha256 #...`/`server`/`pid` fields. The `token-sha256`
label tells a log reader the value is a SHA-256 hash (first 8 hex digits), not
a token. The same `#sent` in two processes' logs means the token was reused; a
`#received` later sent once and rejected points at the server. Raw tokens are
never logged.

**Persisted failure.** The engine passes the terminal RFC 6749 code to
`RefreshTransaction.commitError(error, rejectionCode)`. The backend owns what is
persisted: StoreBackend adds `failure: { at, code, pid, host, version }` to the
`refresh_failed` record (`host`/`version` from the optional
`createStoreBackend({ writer })`), so a tombstone written by a process whose
log is gone is still attributable. Interactive sign-in failures share the
terminal-record builder but supply no rejection code, so they write no `failure`.

Caveats:

- **Residual rotation loss.** If a refresh response is lost after the server
  rotated the token — or the rotated token is received but fails to persist
  and is discarded — the preserved old token is already dead and a later retry
  tombstones via `invalid_grant`. This is rare and self-corrects into the
  correct terminal state; avoiding it needs server-side rotation grace.
- **Mixed-version sharing.** Older builds sharing the same `data.json` can
  still write tombstones on transient failures; only new builds stop doing so.
  Older builds also write no `failure`, so their tombstones stay unattributed.

## Databricks source and concurrency model

Databricks keeps the stable `auth:databricks:apikey` storage key and always
resolves to `{ type: "apikey", apiKey: bearerToken, baseUrl: workspaceHost }`.
Runtime material therefore does not expose whether the bearer came from a PAT,
U2M, or M2M grant.

After tolerant Zod parsing, the store backend normalizes each record into
exactly one active source: legacy/PAT `apiKeyAuth`, U2M `oauthAuth`, or stored
M2M `clientCredentialsAuth`. Explicit stored credentials win over environment
credentials. With environment-only configuration, `DATABRICKS_TOKEN` wins
unless `DATABRICKS_AUTH_TYPE=oauth-m2m`; environment M2M requires
`DATABRICKS_HOST`, `DATABRICKS_CLIENT_ID`, and `DATABRICKS_CLIENT_SECRET`.
When `DATABRICKS_CONFIG_FILE` points at a `posit-workbench` path, the admin-managed
profile outranks every Databricks credential in the environment (`DATABRICKS_TOKEN`
and the M2M variables alike) and the environment resolves nothing.
Status exposes only source, origin, readiness, expiry, and sanitized workspace
metadata.

The Databricks entry in `PROVIDER_ENV_MAPPINGS` declares both PAT and M2M
names. `StoreBackend` reads M2M fields through that mapping, and
`captureProviderEnvironment` enumerates the same fields, so an authenticated
host cannot omit `DATABRICKS_CLIENT_SECRET` from its capture/scrub inventory.
The same single-source guarantee covers the Vertex credentials (the ADC path
`GOOGLE_APPLICATION_CREDENTIALS` and the inline service account
`GOOGLE_CLIENT_EMAIL`/`GOOGLE_PRIVATE_KEY`/`GOOGLE_PRIVATE_KEY_ID`), the Azure SDK
names (`AZURE_*`), and the Databricks `DATABRICKS_CONFIG_FILE` marker: all
are declared as `sdkCredentialEnvironment` descriptors on their provider
entries and consumed by the bridge exclusively through
`readSdkCredentialEnvironment`.

Every upgraded store mutation re-reads under the injected storage's `withLock()` and
writes a fresh opaque generation. Starting stored OAuth writes a token-free
`pending` record and captures its generation. Completion commits only if that
generation is still current; configure, source switch, clear, cancellation,
timeout, and failure replace it, so stale callbacks cannot resurrect
credentials. Clear writes a generation-bearing tombstone. A generationless
write from an older binary invalidates an upgraded attempt; an exactly
overlapping legacy writer does not honor the advisory lock and remains
last-writer-wins.

Attempt ownership is deliberately split: `ai-credentials` owns provider-scoped
process-local attempt state and durable generation validity, while host
applications own which session initiated each attempt (credential changes are
multicast to all sessions). Loopback U2M is offered only where the host
guarantees browser/backend colocation and supplies an authorization-code
receiver. The host passes the client ID and scope; this package stays
client-agnostic. M2M and PAT remain available everywhere.

Endpoint discovery reads `<host>/oidc/.well-known/oauth-authorization-server`
with a 2 second timeout. Any failure (timeout, HTTP error, missing fields, or a
cross-origin endpoint) falls back to `<host>/oidc/v1/authorize` and
`<host>/oidc/v1/token`. The result, discovered or fallback, is cached per
workspace for the process lifetime: every credential read builds the grant, so
retrying a failed discovery would add up to 2 seconds to each read. A refresh
response without a `refresh_token` keeps the stored one.

The Databricks protocol implementation belongs in this package. Positron PR
#14898 predates that seam and carries a companion copy; its follow-up should
consume `ai-credentials` when ai-lib can be distributed into that repository.
Until then, changes to client ID, redirect URI, scopes, discovery fallback, or
token validation must be mirrored explicitly rather than allowed to diverge
silently.

## Device sign-in against a stored server (Posit Connect, Claude apps gateway)

An `oauth-device` source can carry a `serverUrl` for providers without a fixed
authorization server. A host writes it with a `replace` mutation before sign-in;
StoreBackend keeps it in `oauthAuth.serverUrl` through every later record of
the lifecycle (pending, authenticated, refreshed, terminal), reports it as
status `metadata.serverUrl`, and passes it to `oauthConfigForProvider` on the
stored source context. The host resolves the grant from that URL, so the token
and the server it was issued by live in one record and cannot disagree.
Configuring a different server replaces the record, dropping the old token.
Acquisition also compares the current record's server URL with the grant it
resolved before reading tokens (again under the refresh lock), and before
starting an attempt. If the source changes during grant discovery, the stale
grant cannot consume or overwrite the replacement server's tokens. A
server-bound grant (one with a `credentialBaseUrl`) also requires the source to
still name that server, so a start whose discovery outlived a clear cannot
recreate the record without its issuing server.

Every OAuth form POST (device authorization, token exchange, refresh, client
credentials) is sent with `redirect: "manual"`: those bodies carry credential
material, and following a 307/308 would forward them past the endpoint origin
and HTTPS checks the grant was resolved under. A redirect fails like any other
non-2xx response. Grant setup itself can do network I/O (Connect discovery and
registration, Databricks OIDC discovery); when it fails during a credential
read, the engine keeps the stored record and cools down setup retries instead
of rejecting the host's status aggregate. A host may explicitly allow a
server-bound, still-valid API-key token to be served from the stored source
while setup is unavailable; the store backend re-reads the current record and
uses its persisted server URL as the credential base URL, while the engine
checks expiry. The host must recheck its server pin and managed-credential
policy on each fallback read, including cooldown reads. An absent grant (e.g.
a host declining sign-in) never activates this fallback; an expired token
still needs live setup for refresh. An explicit sign-in still surfaces the
setup error.

`oauth-discovery.ts` holds what every server named by URL shares: the URL
policy (`normalizeOAuthServerUrl`: https or loopback, no userinfo, query, or
fragment), RFC 8414 discovery with the issuer check and same-origin checks on
every advertised endpoint, and a resolver memoized per normalized server and
bounded by a 30s setup deadline, with failures evicted. Callers pass the names
their error messages use.

`connect-oauth.ts` holds Posit Connect's grant:
`createConnectDeviceCodeGrantResolver()` adds RFC 7591 client registration to
that discovery. Both setup requests reject redirects
rather than contacting another origin outside the selected server. When a token or device endpoint
answers `invalid_client` (for example, an administrator deleted the
registration), the acquisition engine calls the backend's optional
`rejectGrant` hook; StoreBackend forwards it as `onGrantRejected`, and the
host's Connect wiring calls the resolver's `forget(serverUrl)` so the next
sign-in registers again instead of reusing the dead `client_id`. The grant's
`credentialBaseUrl` is the server URL, so the default shaper produces
`{ type: "apikey", apiKey, baseUrl }` for that server. `normalizeConnectBaseUrl`
applies that policy with Connect's names. Connect has no env credential
mapping.

`anthropic-gateway-oauth.ts` holds the Claude apps gateway grant for the
`anthropic` provider. The user enters the gateway's OAuth issuer, stored as the
source's `serverUrl`. `createAnthropicGatewayDeviceCodeGrantResolver()` uses
discovery only: the gateway takes no `client_id` and offers no registration, so
the grant has neither `clientId` nor `scope`. Both fields are optional on the
device-code grant alone: acquisition omits an absent `client_id` from device
authorization, polling, and refresh, and an absent `scope` from device
authorization and polling (an explicit `""`, as Connect sends, still goes out;
refresh sends `scope` only when non-empty, as before). The module is the one
place relating issuer and API base: `anthropicGatewayApiBaseUrl(issuer)`
(provisionally `<issuer>/v1`) and its inverse
`anthropicGatewayIssuerForApiBase(apiBase)`, which returns `undefined` when no
issuer has that API base. The host's `shapeToken` returns an API-key credential
with the runtime-only marker `anthropic: { gateway: { apiBaseUrl } }`; the
bridge's Anthropic provider then sends `Authorization: Bearer` to that base for
chat and model listing, ignoring `baseUrl` and per-request URLs. The marker is
never persisted (records are built from `CredentialSourceInput`).

## Shared vocabulary in the pure `/types` entry

Three pieces live in `/types` specifically so platform-agnostic consumers can
import them (only pure entries are browser/test-safe) and so custom providers
resolve without any host-application import:

- **`storageKeyFor(providerId, authMethodId)`** — the canonical
  `auth:{providerId}:{authMethodId}` storage-key scheme. Consumers derive their
  storage keys from this helper rather than hand-authoring them.
  **STABLE PERSISTED IDENTIFIER** — renaming without a migration orphans
  existing credentials on disk.
- **OAuth protocol/runtime types (`DeviceAuthInfo`, `TokenData`)** — canonical
  definitions live here; consumers may re-export them for their own call sites.
- **Custom-provider auth descriptors (`CUSTOM_CLIENT_KIND_AUTH_MAP`,
  `SUPPORTED_CUSTOM_CLIENT_KINDS`)** — map a custom provider's `clientKind` to
  `{ authMethodId, apiKeyOptional }`. The map is keyed by plain strings (not
  `ai-config`'s `ClientKind` type) to preserve the no-import-edge boundary; a
  compile-time shape guard in `typechecks/` asserts
  `SUPPORTED_CUSTOM_CLIENT_KIND_VALUES ⊆ CLIENT_KIND_VALUES`. Custom
  `anthropic`, `openai`, and `gemini` map to required `apikey` auth;
  product-bound `positai`, `copilot`, and `databricks` remain excluded.
- **Custom-provider auth mapping and session tokens (`customProviderAuthMapping`,
  `serializeSessionToken`)** — `customProviderAuthMapping` returns a custom
  entry's mapping: the host's aggregate auth provider, with the entry name as the
  scope. `serializeSessionToken` writes the Google Cloud and AWS session tokens in
  the shape `shapeCredentials` reads back.

## On-disk format — `StoredProviderCredentials`

The persisted credential shape (`~/.posit/ai/auth/data.json`) lives in
`/store-backend`, guarded by a **tolerant Zod schema**
(`storedProviderCredentialsSchema`) rather than a compile-time shape guard. It
is intentionally independent from the runtime `ProviderCredentials` union — the
two evolve independently, and the backend converts between them.

**v1 compatibility:** no stored version field. The schema parses **tolerantly**
(all fields optional), so existing records parse unchanged and `data.json`
needs no envelope or migration. Optional credential groups may be added
without rewriting legacy records.
Structurally invalid records (e.g. an `apiKeyAuth` missing its required
`apiKey`) are dropped rather than flowing out as credentials.

The schema is a plain `z.object`, which strips unknown keys: an older build
parses a newer record and drops fields it doesn't know if it rewrites it.
`failure` (`{ at, code?, pid?, host?, version? }`) is such an addition. Only a
rejected refresh writes it (see [Refresh failure
policy](#refresh-failure-policy--terminal-vs-transient)); `error:
"refresh_failed"` is unchanged, and sign-in and refresh commits build fresh
records, so `failure` appears only on a terminal record. Its strings come from
whichever process wrote the record; readers must not echo them unvalidated.

Custom AWS providers persist manual secrets in `awsKeys`
(`accessKeyId`, `secretAccessKey`, optional `sessionToken`) without duplicating
catalog-owned region/profile. `createStoreBackend` receives the host callback
`awsConnectionForProvider(providerId)` and combines those two sources only when
a region is available, preserving the backend's complete-runtime-credentials
contract. Existing complete `awsAuth` records remain unchanged and win if a
hand-edited record contains both groups until the next keys-only mutation. AWS
mutations keep the groups mutually exclusive: `update-aws-keys` preservation
converts complete legacy manual keys to `awsKeys`, and clearing writes an
unauthenticated tombstone. The tombstone lets host catalog credential-chain
synthesis resume without leaving a missing key that a host's legacy-store
migration could repopulate. The built-in Bedrock `update-aws` path remains the
complete-record path.

- The generic `SingleFileStore` is **untouched** — a reserved top-level key
  would leak into every `keys()` enumeration, so no version marker is stored
  inline.
- `/store-backend` enumerates credentials by the `auth:` key prefix, so a
  future backend-owned meta record (under a distinct key) would be naturally
  ignored by credential iteration.
- Because the disk format lives in this package, disk-format changes in a
  submodule consumer require an `ai-lib` commit + gitlink bump. This is the
  trade for host-application independence.

## Env resolver + provider env mappings

`resolveCredentialsFromEnv` / `hasEnvCredentials` and `PROVIDER_ENV_MAPPINGS`
(+ `ProviderEnvMapping`) live in `/store-backend` so the `store → env → null`
fallback needs nothing from any host application. For AWS, `hasEnvCredentials`
requires secret key material: `AWS_REGION` alone remains non-secret connection
config and is not credential evidence for auth readiness.

Every mapped field is an `EnvironmentFieldDescriptor` (`{ name, scrub }`), so
one declaration drives env resolution, host capture/scrubbing, and SDK
credential construction. `scrub: true` means captured AND deleted from the
ambient environment; `scrub: false` means captured only (the non-secret Azure
tenant/client IDs, which user code may legitimately read). Fields read outside
the API-key and OAuth mappings (by a provider SDK directly, or by a
credential-source check such as the Workbench Databricks marker) are declared
under `sdkCredentialEnvironment`, keyed by the
semantic fields of `SdkCredentialEnvironment` — a misspelled key is a compile
error, and a behavioral test proves every declared key is represented in the
reader's result.

The registry data lives in `providerEnvRegistry.ts`, which has an `-external`
variant (empty registry — positai has no secret env vars) redirected by the
consuming app's build config. Only the data module is aliased: descriptor
types, capture, and the typed reader are shared by both builds, so the
external variant cannot drift from the implementation. A contract test
aliases the empty registry into the public `/store-backend` surface and
exercises capture, the reader, env resolution, and Databricks environment
resolution against it.

`captureProviderEnvironment(providerIds, env)` is the boot-time capture seam
for authenticated hosts that scrub their ambient environment. It statically
derives the selected providers' declared credential names from the same mapping
the lazy resolver uses and returns those names, the `scrub: true` subset
(`scrubbedNames` — the only names the host deletes), plus a frozen, minimal
environment snapshot. The host owns any additional curated names, deletion
policy, and the capture-before-scrub ordering; the backend receives the captured
snapshot through `createStoreBackend({ env })`.

`readSdkCredentialEnvironment(env)` assembles the typed
`SdkCredentialEnvironment` struct from the `sdkCredentialEnvironment`
descriptors with explicit field assignments — no env-name literals exist
outside the declaration. The bridge's Azure/Vertex credential constructors
consume only this struct, so the wire names have exactly one owner.

## Related Documentation

- **aiCredentialStore.md** — the `SingleFileStore` primitive, entrypoint
  purity invariants, atomic writes, locking, watching
- **architecture.md** (ai-provider-bridge) — how the bridge consumes
  `ProviderCredentials` and the `CredentialProvider` interface
- Consumer-side integration (auth services, session ownership, Snowflake
  `connections.toml` auth) is documented in the Posit Assistant monorepo's
  `memory-bank/aiCredentials.md`
