---
title: Credential Resolver & Persisted Formats
description: >-
  The ai-credentials resolver, backends, sign-in attempts, OAuth refresh
  and renewal, Databricks, Connect and Claude gateway grants, the
  data.json record format, AWS key mutations, env resolution and storage
  keys. Read before changing credential resolution or anything persisted.
package: ai-credentials
---

# Credential Resolver & Persisted Formats

`ai-credentials` turns a provider ID into usable token material, keeps sign-in
attempts consistent with stored records, and owns what is persisted. The file
underneath is covered in [aiCredentialStore.md](aiCredentialStore.md).

## The credential resolver surface

`createCredentialProvider({ backend })` wraps a host-selected `Backend` in the
`CredentialProvider` surface. Interactive acquisition is separate from the
runtime material that model clients consume: `getCredentials` is the resolution
path for every source and returns only bridge-ready material, while
`startAuthentication` drives sign-in. Providers that the backend's OAuth hooks
handle go through the acquisition engine; everything else goes to
`backend.getCredentials`.

Provider IDs are plain strings (`ResolvedProviderId`), so custom catalog
providers (`ai-config`'s branded `CustomProviderId`) work without an import edge
from `ai-credentials` to `ai-config`.

`getAccessToken` and `startDeviceAuth` are source-compatibility adapters for
consumers that haven't migrated; new callers shouldn't use them. They run over
the same engine, so they share its one-attempt and generation guarantees. A
backend without OAuth hooks returns null or rejects. A second `startDeviceAuth`
rejects instead of returning a status.

Hosts call `cancelDeviceAuth(providerId)` on logout to stop an active sign-in,
and `dispose()` on shutdown, which resolves once outstanding attempts settle.
Neither interrupts an attempt whose final write has begun.

### Starting a sign-in

`startAuthentication` rejects if setup fails or the provider has no interactive
flow. Otherwise it returns one of four statuses. The types cover host-run flows
as well as the engine's own. The engine itself produces only `device-code` and
`authorization-code` challenges and `already-in-progress`.

- `started` carries a challenge with an opaque attempt ID. Callers show what the
  challenge asks for and cancel with `cancelAuthentication(attemptId)`.
  - A `code-entry` challenge has no callback. The user pastes a code from the
    provider's page, so the host shows a code field and submits the code through
    its own auth service. `CredentialProvider` has no method for it.
  - An `external-browser` challenge means an external process, such as a spawned
    `gcloud` CLI, owns the browser flow. Callers show its `instructions`. `url`
    is absent when the process opens the browser itself and no URL is known up
    front, so callers must not depend on it.
- `already-in-progress` means an attempt for this provider is already running,
  or being set up, in this process. No attempt was created and no attempt ID is
  returned. Callers should report a pending sign-in, not a failure.
- `completed` means sign-in succeeded without a challenge, for example a silent
  token refresh that needed no browser. No attempt was created. Callers should
  refetch auth status and models.
- `unavailable` (with a `reason`) means the provider can't be authenticated in
  this environment, for example a missing CLI or no configured SSO profile. No
  attempt was created. Callers should show the reason and fall back to a
  configuration UI.

### Attempt outcomes

`getAuthenticationAttemptOutcome(attemptId)` reports `pending`, `succeeded`,
`failed` (with its error), `cancelled` or `superseded`, and `undefined` for an
unknown or long-settled ID (the history is bounded). Only the engine knows
whether a commit was its own, so hosts must settle attempt UI from this, not
from provider status.

`superseded` means something else replaced, cleared or completed the stored
record the attempt was signing in to, and the attempt's own token, if any, was
not stored:

- A query on a pending attempt checks the store (`holdsAuthentication`). If
  another process changed the pending record, the attempt stops polling without
  writing.
- An in-process `mutateCredentials` for the provider also supersedes it. If the
  mutation throws, it wrote nothing and the attempt keeps going.
- Once an attempt's own final write has begun, cancellation and replacement
  leave it to settle. The store orders the writes and the commit result decides
  the outcome, so a committed sign-in is never reported as stopped.

### Mutating stored credentials

Store-backed consumers receive `MutableCredentialProvider`, which adds
`getCredentialStatus` and `mutateCredentials`. Mutations replace or clear a
source, or apply one of the two AWS updates (see
[On-disk format](#on-disk-format--storedprovidercredentials)). Disk records,
generations, tombstones and file locks don't escape this module. Host-owned
backends intentionally omit mutation.

One `AcquisitionEngine` per provider handle owns every OAuth acquisition and
refresh flow: RFC 8628 device code, authorization code with PKCE S256, client
credentials and refresh. It has no provider-name branches. The backend injects
grant configuration and, for authorization code, a callback receiver.

## Backends — the host-selected material seam

A `Backend` yields runtime credential material and, for OAuth providers,
supplies the grant config and token persistence hooks. A host imports the one it
needs from a separate entry point, so `vscode` never loads outside Positron.

- `createStoreBackend` (`ai-credentials/store-backend`), for Node hosts and
  standalone consumers, resolves stored record, then environment, then null. It
  maps persisted records to runtime credentials and supplies the OAuth hooks
  when `oauthConfigForProvider` is given.
- `createPositronBackend` (`ai-credentials/positron`) wraps
  `vscode.authentication` and shapes the session token with `shapeCredentials`.
  It has **no** OAuth hooks, because Positron's auth extension owns sign-in, so
  OAuth providers resolve through `getCredentials`. `getCredentialsWithPrompt`
  is the deliberate sign-in path.

The store backend needs neither the provider registry nor the catalog. The
consumer injects `resolveAuthMethod(providerId)` and
`oauthConfigForProvider(providerId, source)`. Its storage is injected too, as
`StoreBackendStorage`; see
[aiCredentialStore.md](aiCredentialStore.md#lock-scope-is-the-backings-contract)
for what a backing must guarantee.

## OAuth refresh

A per-provider in-flight promise and an early renewal window prevent duplicate
refreshes in one process. Stored refresh also runs inside a provider-scoped
storage transaction: lock, re-read, adopt another process's result if it is
fresh enough, otherwise refresh and persist the rotated token. The transaction
notes the record's generation, and new tokens or a refresh error persist only
while the record still holds it, so an overtaken refresh writes nothing. A
response without a `refresh_token` keeps the stored one. Client-credentials
tokens (including environment M2M) stay out of the transaction because they live
only in process memory.

### Renewal timing

`isExpiring` is the one definition used by the ordinary read check (a per-engine
jittered margin of 4 to 6 minutes), the in-lock re-check (2 minutes) and the
client-credentials cache. The effective margin is the smaller of that margin and
**half the life the token had left when this engine first saw it**.

Without the half-life bound, a token whose whole lifetime is under the margin is
expiring the moment it is minted, and every credential-change event's re-read
refreshes again, producing a burst of refreshes at network speed. Keying on
first observation, not on tokens this engine minted, also covers tokens another
window wrote, tokens loaded after a restart and the first read after sign-in.

The engine keeps one in-memory record per token key, identified by access token
plus exact `expiresAt` string. The access token is part of the identity because
a server capping rotating tokens at a session end reissues new tokens with the
same `expiresAt`; `expiresAt` is compared exactly because it is computed to the
millisecond at commit. Costs: a token first seen near expiry renews at half its
remaining life instead of at once, and renewals tighten near a capped expiry.
The stored shape is unchanged. Offline serving and the re-read after a failed
refresh use plain expiry, with no margin.

### Refresh failure policy — terminal vs. transient

**Only a definitive server rejection may delete stored tokens.** A failure is
terminal only when the status is 400 or 401 and the RFC 6749 `error` code is
exactly `invalid_grant` or `invalid_client` (`TERMINAL_REFRESH_CODES`). The code
is parsed separately from `error_description`, so classification never depends
on message text. Classification and the `refresh_failed` tombstone both happen
inside the refresh transaction, so a concurrent refresher can't overwrite the
terminal record.

Everything else is transient: network errors, the exchange timeout, 429 and 5xx,
unknown 4xx codes, malformed bodies, a failed token or tombstone write and a
failing lock or transaction. The stored record is left untouched, and an
in-memory per-provider cooldown (about a minute) stops status polling from
hammering the token endpoint during an outage. The exchange has a timeout so a
hung fetch can't hold the cross-process file lock. The cooldown is
process-local; the file lock already serializes real refreshes.

After a failed refresh, including a cooled-down read, the engine re-reads the
current record against the resolved grant instead of using the tokens it had,
because another writer may have cleared it or switched servers meanwhile. A
still-valid, server-matching access token stays usable until actual expiry. A
terminal rejection whose tombstone was written has removed the tokens, so it
can't take this fallback.

**Refresh logging.** Each stored refresh that reaches the token endpoint logs
the refresh token it sent, and the one it received if the exchange succeeded,
only as hashes (`token-sha256 #` plus the first 8 hex digits of SHA-256), with
the token endpoint's host and the process ID. The `token-sha256` label tells a
reader the value isn't a token. The hashes exist to trace reuse: the same sent
hash in two processes' logs means a token was reused, and a received hash later
sent once and rejected points at the server. The host distinguishes issuers,
such as staging from production. Raw tokens are never logged. Hashing and the
PID come from `globalThis`, so the pure root imports nothing from Node.

**Persisted failure.** The engine passes the terminal code to
`commitError(error, rejectionCode)`, and the backend decides what to persist.
The store backend adds `failure` (`at`, `code`, `pid`, and `host`/`version` from
the optional `createStoreBackend({ writer })`) so a tombstone stays attributable
when the writer's log is gone. Interactive sign-in failures supply no rejection
code and write no `failure`.

Accepted risks:

- **Residual rotation loss.** If a response is lost after the server rotated the
  token, or the rotated token fails to persist and is discarded, the preserved
  old token is already dead and a later retry tombstones with `invalid_grant`.
  This is rare and ends in the correct terminal state. Avoiding it needs
  server-side rotation grace.
- **Mixed-version sharing.** Older builds sharing the same `data.json` can write
  tombstones on transient failures, and they write no `failure`, so those
  tombstones can't be attributed.

## Databricks source and concurrency model

Databricks keeps the storage key `auth:databricks:apikey` and always resolves to
an `apikey` credential, so runtime material doesn't reveal whether the bearer
came from a PAT, U2M or M2M grant. OAuth grants set `baseUrl` to the workspace
host. A PAT carries a `baseUrl` only if one was stored with it, so hosts supply
the workspace URL from their catalog otherwise.

Each stored record normalizes to one active source: PAT (`apiKeyAuth`, including
legacy records), U2M (`oauthAuth`) or M2M (`clientCredentialsAuth`). Stored
credentials win over the environment. With only environment configuration,
`DATABRICKS_TOKEN` wins unless `DATABRICKS_AUTH_TYPE=oauth-m2m`, and M2M needs
`DATABRICKS_HOST`, `DATABRICKS_CLIENT_ID` and `DATABRICKS_CLIENT_SECRET`. When
`DATABRICKS_CONFIG_FILE` is a `posit-workbench` path, the admin-managed profile
outranks every Databricks credential in the environment (PAT and M2M alike), so
environment resolution yields nothing. Status carries no secrets.

**Generations.** Every store mutation re-reads under `withLock()`, and every
record it writes gets a fresh opaque generation. Starting stored OAuth writes a
token-free `pending` record, and completion commits only if its generation is
still current. Configure, source switch, clear, cancellation, timeout and
failure all replace it, so stale callbacks can't resurrect credentials. Clear
writes a generation-bearing tombstone. A generationless write from an older
binary invalidates a pending attempt, but a legacy writer overlapping exactly
ignores the advisory lock and remains last-writer-wins.

Attempt ownership is split. `ai-credentials` owns process-local attempt state
and durable generation validity. Hosts own which session initiated each attempt,
because credential changes are multicast to all sessions. Offer loopback U2M
only where the host guarantees browser and backend share a machine and supplies
a receiver. The host passes client ID and scope; this package stays
client-agnostic. M2M and PAT work everywhere.

**Endpoint discovery** reads
`<host>/oidc/.well-known/oauth-authorization-server` with a 2 second timeout.
Any failure (timeout, HTTP error, missing fields, cross-origin endpoint) falls
back to `<host>/oidc/v1/authorize` and `/oidc/v1/token`. The result, discovered
or fallback, is cached per workspace for the process lifetime: every credential
read builds the grant, so retrying a failed discovery would add up to 2 seconds
to each read.

The Databricks protocol implementation belongs in this package. Positron carries
a companion copy that should consume `ai-credentials` once ai-lib can be
distributed into that repository. Until then, mirror changes to client ID,
redirect URI, scopes, discovery fallback or token validation explicitly, so the
two don't diverge silently.

## Device sign-in against a stored server (Posit Connect, Claude apps gateway)

Providers without a fixed authorization server use an `oauth-device` source with
a `serverUrl`. The host writes it with a `replace` mutation before sign-in. The
store backend keeps it in `oauthAuth.serverUrl` through every later record
(pending, authenticated, refreshed, terminal), reports it as status
`metadata.serverUrl`, and passes it to `oauthConfigForProvider` on the source
context. Token and issuing server therefore live in one record and can't
disagree, and configuring a different server replaces the record and drops the
old token.

A **server-bound grant** has a `credentialBaseUrl`. The engine checks it against
the record's server before reading tokens (again under the refresh lock) and
before starting an attempt, so a grant resolved before a server switch can't
consume or overwrite the new server's tokens. It also requires the source to
still name that server, so a start whose discovery outlived a clear can't
recreate the record without its issuing server.

Every OAuth form POST (device authorization, token exchange, refresh, client
credentials) uses `redirect: "manual"`. The bodies carry credentials, and
following a 307 or 308 would forward them past the origin and HTTPS checks the
grant was resolved under. A redirect fails like any non-2xx response.

### When grant setup is unavailable

Grant setup can do network I/O (Connect discovery and registration, Databricks
discovery). If it fails during a credential read, the engine keeps the record
and cools down setup retries instead of rejecting the host's status aggregate.
The cooldown applies only while the stored source is unchanged.

A host may opt in (`allowOfflineServerToken`) to serving a stored, still-valid,
server-bound API-key token meanwhile. The backend re-reads the record and uses
its persisted server URL as the credential base URL; the engine checks expiry.
The host must recheck its server pin and managed-credential policy on every
fallback read, including cooldown reads. An absent grant (a host declining
sign-in) never activates the fallback, an expired token needs live setup to
refresh, and an explicit sign-in surfaces the setup error.

### Discovery and the two grants

`oauth-discovery.ts` holds what servers named by URL share: the URL policy
(`normalizeOAuthServerUrl`, https or loopback with no userinfo, query or
fragment), RFC 8414 discovery with issuer and same-origin checks on every
endpoint and no redirects, and a resolver memoized per normalized server with a
setup deadline and failed entries evicted.

**Posit Connect** (`createConnectDeviceCodeGrantResolver`) adds RFC 7591 client
registration, which also rejects redirects rather than contacting another
origin. When an endpoint answers `invalid_client` (for example an administrator
deleted the registration), the engine calls `rejectGrant`, the store backend
forwards it as `onGrantRejected`, and the host must call the resolver's
`forget(serverUrl)` so the next sign-in registers again instead of reusing a
dead `client_id`. The default shaper yields an `apikey` credential whose
`baseUrl` is the server. Connect has no env credential mapping.

**Claude apps gateway** (`createAnthropicGatewayDeviceCodeGrantResolver`) serves
the `anthropic` provider. The user enters the OAuth issuer, stored as
`serverUrl`. The gateway takes no `client_id` and offers no registration, so the
grant has neither `clientId` nor `scope`. Only the device-code grant may omit
`clientId`. An absent `client_id` is omitted from device authorization, polling
and refresh, and an absent `scope` from authorization and polling. An explicit
empty scope, as Connect sends, still goes out on those two, while refresh sends
`scope` only when non-empty.

`anthropic-gateway-oauth.ts` is the one place relating issuer and API base:
`anthropicGatewayApiBaseUrl(issuer)` (`<issuer>/v1`, a provisional suffix) and
its inverse `anthropicGatewayIssuerForApiBase`, which returns `undefined` when
no issuer matches. Hosts never derive one from the other themselves. The marker
contract: the host's `shapeToken` returns an `apikey` credential with the
runtime-only `anthropic: { gateway: { apiBaseUrl } }`, and the bridge then sends
`Authorization: Bearer` to that base for chat and model listing, ignoring
`baseUrl` and per-request URLs. The marker is never persisted.

## Shared vocabulary in the pure `/types` entry

These live in `/types` so platform-agnostic consumers can import them and custom
providers resolve without any host import.

- **`storageKeyFor(providerId, authMethodId)`** builds
  `auth:{providerId}:{authMethodId}`. Consumers derive keys with it rather than
  writing them by hand. It is a **stable persisted identifier**: renaming the
  scheme without a migration orphans credentials on disk.
- **`DeviceAuthInfo` and `TokenData`** are defined here; consumers may re-export
  them.
- **Custom-provider auth descriptors** (`CUSTOM_CLIENT_KIND_AUTH_MAP`,
  `SUPPORTED_CUSTOM_CLIENT_KINDS`) map a `clientKind` to an auth method and
  whether the API key is optional. The map is keyed by plain strings, not
  `ai-config`'s `ClientKind`, to avoid the import edge; `typechecks/` keeps the
  two packages in step. Product-bound `positai`, `copilot` and `databricks` are
  excluded because the generic custom flow can't represent their auth.
- **`customProviderAuthMapping`** maps a custom entry to the host's aggregate
  auth provider with the entry name as scope. **`serializeSessionToken`** writes
  Google Cloud and AWS session tokens in the shape `shapeCredentials` reads.

## On-disk format — `StoredProviderCredentials`

Records in `~/.posit/ai/auth/data.json` are defined in `/store-backend` and
guarded by a **tolerant Zod schema** (`storedProviderCredentialsSchema`), not a
compile-time shape guard. The shape is deliberately independent of the runtime
`ProviderCredentials` union, and the backend converts between them.

- There is no stored version field. Top-level fields are optional, so existing
  records parse unchanged with no envelope or migration, and optional groups can
  be added without rewriting old records. A structurally invalid record (an
  `apiKeyAuth` without `apiKey`, say) is ignored with a warning.
- No version marker is stored inline because a reserved top-level key would leak
  into every `keys()` enumeration. The backend looks records up by derived key
  and never scans, so a backend-owned metadata record could be added under a
  separate key later.
- The schema is a plain `z.object`, which **strips unknown keys**: an older
  build that rewrites a newer record drops fields it doesn't know.
- `failure` is written only by a rejected refresh (see
  [Refresh failure policy](#refresh-failure-policy--terminal-vs-transient)).
  Sign-in and refresh commits build fresh records, so it never outlives the
  terminal record. Its strings come from whichever process wrote the record, so
  readers must treat them as untrusted and never echo them unvalidated.
- Because the format lives here, a consumer that vendors ai-lib as a submodule
  needs an ai-lib commit and a gitlink bump to change it. That is the price of
  host independence.

### AWS records and mutations

Custom AWS providers persist manual secrets in `awsKeys`, without duplicating
the catalog-owned region and profile. The store backend combines them with the
host's `awsConnectionForProvider(providerId)`, only when a region is available,
so the backend only ever returns complete runtime credentials. Complete
`awsAuth` records are left as they are and win over `awsKeys` if a hand-edited
record holds both, until the next keys-only mutation.

Both AWS mutations take `preserve`, `replace` or `clear` for the keys and run as
one locked backend write. Configuration UIs can thus edit settings without
receiving or erasing stored secrets, and a settings edit can't race another
writer. Mutations keep `awsAuth` and `awsKeys` mutually exclusive.

- `update-aws` is the complete-record path (built-in Bedrock), updating region
  and profile. `preserve` fails unless `awsAuth` holds both access key and
  secret key; callers must choose `clear` explicitly to use the AWS credential
  chain. It never degrades to chain auth silently.
- `update-aws-keys` persists only the keypair and session token. `preserve`
  converts complete legacy `awsAuth` keys to `awsKeys`, keeps existing
  `awsKeys`, and otherwise throws. `clear` writes an unauthenticated tombstone:
  catalog credential-chain synthesis resumes, and there is no missing key for a
  host's legacy-store migration to repopulate.

## Env resolver + provider env mappings

`resolveCredentialsFromEnv`, `hasEnvCredentials` and `PROVIDER_ENV_MAPPINGS`
live in `/store-backend`, so the environment fallback needs nothing from a host.
For AWS, readiness requires secret key material. `AWS_REGION` alone is
non-secret connection config and is not credential evidence.

Every mapped field is an `EnvironmentFieldDescriptor` (`{ name, scrub }`), and
one declaration drives env resolution, host capture and scrubbing, and SDK
credential construction. `scrub: true` means captured and deleted from the
ambient environment; `scrub: false` means captured only, for non-secret support
values that user code may read, such as Azure tenant and client IDs. Values read
by a provider SDK or a source check (Azure, Vertex, the Workbench Databricks
marker) are declared under `sdkCredentialEnvironment`, keyed by
`SdkCredentialEnvironment` fields so a misspelled key fails to compile.

- `captureProviderEnvironment(providerIds, env)` is the boot-time seam for hosts
  that scrub their environment. Lookups are lazy, so it derives names statically
  and returns them, the `scrubbedNames` subset (the only names the host should
  delete) and a frozen minimal snapshot. The host owns extra names, deletion
  policy and capture-before-scrub ordering, and passes the snapshot to
  `createStoreBackend({ env })`.
- `readSdkCredentialEnvironment(env)` builds the typed struct the bridge's Azure
  and Vertex constructors consume, so each wire name has one owner.

The registry data is in `providerEnvRegistry.ts`, which has an `-external`
variant (an empty registry) that the consuming app's build config swaps in. Only
the data module is aliased, so the external build can't drift from the shared
implementation.

## Related documents

- [aiCredentialStore.md](aiCredentialStore.md) covers the file store.
- [architecture.md](architecture.md) covers how the bridge consumes credentials.
- In the Posit Assistant repository, `memory-bank/aiCredentials.md` covers
  consumer-side integration.
