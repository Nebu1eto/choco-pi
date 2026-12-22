import {
  arr,
  bool,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  type Static,
} from "@earendil-works/pi-schema";

export const REPORT_SCHEMA_VERSION = 1;

const ReportRowSchema = obj({
  label: str(),
  value: str(),
  hint: opt(str()),
});
export type ReportRow = Static<typeof ReportRowSchema>;

const ReportSectionSchema = obj({
  title: str(),
  rows: arr(ReportRowSchema),
});
export type ReportSection = Static<typeof ReportSectionSchema>;

const TokenCount = num({ minimum: 0 });

const ContextReportSchema = obj({
  model: str(),
  contextWindow: TokenCount,
  measuredTokens: nullable(TokenCount),
  estimatedTokens: TokenCount,
  autocompactReserve: TokenCount,
  categories: arr(obj({ label: str(), tokens: TokenCount, estimated: bool() })),
  tools: obj({ active: TokenCount, deferred: TokenCount }),
  mcp: obj({
    servers: arr(
      obj({
        name: str(),
        tools: TokenCount,
        tokens: TokenCount,
        state: opt(str()),
      }),
    ),
  }),
  skills: obj({ count: TokenCount, tokens: TokenCount }),
  contextFiles: obj({ count: TokenCount, tokens: TokenCount }),
});

const Percent = num({ minimum: 0, maximum: 100 });

const UsageWindowReportSchema = obj({
  label: str(),
  percent: Percent,
  qualifier: oneOf(["used", "remaining"]),
  resetsAt: opt(str()),
  resetLabel: opt(str()),
  detail: opt(str()),
  windowSeconds: opt(num({ exclusiveMinimum: 0 })),
  pace: opt(
    obj({
      health: oneOf(["over", "under"]),
      label: str(),
    }),
  ),
});
export type UsageWindowReport = Static<typeof UsageWindowReportSchema>;

const UsageProviderReportSchema = obj({
  name: str(),
  plan: opt(str()),
  status: opt(str()),
  cached: opt(obj({ at: str(), reason: opt(str()) })),
  windows: arr(UsageWindowReportSchema),
});
export type UsageProviderReport = Static<typeof UsageProviderReportSchema>;

const UsageReportSchema = obj({
  observedAt: str(),
  providers: arr(UsageProviderReportSchema),
});

export const ReportFrameSchema = obj({
  schema: lit(REPORT_SCHEMA_VERSION),
  kind: oneOf(["status", "context", "usage"]),
  at: str(),
  sessionId: str(),
  title: str(),
  sections: arr(ReportSectionSchema),
  context: opt(ContextReportSchema),
  usage: opt(UsageReportSchema),
});
export type ReportFrame = Static<typeof ReportFrameSchema>;
