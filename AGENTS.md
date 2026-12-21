# ai-lib

`ai-lib` (GitHub: `posit-dev/ai-lib`) is an npm-workspaces monorepo of three
platform-neutral packages that provide LLM provider infrastructure for Posit
Assistant and other hosts:

- `ai-provider-bridge`: the provider registry, one model client per provider,
  model discovery and the vscode.lm layer.
- `ai-config`: the `~/.posit/ai/providers.json` schema and its load → enforce →
  build → watch pipeline, plus the shared model capability tables and
  `inferModelCapabilities`.
- `ai-credentials`: credential types and shaping, a single-file KV store, the
  store-backed and vscode backends, and the root resolver (device flow and
  refresh).

Hosts consume this repository as a git submodule and build the packages from
source as `"*"` workspace dependencies.

## Invariants

- Dependencies point inward. No package imports a host package. The bridge
  depends on `ai-config` and `ai-credentials`, which depend on no sibling.
- Only `ai-provider-bridge/positron` and `ai-credentials/positron` may import
  `vscode`. Inject other platform-specific behavior (see
  `LocalProviderManager`). No `ai-config` entry imports `vscode`; legacy
  Positron settings arrive through injected loader options.
- `ai-config` and `ai-config/jsonc` stay free of Node FS APIs. Filesystem I/O
  lives in `ai-config/node`.
- In `ai-credentials`, `/types` stays browser-safe, `/store` imports no
  sibling, the root never imports `/store` (backends are injected) and
  `/store-backend` never imports `@assistant/*`.
- The provider, protocol and client-kind vocabularies are duplicated in
  `ai-config` and the bridge, never imported across, so a bridge type change
  can't silently alter the disk format. `typechecks/shape-guard.typecheck.ts`
  fails `npm run check-types` until both sides match. See "Shape Guard" in
  `memory-bank/aiConfig.md`.
- `ai-credentials`'s `providerEnvRegistry.ts` has an `-external` variant with
  an empty registry, because external builds have no secret env vars. The
  consuming app's build config swaps it in.

## Architecture

Prefer deep modules with narrow interfaces, minimal shared state and dependency
injection over direct imports of platform services.

The bridge owns wire protocols, transport quirks, credentials and model
discovery. Hosts own policy: cache placement, capability eligibility and
pricing. Capabilities arrive as explicit per-request chat params
(`supportsImages`, `usesExplicitPromptCaching`, …), never inferred from model
IDs inside a client. An absent param means the provider's default behavior, so a
client that ignores one is correct by default. A client may veto a host
instruction on transport grounds.

## Commands

Run from the repository root. Target one workspace with `-w`, for example
`npm test -w ai-config`.

```bash
npm install
npm run build          # ai-config and ai-credentials build before the bridge
npm run check-types    # per-package tsc plus the cross-package typechecks/
npm run test
npm run lint
npm run format         # oxfmt; format:check to verify
```

`ai-config`'s prebuild regenerates `providers.schema.json` from the Zod schemas.
Don't edit it by hand.

## Code conventions

- Use strict TypeScript. Avoid `as` casts unless absolutely necessary.
- Read every user-editable JSONC config file through `ai-config`'s internal
  `src/node/parse-jsonc.ts`. Keep `JSON.parse` for machine-supplied payloads,
  such as provider config fragments and legacy enforced settings, which stay
  strict JSON.
- New providers must support `customHeaders`. The merge rules differ by path.
  See `src/custom-headers.ts` and `memory-bank/architecture.md`.
- To add a provider, follow `memory-bank/providerGuide.md`. Two steps cross
  packages: add the ID to `BUILTIN_PROVIDER_IDS` in `ai-config` so the shape
  guard passes, and put any capability table in
  `ai-config/src/model-capabilities/`, wired into `inferModelCapabilities`.

## Testing

**For bug fixes, run the repro test before writing the fix and confirm it
fails.** Keep tests that catch real regressions in public contracts, fixed bugs,
edge cases or persisted formats. Remove scaffolding tests and redundant coverage
before finishing. When you add a row to a data table, such as capability rules,
pricing or ID normalization, don't add a test that copies its values back. Test
the table's lookup, precedence and fallback once.

- Put tests in `src/**/__tests__/` with their domain and shared fixtures in the
  package's `tests/helpers/`. Keep configuration, storage, credential,
  provider, wire and build-process contracts in separate suites. Helpers handle
  setup and cleanup without embedding expected behavior or shared mutable state.
- Wait on readiness signals, events, injected timing seams or `vi.waitFor`, not
  sleeps. Keep representative real filesystem, watcher, permission, lock and
  process tests.
- Wire tests assert raw requests. Helpers must not normalize or reconstruct
  URLs, headers or bodies.
- Require empty stderr and no unexpected Vitest `stdout |` or `stderr |`
  sections. Capture and assert intentional output locally.
- Run the affected workspace tests, `npm run check-types` and
  `npm run format:check`, plus bridge lint when relevant. When build
  coordinator behavior changes, run
  `npm run test:build-coordinator -w ai-provider-bridge` after a full build.

## Releasing

Hosts build all three packages from source through the submodule. Only
`ai-provider-bridge` is released, as a tarball on a GitHub Release. esbuild
bundles `ai-config` and `ai-credentials` into its `dist/` (they are
deliberately absent from the build coordinator's `externalDeps`), so its
runtime is self-contained. The tarball still declares `"*"` dependencies on both
and its `.d.ts` files reference them, so it isn't a standalone registry
install.

Pushing a `v*` tag triggers `.github/workflows/release.yml`, which builds and
packs the bridge and creates a release with notes generated from merged PRs.
Pushing `main` alone does nothing. If the release already exists, the workflow
replaces the tarball and keeps the old notes. Land changes through PRs so they
appear in the notes.

```bash
npm version 0.0.11 -w ai-provider-bridge --no-git-tag-version
git add packages/ai-provider-bridge/package.json package-lock.json
git commit -m "Version 0.0.11"
git tag v0.0.11
git push origin main
git push origin v0.0.11
```

Verify with `gh run watch` or `gh release view v0.0.11`.

## Memory bank

`memory-bank/` documents all three packages. Read the relevant documents before
significant changes. Each starts with YAML frontmatter giving its `title`,
`description` and `package`. List them with `rg -A2 '^title:' memory-bank/`.

## Plans

Write plans to `plans/{yyyy-mm-dd}-{hhmm}-{title}.md` with an overview, a
`- [ ]` checklist and any design notes. Check off items as you finish them and
add work you discover.
