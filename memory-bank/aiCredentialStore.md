---
title: Credential File Store
description: >-
  SingleFileStore, the ai-credentials JSON key-value file behind
  ~/.posit/ai/auth/data.json. Read before changing atomic writes, file
  locking, permissions, watching, corruption handling, or when injecting
  another StoreBackendStorage backing.
package: ai-credentials
---

# Credential File Store

`SingleFileStore` (`ai-credentials/store`) is a typed key-value store in one
JSON file, built for small amounts of secret data such as API keys and OAuth
tokens. **It owns where and how bytes reach disk, not what they mean.** Parsing,
precedence, status and OAuth transactions belong to the store backend, described
in [credentialResolver.md](credentialResolver.md).

## Entrypoints

- The root and `ai-credentials/types` are browser-safe. `/types` holds
  credential types and `shapeCredentials()` and imports no platform, SDK or
  sibling code. `ai-provider-bridge` re-exports its types.
- `ai-credentials/store` is Node-only and has no notion of credentials,
  providers or schemas.
- `ai-credentials/store-backend` reads `process.env` unless given an
  environment, and takes its storage by injection.
- `ai-credentials/positron` needs VS Code.

## Location and shape

The default path is `~/.posit/ai/auth/data.json`, owned here. Use
`createDefaultStore()` or `getDefaultStorePath()` for the standard location, and
the `SingleFileStore` constructor with an absolute `filePath` for any other
(tests, migrating from an old path).

The file is a flat object. Keys are opaque strings: a `namespace:key` convention
lets products share the file, but the store neither parses nor enforces it.
Value types are generic on `get` and `set`, not on the class.

## Lock scope is the backing's contract

The store backend consumes `StoreBackendStorage`, which `SingleFileStore`
satisfies structurally. Other backings, such as VS Code `SecretStorage`, can be
injected. `peek` must have no side effects. How much `withLock` excludes is up
to the backing, and it needs to exclude every writer of the same keys:

- AWS `preserve` mutations merge fields into the current record and have no
  other protection.
- An OAuth commit lands only while the record holds the generation that was
  read. The check and the write are separate steps, so this is safe only under a
  lock covering every writer. With in-process exclusion alone, two windows can
  both pass the check before either writes, and a sign-in commit can overwrite
  another window's clear.

A `SecretStorage` backing therefore needs its own cross-window lock. Posit
Assistant's Positron adapter holds a per-user lock file. Whole-record API-key
replace and clear are last-writer-wins by design.

## Concurrency

There are two layers:

- **In-process.** A promise-chain mutex serializes `set`, `delete` and `clear`.
  It is **not re-entrant**, so a mutating call from inside it deadlocks.
- **Cross-process.** `withLock(fn)` takes a `proper-lockfile` lock with retries
  and a stale timeout, so a crashed holder doesn't block forever. `set` and
  `delete` don't take it themselves. The caller chooses the scope, from one
  write to a whole read-modify-write auth operation; the store supplies the
  primitive, not the policy.

## Disk guarantees

**Atomic writes.** Data goes to `<filePath>.tmp.<pid>` and is renamed over the
target. The PID suffix keeps processes from colliding on the temp path, and the
temp file is removed if the rename never happens.

**Secure permissions (Unix only).** Files are `0o600` and directories `0o700`,
set on write. An ordinary read also repairs the file's mode if it drifted.
`peek()` is the exception: it has no side effects, for passive inspection such
as `describeCredentialSource`. Symlinks are left alone, and Windows skips the
whole step.

**Corruption tolerance.** Invalid JSON or an unreadable file is logged and read
as `{}`, so the next write replaces it with valid JSON holding only what that
write set. The warning uses fixed wording because a parser error can quote part
of the input, which may be a secret.

## Watching

`watch(handler)` uses two `fs.watch` watchers with a shared debounce:

- The **parent directory**, filtered to the store's file name, survives atomic
  writes. Each rename replaces the inode, and a watch on the file alone stays
  bound to the old one.
- The **file** covers startup. On macOS the directory watch is FSEvents-backed
  and starts listening a few milliseconds after `fs.watch` returns, while the
  kqueue file watch listens at once.

chokidar watching the file is not a substitute: it re-arms on inode change, but
its 5ms per-file event throttle drops the second of two back-to-back renames,
leaving it bound to a dead inode for good.

`watch` creates the file first and returns a handle whose `ready` promise
settles once both watches exist, or when disposal wins the startup race.
Initialization failures are logged for callers that only use `dispose()`, and
reject `ready` for callers that await it.
