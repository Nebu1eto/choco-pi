import { LAUNCH_SCOPED_FLAG_LABEL } from "./launch-scoped-flags.ts";

export const PROJECT_RULE_PROMPT =
  "Project rule: when browser automation is needed, prefer the native `agent_browser` tool. Do not run direct `agent-browser` bash commands unless the user explicitly asks for a bash-oriented workflow or browser-integration debugging.";

const TOOL_PROMPT_GUIDELINES_PREFIX = [
  "Use agent_browser for real browser or live web content.",
] as const;

function buildInstalledDocsGuideline(paths: { readmePath: string }): string {
  return `For package setup and fork details, read ${paths.readmePath}. Command and result guidance is included in the tool prompt.`;
}

export const WEB_SEARCH_PROMPT_GUIDELINE =
  "Use agent_browser_web_search for quick live search/URL discovery; prefer it over public search-engine forms that can hit anti-bot/CAPTCHA-gated pages. Use agent_browser after you have a target URL; one query, one follow-up max; stop on HTTP 429.";

const TOOL_PROMPT_GUIDELINES_SUFFIX = [
  "Prefer agent_browser over bash, osascript, AppleScript, or generic browser shell for sites, docs, clicks, fills, screenshots, eval, and batch.",
  "Pass exact agent-browser CLI arguments in agent_browser args when you are not using script, semantic_action, job, or qa, excluding the binary name and --json (agent_browser injects --json automatically).",
  "Use top-level agent_browser stdin only for eval --stdin, batch, auth save --password-stdin, or wrapper-generated job/qa batches instead of shell heredocs or password args; script puts any inner stdin on browser({ stdin }), and other command/stdin combinations are rejected before launch.",
  `Let the agent_browser extension-managed session handle the common path unless you explicitly need a fresh launch for launch-scoped flags (${LAUNCH_SCOPED_FLAG_LABEL}).`,
  "Use agent_browser session_mode=fresh when switching from an existing implicit session to a new profile/browser executable/debug/init-script/provider launch without inventing a fixed explicit session name; later auto calls will follow that new session.",
] as const;

export const RUNTIME_PROMPT_GUIDELINES = [
  "Use agent_browser with one input mode: script, args, semantic_action, job, qa, source_lookup/network_source_lookup, or electron. stdin: batch/eval/auth/wrapper batch only; electron rejects it; never pass --json.",
  "Copy accessible names and placeholders exactly as the snapshot prints them (Unicode such as … ’ – is common); when a visible text target exists prefer `{ semantic_action: { action, locator: 'text'|'label'|'placeholder'|'role', value/name } }` or the current `@ref` over hand-written CSS; never use Playwright `text=`/`:has-text()` selectors — they fail as selector-not-found.",
  "For agent_browser, use open → snapshot -i → @refs; re-snapshot after changes. In authenticated unattended/auto-approved employee flows, ordinary requested non-destructive submissions may proceed. Honor explicit stops; require explicit authorization for purchases, production-control, destructive/irreversible, or account/security/privacy changes.",
  "agent_browser viewport: unless the user names a size or device, run set viewport 1920 1080 once per new local browser session (implicit, session_mode=fresh, explicit --session, or inside script) before page checks or screenshots. For small-screen QA, also check set viewport 1280 720 and 1024 600, then restore 1920 1080. Skip connect/--cdp/--auto-connect, Electron, and iOS.",
  "Use agent_browser session_mode=fresh for launch flags. Use requested/configured profiles only; run profiles/doctor on failure. --allowed-domains cannot restore; macOS profile copies may omit encrypted cookies. Verify auth; use a user-approved headed login if needed. Profile content is model-visible.",
  "agent_browser: exact user paths; verify artifactVerification/artifacts before success claims. Save promptGuard-required files before close; record stop needs ffmpeg; close keeps files; waited:timeout proves nothing.",
  "When agent_browser details.nextActions exists, use exact payloads. Check Omitted high-value controls in dense snapshots. Dashboards: verify scroll with screenshot/snapshot.",
  "After an agent_browser failure read diagnostic.code and nextActions. Do not repeat an unchanged failing action. Successful snapshots/status checks may repeat; prefer bounded condition waits. A timed-out action may already have executed.",
  "agent_browser: read <url> for docs/text or active DOM; get title/url; get text/html/value/count <selector>; get attr <selector> <name>. Batch 3+ getters; heed visibility warnings.",
] as const;

export function buildBrowserExecutablePathGuideline(
  executablePath: string | undefined,
): string | undefined {
  if (!executablePath) return undefined;
  return `agent_browser config sets browser.executablePath to ${JSON.stringify(executablePath)}; for fresh browser launches that should use that Chromium-compatible executable, add --executable-path ${JSON.stringify(executablePath)} with session_mode:fresh. The upstream profiles command still lists Chrome profiles only; for non-Chrome Chromium login state, ask the user for an explicit profile/user-data directory path or inspect local setup with profiles/doctor before recommending a profile value.`;
}

export function buildBrowserDefaultProfileGuideline(
  profile: { name: string; policy: "explicit-only" | "authenticated-only" | "always" } | undefined,
): string | undefined {
  if (!profile || profile.policy === "explicit-only") return undefined;
  if (profile.policy === "always") {
    return `agent_browser config sets browser.defaultProfile.name to ${JSON.stringify(profile.name)} with policy always; use --profile ${JSON.stringify(profile.name)} with session_mode:fresh when a fresh browser launch should use the configured profile, and treat profile content as model-visible user data.`;
  }
  return `agent_browser config sets browser.defaultProfile.name to ${JSON.stringify(profile.name)}; for signed-in/account-specific browser tasks, start with --profile ${JSON.stringify(profile.name)} plus session_mode:fresh unless the user asks for a different profile.`;
}

export function buildToolPromptGuidelines(options: {
  browserDefaultProfile?: {
    name: string;
    policy: "explicit-only" | "authenticated-only" | "always";
  };
  browserExecutablePath?: string;
  docs?: { readmePath: string };
  integratedWebSearch?: boolean;
  includeWebSearch: boolean;
}): string[] {
  const browserDefaultProfileGuideline = buildBrowserDefaultProfileGuideline(
    options.browserDefaultProfile,
  );
  const browserExecutablePathGuideline = buildBrowserExecutablePathGuideline(
    options.browserExecutablePath,
  );
  const webSearchPromptGuideline = options.integratedWebSearch
    ? WEB_SEARCH_PROMPT_GUIDELINE.replaceAll("agent_browser_web_search", "web_search")
    : WEB_SEARCH_PROMPT_GUIDELINE;
  return [
    ...TOOL_PROMPT_GUIDELINES_PREFIX,
    ...(options.docs ? [buildInstalledDocsGuideline(options.docs)] : []),
    ...RUNTIME_PROMPT_GUIDELINES,
    ...(options.includeWebSearch || options.integratedWebSearch ? [webSearchPromptGuideline] : []),
    ...(browserExecutablePathGuideline ? [browserExecutablePathGuideline] : []),
    ...(browserDefaultProfileGuideline ? [browserDefaultProfileGuideline] : []),
    TOOL_PROMPT_GUIDELINES_SUFFIX[0],
  ];
}
