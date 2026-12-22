# pi-synthetic

Pi extension providing models available through the Synthetic provider.

## Stack

- TypeScript (strict mode)
- pnpm and Node.js, both pinned by the root `mise.toml`
- oxlint for linting and oxfmt for formatting, using the choco-pi root configs
- Changesets for versioning
- Vitest for testing

## Scripts

```bash
pnpm typecheck    # Type check
pnpm lint         # Lint
pnpm format       # Format
pnpm fmt:check    # Check formatting
pnpm test         # Run the Vitest and node:test files offline, in temporary profiles; SYNTHETIC_LIVE=1 adds the live API checks
pnpm changeset    # Create changeset for versioning
```

## Structure

```
extensions/
  provider/
    index.ts                    # Provider extension entry point; ingests quota headers
    models.ts                   # Static fallback model catalog + API/store builders
    models.test.ts              # Model config tests
    refresh-models.ts           # refreshModels impl: API fetch with 4h store cache, fallback to static
    refresh-models.test.ts      # Refresh tests
    context-overflow.ts         # Provider-specific overflow normalization
  web-search/
    index.ts                    # Web search extension entry point; entitlement gating
    index.test.ts               # Entitlement/activation tests
    tool.ts                     # Synthetic web search tool registration
    tool.test.ts                # Tool tests
  command-quotas/
    index.ts                    # Quotas command extension entry point
    command.ts                  # `synthetic:quotas` command for usage display
    components/
      quotas-display.ts         # TUI component for quotas display (all states)
  quota-warnings/
    index.ts                    # Quota warning notifications (event-driven)
  sub-bar-integration/
    index.ts                    # pi-sub-core usage bar (event-driven)
  usage-status/
    index.ts                    # Footer status bar showing live quota usage
src/
  client/
    index.ts                    # Barrel re-exporting the public client surface
    index.test.ts              # Client + resolveSyntheticClientOptions tests
    count-tokens.ts             # countSyntheticTokens: Anthropic-compatible /messages/count_tokens
    count-tokens.test.ts        # count_tokens client tests (stubbed fetch)
    synthetic-client.ts         # SyntheticClient: quotas, web search, model-list calls
    utility-api.ts              # Utility API base URL resolution, proxy + auth detection
    utils.ts                    # Fetch timeout, auth headers, error parsing
    types.ts                    # Synthetic API model, quotas, search, client option types
  services/
    quota-history.ts            # Feature-gated bounded JSONL history for warning projections
    quota-history.test.ts       # Tests
    quota-store.ts              # In-memory quota store (header throttling, deduped refresh)
    quota-store.test.ts         # Tests
    quota-warnings.ts           # Pi-agnostic transition-based warning evaluator
    quota-warnings.test.ts      # Tests
  config.ts                     # Settings schema, defaults, resolved config, config events
  config-state.ts               # Process-wide resolved config slot shared by the extensions
  settings-store.ts             # settings.json -> chocoPi.synthetic loader/writer, legacy migration, project-file notice
  preferences-section.ts        # Synthetic section in the /preferences Model → Providers submenu
  types/
    quotas.ts                   # Quotas API types, event constants, parseQuotaHeader
    quotas.test.ts              # Tests
  utils/
    quotas.ts                   # Quota formatting helpers
    quotas.test.ts              # Tests
    quotas-severity.ts          # Quota severity calculations
    quotas-severity.test.ts     # Tests
    quotas-projection.ts        # Refill-aware 5-hour and weekly quota projections
    quotas-projection.test.ts  # Tests
```

## Conventions

