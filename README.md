# ai-lib

A small monorepo of platform-neutral packages that provide the LLM provider infrastructure for [Posit Assistant](https://github.com/posit-dev/assistant). It is a pnpm workspace (GitHub: `posit-dev/ai-provider-bridge`) consumed as a **git submodule** by the Posit Assistant monorepo, where each package is built from source as a workspace rather than installed from a registry.

## Packages

| Package                                             | Description                                                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [`ai-provider-bridge`](packages/ai-provider-bridge) | LLM provider infra: plugin registry, model clients (14 providers), credential abstractions, and a Positron VS Code layer |
| [`ai-config`](packages/ai-config)                   | `~/.posit/ai/providers.json` schema, validation, defaults, and the load → enforce → build → watch resolution pipeline    |
| [`ai-credentials`](packages/ai-credentials)         | Credential types, shaping, and generic typed single-file KV store (atomic writes, cross-process locking, file watching)  |

### ai-config read tolerance

`ai-config` reads `providers.json` tolerantly at provider-block granularity: an unknown or
invalid provider key is skipped with a structured warning while valid sibling providers remain
active. Programmatic mutations stay strict and abort without rewriting an invalid file, so a
write can never silently delete configuration it does not understand.

## Dependency graph

```
ai-config ──► ai-provider-bridge ◄── ai-credentials
                    ▲
        (host applications depend on these packages, never the reverse)
```

- `ai-provider-bridge` depends on `ai-config` and `ai-credentials` (`"ai-config": "*"`, `"ai-credentials": "*"`), so both build first.
- `ai-config` and `ai-credentials` are standalone leaves — neither depends on a sibling.
- `ai-config` and `ai-provider-bridge` share a vocabulary (provider IDs, protocols, client kinds) **without importing each other** — a compile-time [shape guard](typechecks) keeps them compatible.

## Repository layout

```
ai-lib/
├── packages/
│   ├── ai-provider-bridge/   # LLM provider infra (vscode peer dep)
│   ├── ai-config/            # providers.json schema + resolution pipeline (zod)
│   └── ai-credentials/       # credential types + shaping + generic KV store
├── typechecks/               # cross-package compile-time shape guards
├── memory-bank/              # repo-wide architectural documentation
├── .github/workflows/        # ci.yml
└── tsconfig.base.json        # shared compiler options
```

## Getting started

Development needs Node 24 and pnpm (the version pinned in `packageManager`; Corepack or `pnpm/action-setup` picks it up).

```bash
pnpm install            # install all workspaces
pnpm run build          # tsc -b in every package (ai-config builds before ai-provider-bridge)
pnpm run check-types    # per-package tsc --noEmit + the cross-package shape guard
pnpm run test           # vitest across all packages
pnpm run lint           # lint across packages
pnpm run format         # oxfmt (format:check to verify)
```

Target a single package with `--filter`, e.g. `pnpm --filter ai-provider-bridge run build`, `pnpm --filter ai-config test`.

## Shape guard

`typechecks/shape-guard.typecheck.ts` holds compile-time-only assertions (type-checked, never emitted) that keep `ai-config`'s vocabulary compatible with `ai-provider-bridge` without an import edge: matching provider IDs, model-override fields ⊆ `ModelInfo`, and compatible protocol/client-kind enums. It runs as part of the root `pnpm run check-types`. See [`typechecks/README.md`](typechecks/README.md).

## Documentation

Per-package architecture docs live in [`memory-bank/`](memory-bank); each file's `package` frontmatter field names which package it covers. Agent-facing guidance is in [`CLAUDE.md`](CLAUDE.md) (symlinked as `AGENTS.md`).
