# choco-pi-subagents — working rules

Independent hard fork of `@tintinweb/pi-subagents@0.17.1` maintained in choco-pi (see `VENDORED.md` for origin and license provenance). Read `ARCHITECTURE.md` before adding a feature.

## Hard constraints

- **Erasable syntax only.** No `enum`, `namespace`, decorators, or constructor
  parameter properties. Node's strip-only TypeScript mode must be able to load
  every file; `tests/subagent-config.test.ts` imports `src/` directly.
- **Relative imports carry an explicit `.ts` extension.** Not `.js`, not
  extensionless. Node resolves neither of those to a TypeScript file.
- **Do not rename `Symbol.for("pi-subagents:manager")` or any `subagents:*`
  event name.** They are a cross-extension interface matched by literal string;
  renaming them fails silently at runtime, not at compile time.
- **No build step.** Pi loads `src/index.ts` through jiti. Do not add a `dist/`.
- **Runtime dependencies are exactly pinned** in `package.json` and installed
  into `node_modules/` from the root `pnpm-lock.yaml`, except for the
  host-provided `typebox` alias (used only by `src/schema-bridge.ts`) declared
  as an optional peer; validation uses `@earendil-works/pi-schema`. Adding
  another dependency means declaring its exact version here and updating the
  root lockfile; do not rely on other repository-root modules.

## Before finishing a change

```bash
cd packages/choco-pi-subagents && ../../node_modules/.bin/tsrs --noEmit
cd <repo root> && pnpm test tests/subagent-config.test.ts
```

Run test files with `pnpm test <file>`, never `node --test <file>`: only the runner gives each file a temporary home and profile, and a direct run can write to the real one.

Any change to `src/index.ts`, `src/agent-manager.ts` or `src/agent-runner.ts`
also needs a real pi session to be trusted: their behavior only exists against a
live extension host, and neither check above starts one.
