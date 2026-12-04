import type { RuntimeValue as OpaqueRuntimeValue } from "@choco-pi/shared/runtime-values";

import { hasRuntimeType, isRecord, type RuntimeValue } from "../../../parsing.ts";
import type { AgentBrowserEnvelope } from "../../../results/contracts.ts";
import type {
  SnapshotOptionsIdentity,
  SnapshotRevisionContext,
  SnapshotRevisionStore,
} from "../../../snapshot-revisions.ts";
import type { AgentBrowserProcessResult } from "../types.ts";

type SnapshotNormalization = ReturnType<SnapshotRevisionStore["normalize"]>;

export interface SnapshotEnvelopeNormalizationOptions {
  cleanupRefresh?: (result: AgentBrowserProcessResult) => Promise<void>;
  context?: SnapshotRevisionContext;
  envelope: AgentBrowserEnvelope;
  isCurrent: () => boolean;
  parseRefresh: (result: AgentBrowserProcessResult) => Promise<{ envelope?: AgentBrowserEnvelope }>;
  refreshArgs: string[];
  runRefresh: (args: string[]) => Promise<AgentBrowserProcessResult>;
  store: SnapshotRevisionStore;
}

export function asSnapshotRuntimeValue(value: OpaqueRuntimeValue): RuntimeValue {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (Array.isArray(value) || isRecord(value)) return value;
  if (hasRuntimeType(value, "string")) return value;
  if (hasRuntimeType(value, "number")) return value;
  if (hasRuntimeType(value, "boolean")) return value;
  return undefined;
}

export function getEffectiveSnapshotOptions(tokens: readonly string[]): SnapshotOptionsIdentity {
  const readValue = (aliases: readonly string[]): string | undefined => {
    for (let index = tokens.length - 1; index >= 0; index -= 1) {
      const token = tokens[index];
      if (!token) continue;
      for (const alias of aliases) {
        if (token === alias) return tokens[index + 1];
        if (token.startsWith(`${alias}=`)) return token.slice(alias.length + 1);
      }
    }
    return undefined;
  };
  const readBoolean = (aliases: readonly string[]): boolean | undefined => {
    for (let index = tokens.length - 1; index >= 0; index -= 1) {
      const token = tokens[index];
      if (!token) continue;
      for (const alias of aliases) {
        if (token === alias) {
          const value = tokens[index + 1];
          return value === "false" ? false : true;
        }
        if (token.startsWith(`${alias}=`)) return token.slice(alias.length + 1) !== "false";
      }
    }
    return undefined;
  };
  const depthValue = readValue(["-d", "--depth"]);
  const parsedDepth = depthValue === undefined ? undefined : Number(depthValue);
  return {
    compact: readBoolean(["-c", "--compact"]),
    cursor: readBoolean(["-C", "--cursor"]),
    depth: parsedDepth !== undefined && Number.isInteger(parsedDepth) ? parsedDepth : undefined,
    interactive: readBoolean(["-i", "--interactive"]),
    selector: readValue(["-s", "--selector"]),
    urls: readBoolean(["-u", "--urls"]),
  };
}

function buildStaleSnapshotEnvelope(): AgentBrowserEnvelope {
  return {
    error:
      "Snapshot recovery was discarded because browser session ownership changed while output was being processed.",
    success: false,
  };
}

function refreshSucceeded(refresh: AgentBrowserProcessResult): boolean {
  return !refresh.spawnError && refresh.exitCode === 0 && !refresh.aborted && !refresh.timedOut;
}

async function refreshSnapshotNormalization(
  options: SnapshotEnvelopeNormalizationOptions,
  normalization: SnapshotNormalization,
): Promise<SnapshotNormalization | "stale"> {
  const refresh = await options.runRefresh(options.refreshArgs);
  if (!options.isCurrent()) return "stale";
  if (!refreshSucceeded(refresh)) return normalization;
  const parsedRefresh = await options.parseRefresh(refresh);
  if (!options.isCurrent()) return "stale";
  if (options.cleanupRefresh) {
    await options.cleanupRefresh(refresh);
    if (!options.isCurrent()) return "stale";
  }
  if (parsedRefresh.envelope?.success === false) return normalization;
  return options.store.normalize(
    asSnapshotRuntimeValue(parsedRefresh.envelope?.data),
    options.context,
  );
}

function envelopeFromNormalization(
  envelope: AgentBrowserEnvelope,
  normalization: SnapshotNormalization,
): AgentBrowserEnvelope {
  if (normalization.kind === "normalized") return { ...envelope, data: normalization.data };
  if (normalization.kind === "refresh-required")
    return {
      error: `Snapshot delta could not be reconstructed safely (${normalization.reason}); run snapshot --delta --full once to establish a scoped baseline.`,
      success: false,
    };
  return {
    error: `Snapshot output did not match the required legacy/full/delta contract (${normalization.reason}).`,
    success: false,
  };
}

export async function normalizeSnapshotEnvelopeForBrowserRun(
  options: SnapshotEnvelopeNormalizationOptions,
): Promise<AgentBrowserEnvelope> {
  if (!options.isCurrent()) return buildStaleSnapshotEnvelope();
  const initial = options.store.normalize(
    asSnapshotRuntimeValue(options.envelope.data),
    options.context,
  );
  const normalization =
    initial.kind === "refresh-required"
      ? await refreshSnapshotNormalization(options, initial)
      : initial;
  if (normalization === "stale") return buildStaleSnapshotEnvelope();
  return envelopeFromNormalization(options.envelope, normalization);
}