- Settings live only in the agent directory's `settings.json` under `chocoPi.synthetic`, read and written through `@choco-pi/shared/agent-settings`; users change them in `/preferences` → **Model** → **Providers** → **Synthetic** (shortcut `/preferences providers`; there is no separate settings command). The provider publishes the section through `globalThis[Symbol.for("choco-pi.synthetic-preferences-provider")]`. The legacy `<agentDir>/extensions/synthetic.json` is migrated once; a project `.pi/extensions/synthetic.json` is never read and only triggers a one-time notice
- Tests that load an extension or call `ensureSyntheticConfig` must point `PI_CODING_AGENT_DIR` at a temp directory (or publish a config first): loading migrates and writes the real agent directory's `settings.json`
- Credentials come from Pi's provider auth resolution: `~/.pi/agent/auth.json` (recommended), `SYNTHETIC_API_KEY` environment variable, or the `apiKey: "$SYNTHETIC_API_KEY"` configured on the provider
- Provider uses OpenAI-compatible API at `https://api.synthetic.new/openai/v1`
- Non-provider Synthetic endpoints (`/v2/quotas`, `/v2/search`, `/openai/v1/models`) go through `src/client/synthetic-client.ts`
- Token counting (`/anthropic/v1/messages/count_tokens`) goes through `countSyntheticTokens` in `src/client/count-tokens.ts`; it maps an OpenAI (`/openai/v1`), Anthropic (`/anthropic/v1`), or root/proxy base URL to `<root>/anthropic/v1` on the same origin and returns a typed result instead of throwing on provider/network failures
- Models are fetched dynamically from `https://api.synthetic.new/openai/v1/models` via `ProviderConfig.refreshModels` (Pi 0.80.8+) and cached in `context.store` with a 4-hour TTL; see `extensions/provider/refresh-models.ts`
- The hardcoded catalog in `extensions/provider/models.ts` is kept as an offline fallback and as the override source for model-specific compatibility settings (`thinkingLevelMap`, `compat`) that the API does not expose
- All user-facing model selection still uses the Pi provider name `synthetic`
- The quotas command is always registered. `synthetic_web_search` remains always registered in standalone compatibility mode, but is deliberately not registered when the canonical unified-search marker is already present; canonical mode registers only the session-scoped `synthetic.search` backend.
- Error messages guide users to add credentials to `~/.pi/agent/auth.json`, set `SYNTHETIC_API_KEY`, or configure an unauthenticated utility API proxy when relevant
- Quota data flows event-driven: provider ingests `x-synthetic-quotas` header from `after_provider_response` into `QuotaStore`, which broadcasts via `synthetic:quotas:updated`; consumers (usage-status, quota-warnings, sub-bar-integration) listen and request refreshes via `synthetic:quotas:request` — no polling
- Persistent quota history is owned by the quota-warnings extension. It initializes and writes only while `quotaWarnings` is enabled; users who leave warnings disabled get no history directory or files
- There is no `provider` field on the Pi model config and no per-model upstream-host concept. The `provider` field exists only on the raw Synthetic API response (`SyntheticApiModel.provider`) and is not stored on registered models

## Model Configuration

`SYNTHETIC_MODELS` in `extensions/provider/models.ts` is the static fallback catalog. It is also used to apply overrides (`thinkingLevelMap`, `compat`) to models discovered from the Synthetic API in `buildSyntheticProviderModelsFromApi` and `buildSyntheticProviderModelsFromStore`. Overrides are matched by `id` and merged on top of API-sourced fields.

### Model entry

```typescript
{
  id: "hf:vendor/model-name",
  name: "vendor/model-name",
  reasoning: true/false,
  input: ["text"] or ["text", "image"],
  cost: {
    input: 0.55,      // $ per million tokens
    output: 2.19,
    cacheRead: 0.55,  // store the 80%-off rate directly; API-sourced models get the discount applied in finalizeModel
    cacheWrite: 0
  },
  contextWindow: 202752,
  maxTokens: 65536,
  thinkingLevelMap?: { off?: "none" | null; minimal?: null; low?: null; medium?: "medium" | null; high?: null; xhigh?: null; max?: "max" | null; ... },
  compat?: {        // Optional provider-specific compatibility flags
    supportsDeveloperRole?: boolean,
    supportsReasoningEffort?: boolean,
    maxTokensField?: "max_completion_tokens" | "max_tokens",
    requiresToolResultName?: boolean,
    requiresMistralToolIds?: boolean
  }
}
```

Get pricing, input/output modalities, context length, and max output length from `https://api.synthetic.new/openai/v1/models`.
Get `maxTokens` from `https://models.dev/api.json` (synthetic provider) when the API omits it.

## Adding Models

### Adding a model

Append to `SYNTHETIC_MODELS` following the model entry shape above.

- Set `id` and `name` from the Synthetic API
- Set `reasoning` based on whether `supported_features` includes `"reasoning"`
- Set `input` from `input_modalities` (`"text"` / `"image"`)
- Convert per-token API prices to per-million rates for `cost`
- Set `contextWindow` from `context_length` and `maxTokens` from `max_output_length`
- Add `thinkingLevelMap` and `compat` overrides only when the API does not expose enough information for Pi to use the model correctly

The dynamic refresh will discover the new model automatically on the next refresh; the static entry is only needed for offline fallback and for the overrides above.

The `syn:large:text`, `syn:small:text`, `syn:large:vision`, and `syn:small:vision` IDs are Synthetic's permanent category model IDs (they route to the current best model per category). They are concrete catalog entries that carry their own `thinkingLevelMap` overrides, not aliases that resolve to another entry.

## Versioning

Uses changesets. Run `pnpm changeset` before committing user-facing changes.

`pnpm version` runs `changeset version`, which exits 1 when `.changeset/` holds no pending changesets (Changesets 3); an empty queue is not an error to suppress.

- `patch`: bug fixes, model updates
- `minor`: new models, features
- `major`: breaking changes

## Key Features

1. **Provider**: OpenAI-compatible chat completions with dynamic Synthetic model discovery via `ProviderConfig.refreshModels` and a hardcoded fallback catalog
2. **Web Search Tool**: Zero-data-retention web search via `synthetic_web_search`; subscription-gated at session start; can use the utility API proxy
3. **Quotas Command**: Interactive TUI for viewing API usage limits; can use the utility API proxy
4. **Usage Status**: Footer status bar showing live quota percentages, colored by severity (event-driven)
5. **Sub Integration**: Real-time usage tracking when used with pi-sub-core (event-driven)
6. **Quota Warnings**: Notifications when quota usage approaches or exceeds thresholds
