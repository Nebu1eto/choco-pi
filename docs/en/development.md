# Development

[한국어](../ko/development.md)

This page covers the toolchain this repository pins and the checks to run before you trust a change.

## Development environment

`mise.toml` at the repository root pins the toolchain that this checkout is developed and tested with: Node.js `26.15.1`, the newest release, and pnpm `12.30.1`, the version that `package.json` names in `packageManager`. The standalone installer still accepts Node.js 24 or later, and downloads `24.24.0` when it finds none, so code must keep running on Node.js 24. `mise.lock` records the download URL and checksum of each tool for macOS and Linux on arm64 and x64.

1. Install [mise](https://mise.jdx.dev/getting-started.html) and activate it in your shell (`mise activate`), so that `node` and `pnpm` in the checkout run the pinned versions.
2. In the checkout, run `mise install`. Because `mise.toml` holds only tool versions, mise loads it without `mise trust`, unless you turned on paranoid mode.
3. Install the dependencies with `pnpm install --frozen-lockfile`.

```sh
mise install
node --version   # v26.15.1
pnpm --version   # 12.30.1
pnpm install --frozen-lockfile
```

In a shell where mise is not activated, prefix each command with `mise exec --`, for example `mise exec -- pnpm test`.

Without mise, install Node.js 24 or later and run `npm install --global pnpm@12.30.1`. npm installs pnpm's native binary for your platform; check that `pnpm --version` prints `12.30.1`.

pnpm `11.11.0` on `PATH` also works. In this checkout, it reads `packageManager`, installs pnpm `12.30.1` into its own store, and runs that version for every command, so `pnpm --version` prints `12.30.1` here and `11.11.0` elsewhere. That switch also adds an `@pnpm/exe` entry to the pnpm self-lock at the top of `pnpm-lock.yaml`, which `tests/workspace-policy.test.ts` rejects; revert the entry before you commit. Other pnpm versions on `PATH` are untested. If `pnpm --version` in the checkout prints anything other than `12.30.1`, use mise or the npm command above.

## Development verification

Starting Pi in this checkout does not load the checkout's profile. The extensions, skills, and prompts moved from `.pi/` to `profile/`, so Pi finds no project resources here. Load them through an agent directory instead: either run `npm run install:profile` (which installs into `~/.pi/agent`, or into another directory with `--agent-dir <dir>`), or use the checkout's own launcher with a separate home:

```sh
export CHOCO_PI_HOME="$HOME/.choco-pi-dev"
bin/choco-pi self setup
bin/choco-pi
```

Without `CHOCO_PI_HOME`, a launcher started from a checkout uses `~/.choco-pi`, the home of a standalone install.

Run the root verification gates below:

```sh
pnpm lint
pnpm fmt:check
pnpm typecheck
pnpm test
```

`pnpm typecheck` checks the root and each package that has a `tsconfig.json`, and `pnpm test` runs `tests/`, every `packages/*/tests/`, the computer-use harness tests in `packages/choco-pi-computer-use/e2e/`, and the Vitest files of the Synthetic provider. Each test file gets a temporary home folder and profile, so a run does not change your own. The test runner copies one file from your profile, the cached Code Mode host program, and only reads it there; it does not read your settings or state.

While you work, name the files to run, for example `pnpm test tests/workspace-policy.test.ts`. Paths and quoted globs both work, for Vitest files too. Do not use `node --test <file>`: it skips the temporary profile, so a test can write to your real one.

A run without file names leaves out two groups and names them at the end:

- The formal validation tests in `tests/formal/`, which start Java and TLC. `pnpm test --formal` adds them; you need it only when `formal/`, the `formal-verify` skill, or those tests change.
- The checks against the live Synthetic service. `SYNTHETIC_LIVE=1 pnpm test` adds them.

The standalone setup tests reuse a compile cache to save time. `CHOCO_PI_TEST_COLD=1 pnpm test tests/standalone-settings-seed.test.ts` runs them with a full cold start.

Runtime and TUI changes also need a check in a fresh Pi process. The [verification map](../verification-map.md) lists what to run for each area, how to run a test Pi without credentials, the ACP real-Pi suites, and the formal model and drift checks. A package's own policy may require more checks.

## Update the pinned code-check tools

`packages/choco-pi-lsp/clients/installer/tools.lock.json` pins the version and SHA-256 checksums of each linter, formatter, and language server that choco-pi-lsp downloads as a release file. Do not edit it by hand. Move one tool to its newest release, or leave out the name to move all of them:

```sh
node packages/choco-pi-lsp/scripts/update-tools-lock.ts --latest shellcheck
```

Without `--latest`, the script keeps the locked versions and fails if a published file no longer matches its recorded checksum. A tool whose version is fixed in `clients/installer/tool-catalog.ts` moves only when you change it there.
