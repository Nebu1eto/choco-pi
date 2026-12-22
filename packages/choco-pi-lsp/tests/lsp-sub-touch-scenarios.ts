import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { LSPDiagnostic } from "../clients/lsp/client.ts";
import type { TouchFileResult } from "../clients/lsp/diagnostic-binding.ts";
import { touchFile } from "../clients/lsp/service-touch.ts";
import type { LSPTouchFileOptions } from "../clients/lsp/service-types.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";
import { runWithProjectTrust } from "../clients/project-trust.ts";
import {
  createFakeClient,
  createFakeLspCore,
  registerFakeClient,
  type FakeClientScript,
} from "./lsp-sub-lsp-fakes.ts";

type ClientScript = Omit<FakeClientScript, "root">;

export interface TouchScenario {
  label: string;
  primary?: ClientScript;
  auxiliaries?: ClientScript[];
  options: LSPTouchFileOptions;
  destroyed?: boolean;
  touchTwice?: boolean;
}

export interface TouchScenarioOutcome {
  results: Array<TouchFileResult | undefined>;
  opensByServer: ReadonlyMap<string, number>;
  diagnosticWaitsByServer: ReadonlyMap<string, number>;
  lastKnownDiagnosticCount: number | undefined;
  leasesHeld: number;
}

const ERROR: LSPDiagnostic = {
  severity: 1,
  message: "boom",
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};
const WARNING: LSPDiagnostic = {
  severity: 2,
  message: "meh",
  range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
};

const COLLECT = { collectDiagnostics: true, source: "test", maxDiagnosticsWaitMs: 40 };
const WITH_AUX = {
  collectDiagnostics: true,
  source: "test",
  clientScope: "with-auxiliary" as const,
  auxiliaryServerIds: ["fake-aux"],
  maxDiagnosticsWaitMs: 60,
};

export const TOUCH_SCENARIOS: TouchScenario[] = [
  { label: "destroyed", destroyed: true, options: { collectDiagnostics: true } },
  { label: "no-clients", options: { collectDiagnostics: true, source: "test" } },
  {
    label: "publish",
    primary: { serverId: "fake-lang", publishOnOpen: [ERROR, WARNING] },
    options: COLLECT,
  },
  {
    label: "debounce",
    primary: { serverId: "fake-lang" },
    options: { source: "test" },
    touchTwice: true,
  },
  {
    label: "open-hang",
    primary: { serverId: "fake-lang", openBehavior: "hang" },
    options: COLLECT,
  },
  {
    label: "open-reject",
    primary: { serverId: "fake-lang", openBehavior: "reject" },
    options: COLLECT,
  },
  {
    label: "silent",
    primary: { serverId: "fake-lang", waitBehavior: "timeout" },
    options: COLLECT,
  },
  {
    label: "aux-cutoff",
    primary: { serverId: "fake-lang", publishOnOpen: [ERROR] },
    auxiliaries: [{ serverId: "fake-aux", waitBehavior: "timeout" }],
    options: WITH_AUX,
  },
  {
    label: "aux-published",
    primary: { serverId: "fake-lang", publishOnOpen: [] },
    auxiliaries: [{ serverId: "fake-aux", publishOnOpen: [WARNING] }],
    options: WITH_AUX,
  },
  {
    label: "aux-without-primary",
    auxiliaries: [{ serverId: "fake-aux", publishOnOpen: [] }],
    options: WITH_AUX,
  },
  {
    label: "all-aux-stale",
    primary: { serverId: "fake-lang", publishOnOpen: [ERROR] },
    auxiliaries: [{ serverId: "fake-aux", openBehavior: "hang", publishOnOpen: [WARNING] }],
    options: { collectDiagnostics: true, diagnostics: "full", maxDiagnosticsWaitMs: 60 },
  },
  {
    label: "typescript-silent",
    primary: { serverId: "typescript", waitBehavior: "timeout" },
    options: COLLECT,
  },
  {
    label: "notify-only",
    primary: { serverId: "fake-lang", publishOnOpen: [ERROR] },
    options: { diagnostics: "none" },
  },
];

export async function runTouchScenario(
  scenario: TouchScenario,
  dir: string,
): Promise<TouchScenarioOutcome> {
  const filePath = path.join(dir, `${scenario.label}.ts`);
  await writeFile(filePath, "x");
  const harness = createFakeLspCore();
  const primary = scenario.primary
    ? createFakeClient({ root: dir, ...scenario.primary })
    : undefined;
  const auxiliaries = (scenario.auxiliaries ?? []).map((script) =>
    createFakeClient({ root: dir, role: "auxiliary", ...script }),
  );
  harness.service.primary = primary?.entry;
  harness.service.auxiliaries = auxiliaries.map((aux) => aux.entry);
  const all = primary ? [primary, ...auxiliaries] : auxiliaries;
  for (const spawned of all) await registerFakeClient(harness, spawned, filePath);
  if (scenario.destroyed) harness.core.isDestroyed = true;

  const touch = () =>
    runWithProjectTrust({ sessionId: undefined, state: "trusted", projectDir: dir }, () =>
      touchFile(harness.core, filePath, "content", scenario.options),
    );
  const results = [await touch()];
  if (scenario.touchTwice) results.push(await touch());
  const key = normalizeMapKey(filePath);
  return {
    results,
    opensByServer: new Map(all.map(({ entry, record }) => [entry.info.id, record.opens.length])),
    diagnosticWaitsByServer: new Map(
      all.map(({ entry, record }) => [entry.info.id, record.waits.length]),
    ),
    lastKnownDiagnosticCount: harness.core.lastKnownDiagnostics.get(key)?.length,
    leasesHeld: harness.core.clientLeases.size,
  };
}
