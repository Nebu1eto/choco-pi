import { conditionalProperties } from "@choco-pi/code-mode/runtime-values";
import type { JsonObject, BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import {
  cloneJsonData,
  describeJsonDataViolation,
  isJsonData,
  isJsonObject,
} from "@choco-pi/shared/json";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  map,
  num,
  obj,
  oneOf,
  opt,
  str,
  unknown,
} from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import type { CompactionEntry, CompactionResult } from "@earendil-works/pi-coding-agent";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import { CodexCompactionDiagnosticSchema } from "./diagnostics.ts";

const LEGACY_NATIVE_COMPACTION_STRATEGY = "openai-native-compact-v1";
export const NATIVE_COMPACTION_STRATEGY = "openai-responses-compaction-v2";
export const NATIVE_COMPACTION_SHIM_SUMMARY = "[OpenAI native compaction checkpoint]";
export const NATIVE_COMPACTION_DISPLAY_MESSAGE_TYPE = "codex-native-compaction-display";
export const NATIVE_COMPACTION_DISPLAY_TEXT = [
  "Codex native compaction was used for this checkpoint.",
  "",
  "The compaction result is encrypted by OpenAI and is not human-readable in Pi.",
  "",
  "Warning: do not turn Responses compaction off or switch providers mid-session; old context may be much less reliable.",
].join("\n");

export type NativeCompactionDisplayEntry = {
  content: string;
  compactionEntryId: string;
  kind?: "usage" | undefined;
};

export type NativeCompactionStrategy = typeof NATIVE_COMPACTION_STRATEGY;
const OPEN = { open: true } as const;

type OptionalKeys<Value> = {
  [Key in keyof Value]-?: Partial<Pick<Value, Key>> extends Pick<Value, Key> ? Key : never;
}[keyof Value];

type WithUndefinedOptionals<Value> = Omit<Value, OptionalKeys<Value>> & {
  [Key in OptionalKeys<Value>]?: Value[Key] | undefined;
};
const nonEmptyText = str({ minLength: 1, pattern: "\\S" });
const nonNegativeCount = num({ minimum: 0 });

export const NativeCompactionRequestMetaSchema = obj(
  {
    tokensBefore: opt(nonNegativeCount),
    previousSummaryPresent: opt(bool()),
    compactedKeptWindow: opt(bool()),
  },
  OPEN,
);
export type NativeCompactionRequestMeta = WithUndefinedOptionals<
  Static<typeof NativeCompactionRequestMetaSchema>
>;

export const NativeCompactionUsageSchema = obj(
  {
    inputTokens: nonNegativeCount,
    cachedInputTokens: nonNegativeCount,
    cacheWriteInputTokens: nonNegativeCount,
    outputTokens: nonNegativeCount,
    diagnostic: opt(CodexCompactionDiagnosticSchema),
  },
  OPEN,
);
export type NativeCompactionUsage = WithUndefinedOptionals<
  Static<typeof NativeCompactionUsageSchema>
>;

const nativeCompactionIdentitySchema = obj({
  provider: nonEmptyText,
  api: nonEmptyText,
  model: nonEmptyText,
  baseUrl: nonEmptyText,
});
export type NativeCompactionIdentity = Static<typeof nativeCompactionIdentitySchema>;

export const BackgroundNativeMetadataSchema = obj({
  sessionId: str({ minLength: 1 }),
  ownerKey: str({ minLength: 1 }),
  ownerGeneration: int({ minimum: 0 }),
  cutEntryId: str({ minLength: 1 }),
  retentionPolicyVersion: lit(1),
  providerScope: obj({
    provider: str({ minLength: 1 }),
    baseUrl: opt(str({ minLength: 1 })),
    model: str({ minLength: 1 }),
    authMode: opt(str({ minLength: 1 })),
    accountScope: opt(str({ minLength: 1 })),
  }),
});
export type BackgroundNativeMetadata = Static<typeof BackgroundNativeMetadataSchema>;

