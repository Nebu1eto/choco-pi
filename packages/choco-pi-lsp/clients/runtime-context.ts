import { isString } from "./runtime-guards.ts";
import type { CacheManager } from "./cache-manager.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import {
  provenanceStamp,
  validateAdvisoryProvenance,
  validateAdvisoryProvenanceAsync,
  type AdvisoryProvenance,
  type AdvisoryValidation,
} from "./advisory-provenance.ts";
import { logLatency } from "./latency-logger.ts";
import {
  isPartialTurnEndFindingsCache,
  isSessionStartGuidance,
  isTestRunnerFindingsCache,
} from "./cache-record-schemas.ts";
import { withFindingsCacheLock, type TurnEndFindingsCache } from "./git-guard.ts";
import type { TestRunnerFindingsCache } from "./project-diagnostics/runner-adapters/runner-findings.ts";

type TurnEndMessageResultContract = { role: "user"; content: string };

export const AUTOMATION_FRAMING = "[choco-pi-lsp automated check — not a user request] ";

type ContextResult = { messages: Array<{ role: "user"; content: string }> };

type TurnEndFindingsData = Partial<TurnEndFindingsCache>;

const TURN_END_FINDINGS = "turn-end-findings";
const TEST_RUNNER_FINDINGS = "test-runner-findings";
const SESSION_START_GUIDANCE = "session-start-guidance";

const MAX_LOGGED_REASONS = 8;

function boundedReasons(reasons: string[]): string[] {
  if (reasons.length <= MAX_LOGGED_REASONS) return reasons;
  return [...reasons.slice(0, MAX_LOGGED_REASONS), `+${reasons.length - MAX_LOGGED_REASONS} more`];
}

function logProvenanceDecision(
  validation: AdvisoryValidation,
  provenance: AdvisoryProvenance | undefined,
  advisoryKind: "turn-end" | "test-findings",
  cwd: string,
): void {
  logLatency({
    type: "phase",
    phase: "advisory_provenance_decision",
    filePath: cwd,
    durationMs: 0,
    metadata: {
      decision: validation.status === "current" ? "current" : "historical",
      reasons: boundedReasons(validation.reasons),
      changedPathCount: validation.changedPathCount,
      provenanceStamp: provenanceStamp(provenance),
      advisoryKind,
    },
  });
}

function historicalPrefix(provenance: AdvisoryProvenance | undefined): string {
  return `Historical finding; workspace changed since capture; re-run to confirm. (${provenanceStamp(provenance)})`;
}

function historicalTestContent(content: string, provenance?: AdvisoryProvenance): string {
  return content.startsWith("[from a prior turn")
    ? content
    : `${historicalPrefix(provenance)}\n\n${content}`;
}

function turnEndMessage(
  content: string,
  current: boolean,
  provenance?: AdvisoryProvenance,
): TurnEndMessageResultContract {
  return {
    role: "user",
    content: current
      ? `${AUTOMATION_FRAMING}Address 🔴 blockers before continuing; ℹ️ advisories are informational only.\n\n${content}`
      : `${AUTOMATION_FRAMING}${historicalPrefix(provenance)}\n\n${content}`,
  };
}

function turnEndResult(
  content: string,
  data: TurnEndFindingsData,
  validation: AdvisoryValidation,
): ContextResult | undefined {
  if (validation.allFilesDeleted) return undefined;
  return {
    messages: [turnEndMessage(content, validation.status === "current", data.provenance)],
  };
}

function testFindingsResult(
  content: string,
  data: TestRunnerFindingsCache,
  validation: AdvisoryValidation,
): ContextResult | undefined {
  if (validation.allFilesDeleted) return undefined;
  const current = validation.status === "current";
  return {
    messages: [
      {
        role: "user",
        content: current
          ? `${AUTOMATION_FRAMING}Test failures detected last turn — fix before continuing:\n\n${content}`
          : `${AUTOMATION_FRAMING}${historicalTestContent(content, data.provenance)}`,
      },
    ],
  };
}

function sessionStartResult(content: string): ContextResult {
  return {
    messages: [
      {
        role: "user",
        content: `[choco-pi-lsp automated context — not a user request]\n\n${content}`,
      },
    ],
  };
}

function keepsDeliveredTurnEndFindings(data: TurnEndFindingsData): boolean {
  return data.hasBlockers === true && isString(data.sessionId);
}

