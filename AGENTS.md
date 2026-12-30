# ai-lib

`ai-lib` (GitHub: `posit-dev/ai-lib`) is a pnpm workspace monorepo of three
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

Hosts consume this repository as a git submodule and list its packages as
members of their own pnpm workspace, building them from source. The packages
declare sibling packages with `workspace:*`.

Development needs Node 24 and pnpm (the version pinned in `packageManager`).

## Invariants

- Dependencies point inward. No package imports a host package. The bridge
  depends on `ai-config` and `ai-credentials`, which depend on no sibling.
- Only `ai-provider-bridge/positron` and `ai-credentials/positron` may import
  `vscode`. Inject other platform-specific behavior (see
  `LocalProviderManager`). Bridge lint rejects a `vscode` import outside
  `src/positron/`. No `ai-config` entry imports `vscode`; legacy Positron
  settings arrive through injected loader options.
- `ai-config` and `ai-config/jsonc` stay free of Node FS APIs. Filesystem I/O
  lives in `ai-config/node`.
- In `ai-credentials`, `/types` stays browser-safe, `/store` imports no sibling,
  the root never imports `/store` (backends are injected) and `/store-backend`
  never imports `@assistant/*`.
- The provider, protocol and client-kind vocabularies are duplicated in
  `ai-config` and the bridge, never imported across, so a bridge type change
  can't silently alter the disk format. `typechecks/shape-guard.typecheck.ts`
  fails `pnpm run check-types` until both sides match. See "Shape Guard" in
  `memory-bank/aiConfig.md`.
- `ai-credentials`'s `providerEnvRegistry.ts` has an `-external` variant with an
  empty registry, because external builds have no secret env vars. The consuming
  app's build config swaps it in.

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

Run from the repository root. Target one package with `--filter`, for example
`pnpm --filter ai-config test`.

```bash
pnpm install
pnpm run build         # ai-config and ai-credentials build before the bridge
pnpm run check-types   # per-package tsc plus the cross-package typechecks/
pnpm run test
pnpm run lint
pnpm run format        # oxfmt; format:check to verify
```

Every package builds with `tsc -b`. The bridge's `tsconfig.json` references the
other two, so building it alone also builds them. `tsc` trusts `.tsbuildinfo`, so
to rebuild a deleted `dist/`, run `pnpm run clean` first.

`ai-config`'s prebuild regenerates `providers.schema.json` from the Zod schemas.
Building only the bridge skips it. Don't edit the file by hand.

`pnpm-workspace.yaml` sets `verifyDepsBeforeRun: false`. Hosts nest ai-lib inside
their own pnpm workspace, and a `pnpm run` started inside the submodule would
otherwise treat ai-lib as the root and install a second copy of the dependencies.

## Code conventions

- Give relative imports explicit `.js` or `/index.js` specifiers, including
  `vi.mock` and `import()` in tests, which `tsc` doesn't check.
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

**For bug fixes, run the repro test before writing the fix and confirm it fails.**
Keep tests that catch real regressions in public contracts, fixed bugs, edge
cases or persisted formats. Remove scaffolding tests and redundant coverage
before finishing. When you add a row to a data table, such as capability rules,
pricing or ID normalization, don't add a test that copies its values back. Test
the table's lookup, precedence and fallback once.

- Put tests in `src/**/__tests__/` with their domain and shared fixtures in the
  package's `tests/helpers/`. Keep configuration, storage, credential, provider
  and wire contracts in separate suites. Helpers handle setup and cleanup
  without embedding expected behavior or shared mutable state.
- Wait on readiness signals, events, injected timing seams or `vi.waitFor`, not
  sleeps. Keep representative real filesystem, watcher, permission, lock and
  process tests.
- Wire tests assert raw requests. Helpers must not normalize or reconstruct
  URLs, headers or bodies.
- Require empty stderr and no unexpected Vitest `stdout |` or `stderr |`
  sections. Capture and assert intentional output locally.
- Run the affected workspace tests, `pnpm run check-types` and
  `pnpm run format:check`, plus bridge lint when relevant.

## Memory bank

`memory-bank/` documents all three packages. Read the relevant documents before
significant changes. Each starts with YAML frontmatter giving its `title`,
`description` and `package`. List them with `rg -A2 '^title:' memory-bank/`.

## Plans

Write plans to `plans/{yyyy-mm-dd}-{hhmm}-{title}.md` with an overview, a
`- [ ]` checklist and any design notes. Check off items as you finish them and
add work you discover.
