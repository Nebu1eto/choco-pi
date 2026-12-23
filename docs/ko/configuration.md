# 설정과 사용자화

[English](../en/configuration.md)

이 페이지는 choco-pi를 설정하는 파일을 정리하고, 완성된 전역 `settings.json` 예시와 함께 choco-pi 확장 설정, advisor, 훅과 프로젝트 신뢰, 자동 코드 검사, Pi 내장 확장, MCP 서버 설정을 설명합니다. 독립 실행형 설치에서는 `~/.pi/agent` 아래의 경로가 모두 `~/.choco-pi/agent` 아래에 있습니다([자세히](installation.md#pi와의-분리)).

| 파일 또는 디렉터리                                                                                                                                | 용도                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 전역 `~/.pi/agent/settings.json`(체크아웃에는 `.pi/settings.json` 없음)                                                                           | 불러올 패키지, 테마, TUI 모드, 모델별 thinking 수준, compaction, `chocoPi` 아래의 [choco-pi 확장 설정](#choco-pi-확장-설정) |
| [`profile/SYSTEM.md`](../../profile/SYSTEM.md)                                                                                                    | 프로필 전체에 적용되는 에이전트 동작 규칙과 권한 규칙                                                                       |
| [`profile/model-guidance.md`](../../profile/model-guidance.md)                                                                                    | 모델 라우팅과 모델별 정책                                                                                                   |
| [`profile/writing-policy.md`](../../profile/writing-policy.md)와 [`profile/review-policy.md`](../../profile/review-policy.md)                     | 응답 문장 규칙과 리뷰 정책                                                                                                  |
| [`AGENTS.md`](../../AGENTS.md)와 [패키지 예시](../../packages/choco-pi-subagents/AGENTS.md)                                                       | 루트와 경로별 저장소 규칙                                                                                                   |
| [`profile/agents`](../../profile/agents), [`profile/skills`](../../profile/skills), [`profile/prompts`](../../profile/prompts)                    | 에이전트 역할, 작업 절차 스킬, 슬래시 명령 프롬프트                                                                         |
| [`profile/subagents.json`](../../profile/subagents.json)                                                                                          | 서브 에이전트 동시 실행 수, 중첩 깊이, fleet 화면, worktree 격리의 기본값. 직접 정한 값은 `chocoPi.subagents`에 둠          |
| [`profile/choco-pi-codex.json`](../../profile/choco-pi-codex.json)                                                                                | Code Mode, Codex 도구, notebook, compaction 설정의 기본값. `chocoPi.codex`의 초깃값으로 씀                                  |
| [`profile/zentui.json`](../../profile/zentui.json)                                                                                                | TUI 색상, 구성 요소, 아이콘의 기본값. `chocoPi.ui`의 초깃값으로 씀                                                          |
| [`profile/models.json`](../../profile/models.json)과 [`profile/keybindings.json`](../../profile/keybindings.json)                                 | 공급자 모델 재정의와 키 바인딩                                                                                              |
| [`apex-provider.json`](../../profile/extensions/apex-provider.json)                                                                               | Callstack Apex 공급자 탐색 기본값                                                                                           |
| [`review.json`](../../profile/extensions/review.json)                                                                                             | 로컬 리뷰 인터페이스 설정                                                                                                   |
| [`profile/mcp.example.json`](../../profile/mcp.example.json)을 바탕으로 만든 `~/.pi/agent/mcp.json`(독립 실행형은 `~/.choco-pi/agent/mcp.json`)   | Git으로 추적하지 않는 Pi 내장 형식의 MCP 서버 설정                                                                          |
| 패키지별 [`AGENTS.md`](../../packages/choco-pi-agent-browser/AGENTS.md)와 [`VENDORED.md`](../../packages/choco-pi-agent-browser/VENDORED.md) 파일 | 패키지 정책과 업스트림 대비 변경 기록                                                                                       |

`npm run install:profile`(독립 실행형 명령은 `choco-pi self setup`)은 정책 파일, `subagents.json`, `models.json`, `keybindings.json`, 에이전트 정의, 확장 JSON 파일 2개(`extensions/apex-provider.json`, `extensions/review.json`)를 `~/.pi/agent`에 연결합니다. 연결된 `subagents.json`에는 서브 에이전트 기본값이 들어 있고, `chocoPi.subagents`가 이 값을 덮어씁니다. `chocoPi.codex`나 `chocoPi.ui`가 없으면 설치 프로그램이 `choco-pi-codex.json`이나 `zentui.json`으로 그 섹션을 채우고, 예전 설치가 만든 링크를 지웁니다. 직접 둔 `choco-pi-codex.json`이나 `choco-pi-ui.json`이 아직 있으면 그 파일은 확장이 옮기도록 그대로 둡니다. 기존 `~/.pi/agent/extensions/background-compaction.json`이 있으면 `chocoPi.backgroundCompaction`으로 옮깁니다. 이때 백엔드 스위치는 OpenAI·Anthropic compaction 모드를 기준으로 다시 계산하고, `enabled`를 비롯한 다른 키는 그대로 둡니다. 파일이 없으면 섹션을 새로 만들지 않습니다.

Pi 1.0.3부터 `Home`/`End`는 편집기 커서를 옮깁니다. 대화 기록의 맨 위나 맨 아래로 가려면 `Ctrl+Home`/`Ctrl+End`를 쓰세요.

## 전역 설정 예시

`npm run install:profile`은 `~/.pi/agent/settings.json`을 다시 쓰되, 자신이 관리하지 않는 키는 그대로 둡니다. `choco-pi self setup`은 같은 설치 프로그램으로 `~/.choco-pi/agent/settings.json`을 다시 씁니다. 체크아웃에는 `.pi/settings.json`이 없으므로 프로필 정책은 이 전역 파일에서 가져옵니다. 체크아웃의 `packages` 아래를 가리키는 `packages` 항목과 `extensions`의 내장 확장 정책이 그 정책입니다.

이 파일에 번들 패키지가 하나도 없으면 설치 프로그램은 `scripts/install-profile.ts`에 정의된 프로필 기본값에서 시작합니다. 이 기본값에는 모델별 thinking 수준(`modelThinkingLevels`)이 들어 있고, Pi에 프로필을 설치할 때는 관리자가 쓰는 모델 범위(`enabledModels`)도 들어갑니다. 독립 실행형 `choco-pi self setup`은 `enabledModels` 범위를 기록하지 않습니다([이유](installation.md#첫-실행-설정)). 처음 설치할 때도 이미 설정해 둔 `enabledModels`는 유지하며, 기본 thinking 수준은 사용자 항목이 우선하도록 합칩니다. 설치 프로그램은 실행할 때마다 다음과 같이 처리합니다.

- `packages`, `skills`, `prompts`를 체크아웃 절대 경로로 기록하고, `extensions`에는 [내장 확장 정책](#내장-확장)도 넣습니다. 사용자가 추가한 항목은 choco-pi 항목 뒤에 남지만, 번들 패키지로 대체된 패키지는 제거됩니다. `{ "source": "/path/to/package", "skills": [] }`처럼 객체로 쓴 항목은 번들 패키지라도 필터를 그대로 유지합니다.
- `theme`, `tuiMode`, `fullscreenExitOutput`, `fuzzyFileMentions`, `compaction`, `modelThinkingLevels`는 전역 파일에 설정된 값을 그대로 둡니다. 값을 바꾸려면 전역 파일을 고치거나 `/preferences`를 쓰세요.
- 그 밖의 키는 건드리지 않습니다. 직접 쓰거나 `/preferences`로 설정하세요.

체크아웃에 `.pi/settings.json`을 추가하면 그 파일이 우선합니다. 설치 프로그램과 `/check`는 전역 파일 대신 그 파일을 읽어, 그 파일의 `theme`, `tuiMode`, `fullscreenExitOutput`, `fuzzyFileMentions`, `compaction`으로 전역 값을 덮어쓰고, `modelThinkingLevels`는 전역 항목이 우선하도록 합칩니다.

완성된 전역 파일은 다음과 같습니다. `/path/to/choco-pi`는 실제 체크아웃 경로로 바꾸고, 독립 실행형 명령이라면 `~/.choco-pi/app`의 절대 경로로 바꾸세요. `defaultModel`, `modelThinkingLevels`, `enabledModels` 값은 관리자가 현재 쓰는 설정입니다. 비밀 값은 이 파일에 넣지 마세요.

```json
{
  "packages": [
    "/path/to/choco-pi/packages/choco-pi-web-search",
    "/path/to/choco-pi/packages/choco-pi-provider-synthetic",
    "/path/to/choco-pi/packages/choco-pi-ui",
    "/path/to/choco-pi/packages/choco-pi-shells",
    "/path/to/choco-pi/packages/choco-pi-hooks",
    "/path/to/choco-pi/packages/choco-pi-subagents",
    "/path/to/choco-pi/packages/choco-pi-advisor",
    "/path/to/choco-pi/packages/choco-pi-goal",
    "/path/to/choco-pi/packages/choco-pi-mcp",
    "/path/to/choco-pi/packages/choco-pi-lsp",
    "/path/to/choco-pi/packages/choco-pi-compaction",
    "/path/to/choco-pi/packages/choco-pi-codex",
    "/path/to/choco-pi/packages/choco-pi-code-mode",
    "/path/to/choco-pi/packages/choco-pi-agents-md",
    "/path/to/choco-pi/packages/choco-pi-agent-browser",
    "/path/to/choco-pi/packages/choco-pi-computer-use",
    "/path/to/choco-pi/packages/choco-pi-editor-context"
  ],
  "extensions": [
    "/path/to/choco-pi/profile/extensions",
    "-builtin:codemode",
    "-builtin:tool-search"
  ],
  "skills": ["/path/to/choco-pi/profile/skills"],
  "prompts": ["/path/to/choco-pi/profile/prompts"],

  "theme": "nord-dark",
  "tuiMode": "fullscreen",
  "fullscreenExitOutput": "resume-hint",
  "fuzzyFileMentions": true,
  "modelThinkingLevels": {
    "anthropic/claude-fable-5": "high",
    "anthropic/claude-opus-5": "medium",
    "anthropic/claude-opus-4-6": "high",
    "anthropic/claude-sonnet-5": "xhigh",
    "openai/gpt-6-astra": "low",
    "openai-codex/gpt-6-astra": "low",
    "openai/gpt-5.6-sol": "low",
    "openai-codex/gpt-5.6-sol": "low",
    "openai/gpt-daybreak-blue-latest": "high",
    "openai/gpt-5.6-terra": "high",
    "openai-codex/gpt-5.6-terra": "high",
    "openai/gpt-5.6-luna": "xhigh",
    "openai-codex/gpt-5.6-luna": "xhigh",
    "synthetic/hf:moonshotai/Kimi-K3": "high",
    "anthropic/claude-fable-5-1": "low",
    "anthropic/claude-opus-5-5": "medium",
    "anthropic/claude-sonnet-5-5": "medium",
    "anthropic/claude-haiku-5-5": "medium",
    "openai/gpt-6-sol": "low",
    "openai-codex/gpt-6-sol": "low",
    "openai/gpt-6.1-sol": "low",
    "openai-codex/gpt-6.1-sol": "low",
    "openai/gpt-6.1-terra": "high",
    "openai-codex/gpt-6.1-terra": "high",
    "openai/gpt-6-luna": "high",
    "openai-codex/gpt-6-luna": "high",
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash": "low",
    "synthetic/hf:zai-org/GLM-5.3": "high",
    "synthetic/hf:zai-org/GLM-5.3-Flash": "high",
    "anthropic/claude-mythos-5-1": "low",
    "anthropic/claude-fable-5-2": "high",
    "anthropic/claude-mythos-5-2": "high",
    "synthetic/hf:moonshotai/Kimi-K3.1-Pro": "high",
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214": "high"
  },
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  },

  "defaultProvider": "anthropic",
  "defaultModel": "claude-opus-5-5",
  "defaultThinkingLevel": "low",
  "enabledModels": [
    "anthropic/claude-mythos-5-2",
    "anthropic/claude-fable-5-2",
    "anthropic/claude-mythos-5-1",
    "anthropic/claude-fable-5-1",
    "anthropic/claude-opus-5-5",
    "anthropic/claude-opus-4-6",
    "anthropic/claude-sonnet-5-5",
    "anthropic/claude-haiku-5-5",
    "openai-codex/gpt-6-astra",
    "openai-codex/gpt-6.1-sol",
    "openai-codex/gpt-6.1-terra",
    "openai-codex/gpt-6-sol",
    "openai-codex/gpt-5.6-sol",
    "openai-codex/gpt-6-luna",
    "synthetic/hf:moonshotai/Kimi-K3.1-Pro",
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
    "synthetic/hf:zai-org/GLM-5.3",
    "synthetic/hf:zai-org/GLM-5.3-Flash",
    "xai/grok-4.6",
    "xai/grok-4.7"
  ],
  "cacheWarming": "streaming",
  "transport": "auto",
  "httpIdleTimeoutMs": 300000,
  "quietStartup": true,
  "markdown": { "mermaid": "streaming" },
  "terminal": { "showTerminalProgress": true, "imageWidthCells": 60 },

  "agentLanguage": "English",
  "agentStyle": "balanced",
  "agentPersona": "pessimistic",
  "agentOnUsageLimit": "none",
  "sessionAutoName": true,
  "sessionAutoNameModel": "openai/gpt-6-luna",

  "hooks": {
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "$HOME/bin/notify-done.sh", "timeout": 5 }]
      }
    ]
  }
}
```

| 키                                                                                                                                | 설정 주체                  | 설명                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages`, `extensions`, `skills`, `prompts`                                                                                     | 설치 프로그램              | 체크아웃의 절대 경로입니다. 체크아웃을 옮기면 설치 프로그램을 다시 실행하세요.                                                                                                                                                                                                                                                                                           |
| `theme`, `tuiMode`, `fullscreenExitOutput`, `fuzzyFileMentions`, `compaction`                                                     | 사용자                     | `compaction.reserveTokens`는 컨텍스트 창이 가득 차기 얼마나 전에 compaction을 시작할지 정하는 토큰 수이고(요약에는 모델의 출력 한도를 씀), `compaction.keepRecentTokens`는 요약하지 않고 남겨 둘 최근 토큰 수입니다. 컨텍스트 한도는 `/preferences`의 프리셋으로 정합니다.                                                                                               |
| `modelThinkingLevels`                                                                                                             | 사용자                     | 정확한 `provider/modelId`를 키로 씁니다. 체크아웃에 `.pi/settings.json`이 있으면, 그 파일은 사용자가 설정하지 않은 모델의 항목만 추가합니다.                                                                                                                                                                                                                             |
| `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `enabledModels`                                                        | 사용자                     | 시작할 때 쓸 모델과 thinking 수준입니다. `enabledModels`는 모델을 차례로 전환할 때 고를 수 있는 대상을 제한합니다.                                                                                                                                                                                                                                                       |
| `cacheWarming`, `transport`, `httpIdleTimeoutMs`, `quietStartup`, `markdown`, `terminal`                                          | 사용자                     | Pi 런타임 설정입니다. `cacheWarming`은 전역 파일에서만 읽으며, `off`, `streaming`, `idle`(기본값) 중 하나를 씁니다.                                                                                                                                                                                                                                                      |
| `agentLanguage`, `agentStyle`, `agentPersona`, `agentOnUsageLimit`, `sessionAutoName`, `sessionAutoNameModel`, `promptSuggestion` | 사용자 또는 `/preferences` | choco-pi는 이 키들을 전역 파일에서만 읽습니다. `agentStyle`에는 `balanced`(기본값), `concise`, `explanatory`, 또는 `~/.pi/agent/agent-styles/`에 둔 스타일 파일 이름을 씁니다. 기본값은 `agentPersona`가 `pessimistic`, `agentOnUsageLimit`이 `none`(`fallback`, `auto-resume`도 가능), `sessionAutoNameModel`이 `openai/gpt-6-luna`, `promptSuggestion`이 `true`입니다. |
| `hooks`                                                                                                                           | 사용자                     | Claude Code 훅 형식입니다. choco-pi-hooks는 `.claude`, `.agents` 설정 파일의 훅도 읽습니다. 자세한 내용은 이 패키지의 [README](../../packages/choco-pi-hooks/README.md)를 참고하세요. 프로젝트에 들어 있는 훅은 승인이 필요합니다([훅과 프로젝트 신뢰](#훅과-프로젝트-신뢰)).                                                                                            |

## choco-pi 확장 설정

choco-pi 확장은 설정을 전역 `settings.json`의 최상위 키 `chocoPi` 하나 아래에 확장별 객체로 둡니다. Pi는 자기 설정을 저장할 때 이 키를 건드리지 않고 그대로 유지합니다. 파일 옆에 있는 작은 `settings.json.choco-lock` 폴더는 여러 choco-pi 세션이 서로의 변경을 덮어쓰지 않게 하는 용도이므로 지우지 마세요.

| 키                             | 확장                  | 에이전트 디렉터리에 있던 예전 파일                                     |
| ------------------------------ | --------------------- | ---------------------------------------------------------------------- |
| `chocoPi.advisor`              | advisor               | `advisor.json`                                                         |
| `chocoPi.webSearch`            | 웹 검색               | `web-search.json`([다른 위치](web-search.md#공급자-선택과-우선순위))   |
| `chocoPi.synthetic`            | Synthetic 공급자      | `extensions/synthetic.json`                                            |
| `chocoPi.subagents`            | 서브 에이전트         | `subagents.json`(설치 프로그램이 만든 링크가 아니라 직접 둔 파일일 때) |
| `chocoPi.backgroundCompaction` | 백그라운드 compaction | `extensions/background-compaction.json`                                |
| `chocoPi.codex`                | Codex 어댑터          | `choco-pi-codex.json`                                                  |
| `chocoPi.ui`                   | TUI                   | `choco-pi-ui.json`, 그다음 `pi-choco-ui.json`, `zentui.json`           |

이 설정은 가능하면 직접 고치지 말고 `/preferences`에서 바꾸세요. 제공자별 설정은 `/preferences` → Model → Providers(또는 `/preferences providers`) 하위 메뉴 하나에 모여 있고, OpenAI Codex, Anthropic, xAI, Synthetic마다 섹션이 따로 있습니다. 섹션은 해당 제공자의 설정을 쓸 수 있을 때만 보입니다. Synthetic의 기능 스위치(웹 검색, 할당량 명령, 사용량 상태, 할당량 경고, sub bar 연동)와 utility API 프록시는 Synthetic 섹션에 있습니다. `/synthetic:settings` 명령은 없어졌습니다.

확장이 시작될 때 자기 섹션이 없으면 예전 파일을 한 번만 섹션으로 복사하고, 파일 이름을 `<이름>.migrated`(예: `advisor.json.migrated`)로 바꿉니다. 이미 있는 섹션은 절대 덮어쓰지 않으므로, 나중에 예전 파일이 다시 생겨도 읽지 않습니다. 예전 파일이 올바른 JSON이 아니거나 확장이 받아들이지 않는 내용이면 그 자리에 그대로 두고 경고를 표시합니다. 이때는 파일을 고치거나 지우세요.

이 설정은 전역 설정만 씁니다. 예전에 전역 설정을 덮어쓰던 프로젝트 파일(`.pi/advisor.json`, `.pi/subagents.json`, `.pi/extensions/synthetic.json`, `.pi/extensions/background-compaction.json`)은 더 이상 읽지 않으며 전역 파일로 옮기지도 않습니다. 프로젝트 `.pi/settings.json`에 있는 `chocoPi` 키도 무시합니다. 이런 프로젝트 파일이 있으면 대화형 세션에서 `<path> is no longer read. <Name> settings are global only: <agentDir>/settings.json → chocoPi.<section>.` 알림을 한 번만 보여 줍니다. 이미 보여 준 알림은 `chocoPi.legacyProjectNotices`에 기록합니다. 폴더 단위 Codex 설정 파일 `.pi/choco-pi-codex.json`은 예전처럼 계속 동작합니다.

## advisor 설정

advisor는 전역 설정의 `chocoPi.advisor`를 읽습니다.

```json
{
  "chocoPi": {
    "advisor": {
      "enabled": true,
      "model": "anthropic/claude-fable-5-2",
      "effort": "low",
      "maxUses": 3
    }
  }
}
```

`effort`에는 `off`부터 `max`까지의 값을 쓸 수 있고, `maxUses`는 1 이상이어야 합니다. `maxUses`는 사용자 메시지마다 advisor를 호출할 수 있는 횟수입니다. Code Mode 스크립트에서 호출한 것도 세며, 세션의 현재 분기에서 호출한 것만 셉니다. 이 섹션이 없으면 advisor는 꺼져 있습니다. 기본값과 제한은 [advisor README](../../packages/choco-pi-advisor/README.md)에 있습니다.

## 훅과 프로젝트 신뢰

훅은 사용자의 컴퓨터에서 명령을 실행합니다. 전역 설정 파일에 직접 등록한 훅은 승인이 필요 없습니다. 프로젝트의 `.claude`, `.agents`, `.pi` 폴더에 있는 `settings.json`이나 `settings.local.json`의 훅은 다음 중 하나에 해당할 때만 실행됩니다.

- 프로젝트 폴더나 그 상위 폴더를 신뢰한다는 결정을 저장했습니다.
- 이번 실행을 `choco-pi --approve`(Pi에 설치한 프로필은 `pi --approve`)로 시작했습니다.
- 전역 `settings.json`의 `defaultProjectTrust`가 `"always"`입니다.
- 이 프로세스에서 choco-pi가 물었을 때 훅을 허용했습니다.

터미널에서는 세션을 시작할 때 한 번 묻습니다. `.claude` 설정만 있는 저장소도 마찬가지입니다. Pi 자체의 신뢰 질문에 **Trust (this session only)**로 답하면 Pi가 그 답을 저장하지 않으므로, 훅에 대한 질문이 한 번 더 나옵니다. 출력(print), JSON, RPC 모드(Zed가 쓰는 모드)에서는 묻지 않고 프로젝트 훅을 건너뛰며, 건너뛴 파일을 알림으로 알려 줍니다.

`/hooks`는 훅 목록과 프로젝트 훅이 켜져 있는지를 보여 줍니다. `/hooks trust`와 `/hooks untrust`는 결정을 저장하고 실행 중인 세션에 바로 적용합니다. Pi는 프로젝트의 다른 `.pi` 리소스에도 같은 결정을 씁니다. `--no-approve`로 시작한 세션에서는 다시 시작할 때까지 프로젝트 훅이 꺼져 있습니다. 하위 폴더를 거부하면 그 폴더를 포함한 프로젝트를 신뢰하더라도 하위 폴더의 훅은 실행되지 않으며, 프로젝트의 Git worktree에서도 같습니다.

훅을 작성할 때는 다음 제한에 유의하세요.

- Esc를 누르면 실행 중인 턴의 훅과 그 훅이 시작한 프로세스가 취소됩니다. 비동기 훅(`async`, `asyncRewake`)은 취소되지 않습니다.
- 훅이 출력을 다른 곳으로 돌려 백그라운드로 띄운 프로세스는 훅이 정상적으로 끝난 뒤에도 계속 실행되며, choco-pi를 종료해도 남습니다.
- macOS와 Linux에서 명령 훅에는 터미널이 없으므로 `/dev/tty`를 쓸 수 없습니다.
- `sub/config.json`처럼 폴더가 들어간 `FileChanged` matcher는 프로젝트 폴더를 기준으로 합니다. Linux에서는 프로젝트 폴더 자체, 그 설정 폴더, 직접 지정한 경로만 감시하므로, 파일 이름만 쓰면 하위 폴더의 파일과는 일치하지 않습니다.

지원하는 이벤트와 정확한 신뢰 규칙은 [choco-pi-hooks README](../../packages/choco-pi-hooks/README.md)에 있습니다.

## 자동 코드 검사

choco-pi-lsp는 다음 검사와 관리 작업을 스스로 실행합니다. 파일을 바꾸거나 도구를 내려받는 작업도 있습니다.

| 시점                        | 하는 일                                                                                                                                                                                            | 끄는 방법                                                              |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 파일을 고칠 때마다          | 언어 서버, 린터, 구조 규칙으로 파일을 검사하고, 반드시 고쳐야 할 문제를 도구 결과에 덧붙입니다                                                                                                     | 언어 서버만 끄려면 `--no-lsp`, 모두 끄려면 `--no-lens`                 |
| 턴이 끝날 때                | 고친 파일과 관련된 테스트를 백그라운드로 실행하고 실패를 에이전트에게 알립니다                                                                                                                     | `--no-tests`                                                           |
| 에이전트가 작업을 마쳤을 때 | 고친 파일에 lint 자동 수정을 적용합니다. 새로 쓴 파일은 쓴 직후에 수정될 수도 있습니다                                                                                                             | `--no-autofix`                                                         |
| 에이전트가 작업을 마쳤을 때 | 고친 파일의 서식을 정리합니다                                                                                                                                                                      | `--no-autoformat`                                                      |
| 필요한 도구가 없을 때       | 린터, 포매터, 언어 서버를 내려받습니다                                                                                                                                                             | `CHOCO_PI_LSP_DISABLE_TOOL_INSTALL=1`                                  |
| 세션을 시작할 때            | 프로젝트의 단어 색인을 만듭니다. 전체 시작에서는 프로젝트 언어의 기본 도구를 설치하고 TODO 주석을 찾으며, JavaScript·TypeScript 프로젝트에서는 export, 호출 관계, 보안 문제(Opengrep)도 검사합니다 | `CHOCO_PI_LSP_STARTUP_MODE=minimal`, Opengrep만 끄려면 `--no-opengrep` |
| 전체 시작 30초 뒤           | 일주일 동안 확인하지 않은 설치 도구를 최대 하나 업데이트합니다                                                                                                                                     | `CHOCO_PI_LSP_DISABLE_TOOL_REFRESH=1`                                  |
| 세션을 시작할 때            | 실행 중인 인스턴스를 기록하고, 비정상 종료된 인스턴스가 남긴 언어 서버를 종료합니다                                                                                                                | `CHOCO_PI_LSP_INSTANCE_REGISTRY=0`                                     |
| 에이전트가 작업하는 동안    | 모델의 컨텍스트에 안내와 검사 결과를 추가합니다                                                                                                                                                    | `--no-lens-context`                                                    |

`--no-lens`를 쓰거나 아래 설정 파일에서 `lens.enabled`를 `false`로 지정하면 세션 시작 검사, 도구 설치, 업데이트를 포함해 이 표의 작업이 하나도 시작되지 않습니다. `/lens-toggle`은 세션 중에 검사를 켜거나 끕니다. 이때 검사를 켜도 건너뛴 시작 작업은 실행되지 않습니다.

프로세스의 첫 세션에서는 단어 색인만 만들고, `/new` 등으로 같은 프로세스에서 시작한 다음 세션부터 전체 시작을 합니다. 방식을 직접 정하려면 `CHOCO_PI_LSP_STARTUP_MODE`를 `full`, `quick`(단어 색인만), `minimal`(색인, 설치, 업데이트, 검사를 모두 하지 않음) 중 하나로 설정하세요. 출력(print) 모드에서는 이 변수를 설정하지 않는 한 이 작업을 하지 않습니다.

플래그는 그 실행에만 적용됩니다. 계속 적용하려면 `~/.choco-pi-lsp/config.json`에 적으세요. 독립 실행형 명령도 이 파일을 읽습니다. 쓸 수 있는 섹션은 `lens`, `lsp`, `tests`, `autofix`, `format`, `opengrep`, `contextInjection`입니다.

```json
{
  "autofix": { "enabled": false },
  "format": { "enabled": false }
}
```

`autofix`와 `format`은 프로젝트의 `.choco-pi-lsp.json`에서 프로젝트별로 정할 수도 있습니다.

Pi가 신뢰하지 않는 프로젝트에서는 언어 서버를 시작하지 않고, 프로젝트의 린터, 포매터, 테스트를 실행하지 않으며, 아무것도 내려받지 않습니다. 텍스트만 읽는 검사는 그대로 실행됩니다.

ShellCheck처럼 릴리스 파일로 내려받는 도구는 버전과 체크섬이 고정되어 있으며, 체크섬이 맞지 않는 파일은 설치하지 않습니다. npm, pip, gem 도구는 해당 레지스트리에서 받으며 대부분 버전이 고정되어 있지 않습니다.

## 내장 확장

Pi 1.5에는 `codemode`, `tool-search`, `mcp`, `llama.cpp` 확장이 내장되어 있습니다. choco-pi는 Pi 내장 MCP는 그대로 쓰지만, 자체 `exec` 코드 모드 브리지와 자체 `tool_search`를 쓰기 때문에 `"extensions": ["-builtin:codemode", "-builtin:tool-search"]`로 `codemode`와 `tool-search`를 끕니다. 프로필 설치 프로그램은 이 정책을 전역 설정에 반영하고, 그 밖의 내장 확장 제외 항목은 지웁니다.

MCP 서버는 에이전트 디렉터리의 `mcp.json`에 Pi 내장 형식으로 설정합니다. Pi에 설치한 프로필은 `~/.pi/agent/mcp.json`을, 독립 실행형 명령은 `~/.choco-pi/agent/mcp.json`을 씁니다. 지금은 쓰지 않는 `pi-mcp-adapter` 포크용으로 작성한 파일은 변환해야 합니다. 체크아웃에서는 `node scripts/translate-mcp-config.ts`를, 독립 실행형 명령에서는 `choco-pi self exec node ~/.choco-pi/app/scripts/translate-mcp-config.ts`를 실행하세요. 이 스크립트는 값을 가린 dry-run diff를 출력하며, `--apply`를 줄 때만 파일을 쓰고 시각이 붙은 백업을 남깁니다.
