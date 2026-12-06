import type { Api, Model } from "@earendil-works/pi-ai";

import type { AnthropicCapabilityGate } from "../anthropic/capability.ts";
import type {
  Backend,
  BackendFactory,
  BackendFactoryContext,
  CapabilityVerdict,
  FailureReason,
  FrozenSnapshot,
  LegalityVerdict,
  PreparationBudget,
  PreparedCheckpoint,
  PrepareFailure,
  ProviderScope,
} from "../background/contract.ts";
import { readFirstKeptEntryId } from "../background/snapshot.ts";
import { xaiAuthModeOf } from "./capability.ts";
import { isXaiWireCapture, type XaiWireCapture } from "./capture.ts";

import {
  resolveXaiEntryCut,
  runXaiCompaction,
  xaiCaptureMatchesScope,
  XAI_BACKEND_ID,
  type XaiAuthResolution,
} from "./backend.ts";
import type { XaiCompactionRequest } from "./backend.ts";
import type { XaiDetails } from "./details.ts";
import { placeholderSummary } from "./details.ts";

export interface XaiBackendDeps {
  readonly gate: AnthropicCapabilityGate;
  readonly resolveModel: (scope: ProviderScope) => Model<Api> | undefined;
  readonly resolveAuth: (model: Model<Api>) => Promise<XaiAuthResolution>;
  readonly findCapture: (snapshot: FrozenSnapshot) => XaiWireCapture | undefined;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly disabled?: () => boolean;
}

function prepareFailure(
  reason: FailureReason,
  retryable: boolean,
  detail?: string,
): PrepareFailure {
  const base = { ok: false as const, reason, retryable };
  return detail === undefined ? base : { ...base, detail };
}

class XaiNativeBackend implements Backend<XaiDetails> {
  readonly id = XAI_BACKEND_ID;
  private readonly deps: XaiBackendDeps;

  constructor(deps: XaiBackendDeps) {
    this.deps = deps;
  }

  capability(scope: ProviderScope): Promise<CapabilityVerdict> {
    return new Promise((resolve) => {
      if (this.deps.disabled?.() === true) {
        resolve({ supported: false, reason: "unsupported" });
        return;
      }
      resolve(this.deps.gate.check(scope));
    });
  }

  private captureFor(snapshot: FrozenSnapshot): XaiWireCapture | undefined {
    if (snapshot.backendCapture !== undefined) {
      return isXaiWireCapture(snapshot.backendCapture) ? snapshot.backendCapture : undefined;
    }
    return this.deps.findCapture(snapshot);
  }

  isLegalCut(snapshot: FrozenSnapshot): LegalityVerdict {
    const capture = this.captureFor(snapshot);
    if (capture === undefined || !xaiCaptureMatchesScope(capture, snapshot.providerScope)) {
      return {
        legal: false,
        reason: "incompatible",
        detail: capture === undefined ? "no-capture" : "scope-mismatch",
      };
    }
    const resolution = resolveXaiEntryCut(capture, snapshot.cutEntryId);
    return resolution.ok
      ? { legal: true }
      : { legal: false, reason: resolution.reason, detail: resolution.code };
  }

  async prepare(
    snapshot: FrozenSnapshot,
    options: {
      readonly signal: AbortSignal;
      readonly budget: PreparationBudget;
      readonly candidateId: string;
      readonly customInstructions?: string;
    },
  ): Promise<PreparedCheckpoint<XaiDetails> | PrepareFailure> {
    const { candidateId, signal, budget, customInstructions } = options;
    const model = this.deps.resolveModel(snapshot.providerScope);
    if (model === undefined) return prepareFailure("unsupported", false, "model-not-registered");
    const auth = await this.deps.resolveAuth(model);
    if (signal.aborted) return prepareFailure("canceled", false);
    if (!auth.ok) return prepareFailure("auth", false);
    const capture = this.captureFor(snapshot);
    if (capture === undefined) return prepareFailure("incompatible", false, "no-capture");
    const scope: ProviderScope = {
      ...snapshot.providerScope,
      baseUrl: auth.baseUrl ?? model.baseUrl,
      authMode: xaiAuthModeOf(auth.apiKey),
    };
    const firstKept = readFirstKeptEntryId(snapshot);
    const entryIds = snapshot.entries.map((entry) => entry.id);
    if (firstKept !== undefined) entryIds.push(firstKept);
    const request: XaiCompactionRequest = {
      scope,
      model,
      auth,
      capture,
      cutEntryId: snapshot.cutEntryId,
      entryIds,
      signal,
      budget,
      instructions: customInstructions,
    };
    const outcome = await runXaiCompaction(
      { gate: this.deps.gate, fetch: this.deps.fetch, now: this.deps.now },
      request,
    );
    if (!outcome.ok) return outcome.failure;
    const details = outcome.details;
    return {
      candidateId,
      backendId: XAI_BACKEND_ID,
      schemaVersion: 1,
      draft: {
        type: "compaction",
        summary: placeholderSummary(details.wire.compactedItems),
        firstKeptEntryId: details.cut.firstKeptEntryId,
        details,
      },
      details,
      usage: outcome.usage,
      reasonCodes: ["prepared"],
    };
  }
}

export function createXaiNativeBackend(deps: XaiBackendDeps): Backend<XaiDetails> {
  return new XaiNativeBackend(deps);
}

export function xaiBackendFactory(
  depsFor: (context: BackendFactoryContext) => XaiBackendDeps,
): BackendFactory {
  return (context) => createXaiNativeBackend(depsFor(context));
}
