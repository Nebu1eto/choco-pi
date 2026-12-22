import type {
  DefaultResourceLoader,
  ExtensionAPI,
  LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES } from "../agent-types.ts";
import type { createChildCompactionBridge } from "../child-compaction-bridge.ts";
import { createChildDaybreakExtension } from "../daybreak-bridge.ts";
import { createChildFastModeExtension } from "../fast-mode-bridge.ts";
import { registerSubagentStatusMessage } from "../limits.ts";
import type { AgentConfig, SubagentType } from "../types.ts";
import { createSubagentCacheTtlExtension } from "./cache-ttl-bridge.ts";
import {
  extensionCanonicalNames,
  parseExtensionsSpec,
  shouldKeepExtension,
  warmExtensionPackageNames,
} from "./extension-selection.ts";
import type { LoaderOptions, RunOptions } from "./contracts.ts";
import { createSubagentRuntimeContextReanchorExtension } from "./runtime-context-reanchor.ts";
import { createChildToolSearchExtension, type ChildToolScopeSlot } from "./tool-scoping.ts";

type ChildExtensionFactory = NonNullable<LoaderOptions["extensionFactories"]>[number];

export type SubagentStatusSource = Parameters<typeof registerSubagentStatusMessage>[1];

export interface ChildExtensionFactoryInputs {
  options: RunOptions;
  subagentStatusSource: SubagentStatusSource | undefined;
  noExtensions: boolean;
  childToolScope: ChildToolScopeSlot;
  fileReadOnly: boolean;
  childCompaction: ReturnType<typeof createChildCompactionBridge>;
  runtimeContext: string | undefined;
}

export class ChildExtensionFilter {
  readonly keepNames: Set<string>;
  readonly excludeNames: Set<string>;
  readonly hasExcludes: boolean;
  readonly additionalExtensionPaths: string[] | undefined;
  readonly override: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined;
  discoveredNames: Set<string> | undefined;
  private readonly loadAll: boolean;
  private overrideBase: LoadExtensionsResult | undefined;
  private ownedExtensions: LoadExtensionsResult | undefined;

  constructor(
    extensions: AgentConfig["extensions"],
    excludeExtensions: AgentConfig["excludeExtensions"],
    configCwd: string,
  ) {
    const extensionsSpec = Array.isArray(extensions)
      ? parseExtensionsSpec(extensions, configCwd)
      : undefined;
    this.keepNames = extensionsSpec?.names ?? new Set<string>();
    this.excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
    this.hasExcludes = this.excludeNames.size > 0;
    this.loadAll = extensions === true || extensionsSpec?.wildcard === true;
    this.additionalExtensionPaths = extensionsSpec?.paths.length ? extensionsSpec.paths : undefined;
    const noExtensions = extensions === false;
    this.override =
      noExtensions || (this.loadAll && !this.hasExcludes)
        ? undefined
        : (base) => this.filterDiscovered(base);
  }

  async settleAfterReload(loader: DefaultResourceLoader): Promise<void> {
    const base = this.overrideBase;
    const owned = this.ownedExtensions;
    const loaded = base?.extensions ?? loader.getExtensions().extensions;
    await warmExtensionPackageNames(loaded.map((extension) => extension.path));
    if (base === undefined || owned === undefined) return;
    this.discoveredNames = canonicalNamesOf(base);
    owned.extensions = base.extensions.filter((extension) => this.keeps(extension));
  }

  private filterDiscovered(base: LoadExtensionsResult): LoadExtensionsResult {
    this.overrideBase = base;
    this.discoveredNames = canonicalNamesOf(base);
    this.ownedExtensions = {
      ...base,
      extensions: base.extensions.filter((extension) => this.keeps(extension)),
    };
    return this.ownedExtensions;
  }

  private keeps(extension: { path: string }): boolean {
    return shouldKeepExtension(extension.path, {
      loadAll: this.loadAll,
      keepNames: this.keepNames,
      excludeNames: this.excludeNames,
    });
  }
}

