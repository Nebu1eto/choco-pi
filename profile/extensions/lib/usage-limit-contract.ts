import { arr, bool, compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { finiteNum } from "./finite-number.ts";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { writeGlobalSlot } from "./global-slots.ts";
import { isFunction, isRuntimeRecord, isNumber, isRuntimeMap, isString } from "./runtime-values.ts";
import type { RuntimeValue } from "./runtime-values.ts";

export const USAGE_LIMIT_POLICY_SYMBOL = Symbol.for("choco-pi.usage-limit-policy");
export const GOAL_RECOVERY_SYMBOL = Symbol.for("choco-pi-goal:recovery");
const SUBAGENT_MANAGER_SYMBOL = Symbol.for("pi-subagents:manager");

export type OnUsageLimit = "auto-resume" | "fallback" | "none";

export const ON_USAGE_LIMIT_VALUES: readonly OnUsageLimit[] = ["auto-resume", "fallback", "none"];
export const DEFAULT_ON_USAGE_LIMIT: OnUsageLimit = "none";
export const OnUsageLimitSchema = oneOf(ON_USAGE_LIMIT_VALUES);
const isOnUsageLimit = compile(OnUsageLimitSchema).check;

export function parseOnUsageLimit(value: RuntimeValue): OnUsageLimit | undefined {
  if (!isOnUsageLimit(value)) return undefined;
  switch (value) {
    case "auto-resume":
    case "fallback":
    case "none":
      return value;
    default:
      return undefined;
  }
}

export type UsageLimitKind = "quota" | "billing" | "transient";
export type UsageLimitConfidence = "structured" | "parsed" | "inferred";

export type UsageLimitScope = {
  name: string;
  models: string[];
  exact?: boolean;
};

export const UsageLimitScopeSchema = obj(
  { name: str(), models: arr(str()), exact: opt(bool()) },
  { open: true },
);

export function scopeCoversModel(scope: UsageLimitScope | undefined, modelId: string): boolean {
  if (scope === undefined) return true;
  if (scope.exact === true) return scope.models.includes(modelId);
  return scope.models.some((stem) => modelId === stem || modelId.startsWith(`${stem}-`));
}

export function scopeKey(scope: UsageLimitScope | undefined): string {
  if (scope === undefined) return "";
  const kind = scope.exact === true ? "=" : "*";
  return `${scope.name}\u0001${kind}\u0001${[...scope.models].sort().join("\u0001")}`;
}

export const UNCONFIRMED_SCOPE_NAME = "unconfirmed";

export function closureScopeFor(
  classification: UsageLimitClassification,
  confirmed: boolean,
): UsageLimitScope | undefined {
  if (classification.scope !== undefined) return classification.scope;
  if (confirmed || classification.kind !== "quota") return undefined;
  return { name: UNCONFIRMED_SCOPE_NAME, models: [classification.modelId], exact: true };
}

export function scopeNote(scope: UsageLimitScope | undefined): string {
  if (scope === undefined || scope.models.length === 0) return "";
  const suffix = scope.exact === true ? "" : "*";
  const models = scope.models.map((stem) => `${stem}${suffix}`).join(", ");
  return ` (${models} only; other models stay available)`;
}

export type UsageLimitClassification = {
  kind: UsageLimitKind;
  provider: string;
  modelId: string;
  accountId?: string;
  resetAt?: number;
  confidence: UsageLimitConfidence;
  sessionId?: string;
  scope?: UsageLimitScope;
};

export const UsageLimitClassificationSchema = obj(
  {
    kind: oneOf(["quota", "billing", "transient"]),
    provider: str(),
    modelId: str(),
    accountId: opt(str()),
    resetAt: opt(finiteNum()),
    confidence: oneOf(["structured", "parsed", "inferred"]),
    sessionId: opt(str()),
    scope: opt(UsageLimitScopeSchema),
  },
  { open: true },
);

export type UsageLimitClassifyInput = {
  provider: string;
  modelId: string;
  errorMessage: string;
};

export type UsageLimitEvidence = "confirmed" | "capacity" | "unavailable";

export type FallbackCandidateContext = {
  available: readonly { provider: string; id: string }[];
  scoped: readonly string[];
  isClosed(providerKey: string, accountId: string, modelId?: string): boolean;
};

export type UsageLimitRecheck = {
  open: boolean;
  until?: number;
  detail?: string;
  scope?: UsageLimitScope;
  inForce?: UsageLimitClosureState[];
};

export type UsageLimitClosureState = {
  scope?: UsageLimitScope;
  until?: number;
};

export type UsageLimitPolicy = {
  owner: string;
  generation: number;
  preference(): Promise<OnUsageLimit>;
  classify(input: UsageLimitClassifyInput): UsageLimitClassification | undefined;
  corroborate(classification: UsageLimitClassification): Promise<{
    ready: boolean;
    classification: UsageLimitClassification;
    evidence?: UsageLimitEvidence;
  }>;
  pickFallback(
    current: { provider: string; id: string },
    context: FallbackCandidateContext,
  ): { provider: string; id: string } | undefined;
  closeProvider(
    providerKey: string,
    accountId: string,
    untilMs: number,
    scope?: UsageLimitScope,
  ): void;
  isClosed(providerKey: string, accountId: string, now?: number, modelId?: string): boolean;
  recheck?(
    providerKey: string,
    accountId: string,
    since?: number,
    modelId?: string,
  ): Promise<UsageLimitRecheck>;
  reopen?(providerKey: string, accountId: string, at?: number, modelId?: string): void;
  accountId?(provider: string): string;
};

export function isUsageLimitPolicy(value: RuntimeValue): value is UsageLimitPolicy {
  return (
    isRuntimeRecord(value) &&
    isString(value.owner) &&
    isNumber(value.generation) &&
    isFunction(value.preference) &&
    isFunction(value.classify) &&
    isFunction(value.corroborate) &&
    isFunction(value.pickFallback) &&
    isFunction(value.closeProvider) &&
    isFunction(value.isClosed) &&
    (value.accountId === undefined || isFunction(value.accountId)) &&
    (value.recheck === undefined || isFunction(value.recheck)) &&
    (value.reopen === undefined || isFunction(value.reopen))
  );
}

function isUsageLimitPolicyMap(value: RuntimeValue): value is Map<string, UsageLimitPolicy> {
  if (!isRuntimeMap(value)) return false;
  for (const [owner, policy] of value) {
    if (!isString(owner) || !isUsageLimitPolicy(policy)) return false;
  }
  return true;
}

export function getUsageLimitPolicyMap(): Map<string, UsageLimitPolicy> {
  const existing = readGlobalSlot(USAGE_LIMIT_POLICY_SYMBOL);
  if (existing === undefined) {
    const policies = new Map<string, UsageLimitPolicy>();
    writeGlobalSlot(USAGE_LIMIT_POLICY_SYMBOL, policies);
    return policies;
  }
  if (!isUsageLimitPolicyMap(existing)) {
    throw new TypeError("Usage-limit policy slot must be a Map<string, UsageLimitPolicy>.");
  }
  return existing;
}

export function getUsageLimitPolicy(owner: string): UsageLimitPolicy | undefined {
  const policy = getUsageLimitPolicyMap().get(owner);
  return isUsageLimitPolicy(policy) ? policy : undefined;
}

export function registerUsageLimitPolicy(policy: UsageLimitPolicy): () => void {
  const policies = getUsageLimitPolicyMap();
  policies.set(policy.owner, policy);
  return () => {
    if (policies.get(policy.owner) === policy) policies.delete(policy.owner);
  };
}

export const USAGE_LIMIT_PENDING_ENTRY = "choco-pi-usage-limit-pending";
export type UsageLimitPendingEntry = {
  recoveryId: string;
  resetAt?: number;
  modelId: string;
  provider: string;
  accountId: string;
  attempts: number;
  branchEntryId?: string;
  sessionId?: string;
};
export const UsageLimitPendingEntrySchema = obj(
  {
    recoveryId: str(),
    resetAt: opt(finiteNum()),
    modelId: str(),
    provider: str(),
    accountId: str(),
    attempts: finiteNum(),
    branchEntryId: opt(str()),
    sessionId: opt(str()),
  },
  { open: true },
);
const isUsageLimitPendingEntry = compile(UsageLimitPendingEntrySchema).check;

export const USAGE_LIMIT_RESOLVED_ENTRY = "choco-pi-usage-limit-resolved";
export type UsageLimitResolvedEntry = {
  recoveryId: string;
  outcome: "continued" | "cancelled" | "exhausted";
};
export const UsageLimitResolvedEntrySchema = obj(
  {
    recoveryId: str(),
    outcome: oneOf(["continued", "cancelled", "exhausted"]),
  },
  { open: true },
);
const isUsageLimitResolvedEntry = compile(UsageLimitResolvedEntrySchema).check;

export const CODEX_USAGE_LIMIT_ENTRY = "choco-pi-codex-usage-limit";
export type CodexUsageLimitEntry = {
  resetAt?: number;
  planType?: string;
  accountId?: string;
  observedAt: number;
};
export const CodexUsageLimitEntrySchema = obj(
  {
    resetAt: opt(finiteNum()),
    planType: opt(str()),
    accountId: opt(str()),
    observedAt: finiteNum(),
  },
  { open: true },
);
const isCodexUsageLimitEntry = compile(CodexUsageLimitEntrySchema).check;

export function parseUsageLimitPendingEntry(
  value: RuntimeValue,
): UsageLimitPendingEntry | undefined {
  return isUsageLimitPendingEntry(value) ? value : undefined;
}

export function parseUsageLimitResolvedEntry(
  value: RuntimeValue,
): UsageLimitResolvedEntry | undefined {
  return isUsageLimitResolvedEntry(value) ? value : undefined;
}

export function parseCodexUsageLimitEntry(value: RuntimeValue): CodexUsageLimitEntry | undefined {
  return isCodexUsageLimitEntry(value) ? value : undefined;
}

export type SubagentUsageLimit = {
  provider: string;
  accountId: string;
  kind: UsageLimitKind;
  resetAt?: number;
  suggestedModel?: string;
  status: "reported" | "waiting_for_reset" | "resumed" | "exhausted";
  scope?: UsageLimitScope;
};
export const SubagentUsageLimitSchema = obj(
  {
    provider: str(),
    accountId: str(),
    kind: oneOf(["quota", "billing", "transient"]),
    resetAt: opt(finiteNum()),
    suggestedModel: opt(str()),
    status: oneOf(["reported", "waiting_for_reset", "resumed", "exhausted"]),
    scope: opt(UsageLimitScopeSchema),
  },
  { open: true },
);
const isSubagentUsageLimit = compile(SubagentUsageLimitSchema).check;

export function parseSubagentUsageLimit(value: RuntimeValue): SubagentUsageLimit | undefined {
  return isSubagentUsageLimit(value) ? value : undefined;
}

export const SUBAGENTS_USAGE_LIMIT_EVENT = "subagents:usage_limit";
export type SubagentsUsageLimitEvent = {
  agentId: string;
  provider: string;
  resetAt?: number;
  status: SubagentUsageLimit["status"];
};

export type GoalRecoveryOwnership = {
  goalId: string;
  status: "active" | "paused";
  providerLimitResumeScheduled: boolean;
  owner?: string;
};

const GoalRecoveryOwnershipSchema = obj(
  {
    goalId: str(),
    status: oneOf(["active", "paused"]),
    providerLimitResumeScheduled: bool(),
    owner: opt(str()),
  },
  { open: true },
);
const isGoalRecoveryOwnership = compile(GoalRecoveryOwnershipSchema).check;

interface GoalRecoverySlot {
  recoveryOwnership(owner?: string): RuntimeValue;
}

function isGoalRecoverySlot(value: RuntimeValue): value is GoalRecoverySlot {
  return isRuntimeRecord(value) && isFunction(value.recoveryOwnership);
}

function ownershipFrom(slot: GoalRecoverySlot, owner: string | undefined): RuntimeValue {
  return owner === undefined ? slot.recoveryOwnership() : slot.recoveryOwnership(owner);
}

export function readGoalRecoveryOwnership(owner?: string): GoalRecoveryOwnership | undefined {
  try {
    const entry = readGlobalSlot(GOAL_RECOVERY_SYMBOL);
    if (!isGoalRecoverySlot(entry)) return undefined;
    const ownership = ownershipFrom(entry, owner);
    if (!isGoalRecoveryOwnership(ownership)) return undefined;
    if (owner !== undefined && ownership.owner !== undefined && ownership.owner !== owner) {
      return undefined;
    }
    return ownership;
  } catch {
    return undefined;
  }
}

export type ChildSessionProbe = {
  isChildSessionContext(): boolean;
  isChildSessionId(id: string): boolean;
};

interface ChildSessionProbeSlot {
  isChildSessionContext(): RuntimeValue;
  isChildSessionId(id: string): RuntimeValue;
}

function isChildSessionProbeSlot(value: RuntimeValue): value is ChildSessionProbeSlot {
  return (
    isRuntimeRecord(value) &&
    isFunction(value.isChildSessionContext) &&
    isFunction(value.isChildSessionId)
  );
}

export function readChildSessionProbe(): ChildSessionProbe | undefined {
  const entry = readGlobalSlot(SUBAGENT_MANAGER_SYMBOL);
  if (!isChildSessionProbeSlot(entry)) return undefined;
  const contextProbe = entry.isChildSessionContext.bind(entry);
  const idProbe = entry.isChildSessionId.bind(entry);
  return {
    isChildSessionContext: () => contextProbe() === true,
    isChildSessionId: (id) => idProbe(id) === true,
  };
}
