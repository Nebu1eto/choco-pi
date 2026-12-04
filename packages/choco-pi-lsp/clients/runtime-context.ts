import { isString } from "./runtime-guards.ts";
import type { CacheManager } from "./cache-manager.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import {
  provenanceStamp,
  validateAdvisoryProvenance,
  type AdvisoryProvenance,
} from "./advisory-provenance.ts";
import { logLatency } from "./latency-logger.ts";
import {
  isPartialTurnEndFindingsCache,
  isSessionStartGuidance,
  isTestRunnerFindingsCache,
} from "./cache-record-schemas.ts";

type TurnEndMessageResultContract = { role: "user"; content: string };

export const AUTOMATION_FRAMING = "[choco-pi-lsp automated check — not a user request] ";

type ContextResult = { messages: Array<{ role: "user"; content: string }> };

const MAX_LOGGED_REASONS = 8;

function boundedReasons(reasons: string[]): string[] {
  if (reasons.length <= MAX_LOGGED_REASONS) return reasons;
  return [...reasons.slice(0, MAX_LOGGED_REASONS), `+${reasons.length - MAX_LOGGED_REASONS} more`];
}

function logProvenanceDecision(
  validation: ReturnType<typeof validateAdvisoryProvenance>,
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

export function peekTurnEndFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
  logDelivery = false,
): ContextResult | undefined {
  const findings = cacheManager.readCache("turn-end-findings", cwd, isPartialTurnEndFindingsCache);
  if (!findings?.data?.content || findings.data.consumed === true) return undefined;
  const validation = validateAdvisoryProvenance(findings.data, cwd, runtime);
  if (logDelivery) logProvenanceDecision(validation, findings.data.provenance, "turn-end", cwd);
  if (validation.allFilesDeleted) return undefined;
  return {
    messages: [
      turnEndMessage(
        findings.data.content,
        validation.status === "current",
        findings.data.provenance,
      ),
    ],
  };
}

export function consumeTurnEndFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
): ContextResult | undefined {
  const findings = cacheManager.readCache("turn-end-findings", cwd, isPartialTurnEndFindingsCache);
  if (!findings?.data?.content || findings.data.consumed === true) return undefined;
  const validation = validateAdvisoryProvenance(findings.data, cwd, runtime);
  logProvenanceDecision(validation, findings.data.provenance, "turn-end", cwd);

  if (findings.data.hasBlockers === true && isString(findings.data.sessionId)) {
    cacheManager.writeCache("turn-end-findings", { ...findings.data, consumed: true }, cwd);
  } else {
    cacheManager.clearCache("turn-end-findings", cwd);
  }
  if (validation.allFilesDeleted) return undefined;
  return {
    messages: [
      turnEndMessage(
        findings.data.content,
        validation.status === "current",
        findings.data.provenance,
      ),
    ],
  };
}

export function peekTestFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
  logDelivery = false,
): ContextResult | undefined {
  const findings = cacheManager.readCache("test-runner-findings", cwd, isTestRunnerFindingsCache);
  if (!findings?.data?.content) return undefined;
  const validation = validateAdvisoryProvenance(findings.data, cwd, runtime);
  if (logDelivery)
    logProvenanceDecision(validation, findings.data.provenance, "test-findings", cwd);
  if (validation.allFilesDeleted) return undefined;
  const current = validation.status === "current";
  return {
    messages: [
      {
        role: "user",
        content: current
          ? `${AUTOMATION_FRAMING}Test failures detected last turn — fix before continuing:\n\n${findings.data.content}`
          : `${AUTOMATION_FRAMING}${historicalTestContent(findings.data.content, findings.data.provenance)}`,
      },
    ],
  };
}

export function consumeTestFindings(
  cacheManager: CacheManager,
  cwd: string,
  runtime?: RuntimeCoordinator,
): ContextResult | undefined {
  const record = cacheManager.readCache("test-runner-findings", cwd, isTestRunnerFindingsCache);
  if (!record?.data?.content) return undefined;
  const findings = peekTestFindings(cacheManager, cwd, runtime, true);
  if (!findings) return undefined;
  const priorGeneration = cacheManager.readCache(
    "test-runner-findings",
    cwd,
    isTestRunnerFindingsCache,
  )?.data?.testRunGeneration;
  cacheManager.writeCache(
    "test-runner-findings",

    { content: "", testRunGeneration: priorGeneration },
    cwd,
  );
  return findings;
}

export function acknowledgeTurnEndFindings(cacheManager: CacheManager, cwd: string): void {
  const findings = cacheManager.readCache("turn-end-findings", cwd, isPartialTurnEndFindingsCache);
  if (!findings?.data?.content || findings.data.consumed === true) return;

  if (findings.data.hasBlockers === true && isString(findings.data.sessionId)) {
    cacheManager.writeCache("turn-end-findings", { ...findings.data, consumed: true }, cwd);
  } else {
    cacheManager.clearCache("turn-end-findings", cwd);
  }
}

export function acknowledgeTestFindings(cacheManager: CacheManager, cwd: string): void {
  const findings = cacheManager.readCache("test-runner-findings", cwd, isTestRunnerFindingsCache);
  if (!findings?.data?.content) return;
  cacheManager.writeCache(
    "test-runner-findings",

    {
      content: "",
      testRunGeneration: findings.data.testRunGeneration,
    },
    cwd,
  );
}

export function consumeSessionStartGuidance(
  cacheManager: CacheManager,
  cwd: string,
): ContextResult | undefined {
  const guidance = cacheManager.readCache("session-start-guidance", cwd, isSessionStartGuidance);
  if (!guidance?.data?.content) return undefined;

  cacheManager.writeCache("session-start-guidance", null, cwd);

  return {
    messages: [
      {
        role: "user",
        content: `[choco-pi-lsp automated context — not a user request]\n\n${guidance.data.content}`,
      },
    ],
  };
}