const nativeCompactionDetailsSchema = obj(
  {
    provider: nonEmptyText,
    api: nonEmptyText,
    model: nonEmptyText,
    baseUrl: nonEmptyText,
    strategy: oneOf([NATIVE_COMPACTION_STRATEGY, LEGACY_NATIVE_COMPACTION_STRATEGY]),
    compactedWindow: arr(map(unknown())),
    createdAt: nonEmptyText,
    compactResponseId: opt(nonEmptyText),
    requestMeta: opt(NativeCompactionRequestMetaSchema),
    usage: opt(NativeCompactionUsageSchema),
    schemaVersion: opt(lit(1)),
    candidateId: opt(nonEmptyText),
    prefixFingerprint: opt(nonEmptyText),
    background: opt(BackgroundNativeMetadataSchema),
  },
  OPEN,
);

export type NativeCompactionDetails = WithUndefinedOptionals<
  Omit<Static<typeof nativeCompactionDetailsSchema>, "compactedWindow" | "requestMeta" | "usage">
> & {
  compactedWindow: BoundaryValue[];
  requestMeta?: NativeCompactionRequestMeta | undefined;
  usage?: NativeCompactionUsage | undefined;
};

export type BackgroundNativeCompactionDetails = NativeCompactionDetails & {
  compactedWindow: JsonObject[];
  schemaVersion: 1;
  candidateId: string;
  prefixFingerprint: string;
  background: BackgroundNativeMetadata;
};

export type NativeCompactionEntry = CompactionEntry<NativeCompactionDetails>;

export type CreateNativeCompactionDetailsInput = NativeCompactionIdentity & {
  compactedWindow: BoundaryValue[];
  compactResponseId?: string | undefined;
  createdAt?: string | undefined;
  requestMeta?: NativeCompactionRequestMeta | undefined;
  usage?: NativeCompactionUsage | undefined;
};

export type CreateNativeCompactionShimResultInput = {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details: NativeCompactionDetails;
};

const NonEmptyText = compile(nonEmptyText);
const NativeCompactionDetailsValidator = compile(nativeCompactionDetailsSchema);

export const isNativeCompactionRequestMeta = compile(NativeCompactionRequestMetaSchema).check;
export const isNativeCompactionUsage = compile(NativeCompactionUsageSchema).check;

export function isNativeCompactionDetails(value: BoundaryValue): value is NativeCompactionDetails {
  return (
    NativeCompactionDetailsValidator.check(value) &&
    value.compactedWindow.every((item) => isJsonObject(item))
  );
}

export function isNativeCompactionEntry(value: BoundaryValue): value is NativeCompactionEntry {
  return (
    isRuntimeRecord(value) &&
    value.type === "compaction" &&
    isNativeCompactionDetails(value.details)
  );
}

function clonedWindowItem(item: BoundaryValue): BoundaryValue {
  if (!isJsonData(item)) {
    throw new Error(
      `Unsupported structured value: ${describeJsonDataViolation(item) ?? "not JSON"}`,
    );
  }
  return cloneJsonData(item);
}

function optionalText(value: string | undefined): string | undefined {
  return NonEmptyText.check(value) ? value.trim() : undefined;
}

export function createNativeCompactionDetails(
  input: CreateNativeCompactionDetailsInput,
): NativeCompactionDetails {
  return {
    strategy: NATIVE_COMPACTION_STRATEGY,
    provider: input.provider.trim(),
    api: input.api.trim(),
    model: input.model.trim(),
    baseUrl: input.baseUrl.trim(),
    compactedWindow: input.compactedWindow.map(clonedWindowItem),
    compactResponseId: optionalText(input.compactResponseId),
    createdAt: optionalText(input.createdAt) ?? new Date().toISOString(),
    requestMeta: input.requestMeta
      ? {
          ...conditionalProperties(input.requestMeta.tokensBefore !== undefined, {
            tokensBefore: input.requestMeta.tokensBefore,
          }),
          ...conditionalProperties(input.requestMeta.previousSummaryPresent !== undefined, {
            previousSummaryPresent: input.requestMeta.previousSummaryPresent,
          }),
          ...conditionalProperties(input.requestMeta.compactedKeptWindow !== undefined, {
            compactedKeptWindow: input.requestMeta.compactedKeptWindow,
          }),
        }
      : undefined,
    usage: input.usage ? { ...input.usage } : undefined,
  };
}

export function createNativeCompactionShimResult(
  input: CreateNativeCompactionShimResultInput,
): CompactionResult<NativeCompactionDetails> {
  return {
    summary: input.summary,
    firstKeptEntryId: input.firstKeptEntryId,
    tokensBefore: input.tokensBefore,
    details: input.details,
  };
}
