# Authentication

[한국어](../ko/authentication.md)

Sign in to a model provider from a Pi session with `/login`:

```text
/login openai
/login anthropic
/login synthetic
/login xai
/login google
/login google-ai-ultra
```

Pi stores credentials outside the repository. Do not copy credential files into Git.

Pi has built-in logins for Anthropic, OpenAI, xAI, and Google, including the [Google AI Ultra plan](#google-ai-ultra-plan). choco-pi adds a Synthetic provider and discovers Callstack Apex models from [`apex-provider.json`](../../profile/extensions/apex-provider.json). Its Google Antigravity provider is [disabled](#google-antigravity-disabled).

`/login openai` is Pi's "Sign in with ChatGPT" for the provider `openai` (api.openai.com). The legacy `openai-codex` provider, which uses the chatgpt.com backend, is still available if you opt in with `/login openai-codex`. With an `openai` sign-in:

- Fast mode is accepted but has no effect; it is never sent.
- Daybreak is unavailable.
- Server-side compaction is never attempted; local compaction runs instead.
- Native `web_run` search is unavailable; web search goes through `choco-pi-web-search`.
- `imagegen` and `view_image` resolve `openai` credentials, but neither has been verified against the live service.

Pi's built-in `xai` provider (Grok) signs in with `/login xai`, using a SuperGrok or X Premium subscription, or reads the `XAI_API_KEY` environment variable. Fast mode applies only to `xai/grok-4.7` on api.x.ai.

## Google AI Ultra plan

Pi 1.9 has a built-in sign-in for the Google AI Ultra plan, served by the `google-ai-ultra` provider. Run `/login google-ai-ultra`, or run `/login` and choose **Sign in with an account**, then **Google AI Ultra plan**. Continue in the browser with the Google account that has the plan, allow access, and pick a model with `/model`.

- Models: Gemini 4 Hydrogen, Gemini 4 Neon, Gemini 4 Carbon, and Gemini 3.5 Flash-Lite (`google-ai-ultra/gemini-4-hydrogen`, `google-ai-ultra/gemini-4-neon`, `google-ai-ultra/gemini-4-carbon`, and `google-ai-ultra/gemini-3.5-flash-lite`).
- The plan includes a monthly allowance for Gemini models in Pi, shared by all four models. When it is used up, Pi stops and shows Google's message, with the reset time when Google sends one.
- Google ends the sign-in after 7 days. Pi then asks you to run `/login` again.
- Requests on the plan follow Google's [Unpaid Services terms](https://ai.google.dev/gemini-api/terms#unpaid-services): Google may log and review prompts and responses.
- choco-pi's Gemini 4 model guidance applies to Hydrogen, Neon, and Carbon on both `google-ai-ultra` and `google`.

To use a Gemini API key instead, choose **Google** under API keys in `/login` (or run `/login google`), or set `GEMINI_API_KEY`. Those requests go through Pi's built-in `google` provider and are billed to the key.

## Google Antigravity (disabled)

choco-pi no longer loads its Google Antigravity provider. Google has not officially opened Antigravity to third-party harnesses, and using it through one puts the Google account at risk of suspension. The source stays in [`packages/choco-pi-provider-google-antigravity`](../../packages/choco-pi-provider-google-antigravity), inactive, until Google allows such harnesses.

Without it, `google` is again Pi's built-in Gemini API-key provider, the `google` web search family is [disabled](web-search.md#google-search-disabled), and `/usage` no longer shows a Google row. Reinstalling (`pnpm install:profile`, `choco-pi self setup`, or `choco-pi self update`) removes the package from `packages` in `settings.json` and prints `removed retired package:` with its path. Restart choco-pi afterwards.

If you signed in with Google Antigravity:

1. Run `/logout` and select **Google**. The old sign-in is still stored for the `google` provider and blocks Pi's Gemini API-key provider. Until you remove it, choco-pi shows this warning when a session starts:

   ```text
   Google Antigravity is disabled in choco-pi. Its leftover Google sign-in blocks the Gemini API provider: run /logout and select Google, then set GEMINI_API_KEY or run /login google with an API key.
   ```

2. Sign in with the [Google AI Ultra plan](#google-ai-ultra-plan), or set up a Gemini API key as described above.
3. If you set `<agent directory>/google-antigravity.json` or the `CHOCO_PI_ANTIGRAVITY_*` environment variables, delete them. choco-pi no longer reads them.
