![banner](https://assets.aliou.me/github/aliou/pi-synthetic/banner.png)

# Pi Synthetic Extension

A Pi extension that adds [Synthetic](https://gnldxt.link/ref-syn) as a model provider, giving you access to open-source models through Synthetic's OpenAI-compatible API.

## Installation

### Get API Key

Sign up [here](https://gnldxt.link/ref-syn) to get an API key (referral link).

### Configure Credentials

The extension uses Pi's credential storage. Add your API key to `~/.pi/agent/auth.json` (recommended):

```json
{
  "synthetic": { "type": "api_key", "key": "your-api-key-here" }
}
```

Or set environment variable:

```bash
export SYNTHETIC_API_KEY="your-api-key-here"
```

Credentials are resolved in this order:

1. CLI `--api-key` flag
2. `auth.json` entry for `synthetic`
3. Environment variable `SYNTHETIC_API_KEY`

### Install Extension

In choco-pi, the profile installer lists this package by absolute path (`<checkout>/packages/choco-pi-provider-synthetic`) in the agent directory's `settings.json`; either installation method in the root README adds it. Do not also install the upstream `npm:@aliou/pi-synthetic` package.

## Usage

Once installed, select `synthetic` as your provider and choose from available models:

```
/model synthetic hf:moonshotai/Kimi-K3.1-Pro
```

### Models

Models are discovered dynamically from Synthetic's models API and cached for four hours. The hardcoded catalog in `extensions/provider/models.ts` is an offline fallback and the override source for model-specific compatibility settings (`thinkingLevelMap`, `compat`) that the API does not expose. When the API returns a model whose `id` matches a static entry, the static entry's `thinkingLevelMap` and `compat` are merged on top of the API-sourced fields.

Synthetic publishes permanent category model IDs — `syn:large:text`, `syn:small:text`, `syn:large:vision`, `syn:small:vision` — that route to the current best model for each category. These IDs are stable across model rotations, so using one means no reconfiguration when Synthetic swaps the underlying model. They appear in the catalog like any other model and carry their own `thinkingLevelMap` overrides in the static catalog.

Synthetic also exposes `infinite:small:vision` for background tasks that do not count against subscription rate limits.

### Fast Mode

With `/fast on`, choco-pi prefixes Synthetic chat-completion request models with `fast:` (e.g., `fast:syn:large:text`, `fast:hf:moonshotai/Kimi-K3.1-Pro`) when talking to `api.synthetic.new`. Fast mode runs up to 2× faster and consumes 2× rate limit on eligible Synthetic subscriptions. Fast mode is mutually exclusive with `infinite:` models, so `/fast` stays inactive on `infinite:small:vision`.

All user-facing model selection uses the Pi provider name `synthetic`.

### Web Search Tool

In standalone compatibility mode, the extension registers `synthetic_web_search` — a zero-data-retention web search tool. At session start, it checks the Synthetic quotas API in the background even when another provider is selected. The tool is available only after that check confirms a Synthetic subscription; it remains hidden for pay-as-you-go accounts, missing credentials, and quota API failures.

When the unified `web_search` core is loaded first, the extension instead registers the `synthetic.search` backend and does not register `synthetic_web_search`. Backend discovery performs no quota request. Synthetic credentials are resolved independently of the conversation model only when the router evaluates or executes Synthetic, and the subscription check uses the same credential-bound client as the selected `/v2/search` call. PAYG is never auto-enabled. Unified responses contain result snippets only—no fabricated answer—and enforce the legacy 20KB shared/4KB per-result excerpt limits. `numResults` is enforced locally with an explicit truncation warning.

### Prompt Cache

Synthetic caches prompt prefixes when the same user, model, and prefix hit the same inference node. Pi sees cache hits through the OpenAI-compatible `prompt_tokens_details.cached_tokens` field on streaming responses, which it maps to `usage.cacheRead`.

This extension prices cache reads at **80% off** the API list rate (i.e., `cacheRead = input × 0.2`). This discount applies to both subscriptions and PAYG as of Synthetic v0.11.x (2026-07-22).

**How the cache behaves as of 2026-07-25** (based on Synthetic staff updates):

- **No explicit TTL.** Cache liveness is LRU-driven per node, not a fixed time window.
- **Tiered storage.** L0 is GPU KV cache, L1 is CPU, and L2 is disk; hierarchical offload increases hit rates under load.
- **Node affinity.** Synthetic routes identical user/model/prefix combinations to the same node when possible, so concurrent agents usually share the cache.
- **No cross-request wipe.** Other requests do not automatically invalidate your cache.
- **Load and restarts matter.** Under heavy load a request may land on a fresh machine with no cache; a node restart wipes the cache.
- **Engine differences.** Kimi uses vLLM, which aligns caches to boundary sizes and may miss on small requests. GLM-5/5.1 uses SGLang, which is more aggressive about cache hits.
- **Typical hit rates.** Users and staff report 80%+ cache hit rates on long-context work; reported internal figures for GLM 5.1 and Kimi K2.6 were ~82% as of 2026-06-02.

Cross-session reuse is not guaranteed; reuse within a single session or a short concurrent span is the reliable case.

### Reasoning Levels

Synthetic exposes model-specific reasoning efforts. The extension builds the
live model map from each API entry's `reasoning_parameters.efforts` and hides
levels that the API does not advertise. Its offline catalog currently maps:

- `syn:large:text`, `infinite:small:vision`, and `hf:deepseek-ai/DeepSeek-V4.1-Flash-1017`: off, low, high,
  xhigh, and max.
- `syn:small:text`, `hf:openai/gpt-oss-120b`, and `hf:zai-org/GLM-4.7-Flash`: off, low, medium, and high.
- `syn:large:vision` and `hf:moonshotai/Kimi-K3.1-Pro`: low, high, and max. These
  models do not advertise an off effort.
- `hf:zai-org/GLM-5.3-Flash` and `hf:zai-org/GLM-5.3`: high and max. Their
  advertised low effort is hidden because probes returned empty content or
  failed to complete.
- `syn:small:vision`, `hf:thinkingmachines/Inkling-2-Mini`, and `hf:Qwen/Qwen3.8-27B`: low, medium, and xhigh. These
  models do not advertise an off effort.

Pi's `off` level sends Synthetic's `none` effort only when the API advertises
it. `minimal` is hidden for every model in the current offline catalog.

### Quotas Command

Check your API usage:

```
/synthetic:quotas
```

### Utility API Proxy

Web search and quotas can use a proxy instead of `https://api.synthetic.new`. Set **Utility API proxy URL** in `/preferences` → **Model** → **Providers** → **Synthetic** (`/preferences providers` opens the Providers submenu directly); leave it empty to call Synthetic directly. The proxy is only used for `/v2/search` and `/v2/quotas`; model provider calls still use Synthetic's OpenAI-compatible endpoint directly.

If the proxy requires auth, pi-synthetic still requires a Synthetic API key and sends `Authorization: Bearer ...`. If the proxy does not require auth, disable **Proxy requires auth** and these utility calls skip API key checks and omit `Authorization`. That setting only applies while a proxy URL is set.

### Settings

Open `/preferences` → **Model** → **Providers** (or run `/preferences providers`) and select **Synthetic**. The section holds the feature toggles (web search, quotas command, usage widget, quota warnings, pi-sub-bar integration) and the utility API proxy settings. A toggle whose extension Pi has not loaded shows `unavailable` and cannot be changed.

Settings are global only. They are stored in the agent directory's `settings.json` under `chocoPi.synthetic`; omitted keys use these defaults:

```json
{
  "chocoPi": {
    "synthetic": {
      "webSearch": true,
      "quotasCommand": true,
      "usageStatus": false,
      "quotaWarnings": false,
      "subBarIntegration": true,
      "proxyUrl": "",
      "proxyRequiresAuth": true
    }
  }
}
```

On first start, a legacy `<agentDir>/extensions/synthetic.json` is moved into `chocoPi.synthetic` and renamed to `synthetic.json.migrated`. An existing `chocoPi.synthetic` is never overwritten. A project `.pi/extensions/synthetic.json` is no longer read; Pi shows a one-time notice when it finds one.

### Usage Status

When a Synthetic model is active, the footer status bar shows live quota usage (e.g. `week:82% (↺in 3d) 5h:95%`). Colors follow the same severity assessment as quota warnings: green by default, yellow/red only when projected usage is at risk. The status auto-refreshes every 60 seconds and after each turn.

### Quota Warnings

The extension automatically notifies you when you approach or exceed your Synthetic API quotas. Notifications fire on severity transitions and escalations, not as repeated reminders for the same level. Recovered quotas can notify again if they later become risky.

When quota warnings are enabled, the extension keeps bounded local history to account for rolling refills and avoid extrapolating short usage bursts across weekly quotas. Weekly projections estimate recent credit burn from daily trends across capacity tiers without treating capacity changes as usage, then apply the current tier's refill rate. Warning messages state the projection horizon. History is retained for 14 days, capped at 5 MiB, and stored under `$XDG_STATE_HOME/pi-synthetic/quota-history` or Pi's agent state directory. No history directory is created while quota warnings are disabled.

For weekly credits and rolling five-hour requests, projections warn at 80%, become high at 90%, and critical when exhaustion is projected within the 24-hour or one-hour horizon respectively. Warnings also show the estimated time to 100% when usage is draining faster than it refills. Without enough history, these windows fall back to the same thresholds using current usage.

## Disabling Features

Each feature (provider, web search, quotas command, sub bar integration, usage status, quota warnings) is a separate Pi extension. Disable individual features either through the `pi config` TUI or by editing `~/.pi/agent/settings.json`.

Run `pi config` to open the resource selector and unselect the extension you want to disable. Press Tab to switch between global and project-local scope.

To disable features directly in `~/.pi/agent/settings.json`, list the extensions you want with `+` (enable) and `-` (disable) prefixes on paths relative to the package root. For example, to disable sub-bar-integration and usage-status while keeping the rest active:

```json
{
  "packages": [
    {
      "source": "/path/to/choco-pi/packages/choco-pi-provider-synthetic",
      "extensions": [
        "-extensions/sub-bar-integration/index.ts",
        "+extensions/command-quotas/index.ts",
        "-extensions/usage-status/index.ts",
        "+extensions/quota-warnings/index.ts",
        "+extensions/web-search/index.ts",
        "+extensions/provider/index.ts"
      ]
    }
  ]
}
```

The extension paths map to the files under `extensions/` in this package: `provider`, `web-search`, `command-quotas`, `sub-bar-integration`, `usage-status`, and `quota-warnings`.

The utility API proxy is not a loadable extension feature. It is a regular setting in `/preferences` → **Model** → **Providers** → **Synthetic**.

## Adding or Updating Models

Models are hardcoded in `extensions/provider/models.ts` as concrete entries.

### Adding a model

1. Edit `extensions/provider/models.ts`
2. Append a concrete model following the `SyntheticModelConfig` interface
3. Set `id` and `name` from the Synthetic API
4. Add `thinkingLevelMap` and `compat` overrides only when the API does not expose enough information for Pi to use the model correctly
5. Run `pnpm run typecheck` to verify

The dynamic refresh discovers new models from the API automatically on the next refresh; the static entry is only needed for offline fallback and for the overrides above.

See `AGENTS.md` for the full model entry shape and the update workflow.

## Development

This package is a member of the repository's pnpm workspace: `pnpm install --frozen-lockfile` at the repository root installs its dependencies from the root `pnpm-lock.yaml`. Run the package scripts from this directory:

```bash
# Type check
pnpm run typecheck

# Lint
pnpm run lint

# Format
pnpm run format

# Test
pnpm run test
```

## Requirements

- Pi `1.0.4`, the version this package's Pi SDK peer dependencies pin
- Synthetic API key (configured in `~/.pi/agent/auth.json` or via `SYNTHETIC_API_KEY`) for model provider calls and authenticated utility API calls

## Links

- [Synthetic](https://gnldxt.link/ref-syn)
- [Synthetic Models](https://gnldxt.link/ref-syn)
- [Synthetic API Docs](https://dev.synthetic.new/docs/api/overview)
- [Pi Documentation](https://buildwithpi.ai/)
