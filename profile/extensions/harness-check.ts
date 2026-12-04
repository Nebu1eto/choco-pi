import path from "node:path";
import { arr, obj, oneOf, opt, type Static } from "@earendil-works/pi-schema";
import {
  VERSION,
  getPackageDir,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionShutdownEvent,
  type SessionStartEvent,
  type SessionTreeEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  checkHarness,
  DISABLED_BUILTIN_EXTENSIONS,
  type Capability,
  type HarnessOptions,
  type HarnessReport,
} from "../skills/check/scripts/check-harness.ts";
import { captureHostIdentity, type CapturedHostIdentity } from "./lib/pi-runtime-identity.ts";
import { readProfileMarker, type ProfileMarkerObservation } from "./lib/profile-marker.ts";
import { hostParams } from "./lib/schema-bridge.ts";
import { toSnakeCaseKeys } from "./lib/tool-output-keys.ts";

export type HarnessCheckReport = HarnessReport & {
  profileMarker?: ProfileMarkerObservation;
};

type HarnessCheckInput = {
  mode: "full" | "automatic";
  required_capabilities?: readonly Capability[];
};

const harnessCheckSchema = obj(
  {
    mode: oneOf(["automatic", "full"], {
      description:
        "automatic = readiness for required_capabilities (the workflow default); full = every capability. Only these two values exist.",
    }),
    required_capabilities: opt(
      arr(oneOf(["tui", "subagents", "resources", "lsp"]), {
        uniqueItems: true,
        description: "Capabilities an automatic check must prove.",
      }),
    ),
  },
  { open: true },
);
const harnessCheckParameters = hostParams(harnessCheckSchema);

type HarnessCheckTool = ToolDefinition<typeof harnessCheckParameters, HarnessReport>;
type HarnessCheckToolResult = Awaited<ReturnType<HarnessCheckTool["execute"]>> & {
  isError: boolean;
};
type HarnessLifecycleContext = {
  sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId">;
};
type EventHandler<TEvent> = (
  event: TEvent,
  context: HarnessLifecycleContext,
) => Promise<void> | void;
type RegisteredHarnessCheckTool = Omit<HarnessCheckTool, "execute"> & {
  execute: (
    toolCallId: string,
    params: Static<typeof harnessCheckSchema>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: HarnessLifecycleContext,
  ) => Promise<HarnessCheckToolResult>;
};

export type HarnessCheckRegistration = {
  registerHarnessCheckTool: (tool: RegisteredHarnessCheckTool) => void;
  onSessionStart: (handler: EventHandler<SessionStartEvent>) => void;
  onSessionShutdown: (handler: EventHandler<SessionShutdownEvent>) => void;
  onSessionTree: (handler: EventHandler<SessionTreeEvent>) => void;
  checkHarness?: (options: HarnessOptions) => Promise<HarnessReport>;
  observeBuiltinExtensions?: () => readonly string[];
  observeActiveHostTools?: () => NonNullable<HarnessOptions["activeHostTools"]>;
};

export type HarnessCheckExecutionDependencies = {
  capture: () => CapturedHostIdentity;
  currentOwner: () => CapturedHostIdentity["owner"];
  check: (options: HarnessOptions) => Promise<HarnessReport>;
  readProfileMarker?: () => Promise<ProfileMarkerObservation>;
  observeBuiltinExtensions?: () => readonly string[];
  observeActiveHostTools?: () => NonNullable<HarnessOptions["activeHostTools"]>;
};

type SourcedEntry = { name?: string; sourceInfo: { path: string } };

function isChocoToolSearchSource(sourcePath: string): boolean {
  if (sourcePath === "<inline:subagent-tool-search>") return true;
  return sourcePath.replaceAll("\\", "/").endsWith("/extensions/tool-search.ts");
}

export function activeHostTools(
  entries: readonly SourcedEntry[],
): NonNullable<HarnessOptions["activeHostTools"]> {
  return {
    chocoToolSearch: entries.some(
      (entry) => entry.name === "tool_search" && isChocoToolSearchSource(entry.sourceInfo.path),
    ),
    adapterTools: entries.flatMap((entry) =>
      entry.name === "mcp" || entry.name === "mcpScript" ? [entry.name] : [],
    ),
  };
}

export function loadedBuiltinExtensions(entries: readonly SourcedEntry[]): string[] {
  const paths = new Set(entries.map((entry) => entry.sourceInfo.path));
  return DISABLED_BUILTIN_EXTENSIONS.filter((name) => paths.has(`builtin:${name}`));
}

function sameOwner(
  left: CapturedHostIdentity["owner"],
  right: CapturedHostIdentity["owner"],
): boolean {
  return left.sessionId === right.sessionId && left.generation === right.generation;
}

function assertLiveResult(
  signal: AbortSignal | undefined,
  owner: CapturedHostIdentity["owner"],
  dependencies: HarnessCheckExecutionDependencies,
): void {
  if (signal?.aborted) throw new Error("harness check cancelled");
  if (!sameOwner(owner, dependencies.currentOwner())) {
    throw new Error("harness check result is stale because the session changed");
  }
}

