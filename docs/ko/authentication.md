# 인증

[English](../en/authentication.md)

Pi 세션에서 `/login`으로 모델 공급자에 로그인합니다.

```text
/login openai
/login anthropic
/login synthetic
/login xai
/login google
/login google-ai-ultra
```

Pi는 인증 정보를 저장소 밖에 보관합니다. 인증 정보가 담긴 파일을 Git에 복사하지 마세요.

Pi에는 Anthropic, OpenAI, xAI, Google 로그인이 내장되어 있으며, Google 로그인에는 [Google AI Ultra 요금제](#google-ai-ultra-요금제)도 포함됩니다. choco-pi는 여기에 Synthetic 공급자를 더하고, [`apex-provider.json`](../../profile/extensions/apex-provider.json) 설정에 따라 Callstack Apex 모델을 찾습니다. choco-pi의 Google Antigravity 공급자는 [비활성화되었습니다](#google-antigravity-비활성화됨).

`/login openai`는 Pi의 "Sign in with ChatGPT" 로그인으로, `openai` 공급자(api.openai.com)에 연결됩니다. 예전 `openai-codex` 공급자(chatgpt.com 백엔드)도 원하면 `/login openai-codex`로 로그인해 계속 쓸 수 있습니다. `openai`로 로그인하면 다음 기능이 제한됩니다.

- Fast 모드를 켜도 오류는 나지 않지만 아무 효과가 없으며, 요청에도 포함되지 않습니다.
- Daybreak은 쓸 수 없습니다.
- 서버 측 compaction은 시도하지 않고, 대신 로컬 compaction을 실행합니다.
- 네이티브 `web_run` 검색은 쓸 수 없으므로 웹 검색은 `choco-pi-web-search`를 거칩니다.
- `imagegen`과 `view_image`는 `openai` 인증 정보를 찾아 쓰지만, 둘 다 실제 서비스에서는 아직 검증하지 않았습니다.

Pi에 내장된 `xai` 공급자(Grok)는 `/login xai`로 SuperGrok 또는 X Premium 구독 계정에 로그인하거나, `XAI_API_KEY` 환경 변수에서 키를 읽습니다. Fast 모드는 api.x.ai의 `xai/grok-4.7`에만 적용됩니다.

## Google AI Ultra 요금제

Pi 1.9에는 Google AI Ultra 요금제 로그인이 내장되어 있으며, 이 요금제는 `google-ai-ultra` 공급자로 씁니다. `/login google-ai-ultra`를 실행하거나, `/login`에서 **Sign in with an account**와 **Google AI Ultra plan**을 차례로 고르세요. 브라우저에서 이 요금제를 쓰는 Google 계정으로 진행해 접근을 허용한 뒤, `/model`로 모델을 고르면 됩니다.

- 모델: Gemini 4 Hydrogen, Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.5 Flash-Lite(`google-ai-ultra/gemini-4-hydrogen`, `google-ai-ultra/gemini-4-neon`, `google-ai-ultra/gemini-4-carbon`, `google-ai-ultra/gemini-3.5-flash-lite`).
- 요금제에는 Pi에서 쓰는 Gemini 모델의 월간 사용량이 포함되며, 네 모델이 이 사용량을 함께 씁니다. 다 쓰면 Pi가 멈추고 Google의 메시지를 보여 주며, Google이 초기화 시각을 보내면 그 시각도 함께 표시합니다.
- Google은 로그인 후 7일이 지나면 로그인을 끝냅니다. 그러면 Pi가 `/login`을 다시 실행하라고 안내합니다.
- 이 요금제로 보내는 요청에는 Google의 [무료 서비스 약관(Unpaid Services)](https://ai.google.dev/gemini-api/terms#unpaid-services)이 적용됩니다. Google이 프롬프트와 응답을 기록하고 검토할 수 있습니다.
- choco-pi의 Gemini 4 모델 지침은 `google-ai-ultra`와 `google` 양쪽의 Hydrogen, Neon, Carbon에 적용됩니다.

Gemini API 키를 쓰려면 `/login`의 API 키 목록에서 **Google**을 고르거나(`/login google`), `GEMINI_API_KEY`를 설정하세요. 이 요청은 Pi에 내장된 `google` 공급자를 거치며, 요금은 그 키로 청구됩니다.

## Google Antigravity (비활성화됨)

choco-pi는 더 이상 Google Antigravity 공급자를 불러오지 않습니다. Google은 Antigravity를 서드파티 하니스에 공식적으로 열지 않았고, 서드파티 하니스로 쓰면 Google 계정이 정지될 위험이 있습니다. 소스는 Google이 이런 하니스를 허용할 때까지 [`packages/choco-pi-provider-google-antigravity`](../../packages/choco-pi-provider-google-antigravity)에 비활성 상태로 남겨 둡니다.

이 공급자가 빠지면서 `google`은 다시 Pi에 내장된 Gemini API 키용 공급자가 되었습니다. 웹 검색의 `google` 계열도 [비활성화되었고](web-search.md#google-검색-비활성화됨), `/usage`에는 Google 행이 더 이상 나타나지 않습니다. 다시 설치하는 명령(`pnpm install:profile`, `choco-pi self setup`, `choco-pi self update`)은 `settings.json`의 `packages`에서 이 패키지를 지우고 그 경로를 `removed retired package:`로 출력합니다. 이후 choco-pi를 다시 시작하세요.

Google Antigravity로 로그인했다면 다음과 같이 정리하세요.

1. `/logout`을 실행하고 **Google**을 고르세요. 이전 로그인은 `google` 공급자에 그대로 저장되어 있어 Pi의 Gemini API 키용 공급자를 막습니다. 이 로그인을 지울 때까지 choco-pi는 세션을 시작할 때 다음 경고를 보여 줍니다.

   ```text
   Google Antigravity is disabled in choco-pi. Its leftover Google sign-in blocks the Gemini API provider: run /logout and select Google, then set GEMINI_API_KEY or run /login google with an API key.
   ```

2. [Google AI Ultra 요금제](#google-ai-ultra-요금제)로 로그인하거나, 위 설명대로 Gemini API 키를 설정하세요.
3. `<에이전트 디렉터리>/google-antigravity.json`이나 `CHOCO_PI_ANTIGRAVITY_*` 환경 변수를 설정해 두었다면 지우세요. choco-pi는 더 이상 이 값을 읽지 않습니다.