function canonicalNamesOf(result: LoadExtensionsResult): Set<string> {
  return new Set(result.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
}

export function childExtensionFactories(
  inputs: ChildExtensionFactoryInputs,
): ChildExtensionFactory[] {
  const { options, subagentStatusSource, childCompaction, runtimeContext } = inputs;
  const factories: ChildExtensionFactory[] = [];
  const owner = options.nestedRuntime?.manager ?? options;
  if (options.fastMode) {
    factories.push({
      name: "subagent-fast-mode",
      hidden: true,
      factory: createChildFastModeExtension(
        owner,
        options.fastModeGeneration ?? 1,
        options.fastMode,
      ),
    });
  }
  if (options.daybreak) {
    factories.push({
      name: "subagent-daybreak",
      hidden: true,
      factory: createChildDaybreakExtension(
        owner,
        options.daybreakGeneration ?? 1,
        options.daybreak,
      ),
    });
  }
  if (subagentStatusSource) {
    factories.push({
      name: "subagent-status",
      hidden: true,
      factory: (childPi: ExtensionAPI) => {
        registerSubagentStatusMessage(childPi, subagentStatusSource);
      },
    });
  }
  if (!inputs.noExtensions) factories.push(toolSearchFactory(inputs));
  if (childCompaction) factories.push(childCompaction.extension);
  if (runtimeContext) {
    factories.push({
      name: "subagent-runtime-context-reanchor",
      hidden: true,
      factory: createSubagentRuntimeContextReanchorExtension(runtimeContext),
    });
  }
  if (!options.resumeSessionFile && !options.mainSessionFork) {
    factories.push({
      name: "subagent-cache-ttl",
      hidden: true,
      factory: createSubagentCacheTtlExtension(),
    });
  }
  return factories;
}

function toolSearchFactory({
  childToolScope,
  fileReadOnly,
}: ChildExtensionFactoryInputs): ChildExtensionFactory {
  return {
    name: "subagent-tool-search",
    hidden: true,
    factory: createChildToolSearchExtension(
      (name) => childToolScope.isReachable?.(name) === true,
      (names) => {
        for (const name of names) childToolScope.searchLoaded.add(name);
      },
      fileReadOnly,
    ),
  };
}

export interface LoaderWarningInputs {
  type: SubagentType;
  agentConfig: AgentConfig | undefined;
  options: RunOptions;
  loader: DefaultResourceLoader;
  noExtensions: boolean;
  filter: ChildExtensionFilter;
  extNames: Set<string>;
}

export function emitLoaderWarnings(inputs: LoaderWarningInputs): void {
  warnUnknownBuiltins(inputs);
  warnIneffectiveExcludes(inputs);
  warnMissingRequestedExtensions(inputs);
}

function reportLoaderWarning(options: RunOptions, toolName: string): void {
  options.onToolActivity?.({ type: "end", toolName });
}

function warnUnknownBuiltins({ type, agentConfig, options }: LoaderWarningInputs): void {
  if (!agentConfig?.builtinToolNames?.length) return;
  const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
  for (const name of agentConfig.builtinToolNames) {
    if (knownBuiltins.has(name)) continue;
    reportLoaderWarning(
      options,
      `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
    );
  }
}

function warnIneffectiveExcludes({
  type,
  options,
  noExtensions,
  filter,
}: LoaderWarningInputs): void {
  if (!filter.hasExcludes) return;
  if (noExtensions) {
    reportLoaderWarning(
      options,
      `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
    );
  }
  const discoveredNames = filter.discoveredNames;
  if (!discoveredNames) return;
  for (const name of filter.excludeNames) {
    if (discoveredNames.has(name)) continue;
    reportLoaderWarning(
      options,
      `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
    );
  }
}

function warnMissingRequestedExtensions(inputs: LoaderWarningInputs): void {
  const { type, options, loader, filter, extNames } = inputs;
  if (filter.keepNames.size === 0 && extNames.size === 0) return;
  const survivingNames = new Set(
    loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)),
  );
  for (const name of filter.keepNames) {
    if (survivingNames.has(name)) continue;
    reportLoaderWarning(
      options,
      filter.excludeNames.has(name)
        ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
        : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
    );
  }
  for (const name of extNames) {
    if (survivingNames.has(name)) continue;
    reportLoaderWarning(
      options,
      `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
    );
  }
}