function profileMarkerChecks(
  configRoot: string,
  profileMarker: ProfileMarkerObservation,
): HarnessReport["checks"] {
  if (profileMarker.status !== "valid") {
    return [{ id: "profile-marker", status: "warn", detail: profileMarker.reason }];
  }
  const expectedCheckout = path.resolve(configRoot, "..");
  const matches = path.resolve(profileMarker.marker.checkout) === expectedCheckout;
  return [
    {
      id: "profile-marker",
      status: matches ? "pass" : "warn",
      detail: matches
        ? `Profile marker matches ${expectedCheckout}`
        : `Profile marker checkout ${profileMarker.marker.checkout} differs from ${expectedCheckout}`,
    },
    {
      id: "profile-launcher",
      status: profileMarker.warning ? "warn" : "pass",
      detail:
        profileMarker.warning ?? `Recorded Pi launcher reports ${profileMarker.observedPiVersion}`,
    },
  ];
}

export async function executeHarnessCheck(
  input: HarnessCheckInput,
  signal: AbortSignal | undefined,
  dependencies: HarnessCheckExecutionDependencies,
): Promise<HarnessCheckReport> {
  const identity = dependencies.capture();
  const loadedBuiltins = dependencies.observeBuiltinExtensions?.();
  const hostTools = dependencies.observeActiveHostTools?.();
  if (signal?.aborted) throw new Error("harness check cancelled");
  const report = await dependencies.check({
    mode: input.mode,
    requiredCapabilities: input.required_capabilities,
    nodeVersion: identity.nodeVersion,
    runtimeIdentity: identity.runtime,
    ...(loadedBuiltins !== undefined && {
      loadedBuiltinExtensions: loadedBuiltins,
    }),
    ...(hostTools !== undefined && { activeHostTools: hostTools }),
    signal,
  });
  assertLiveResult(signal, identity.owner, dependencies);
  if (!dependencies.readProfileMarker) return report;
  const profileMarker = await dependencies.readProfileMarker();
  assertLiveResult(signal, identity.owner, dependencies);
  const checks: HarnessReport["checks"] = [
    ...report.checks,
    ...profileMarkerChecks(report.configRoot, profileMarker),
  ];
  const warned = checks.some((check) => check.status === "warn") && report.status === "pass";
  return { ...report, status: warned ? "warn" : report.status, checks, profileMarker };
}

function isTestRegistration(
  host: ExtensionAPI | HarnessCheckRegistration,
): host is HarnessCheckRegistration {
  return "registerHarnessCheckTool" in host;
}

export default function harnessCheckExtension(host: ExtensionAPI | HarnessCheckRegistration): void {
  const registration: HarnessCheckRegistration = isTestRegistration(host)
    ? host
    : {
        registerHarnessCheckTool: (tool) => {
          host.registerTool(tool);
        },
        onSessionStart: (handler) => {
          host.on("session_start", handler);
        },
        onSessionShutdown: (handler) => {
          host.on("session_shutdown", handler);
        },
        onSessionTree: (handler) => {
          host.on("session_tree", handler);
        },
        observeBuiltinExtensions: () =>
          loadedBuiltinExtensions([...host.getAllTools(), ...host.getCommands()]),
        observeActiveHostTools: () => activeHostTools(host.getAllTools()),
      };
  let generation = 0;
  let sessionId = "uninitialized";

  registration.onSessionStart((_event, context) => {
    generation += 1;
    sessionId = context.sessionManager.getSessionId();
  });
  registration.onSessionShutdown(() => {
    generation += 1;
    sessionId = "shutdown";
  });
  registration.onSessionTree((_event, context) => {
    generation += 1;
    sessionId = context.sessionManager.getSessionId();
  });

  const owner = (): CapturedHostIdentity["owner"] => ({
    sessionId,
    generation,
  });

  registration.registerHarnessCheckTool({
    name: "harness_check",
    label: "Check harness",
    description:
      "Check this active Pi host and repository harness readiness without installs, configuration writes, shell startup, or provider calls.",
    promptSnippet: "Check active-host harness readiness with trustworthy runtime provenance.",
    parameters: harnessCheckParameters,
    executionMode: "parallel",
    execute: async (_toolCallId, params, signal, _onUpdate, context) => {
      const executionOwner = {
        sessionId: context.sessionManager.getSessionId(),
        generation,
      };
      const report = await executeHarnessCheck(params, signal, {
        capture: () =>
          captureHostIdentity({
            version: VERSION,
            packageDir: getPackageDir(),
            nodeVersion: process.version,
            owner: executionOwner,
          }),
        currentOwner: owner,
        check: registration.checkHarness ?? checkHarness,
        readProfileMarker,
        observeBuiltinExtensions: registration.observeBuiltinExtensions,
        observeActiveHostTools: registration.observeActiveHostTools,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(toSnakeCaseKeys(report), null, 2) }],
        details: report,
        isError: report.status === "fail",
      };
    },
  });
}
