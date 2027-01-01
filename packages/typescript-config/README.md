# @repo/typescript-config

Shared `tsconfig.json` base files for the [Lutrel](../../README.md) monorepo.

## Consumers

Every other package and app in the workspace.

## What's in here

- `base.json` — common compiler options (strictness, module resolution, target)
- Per-environment extensions for React, React Native, Node, library builds

## Usage

In a package or app `tsconfig.json`:

```json
{
  "extends": "@repo/typescript-config/<variant>.json",
  "compilerOptions": { ... }
}
```

## TypeScript 6 and 7

Typechecking runs on TypeScript 7 (the native compiler) through the `tsc7` bin of this package, which loads the
`typescript7` alias (`npm:typescript@7.x`). The `typescript` package itself, in the root `package.json` and the
`pnpm-workspace.yaml` catalog, stays on 6: TypeScript 7 ships without the JS compiler API. Its `typescript`
entry exports only `version` and `versionMajorMinor`, and its new API lives in subpaths such as `typescript/sync` and
`typescript/ast`.

Tools that load `typescript` and what they need (checked against 7.1.2):

| Tool | Uses | On 7 |
| --- | --- | --- |
| Storybook 11 docgen (`@storybook/react`) | the 7.1 API, through the `@typescript/native` alias of `@repo/ui` (`typescript.docgenSpecifier` in `.storybook/main.ts`) | works on 7.1 |
| Stryker sandbox (`@stryker-mutator/core`) | `parseConfigFileTextToJson`, `resolveProjectReferencePath` | breaks |
| Expo config (`@expo/require-utils`) | `transpileModule` | falls back without it |
| oxlint type-aware (`oxlint-tsgolint`) | its own bundled Go compiler | not affected |
| drizzle-kit, commitlint (jiti), `@vitejs/plugin-react`, tRPC, msw | no compiler API (types-only peers) | not affected |

Storybook no longer needs 6: its docgen reads `@typescript/native` (`npm:typescript@7.1.x`).
Move `typescript` to 7 once Stryker supports a TypeScript 7 API (stryker-js #6111); until then,
Dependabot ignores semver-major updates of `typescript` (the first bump was lutrel/lutrel#47). The `ignore` rule sits
in the npm entry of `.github/dependabot.yml` and does not touch the `typescript7` alias. Remove the rule when Stryker
supports TypeScript 7, then move `typescript` to 7. It also hides 7.x releases that bring a usable API, so don't
forget it.