function markTurnEndFindingsDelivered(
  cacheManager: CacheManager,
  cwd: string,
  data: TurnEndFindingsData,
): void {
  if (keepsDeliveredTurnEndFindings(data)) {
    cacheManager.writeCache(TURN_END_FINDINGS, { ...data, consumed: true }, cwd);
  } else {
    cacheManager.clearCache(TURN_END_FINDINGS, cwd);
  }
}

async function markTurnEndFindingsDeliveredAsync(
  cacheManager: CacheManager,
  cwd: string,
  data: TurnEndFindingsData,
): Promise<void> {
  if (keepsDeliveredTurnEndFindings(data)) {
    await cacheManager.writeCacheAsync(TURN_END_FINDINGS, { ...data, consumed: true }, cwd);
  } else {
    await cacheManager.clearCacheAsync(TURN_END_FINDINGS, cwd);
  }
}

export function peekTurnEndFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
  logDelivery = false,
): ContextResult | undefined {
  const findings = cacheManager.readCache(TURN_END_FINDINGS, cwd, isPartialTurnEndFindingsCache);
  if (!findings?.data?.content || findings.data.consumed === true) return undefined;
  const validation = validateAdvisoryProvenance(findings.data, cwd, runtime);
  if (logDelivery) logProvenanceDecision(validation, findings.data.provenance, "turn-end", cwd);
  return turnEndResult(findings.data.content, findings.data, validation);
}

export async function peekTurnEndFindingsAsync(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
  logDelivery = false,
): Promise<ContextResult | undefined> {
  const findings = await cacheManager.readCacheAsync(
    TURN_END_FINDINGS,
    cwd,
    isPartialTurnEndFindingsCache,
  );
  if (!findings?.data?.content || findings.data.consumed === true) return undefined;
  const validation = await validateAdvisoryProvenanceAsync(findings.data, cwd, runtime);
  if (logDelivery) logProvenanceDecision(validation, findings.data.provenance, "turn-end", cwd);
  return turnEndResult(findings.data.content, findings.data, validation);
}

export function consumeTurnEndFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
): ContextResult | undefined {
  const findings = cacheManager.readCache(TURN_END_FINDINGS, cwd, isPartialTurnEndFindingsCache);
  if (!findings?.data?.content || findings.data.consumed === true) return undefined;
  const validation = validateAdvisoryProvenance(findings.data, cwd, runtime);
  logProvenanceDecision(validation, findings.data.provenance, "turn-end", cwd);
  markTurnEndFindingsDelivered(cacheManager, cwd, findings.data);
  return turnEndResult(findings.data.content, findings.data, validation);
}

export function consumeTurnEndFindingsAsync(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
): Promise<ContextResult | undefined> {
  return withFindingsCacheLock(cwd, TURN_END_FINDINGS, async () => {
    const findings = await cacheManager.readCacheAsync(
      TURN_END_FINDINGS,
      cwd,
      isPartialTurnEndFindingsCache,
    );
    if (!findings?.data?.content || findings.data.consumed === true) return undefined;
    const validation = await validateAdvisoryProvenanceAsync(findings.data, cwd, runtime);
    logProvenanceDecision(validation, findings.data.provenance, "turn-end", cwd);
    await markTurnEndFindingsDeliveredAsync(cacheManager, cwd, findings.data);
    return turnEndResult(findings.data.content, findings.data, validation);
  });
}

export function peekTestFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
  logDelivery = false,
): ContextResult | undefined {
  const findings = cacheManager.readCache(TEST_RUNNER_FINDINGS, cwd, isTestRunnerFindingsCache);
  if (!findings?.data?.content) return undefined;
  const validation = validateAdvisoryProvenance(findings.data, cwd, runtime);
  if (logDelivery)
    logProvenanceDecision(validation, findings.data.provenance, "test-findings", cwd);
  return testFindingsResult(findings.data.content, findings.data, validation);
}

export async function peekTestFindingsAsync(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
  logDelivery = false,
): Promise<ContextResult | undefined> {
  const findings = await cacheManager.readCacheAsync(
    TEST_RUNNER_FINDINGS,
    cwd,
    isTestRunnerFindingsCache,
  );
  if (!findings?.data?.content) return undefined;
  const validation = await validateAdvisoryProvenanceAsync(findings.data, cwd, runtime);
  if (logDelivery)
    logProvenanceDecision(validation, findings.data.provenance, "test-findings", cwd);
  return testFindingsResult(findings.data.content, findings.data, validation);
}

