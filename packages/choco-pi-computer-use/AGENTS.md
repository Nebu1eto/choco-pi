# choco-pi-computer-use — working rules

Independent hard fork of `@injaneity/pi-computer-use@0.5.0` maintained in choco-pi (see `VENDORED.md` for origin and license provenance).

## Hard constraints

- Use erasable TypeScript only: no enums, namespaces, decorators, or constructor parameter properties.
- Every first-party source file is Node-erasable TypeScript (`.ts`), including the installer `scripts/setup-helper.ts`; add no `.js`, `.mjs`, or `.d.mts` files. Every relative import must use an explicit `.ts` suffix; never use `.js`, `.mjs`, or an extensionless relative specifier.
- Do not rename any tool (`find_roots`, `observe_ui`, `search_ui`, `expand_ui`, `inspect_ui`, `act_ui`, `read_text`, `wait_for`, `launch_browser`, `navigate_browser`, `evaluate_browser`) or change its schema without explicit authority.
- No build step and no `dist/`. Pi loads `extensions/computer-use.ts` directly.
- `typebox` (only `src/schema-bridge.ts`) and `@earendil-works/*` (including `pi-schema`, which owns validation) are host-provided peer dependencies. Exactly pin any other runtime dependency in this package's `package.json`; the root `pnpm-lock.yaml` installs it into this package's `node_modules/`.
- Native helper installation is supported only on macOS. Keep Linux and Windows TypeScript backends dispatch-guarded; do not restore their native crates or build paths without an explicit support decision.
- Keep `native/macos/*.swift`; no binaries are tracked. The installer compiles the helper for the host architecture on every install; never commit a built `bridge` or `prebuilt/` tree.

## Verification

Static checks must not run the helper installer, codesign, register an app, install into `/Applications` or `~/Applications`, or trigger Accessibility/TCC prompts.

```bash
cd packages/choco-pi-computer-use && ../../node_modules/.bin/tsrs --noEmit
cd <repo root> && pnpm test packages/choco-pi-computer-use/tests/load.test.ts "packages/choco-pi-computer-use/e2e/**/*.test.ts"
```

Run test files with `pnpm test <file>`, never `node --test <file>`: only the runner gives each file a temporary home and profile, and a direct run can write to the real one.

The `e2e/**/*.test.ts` files check the harness without a desktop, browser, or permission, and `pnpm test` runs them. A new one must do the same, or be gated behind an explicit variable. `e2e/run.ts` and `e2e/safety/run.ts` still need explicit desktop authorization.

To prove the build recipe without installing or signing anything, compile into a scratch directory:

```bash
cd packages/choco-pi-computer-use
node scripts/setup-helper.ts --build-only --out /tmp/choco-pi/<scratch>
```

For an explicitly authorized manual installation on macOS only:

```bash
cd packages/choco-pi-computer-use
node scripts/setup-helper.ts
```

That command changes machine state and is not part of routine verification.
