import type { CacheManager } from "./cache-manager.ts";
import type { TurnEndMessage } from "./finding-delivery.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import {
  provenanceStamp,
  validateAdvisoryProvenanceAsync,
  type AdvisoryProvenance,
  type AdvisoryValidation,
} from "./advisory-provenance.ts";
import { logLatency } from "./latency-logger.ts";
import {
  isSessionStartGuidance,
  isTestRunnerFindingsCache,
  isTurnEndMessage,
} from "./cache-record-schemas.ts";
import { withFindingsCacheLock } from "./git-guard.ts";
import type { TestRunnerFindingsCache } from "./project-diagnostics/runner-adapters/runner-findings.ts";

type TurnEndMessageResultContract = { role: "user"; content: string };

export const AUTOMATION_FRAMING = "[choco-pi-lsp automated check — not a user request] ";

type ContextResult = { messages: Array<{ role: "user"; content: string }> };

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

function historyOf(validation: AdvisoryValidation): string {
  if (validation.reasons.includes("session-mismatch")) return "Finding from an earlier session";
  if (validation.status === "superseded") return "Historical finding; files changed since capture";
  return "Finding that could not be compared with the current files";
}

function historicalPrefix(
  validation: AdvisoryValidation,
  provenance: AdvisoryProvenance | undefined,
): string {
  const isTraceable = !validation.reasons.includes("malformed-or-legacy-provenance");
  const origin = isTraceable ? ` (${provenanceStamp(provenance)})` : "";
  return `${historyOf(validation)}; re-run to confirm.${origin}`;
}

function historicalTestContent(
  content: string,
  validation: AdvisoryValidation,
  provenance?: AdvisoryProvenance,
): string {
  return content.startsWith("[from a prior turn")
    ? content
    : `${historicalPrefix(validation, provenance)}\n\n${content}`;
}

function turnEndMessage(
  content: string,
  validation: AdvisoryValidation,
  provenance?: AdvisoryProvenance,
): TurnEndMessageResultContract {
  return {
    role: "user",
    content:
      validation.status === "current"
        ? `${AUTOMATION_FRAMING}Address 🔴 blockers before continuing; ℹ️ advisories are informational only.\n\n${content}`
        : `${AUTOMATION_FRAMING}${historicalPrefix(validation, provenance)}\n\n${content}`,
  };
}

function turnEndResult(
  message: TurnEndMessage,
  validation: AdvisoryValidation,
): ContextResult | undefined {
  if (validation.allFilesDeleted) return undefined;
  return {
    messages: [turnEndMessage(message.content, validation, message.provenance)],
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
          : `${AUTOMATION_FRAMING}${historicalTestContent(content, validation, data.provenance)}`,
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

async function deliverTurnEndMessage(
  message: TurnEndMessage,
  cwd: string,
  runtime: RuntimeCoordinator | undefined,
): Promise<ContextResult | undefined> {
  const validation = await validateAdvisoryProvenanceAsync(message, cwd, runtime);
  logProvenanceDecision(validation, message.provenance, "turn-end", cwd);
  return turnEndResult(message, validation);
}

function belongsToOtherSession(
  { sessionId, provenance }: TurnEndMessage,
  runtime: RuntimeCoordinator | undefined,
): boolean {
  const writer = sessionId ?? provenance?.revision.sessionId;
  return Boolean(runtime && writer) && writer !== runtime?.telemetrySessionId;
}

export function consumeTurnEndFindingsAsync(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
): Promise<ContextResult | undefined> {
  if (runtime && !runtime.isPrimarySession) {
    const held = runtime.findingDelivery.takeHeld();
    return held ? deliverTurnEndMessage(held, cwd, runtime) : Promise.resolve(undefined);
  }
  return withFindingsCacheLock(cwd, TURN_END_FINDINGS, async () => {
    const message = (await cacheManager.readCacheAsync(TURN_END_FINDINGS, cwd, isTurnEndMessage))
      ?.data;
    if (!message?.content || belongsToOtherSession(message, runtime)) return undefined;
    const result = await deliverTurnEndMessage(message, cwd, runtime);
    await cacheManager.clearCacheAsync(TURN_END_FINDINGS, cwd);
    runtime?.findingDelivery.acknowledge();
    return result;
  });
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