export function consumeTestFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
): ContextResult | undefined {
  const record = cacheManager.readCache(TEST_RUNNER_FINDINGS, cwd, isTestRunnerFindingsCache);
  if (!record?.data?.content) return undefined;
  const findings = peekTestFindings(cacheManager, cwd, runtime, true);
  if (!findings) return undefined;
  const priorGeneration = cacheManager.readCache(
    TEST_RUNNER_FINDINGS,
    cwd,
    isTestRunnerFindingsCache,
  )?.data?.testRunGeneration;
  cacheManager.writeCache(
    TEST_RUNNER_FINDINGS,

    { content: "", testRunGeneration: priorGeneration },
    cwd,
  );
  return findings;
}

export function consumeTestFindingsAsync(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
): Promise<ContextResult | undefined> {
  return withFindingsCacheLock(cwd, TEST_RUNNER_FINDINGS, async () => {
    const findings = await peekTestFindingsAsync(cacheManager, cwd, runtime, true);
    if (!findings) return undefined;
    const priorGeneration = (
      await cacheManager.readCacheAsync(TEST_RUNNER_FINDINGS, cwd, isTestRunnerFindingsCache)
    )?.data?.testRunGeneration;
    await cacheManager.writeCacheAsync(
      TEST_RUNNER_FINDINGS,
      { content: "", testRunGeneration: priorGeneration },
      cwd,
    );
    return findings;
  });
}

export function acknowledgeTurnEndFindings(cacheManager: CacheManager, cwd: string): void {
  const findings = cacheManager.readCache(TURN_END_FINDINGS, cwd, isPartialTurnEndFindingsCache);
  if (!findings?.data?.content || findings.data.consumed === true) return;
  markTurnEndFindingsDelivered(cacheManager, cwd, findings.data);
}

export function acknowledgeTurnEndFindingsAsync(
  cacheManager: CacheManager,
  cwd: string,
): Promise<void> {
  return withFindingsCacheLock(cwd, TURN_END_FINDINGS, async () => {
    const findings = await cacheManager.readCacheAsync(
      TURN_END_FINDINGS,
      cwd,
      isPartialTurnEndFindingsCache,
    );
    if (!findings?.data?.content || findings.data.consumed === true) return;
    await markTurnEndFindingsDeliveredAsync(cacheManager, cwd, findings.data);
  });
}

export function acknowledgeTestFindings(cacheManager: CacheManager, cwd: string): void {
  const findings = cacheManager.readCache(TEST_RUNNER_FINDINGS, cwd, isTestRunnerFindingsCache);
  if (!findings?.data?.content) return;
  cacheManager.writeCache(
    TEST_RUNNER_FINDINGS,

    {
      content: "",
      testRunGeneration: findings.data.testRunGeneration,
    },
    cwd,
  );
}

export function acknowledgeTestFindingsAsync(
  cacheManager: CacheManager,
  cwd: string,
): Promise<void> {
  return withFindingsCacheLock(cwd, TEST_RUNNER_FINDINGS, async () => {
    const findings = await cacheManager.readCacheAsync(
      TEST_RUNNER_FINDINGS,
      cwd,
      isTestRunnerFindingsCache,
    );
    if (!findings?.data?.content) return;
    await cacheManager.writeCacheAsync(
      TEST_RUNNER_FINDINGS,
      { content: "", testRunGeneration: findings.data.testRunGeneration },
      cwd,
    );
  });
}

export function consumeSessionStartGuidance(
  cacheManager: CacheManager,
  cwd: string,
): ContextResult | undefined {
  const guidance = cacheManager.readCache(SESSION_START_GUIDANCE, cwd, isSessionStartGuidance);
  if (!guidance?.data?.content) return undefined;

  cacheManager.writeCache(SESSION_START_GUIDANCE, null, cwd);

  return sessionStartResult(guidance.data.content);
}

export function consumeSessionStartGuidanceAsync(
  cacheManager: CacheManager,
  cwd: string,
): Promise<ContextResult | undefined> {
  return withFindingsCacheLock(cwd, SESSION_START_GUIDANCE, async () => {
    const guidance = await cacheManager.readCacheAsync(
      SESSION_START_GUIDANCE,
      cwd,
      isSessionStartGuidance,
    );
    if (!guidance?.data?.content) return undefined;
    await cacheManager.writeCacheAsync(SESSION_START_GUIDANCE, null, cwd);
    return sessionStartResult(guidance.data.content);
  });
}
